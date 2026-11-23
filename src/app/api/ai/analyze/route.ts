import { NextResponse } from "next/server"
import { z } from "zod"
import { authenticateApiUser } from "@/backend/auth/session"
import { prisma } from "@/backend/db/prisma"
import {
  analyzeJobMatchWithGemini,
  MissingApiKeyError,
  GeminiAnalysisError,
  LocalJobMatchProviderError,
  JobMatchAnalysisReport,
  StructuredResumeAnalysis
} from "@/backend/services/aiService"
import { hasValidatedJobRequirements, sanitizeJobDescription } from "@/backend/services/jobDescriptionService"
import { evaluateJobMatchLocally } from "@/backend/services/scoringEngine"

const analyzeRequestSchema = z.object({
  resumeId: z.coerce
    .number({ message: "A valid numeric resume ID must be selected." })
    .int("Resume ID must be an integer.")
    .positive("A valid resume ID must be selected."),
  targetRole: z
    .string({ message: "Target job title is required." })
    .trim()
    .min(2, "Target job title must be at least 2 characters long.")
    .max(150, "Target job title cannot exceed 150 characters."),
  jobDescription: z
    .string({ message: "Job description is required." })
    .trim()
    .min(30, "Please provide a detailed job description of at least 30 characters for meaningful ATS analysis.")
    .max(25000, "Job description exceeds the maximum limit of 25,000 characters.")
})

const offlineJobMatchSchema = z.object({
  matchScore: z.number().int().min(0).max(100),
  scoreExplanation: z.string().trim().min(1),
  matchingSkills: z.array(z.string().trim().min(1)),
  missingRequiredSkills: z.array(z.string().trim().min(1)),
  partiallyMatchingSkills: z.array(z.object({ skill: z.string(), candidateHas: z.string(), explanation: z.string() })),
  experienceGaps: z.array(z.string().trim().min(1)),
  educationRequirements: z.array(z.string().trim().min(1)),
  truthfulKeywords: z.array(z.string().trim().min(1)),
  tailoredImprovements: z.array(z.string().trim().min(1)),
  summary: z.string().trim().min(1),
  aiExplanation: z.string().trim().min(1).optional(),
  aiExplanationUnavailable: z.boolean().optional()
})

function buildOfflineJobMatch(input: Parameters<typeof evaluateJobMatchLocally>[0]): JobMatchAnalysisReport {
  const local = evaluateJobMatchLocally(input)
  const report = {
    matchScore: local.matchScore,
    scoreExplanation: local.summary,
    matchingSkills: [...local.requiredSkillsMatched, ...local.preferredSkillsMatched],
    missingRequiredSkills: [...local.requiredSkillsMissing, ...local.preferredSkillsMissing],
    partiallyMatchingSkills: [],
    experienceGaps: local.reasonsForMatch,
    educationRequirements: [],
    truthfulKeywords: [...local.requiredSkillsMatched, ...local.preferredSkillsMatched],
    tailoredImprovements: local.actionableRecommendations,
    summary: local.summary
  }
  const validated = offlineJobMatchSchema.safeParse(report)
  if (!validated.success) {
    const fields = Array.from(new Set(validated.error.issues.map((issue) => issue.path.join(".") || "root")))
    console.error("[Offline Job Match] deterministic_report_invalid", { fields })
    throw new GeminiAnalysisError("Offline Job Match could not produce a valid evidence-based report. Please edit the job description and try again.", 500)
  }
  return validated.data
}

export async function POST(req: Request) {
  const auth = await authenticateApiUser()
  if (auth.errorResponse) {
    return auth.errorResponse
  }
  const user = auth.user

  let rawBody: unknown
  try {
    rawBody = await req.json()
  } catch {
    return NextResponse.json(
      { success: false, message: "Invalid JSON request body." },
      { status: 400 }
    )
  }

  // 1. Validate request payload using Zod
  const validation = analyzeRequestSchema.safeParse(rawBody)
  if (!validation.success) {
    const firstError = validation.error.issues[0]?.message || "Invalid request parameters."
    return NextResponse.json(
      { success: false, message: firstError },
      { status: 400 }
    )
  }

  const { resumeId, targetRole } = validation.data
  const jobDescription = sanitizeJobDescription(validation.data.jobDescription)
  if (!hasValidatedJobRequirements(jobDescription)) {
    return NextResponse.json({ success: false, code: "NO_USABLE_REQUIREMENTS", message: "We couldn’t find enough job requirements. Edit the job description and try again." }, { status: 400 })
  }

  // 2. Load resume and verify ownership strictly
  const resume = await prisma.resume.findUnique({
    where: { id: resumeId }
  })

  if (!resume) {
    return NextResponse.json(
      { success: false, message: "The selected resume was not found." },
      { status: 404 }
    )
  }

  if (resume.userId !== user.id) {
    return NextResponse.json(
      { success: false, message: "You are not authorized to analyze this resume." },
      { status: 403 }
    )
  }

  if (!resume.extractedText || resume.extractedText.trim().length < 20) {
    return NextResponse.json(
      {
        success: false,
        message: "The selected resume contains no readable extracted text. Please upload a resume with readable text."
      },
      { status: 400 }
    )
  }

  // 3. In offline mode, build the complete evidence-based report before the
  // optional local-model explanation. A provider failure must not block users
  // from continuing to Interview Prep when deterministic evidence is valid.
  try {
    const forceMock =
      process.env.NODE_ENV !== "production" && req.headers.get("x-test-mock-gemini") === "true"
    const offline = process.env.INTERVIEW_OFFLINE_MODE === "true"
    let jobMatch: JobMatchAnalysisReport
    if (offline) {
      const deterministic = buildOfflineJobMatch({
        resumeText: resume.extractedText,
        candidateSkills: resume.skills,
        jobTitle: targetRole,
        jobCompany: "Target company",
        jobDescription,
        jobSkills: []
      })
      try {
        const modelJobMatch = await analyzeJobMatchWithGemini({ resumeText: resume.extractedText, jobDescription, targetRole, forceMock })
        // Preserve only an optional explanation; all scored evidence remains
        // owned by the deterministic engine above.
        jobMatch = { ...deterministic, aiExplanation: modelJobMatch.scoreExplanation }
      } catch (error) {
        if (!(error instanceof LocalJobMatchProviderError) && !(error instanceof GeminiAnalysisError)) throw error
        const diagnostic = error instanceof LocalJobMatchProviderError
          ? { category: error.category, affectedFields: error.affectedFields }
          : { category: "provider_unavailable", affectedFields: [] }
        console.warn("[Offline Job Match] ai_explanation_unavailable", diagnostic)
        jobMatch = { ...deterministic, aiExplanationUnavailable: true }
      }
    } else {
      jobMatch = await analyzeJobMatchWithGemini({ resumeText: resume.extractedText, jobDescription, targetRole, forceMock })
    }

    // 4. Persist analysis to PostgreSQL
    const savedRecord = await prisma.resumeAnalysis.create({
      data: {
        userId: user.id,
        resumeId: resume.id,
        targetRole,
        jobDescription,
        atsScore: jobMatch.matchScore,
        skillsFound: jobMatch.matchingSkills,
        skillsMissing: jobMatch.missingRequiredSkills,
        strengths: jobMatch.matchingSkills,
        improvements: jobMatch.tailoredImprovements,
        keywords: jobMatch.truthfulKeywords,
        rawAnalysis: JSON.stringify(jobMatch)
      }
    })

    return NextResponse.json(
      {
        success: true,
        jobDescription,
        jobMatch,
        analysis: {
          id: savedRecord.id,
          resumeId: savedRecord.resumeId,
          resumeFileName: resume.fileName,
          targetRole: savedRecord.targetRole,
          jobDescription: savedRecord.jobDescription,
          atsScore: savedRecord.atsScore,
          skillsFound: savedRecord.skillsFound,
          skillsMissing: savedRecord.skillsMissing,
          strengths: savedRecord.strengths,
          improvements: savedRecord.improvements,
          keywords: savedRecord.keywords,
          summary: jobMatch.summary,
          overallAssessment: jobMatch.summary,
          recommendations: jobMatch.tailoredImprovements,
          createdAt: savedRecord.createdAt,
          disclaimer: "Match score is an AI-generated qualification estimate and does not guarantee employer hiring decisions."
        }
      },
      { status: 200 }
    )
  } catch (error: unknown) {
    if (error instanceof MissingApiKeyError) {
      return NextResponse.json(
        {
          success: false,
          code: "MISSING_API_KEY",
          message: error.message
        },
        { status: 503 }
      )
    }

    if (error instanceof GeminiAnalysisError) {
      return NextResponse.json(
        {
          success: false,
          message: error.message
        },
        { status: error.statusCode }
      )
    }

    return NextResponse.json(
      {
        success: false,
        message: "An unexpected error occurred during resume analysis. Please try again."
      },
      { status: 500 }
    )
  }
}

/**
 * GET /api/ai/analyze
 * Returns the authenticated user's previous resume analyses,
 * ordered by most recent first, with strict user isolation.
 */
export async function GET() {
  const auth = await authenticateApiUser()
  if (auth.errorResponse) {
    return auth.errorResponse
  }
  const user = auth.user

  try {
    const analyses = await prisma.resumeAnalysis.findMany({
      where: { userId: user.id },
      orderBy: { createdAt: "desc" },
      take: 50,
      include: {
        resume: {
          select: {
            id: true,
            fileName: true
          }
        }
      }
    })

    const safeAnalyses = analyses.map((a) => {
      let extra: Partial<StructuredResumeAnalysis> = {}
      if (a.rawAnalysis) {
        try {
          extra = JSON.parse(a.rawAnalysis)
        } catch {
          // ignore corrupted raw analysis
        }
      }

      const summaryText = extra.summary || extra.overallAssessment || ""

      return {
        id: a.id,
        resumeId: a.resumeId,
        resumeFileName: a.resume?.fileName || "Deleted Resume",
        targetRole: a.targetRole || "General Analysis",
        atsScore: a.atsScore,
        skillsFound: a.skillsFound,
        skillsMissing: a.skillsMissing,
        strengths: a.strengths,
        improvements: a.improvements,
        keywords: a.keywords,
        summary: summaryText,
        overallAssessment: summaryText,
        recommendations: extra.recommendations || [],
        createdAt: a.createdAt
      }
    })

    return NextResponse.json(
      {
        success: true,
        analyses: safeAnalyses
      },
      { status: 200 }
    )
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        message: error instanceof Error ? error.message : "Failed to retrieve analyses."
      },
      { status: 500 }
    )
  }
}
