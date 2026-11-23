import { z } from "zod"

export const interviewQuestionSchema = z.object({
  question: z.string().trim().min(8).max(600),
  jobRequirement: z.string().trim().min(8).max(4000),
  resumeExcerpt: z.string().trim().min(1).max(3000).nullable(),
  evidenceStatus: z.enum(["evidence", "gap"]),
  questionGeneration: z.enum(["gemini", "template"]),
  gapExplanation: z.string().max(1000).optional()
})

export const interviewQuestionsSchema = z.array(interviewQuestionSchema).min(1).max(5)

export const interviewFeedbackSchema = z.object({
  whatWasClear: z.string().trim().min(1).max(3000),
  whatCouldBeImproved: z.string().trim().min(1).max(3000),
  nextAction: z.enum(["ask_follow_up", "next_question"]),
  followUpQuestion: z.string().trim().min(8).max(600).optional()
}).superRefine((value, context) => {
  if (value.nextAction === "ask_follow_up" && !value.followUpQuestion) {
    context.addIssue({ code: "custom", message: "A follow-up action needs a follow-up question.", path: ["followUpQuestion"] })
  }
})

export type InterviewQuestion = z.infer<typeof interviewQuestionSchema>
export type InterviewFeedback = z.infer<typeof interviewFeedbackSchema>

export function parseStoredQuestions(value: unknown): InterviewQuestion[] {
  return interviewQuestionsSchema.parse(value)
}

export function parseStoredFeedback(value: unknown): InterviewFeedback {
  return interviewFeedbackSchema.parse(value)
}
