import { NextResponse } from "next/server"
import { z } from "zod"
import { authenticateApiUser } from "@/backend/auth/session"
import { prisma } from "@/backend/db/prisma"
import { MockInterviewSessionStatus, MockInterviewTurnType, Prisma } from "@/generated/prisma/client"
import { hasValidatedJobRequirements, sanitizeJobDescription } from "@/backend/services/jobDescriptionService"
import { interviewQuestionsSchema, parseStoredFeedback, parseStoredQuestions } from "@/backend/services/mockInterviewSessionService"
import { isSafeResumeEvidenceExcerpt } from "@/backend/services/interviewPrepService"

const createSessionSchema = z.object({
  resumeId: z.coerce.number().int().positive(),
  jobDescription: z.string().trim().min(30).max(25000),
  role: z.string().trim().min(1).max(200).optional(),
  company: z.string().trim().min(1).max(200).optional(),
  questions: interviewQuestionsSchema
})

function sessionPayload(session: { id: string; resumeId: number; jobDescription: string; role: string | null; company: string | null; questions: unknown; currentQuestionIndex: number; currentPrompt: string; turnType: MockInterviewTurnType; status: MockInterviewSessionStatus; turns: Array<{ id: number; prompt: string; answer: string; turnType: MockInterviewTurnType; feedback: unknown }>; practiceAttempts: Array<{ id: number; originalTurnId: number; answer: string; feedback: unknown }> }) {
  const questions = parseStoredQuestions(session.questions)
  return {
    id: session.id,
    resumeId: session.resumeId,
    jobDescription: session.jobDescription,
    role: session.role ?? undefined,
    company: session.company ?? undefined,
    questions,
    currentQuestionIndex: session.currentQuestionIndex,
    currentPrompt: session.currentPrompt,
    turnType: session.turnType === MockInterviewTurnType.FOLLOW_UP ? "follow_up" as const : "original" as const,
    complete: session.status === MockInterviewSessionStatus.COMPLETED,
    answers: session.turns.map((turn) => ({
      id: turn.id,
      prompt: turn.prompt,
      answer: turn.answer,
      turnType: turn.turnType === MockInterviewTurnType.FOLLOW_UP ? "follow_up" as const : "original" as const,
      feedback: parseStoredFeedback(turn.feedback)
    })),
    practiceAttempts: session.practiceAttempts.map((attempt) => ({
      id: attempt.id,
      originalTurnId: attempt.originalTurnId,
      answer: attempt.answer,
      feedback: parseStoredFeedback(attempt.feedback)
    }))
  }
}

const includeTurns = {
  turns: { orderBy: { createdAt: "asc" as const } },
  practiceAttempts: { orderBy: { createdAt: "asc" as const } }
}

export async function GET(req: Request) {
  const auth = await authenticateApiUser()
  if (auth.errorResponse) return auth.errorResponse
  const resumeId = z.coerce.number().int().positive().safeParse(new URL(req.url).searchParams.get("resumeId"))
  if (!resumeId.success) return NextResponse.json({ success: false, message: "A resume is required." }, { status: 400 })
  // An in-progress interview always takes precedence. Once it is complete,
  // return the latest completed session so its saved review remains available
  // after a refresh without exposing another account's session.
  const activeSession = await prisma.mockInterviewSession.findFirst({
    where: { userId: auth.user.id, resumeId: resumeId.data, status: MockInterviewSessionStatus.ACTIVE },
    orderBy: { updatedAt: "desc" },
    include: includeTurns
  })
  const session = activeSession ?? await prisma.mockInterviewSession.findFirst({
    where: { userId: auth.user.id, resumeId: resumeId.data, status: MockInterviewSessionStatus.COMPLETED },
    orderBy: { updatedAt: "desc" },
    include: includeTurns
  })
  return NextResponse.json({ success: true, session: session ? sessionPayload(session) : null })
}

export async function POST(req: Request) {
  const auth = await authenticateApiUser()
  if (auth.errorResponse) return auth.errorResponse
  let body: unknown
  try { body = await req.json() } catch { return NextResponse.json({ success: false, message: "Invalid JSON request body." }, { status: 400 }) }
  const parsed = createSessionSchema.safeParse(body)
  if (!parsed.success) return NextResponse.json({ success: false, message: parsed.error.issues[0]?.message || "Invalid interview session." }, { status: 400 })
  const resume = await prisma.resume.findFirst({ where: { id: parsed.data.resumeId, userId: auth.user.id } })
  if (!resume) return NextResponse.json({ success: false, message: "The selected resume was not found." }, { status: 404 })
  const jobDescription = sanitizeJobDescription(parsed.data.jobDescription)
  if (!hasValidatedJobRequirements(jobDescription)) return NextResponse.json({ success: false, message: "We couldn’t find enough job requirements. Edit the job description and try again." }, { status: 400 })
  if (parsed.data.questions.some((question) => question.resumeExcerpt && (!resume.extractedText.includes(question.resumeExcerpt) || !isSafeResumeEvidenceExcerpt(question.resumeExcerpt)))) {
    return NextResponse.json({ success: false, message: "A supporting resume line must be a safe, verbatim line from the selected resume." }, { status: 400 })
  }
  try {
    // Creation is idempotent for this resume and posting. The browser can
    // safely retry a timed-out click without producing a second interview.
    const existing = await prisma.mockInterviewSession.findFirst({
      where: { userId: auth.user.id, resumeId: resume.id, jobDescription, status: MockInterviewSessionStatus.ACTIVE },
      orderBy: { updatedAt: "desc" },
      include: includeTurns
    })
    if (existing) return NextResponse.json({ success: true, resumed: true, session: sessionPayload(existing) })

    const session = await prisma.mockInterviewSession.create({
      data: {
        userId: auth.user.id, resumeId: resume.id, jobDescription, role: parsed.data.role, company: parsed.data.company,
        questions: parsed.data.questions as Prisma.InputJsonValue,
        currentPrompt: parsed.data.questions[0].question
      },
      include: includeTurns
    })
    return NextResponse.json({ success: true, resumed: false, session: sessionPayload(session) }, { status: 201 })
  } catch (error) {
    const code = typeof error === "object" && error && "code" in error ? String(error.code) : ""
    if (code === "P2021") return NextResponse.json({ success: false, message: "Mock interview sessions are not ready in this database. Apply migration 20261122120000_add_mock_interview_sessions, then try again." }, { status: 503 })
    throw error
  }
}
