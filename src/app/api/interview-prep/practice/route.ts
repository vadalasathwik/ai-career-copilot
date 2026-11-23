import { NextResponse } from "next/server"
import { z } from "zod"
import { authenticateApiUser } from "@/backend/auth/session"
import { prisma } from "@/backend/db/prisma"
import { MockInterviewSessionStatus, MockInterviewTurnType, Prisma } from "@/generated/prisma/client"
import { evaluateInterviewAnswer, finalizeInterviewAnswerFeedback, GeminiAnalysisError, LocalOllamaProviderError, MissingApiKeyError } from "@/backend/services/aiService"
import { ensureResumeEvidenceIndex, retrieveResumeEvidenceCandidates, splitResumeTextIntoChunks } from "@/backend/services/resumeEvidenceService"
import { searchEvidenceMatches } from "@/backend/services/interviewPrepService"
import { interviewFeedbackSchema, parseStoredFeedback, parseStoredQuestions } from "@/backend/services/mockInterviewSessionService"

const practiceRequestSchema = z.object({
  sessionId: z.string().cuid(),
  originalTurnId: z.coerce.number().int().positive(),
  submissionId: z.string().uuid(),
  answer: z.string().trim().min(1, "Please enter a revised answer before requesting feedback.").max(12000)
})

const includeSession = {
  resume: true,
  turns: { orderBy: { createdAt: "asc" as const } },
  practiceAttempts: { orderBy: { createdAt: "asc" as const } }
}

function attemptPayload(attempt: { id: number; originalTurnId: number; answer: string; feedback: unknown }) {
  return {
    id: attempt.id,
    originalTurnId: attempt.originalTurnId,
    answer: attempt.answer,
    feedback: parseStoredFeedback(attempt.feedback)
  }
}

export async function POST(req: Request) {
  const auth = await authenticateApiUser()
  if (auth.errorResponse) return auth.errorResponse
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ success: false, message: "Invalid JSON request body." }, { status: 400 }) }
  const parsed = practiceRequestSchema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ success: false, message: parsed.error.issues[0]?.message || "Invalid practice request." }, { status: 400 })

  const session = await prisma.mockInterviewSession.findFirst({ where: { id: parsed.data.sessionId, userId: auth.user.id }, include: includeSession })
  if (!session) return NextResponse.json({ success: false, message: "This interview session was not found." }, { status: 404 })
  if (session.status !== MockInterviewSessionStatus.COMPLETED) return NextResponse.json({ success: false, message: "Finish this mock interview before practicing a question again." }, { status: 409 })

  const duplicate = session.practiceAttempts.find((attempt) => attempt.submissionId === parsed.data.submissionId)
  if (duplicate) return NextResponse.json({ success: true, practiceAttempt: attemptPayload(duplicate) })

  const originalTurn = session.turns.find((turn) => turn.id === parsed.data.originalTurnId && turn.turnType === MockInterviewTurnType.ORIGINAL)
  if (!originalTurn) return NextResponse.json({ success: false, message: "The original interview answer was not found." }, { status: 404 })
  let questions
  try { questions = parseStoredQuestions(session.questions) } catch { return NextResponse.json({ success: false, message: "This interview session has invalid saved questions." }, { status: 500 }) }
  const originalQuestion = questions.find((question) => question.question === originalTurn.prompt)
  if (!originalQuestion) return NextResponse.json({ success: false, message: "The saved question could not be verified." }, { status: 409 })
  if (originalQuestion.resumeExcerpt && !session.resume.extractedText.includes(originalQuestion.resumeExcerpt)) return NextResponse.json({ success: false, message: "The supporting resume line must come from the selected resume." }, { status: 400 })

  const providerStartedAt = Date.now()
  try {
    const scenario = process.env.NODE_ENV !== "production" ? req.headers.get("x-test-mock-interview-feedback") : null
    const forceMock = scenario === "vague" || scenario === "detailed" || scenario === "next-question" || scenario === "search-follow-up" || scenario === "search-empty" || scenario === "search-capture" || scenario === "failure" ? scenario : undefined
    const input = {
      question: originalQuestion.question,
      jobRequirement: originalQuestion.jobRequirement,
      answer: parsed.data.answer,
      supportingResumeLine: originalQuestion.resumeExcerpt
    }
    const decision = await evaluateInterviewAnswer({ ...input, followUpAllowed: false, forceMock })
    let feedback = decision
    let search: { performed: boolean; lookupCount: number; candidateCount: number; vectorAvailable?: boolean; fallbackUsed?: boolean } = { performed: false, lookupCount: 0, candidateCount: 0 }
    if (decision.nextAction === "search_resume") {
      const index = await ensureResumeEvidenceIndex(session.resume.id, session.resume.extractedText)
      const vectorResult = index.available ? await retrieveResumeEvidenceCandidates(session.resume.id, decision.searchQuery) : { available: false, candidates: [] }
      const vectorLines = vectorResult.available ? vectorResult.candidates.filter((candidate) => searchEvidenceMatches(decision.searchQuery, candidate.text)).map((candidate) => candidate.text) : []
      const fallbackLines = splitResumeTextIntoChunks(session.resume.extractedText).map((chunk) => chunk.text).filter((line) => searchEvidenceMatches(decision.searchQuery, line))
      const approvedSupportingLines = Array.from(new Set(vectorLines.length > 0 ? vectorLines : fallbackLines)).slice(0, 3)
      search = { performed: true, lookupCount: 1, candidateCount: approvedSupportingLines.length, vectorAvailable: vectorResult.available, fallbackUsed: vectorLines.length === 0 }
      feedback = await finalizeInterviewAnswerFeedback({ ...input, approvedSupportingLines, followUpAllowed: false, forceMock: forceMock === "search-follow-up" || forceMock === "search-empty" || forceMock === "search-capture" ? forceMock : undefined })
    }
    const routedFeedback = interviewFeedbackSchema.parse({ ...feedback, nextAction: "next_question", followUpQuestion: undefined })
    let attempt
    try {
      attempt = await prisma.mockInterviewPracticeAttempt.create({
        data: { sessionId: session.id, originalTurnId: originalTurn.id, submissionId: parsed.data.submissionId, answer: parsed.data.answer, feedback: routedFeedback as Prisma.InputJsonValue, search: search as Prisma.InputJsonValue }
      })
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error
      const saved = await prisma.mockInterviewPracticeAttempt.findFirst({ where: { sessionId: session.id, submissionId: parsed.data.submissionId } })
      if (!saved) throw error
      return NextResponse.json({ success: true, practiceAttempt: attemptPayload(saved) })
    }
    return NextResponse.json({ success: true, practiceAttempt: attemptPayload(attempt) })
  } catch (error) {
    if (error instanceof LocalOllamaProviderError) {
      console.warn("[Interview practice] local_ollama_failure", { category: error.category, affectedFields: error.affectedFields, elapsedMs: Date.now() - providerStartedAt, providerStatus: error.providerStatus, operation: error.operation })
    }
    if (error instanceof MissingApiKeyError) return NextResponse.json({ success: false, code: "MISSING_API_KEY", message: error.message }, { status: 503 })
    if (error instanceof GeminiAnalysisError) return NextResponse.json({ success: false, message: error.message }, { status: error.statusCode })
    return NextResponse.json({ success: false, message: "Could not evaluate this revised answer." }, { status: 500 })
  }
}
