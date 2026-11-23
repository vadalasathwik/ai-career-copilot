import { NextResponse } from "next/server"
import { z } from "zod"
import { authenticateApiUser } from "@/backend/auth/session"
import { prisma } from "@/backend/db/prisma"
import { MockInterviewSessionStatus, MockInterviewTurnType, Prisma } from "@/generated/prisma/client"
import { evaluateInterviewAnswer, finalizeInterviewAnswerFeedback, GeminiAnalysisError, LocalOllamaProviderError, MissingApiKeyError } from "@/backend/services/aiService"
import { ensureResumeEvidenceIndex, retrieveResumeEvidenceCandidates, splitResumeTextIntoChunks } from "@/backend/services/resumeEvidenceService"
import { isSafeResumeEvidenceExcerpt, searchEvidenceMatches } from "@/backend/services/interviewPrepService"
import { interviewFeedbackSchema, parseStoredFeedback, parseStoredQuestions } from "@/backend/services/mockInterviewSessionService"

const feedbackRequestSchema = z.object({ sessionId: z.string().cuid(), submissionId: z.string().uuid(), answer: z.string().trim().min(1, "Please enter an answer before requesting feedback.").max(12000) })
const includeTurns = { turns: { orderBy: { createdAt: "asc" as const } } }

function sessionPayload(session: { id: string; resumeId: number; questions: unknown; currentQuestionIndex: number; currentPrompt: string; turnType: MockInterviewTurnType; status: MockInterviewSessionStatus; turns: Array<{ id: number; prompt: string; answer: string; turnType: MockInterviewTurnType; feedback: unknown }> }) {
  return { id: session.id, resumeId: session.resumeId, questions: parseStoredQuestions(session.questions), currentQuestionIndex: session.currentQuestionIndex, currentPrompt: session.currentPrompt, turnType: session.turnType === MockInterviewTurnType.FOLLOW_UP ? "follow_up" as const : "original" as const, complete: session.status === MockInterviewSessionStatus.COMPLETED, answers: session.turns.map((turn) => ({ id: turn.id, prompt: turn.prompt, answer: turn.answer, turnType: turn.turnType === MockInterviewTurnType.FOLLOW_UP ? "follow_up" as const : "original" as const, feedback: parseStoredFeedback(turn.feedback) })) }
}

function feedbackResponse(session: Parameters<typeof sessionPayload>[0], feedback: unknown, search: unknown) {
  return NextResponse.json({ success: true, feedback: parseStoredFeedback(feedback), search, sessionComplete: session.status === MockInterviewSessionStatus.COMPLETED, session: sessionPayload(session) })
}

export async function POST(req: Request) {
  const auth = await authenticateApiUser()
  if (auth.errorResponse) return auth.errorResponse
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ success: false, message: "Invalid JSON request body." }, { status: 400 }) }
  const parsed = feedbackRequestSchema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ success: false, message: parsed.error.issues[0]?.message || "Invalid feedback request." }, { status: 400 })
  const session = await prisma.mockInterviewSession.findFirst({ where: { id: parsed.data.sessionId, userId: auth.user.id }, include: { resume: true, ...includeTurns } })
  if (!session) return NextResponse.json({ success: false, message: "This interview session was not found." }, { status: 404 })
  const duplicate = session.turns.find((turn) => turn.submissionId === parsed.data.submissionId)
  if (duplicate) return feedbackResponse(session, duplicate.feedback, duplicate.search ?? { performed: false, lookupCount: 0, candidateCount: 0 })
  if (session.status === MockInterviewSessionStatus.COMPLETED) return NextResponse.json({ success: false, message: "This mock interview is complete." }, { status: 409 })
  let questions
  try { questions = parseStoredQuestions(session.questions) } catch { return NextResponse.json({ success: false, message: "This interview session has invalid saved questions." }, { status: 500 }) }
  const currentQuestion = questions[session.currentQuestionIndex]
  if (!currentQuestion) return NextResponse.json({ success: false, message: "This interview session has no current question." }, { status: 409 })
  const turnType = session.turnType === MockInterviewTurnType.FOLLOW_UP ? "follow_up" as const : "original" as const
  const supportingResumeLine = currentQuestion.resumeExcerpt && isSafeResumeEvidenceExcerpt(currentQuestion.resumeExcerpt) ? currentQuestion.resumeExcerpt : null
  if (currentQuestion.resumeExcerpt && (!supportingResumeLine || !session.resume.extractedText.includes(supportingResumeLine))) return NextResponse.json({ success: false, message: "The supporting resume line must be a safe, verbatim line from the selected resume." }, { status: 400 })
  const providerStartedAt = Date.now()
  try {
    const scenario = process.env.NODE_ENV !== "production" ? req.headers.get("x-test-mock-interview-feedback") : null
    const forceMock = scenario === "vague" || scenario === "detailed" || scenario === "next-question" || scenario === "search-follow-up" || scenario === "search-empty" || scenario === "search-capture" || scenario === "failure" ? scenario : undefined
    const input = { resumeId: session.resumeId, question: session.currentPrompt, jobRequirement: currentQuestion.jobRequirement, answer: parsed.data.answer, supportingResumeLine, turnType, questionIndex: session.currentQuestionIndex, questionCount: questions.length }
    const decision = await evaluateInterviewAnswer({ ...input, followUpAllowed: turnType === "original", forceMock })
    let feedback = decision
    let search: { performed: boolean; lookupCount: number; candidateCount: number; vectorAvailable?: boolean; fallbackUsed?: boolean; approvedSupportingLines?: string[]; query?: string } = { performed: false, lookupCount: 0, candidateCount: 0 }
    if (decision.nextAction === "search_resume") {
      const index = await ensureResumeEvidenceIndex(session.resume.id, session.resume.extractedText)
      const vectorResult = index.available ? await retrieveResumeEvidenceCandidates(session.resume.id, decision.searchQuery) : { available: false, candidates: [] }
      const vectorLines = vectorResult.available ? vectorResult.candidates.filter((candidate) => searchEvidenceMatches(decision.searchQuery, candidate.text)).map((candidate) => candidate.text) : []
      const fallbackLines = splitResumeTextIntoChunks(session.resume.extractedText).map((chunk) => chunk.text).filter((line) => searchEvidenceMatches(decision.searchQuery, line))
      const fallbackUsed = vectorLines.length === 0
      const approvedSupportingLines = Array.from(new Set(fallbackUsed ? fallbackLines : vectorLines)).slice(0, 3)
      search = { performed: true, lookupCount: 1, candidateCount: approvedSupportingLines.length, vectorAvailable: vectorResult.available, fallbackUsed }
      if (process.env.NODE_ENV !== "production" && process.env.INTERVIEW_TEST_CAPTURE_APPROVED_LINES === "true") search.approvedSupportingLines = approvedSupportingLines
      if (process.env.NODE_ENV !== "production" && process.env.INTERVIEW_TEST_CAPTURE_APPROVED_LINES === "true") search.query = decision.searchQuery
      feedback = await finalizeInterviewAnswerFeedback({ ...input, approvedSupportingLines, followUpAllowed: turnType === "original", forceMock: forceMock === "search-follow-up" || forceMock === "search-empty" || forceMock === "search-capture" ? forceMock : undefined })
    }
    const routedFeedback = interviewFeedbackSchema.parse(turnType === "follow_up" ? { ...feedback, nextAction: "next_question", followUpQuestion: undefined } : feedback)
    const willFollowUp = routedFeedback.nextAction === "ask_follow_up" && turnType === "original" && Boolean(routedFeedback.followUpQuestion)
    const nextIndex = willFollowUp ? session.currentQuestionIndex : session.currentQuestionIndex + 1
    const complete = !willFollowUp && nextIndex >= questions.length
    const update = await prisma.$transaction(async (tx) => {
      const unchanged = await tx.mockInterviewSession.updateMany({ where: { id: session.id, userId: auth.user.id, version: session.version, status: MockInterviewSessionStatus.ACTIVE }, data: { version: { increment: 1 }, currentQuestionIndex: nextIndex, currentPrompt: willFollowUp ? routedFeedback.followUpQuestion! : complete ? "" : questions[nextIndex].question, turnType: willFollowUp ? MockInterviewTurnType.FOLLOW_UP : MockInterviewTurnType.ORIGINAL, status: complete ? MockInterviewSessionStatus.COMPLETED : MockInterviewSessionStatus.ACTIVE } })
      if (unchanged.count !== 1) return null
      await tx.mockInterviewTurn.create({ data: { sessionId: session.id, submissionId: parsed.data.submissionId, prompt: session.currentPrompt, answer: parsed.data.answer, turnType: session.turnType, feedback: routedFeedback as Prisma.InputJsonValue, search: search as Prisma.InputJsonValue } })
      return tx.mockInterviewSession.findUniqueOrThrow({ where: { id: session.id }, include: includeTurns })
    })
    if (!update) {
      const latest = await prisma.mockInterviewSession.findFirst({ where: { id: session.id, userId: auth.user.id }, include: includeTurns })
      const saved = latest?.turns.find((turn) => turn.submissionId === parsed.data.submissionId)
      if (latest && saved) return feedbackResponse(latest, saved.feedback, saved.search ?? search)
      return NextResponse.json({ success: false, message: "This interview changed in another request. Your answer was not saved; please retry." }, { status: 409 })
    }
    return feedbackResponse(update, routedFeedback, search)
  } catch (error) {
    if (error instanceof LocalOllamaProviderError) {
      console.warn("[Interview feedback] local_ollama_failure", {
        category: error.category,
        affectedFields: error.affectedFields,
        elapsedMs: Date.now() - providerStartedAt,
        providerStatus: error.providerStatus,
        operation: error.operation
      })
    }
    if (error instanceof MissingApiKeyError) return NextResponse.json({ success: false, code: "MISSING_API_KEY", message: error.message }, { status: 503 })
    if (error instanceof GeminiAnalysisError) return NextResponse.json({ success: false, message: error.message }, { status: error.statusCode })
    return NextResponse.json({ success: false, message: "Could not evaluate this answer." }, { status: 500 })
  }
}
