import { NextResponse } from "next/server"
import { z } from "zod"
import { authenticateApiUser } from "@/backend/auth/session"
import { prisma } from "@/backend/db/prisma"
import { applyVectorEvidence, createInterviewPracticeQuestions, isSafeResumeEvidenceExcerpt, isUsableInterviewQuestion, normalizeInterviewQuestion, ruleBasedCandidates } from "@/backend/services/interviewPrepService"
import { sanitizeJobDescription, hasValidatedJobRequirements } from "@/backend/services/jobDescriptionService"
import { ensureResumeEvidenceIndex, retrieveResumeEvidenceCandidates, splitResumeTextIntoChunks } from "@/backend/services/resumeEvidenceService"
import { generateGroundedInterviewQuestions, LocalOllamaProviderError } from "@/backend/services/aiService"

const requestSchema = z.object({
  resumeId: z.coerce.number().int().positive(),
  jobDescription: z.string().trim().min(30).max(25000)
})

export async function POST(req: Request) {
  const auth = await authenticateApiUser()
  if (auth.errorResponse) return auth.errorResponse

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ success: false, message: "Invalid JSON request body." }, { status: 400 })
  }

  const parsed = requestSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ success: false, message: "A resume and detailed job description are required." }, { status: 400 })
  }

  const resume = await prisma.resume.findUnique({ where: { id: parsed.data.resumeId } })
  if (!resume) {
    return NextResponse.json({ success: false, message: "The selected resume was not found." }, { status: 404 })
  }
  if (resume.userId !== auth.user.id) {
    return NextResponse.json({ success: false, message: "You are not authorized to use this resume." }, { status: 403 })
  }
  if (resume.extractedText.trim().length < 20) {
    return NextResponse.json({ success: false, message: "The selected resume contains no readable extracted text. Please upload a readable resume." }, { status: 400 })
  }

  const cleanJobDescription = sanitizeJobDescription(parsed.data.jobDescription)
  if (!hasValidatedJobRequirements(cleanJobDescription)) {
    return NextResponse.json({ success: false, code: "NO_USABLE_REQUIREMENTS", message: "We couldn’t find enough job requirements. Edit the job description and try again." }, { status: 400 })
  }
  const baselineQuestions = createInterviewPracticeQuestions(cleanJobDescription, resume.extractedText).slice(0, 5)
  const index = await ensureResumeEvidenceIndex(resume.id, resume.extractedText)
  const vectorResults = index.available
    ? await Promise.all(baselineQuestions.map((question) => retrieveResumeEvidenceCandidates(resume.id, question.evidenceTopic)))
    : []
  const resumeChunks = splitResumeTextIntoChunks(resume.extractedText).map((chunk) => chunk.text)
  const retrievedQuestions = baselineQuestions.map((question, index) => {
    const vectorQuestion = vectorResults[index]?.available
      ? applyVectorEvidence(question, vectorResults[index].candidates)
      : question
    if (vectorQuestion.resumeExcerpt) return vectorQuestion

    // Old resumes may have no current-model vectors yet, and pgvector may be
    // unavailable. Retain a selected-resume-only lexical/synonym fallback.
    const candidates = ruleBasedCandidates(question.evidenceTopic, resumeChunks)
    const fallbackCandidates = [...candidates.synonym, ...candidates.keyword]
      .map((text) => ({ text, similarity: 1 }))
    return applyVectorEvidence(question, fallbackCandidates)
  }).map((question) => {
    // The final citation gate is deliberately independent of retrieval. It
    // prevents a stale/cross-resume chunk from ever reaching the UI or model.
    if (!question.resumeExcerpt || (resume.extractedText.includes(question.resumeExcerpt) && isSafeResumeEvidenceExcerpt(question.resumeExcerpt))) return question
    return {
      ...question,
      resumeExcerpt: null,
      evidenceStatus: "gap" as const,
      evidenceMethod: "none" as const,
      gapExplanation: "No verbatim resume line was available for this topic."
    }
  })
  const approved = retrievedQuestions.map((question, requirementIndex) =>
    question.resumeExcerpt ? [{ id: `r${requirementIndex}-e1`, text: question.resumeExcerpt }] : []
  )
  let questions = retrievedQuestions
  const generationStartedAt = Date.now()
  try {
    const testScenario = process.env.NODE_ENV !== "production" ? req.headers.get("x-test-mock-interview") : null
    const generated = await generateGroundedInterviewQuestions({
      items: retrievedQuestions.map((question, requirementIndex) => ({ requirement: question.jobRequirement, approvedExcerpts: approved[requirementIndex] })),
      forceMock: testScenario === "true"
        ? true
        : testScenario === "wrong-id" || testScenario === "wrong-requirement-id" || testScenario === "no-evidence-id" || testScenario === "failure" || testScenario === "timeout"
          ? testScenario
          : false
    })
    if (
      generated.length !== retrievedQuestions.length ||
      generated.some((item) => item.requirementIndex >= retrievedQuestions.length) ||
      new Set(generated.map((item) => item.requirementIndex)).size !== generated.length
    ) throw new Error("Interview question generation did not return one result per requirement.")
    const generatedByRequirement = new Map(generated.map((item) => [item.requirementIndex, item]))
    questions = retrievedQuestions.map((question, requirementIndex) => {
      const item = generatedByRequirement.get(requirementIndex)
      const allowed = approved[requirementIndex]
      const citationIsValid = question.resumeExcerpt
        ? item?.excerptId === allowed[0]?.id
        : item?.excerptId === null
      if (!item || !citationIsValid || !isUsableInterviewQuestion(item.question)) return question
      return { ...question, question: normalizeInterviewQuestion(item.question), questionGeneration: "gemini" as const }
    })
  } catch (error) {
    if (error instanceof LocalOllamaProviderError) {
      console.warn("[Interview Prep] local_ollama_question_fallback", {
        category: error.category,
        affectedFields: error.affectedFields,
        elapsedMs: Date.now() - generationStartedAt,
        providerStatus: error.providerStatus
      })
    }
    // Deterministic templates remain available during provider failures.
  }
  return NextResponse.json({
    success: true,
    questions: questions.map((question) => ({ ...question, question: normalizeInterviewQuestion(question.question) })),
    retrieval: {
      vectorAvailable: index.available,
      vectorFallbackReason: index.available ? undefined : index.reason,
      keywordFallbackUsed: questions.some((question) => question.evidenceMethod === "keyword"),
      questionGenerationFallbackUsed: questions.some((question) => question.questionGeneration === "template")
    }
  })
}
