"use client"

import { useEffect, useRef, useState } from "react"

interface Question { question: string; jobRequirement: string; resumeExcerpt: string | null; evidenceStatus: "evidence" | "gap"; questionGeneration: "gemini" | "template"; gapExplanation?: string }
interface Context { resumeId: number; jobDescription: string; role?: string; company?: string }
interface Resume { id: number; fileName: string }
interface Feedback { whatWasClear: string; whatCouldBeImproved: string; nextAction: "ask_follow_up" | "next_question"; followUpQuestion?: string }
interface AnswerRecord { id: number; prompt: string; answer: string; feedback: Feedback; turnType: "original" | "follow_up" }
interface PracticeAttempt { id: number; originalTurnId: number; answer: string; feedback: Feedback }
interface SavedSession { id: string; resumeId: number; jobDescription?: string; role?: string; company?: string; questions: Question[]; currentQuestionIndex: number; currentPrompt: string; turnType: "original" | "follow_up"; complete: boolean; answers: AnswerRecord[]; practiceAttempts?: PracticeAttempt[] }

function normalizeQuestionText(value: string): string {
  return value.trim().replace(/^(?:(?:\d+\.(?!\d)|\d+\)|[•*-])\s*)+/u, "").trim()
}

function VoiceInput({ disabled, onTranscript }: { disabled?: boolean; onTranscript: (transcript: string) => void }) {
  const [recording, setRecording] = useState(false)
  const [requestingMicrophone, setRequestingMicrophone] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [recordedAudio, setRecordedAudio] = useState<Blob | null>(null)
  const [error, setError] = useState<string | null>(null)
  const recorder = useRef<MediaRecorder | null>(null)
  const stream = useRef<MediaStream | null>(null)
  const chunks = useRef<Blob[]>([])
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const uploadController = useRef<AbortController | null>(null)
  const shouldTranscribe = useRef(false)

  function releaseMicrophone() {
    stream.current?.getTracks().forEach((track) => track.stop())
    stream.current = null
  }
  function clearTimer() {
    if (timer.current) clearTimeout(timer.current)
    timer.current = null
  }
  function cancel() {
    clearTimer(); uploadController.current?.abort(); uploadController.current = null
    shouldTranscribe.current = false
    if (recorder.current?.state === "recording") recorder.current.stop()
    recorder.current = null; chunks.current = []; releaseMicrophone()
    setRecording(false); setTranscribing(false); setRecordedAudio(null); setError(null)
  }
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current)
    shouldTranscribe.current = false
    uploadController.current?.abort()
    if (recorder.current?.state === "recording") recorder.current.stop()
    stream.current?.getTracks().forEach((track) => track.stop())
  }, [])

  async function transcribe(blob: Blob) {
    const controller = new AbortController(); uploadController.current = controller
    setTranscribing(true); setError(null)
    try {
      const extension = blob.type.includes("mp4") ? "m4a" : blob.type.includes("ogg") ? "ogg" : blob.type.includes("wav") ? "wav" : "webm"
      const formData = new FormData(); formData.append("audio", blob, `interview-answer.${extension}`)
      const response = await fetch("/api/interview-prep/transcribe", { method: "POST", body: formData, signal: controller.signal })
      const data = await response.json()
      if (!response.ok || !data.success || typeof data.transcript !== "string") throw new Error(data.message || "Could not transcribe this recording.")
      onTranscript(data.transcript); setRecordedAudio(null)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      setError(err instanceof Error ? err.message : "Could not transcribe this recording.")
    } finally {
      if (uploadController.current === controller) uploadController.current = null
      setTranscribing(false)
    }
  }
  function stopAndTranscribe() {
    clearTimer()
    const active = recorder.current
    if (!active || active.state !== "recording") return
    shouldTranscribe.current = true
    active.stop(); setRecording(false)
  }
  async function start() {
    setError(null); setRequestingMicrophone(true)
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setError("Voice input is not supported in this browser. You can keep typing your answer."); setRequestingMicrophone(false)
      return
    }
    try {
      const microphone = await navigator.mediaDevices.getUserMedia({ audio: true })
      stream.current = microphone; chunks.current = []; shouldTranscribe.current = true
      const formats = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]
      const mimeType = formats.find((format) => MediaRecorder.isTypeSupported(format))
      const nextRecorder = mimeType ? new MediaRecorder(microphone, { mimeType }) : new MediaRecorder(microphone)
      recorder.current = nextRecorder
      nextRecorder.ondataavailable = (event) => { if (event.data.size > 0) chunks.current.push(event.data) }
      nextRecorder.onstop = () => {
        const blob = new Blob(chunks.current, { type: nextRecorder.mimeType || mimeType || "audio/webm" })
        recorder.current = null; releaseMicrophone()
        if (!shouldTranscribe.current) return
        if (blob.size > 0) { setRecordedAudio(blob); void transcribe(blob) }
        else setError("No audio was captured. You can try recording again or keep typing.")
      }
      nextRecorder.start(); setRecording(true)
      timer.current = setTimeout(() => stopAndTranscribe(), 90_000)
    } catch (err) {
      releaseMicrophone()
      const name = err instanceof DOMException ? err.name : ""
      setError(name === "NotAllowedError" || name === "SecurityError" ? "Microphone permission was denied. Allow it in your browser settings, then try again." : "We could not start the microphone. You can keep typing your answer.")
    } finally {
      setRequestingMicrophone(false)
    }
  }

  return <div className="mt-3 flex flex-wrap items-center gap-2 text-sm"><button type="button" onClick={() => void start()} disabled={disabled || requestingMicrophone || recording || transcribing} className="rounded-lg border border-stone-300 bg-white px-3 py-2 font-semibold text-slate-700 hover:bg-stone-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:opacity-50">{requestingMicrophone ? "Requesting microphone…" : "Start recording"}</button>{recording && <><button type="button" onClick={stopAndTranscribe} className="rounded-lg bg-indigo-600 px-3 py-2 font-semibold text-white hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2">Stop and transcribe</button><button type="button" onClick={cancel} className="rounded-lg border border-stone-300 px-3 py-2 font-semibold text-slate-700 hover:bg-stone-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2">Cancel</button><span className="text-slate-600">Recording… stops automatically after 90 seconds.</span></>}{transcribing && <span className="text-slate-600">Transcribing locally…</span>}{!recording && !transcribing && recordedAudio && <><button type="button" onClick={() => void transcribe(recordedAudio)} className="rounded-lg border border-stone-300 px-3 py-2 font-semibold text-slate-700 hover:bg-stone-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2">Retry transcription</button><button type="button" onClick={cancel} className="rounded-lg border border-stone-300 px-3 py-2 font-semibold text-slate-700 hover:bg-stone-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2">Cancel</button></>}{error && <p role="alert" className="w-full text-rose-700">{error}</p>}</div>
}

function InterviewSummary({ answers, onPractice }: { answers: AnswerRecord[]; onPractice: (record: AnswerRecord) => void }) {
  const originalAnswer = answers.find((record) => record.turnType === "original")
  if (!originalAnswer) return null
  return <section aria-label="Interview summary" className="mt-5 grid gap-4 lg:grid-cols-3">
    <article className="rounded-xl border border-stone-200 bg-stone-50 p-4">
      <h3 className="text-sm font-bold text-slate-950">What went well</h3>
      <ul className="mt-3 space-y-3 text-sm leading-6 text-slate-800">{answers.map((record, index) => <li key={`clear-${index}`}>{record.feedback.whatWasClear}</li>)}</ul>
    </article>
    <article className="rounded-xl border border-stone-200 bg-stone-50 p-4">
      <h3 className="text-sm font-bold text-slate-950">What to practice next</h3>
      <ul className="mt-3 space-y-3 text-sm leading-6 text-slate-800">{answers.map((record, index) => <li key={`improve-${index}`}>{record.feedback.whatCouldBeImproved}</li>)}</ul>
    </article>
    <article className="rounded-xl border border-indigo-200 bg-indigo-50 p-4">
      <h3 className="text-sm font-bold text-slate-950">One question to try again</h3>
      <p className="mt-3 text-sm font-semibold leading-6 text-slate-900">{originalAnswer.prompt}</p>
      <p className="mt-3 text-sm leading-6 text-slate-800"><span className="font-semibold">Concrete improvement:</span> {originalAnswer.feedback.whatCouldBeImproved}</p>
      <button type="button" onClick={() => onPractice(originalAnswer)} className="mt-4 rounded-lg bg-indigo-600 px-3 py-2 text-sm font-semibold text-white hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2">Practice this question again</button>
    </article>
  </section>
}

export default function InterviewPrepSection({ context, activeResume, onEditJobDescription }: { context: Context | null; activeResume: Resume | null; onEditJobDescription: () => void }) {
  const activeResumeId = activeResume?.id
  const [questions, setQuestions] = useState<Question[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [fallback, setFallback] = useState(false)
  const [mockStarted, setMockStarted] = useState(false)
  const [questionIndex, setQuestionIndex] = useState(0)
  const [activePrompt, setActivePrompt] = useState<string | null>(null)
  const [turnType, setTurnType] = useState<"original" | "follow_up">("original")
  const [answers, setAnswers] = useState<AnswerRecord[]>([])
  const [answer, setAnswer] = useState("")
  const [feedbackError, setFeedbackError] = useState<string | null>(null)
  const [feedbackLoading, setFeedbackLoading] = useState(false)
  const [complete, setComplete] = useState(false)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [sessionLoading, setSessionLoading] = useState(false)
  const [submissionId, setSubmissionId] = useState<string | null>(null)
  const [restoredContext, setRestoredContext] = useState<Context | null>(null)
  const [practiceAttempts, setPracticeAttempts] = useState<PracticeAttempt[]>([])
  const [practiceTarget, setPracticeTarget] = useState<AnswerRecord | null>(null)
  const [practiceAnswer, setPracticeAnswer] = useState("")
  const [practiceSubmissionId, setPracticeSubmissionId] = useState<string | null>(null)
  const [practiceLoading, setPracticeLoading] = useState(false)
  const [practiceError, setPracticeError] = useState<string | null>(null)
  const controller = useRef<AbortController | null>(null)
  const feedbackController = useRef<AbortController | null>(null)
  const requestId = useRef(0)
  const feedbackRequestId = useRef(0)

  useEffect(() => () => { controller.current?.abort(); feedbackController.current?.abort() }, [])

  function applySession(session: SavedSession) {
    const normalizedQuestions = session.questions.map((question) => ({ ...question, question: normalizeQuestionText(question.question) }))
    setSessionId(session.id); setQuestions(normalizedQuestions); setQuestionIndex(session.currentQuestionIndex); setActivePrompt(session.currentPrompt ? normalizeQuestionText(session.currentPrompt) : null)
    setTurnType(session.turnType); setAnswers(session.answers); setPracticeAttempts(session.practiceAttempts ?? []); setComplete(session.complete); setMockStarted(true); setAnswer(""); setFeedbackError(null); setSubmissionId(null)
  }

  useEffect(() => {
    if (!activeResumeId || context) return
    let active = true
    fetch(`/api/interview-prep/sessions?resumeId=${activeResumeId}`).then(async (response) => {
      const data = await response.json()
      if (!active || !response.ok || !data.success || !data.session) return
      const session = data.session as SavedSession
      setRestoredContext({ resumeId: session.resumeId, jobDescription: session.jobDescription || "", role: session.role, company: session.company })
      applySession(session)
    }).catch(() => undefined)
    return () => { active = false }
  }, [activeResumeId, context])

  function resetMockInterview(nextQuestions: Question[] | null = questions) {
    setMockStarted(false); setQuestionIndex(0); setActivePrompt(nextQuestions?.[0]?.question ?? null); setTurnType("original")
    setAnswers([]); setPracticeAttempts([]); setPracticeTarget(null); setPracticeAnswer(""); setPracticeSubmissionId(null); setPracticeError(null); setAnswer(""); setFeedbackError(null); setComplete(false); setSessionId(null); setSubmissionId(null)
  }

  async function generate() {
    if (!effectiveContext) return
    const id = ++requestId.current; controller.current?.abort(); const next = new AbortController(); controller.current = next
    setLoading(true); setError(null); resetMockInterview(null)
    try {
      const mockGemini = process.env.NODE_ENV !== "production" && new URLSearchParams(window.location.search).get("mockGemini") === "true"
      const response = await fetch("/api/interview-prep", { method: "POST", headers: { "Content-Type": "application/json", ...(mockGemini ? { "x-test-mock-interview": "true" } : {}) }, signal: next.signal, body: JSON.stringify({ resumeId: effectiveContext.resumeId, jobDescription: effectiveContext.jobDescription }) })
      const data = await response.json()
      if (id !== requestId.current) return
      if (!response.ok || !data.success) throw new Error(data.message || "Could not generate practice questions.")
      const nextQuestions = Array.isArray(data.questions) ? data.questions : []
      setQuestions(nextQuestions); setFallback(Boolean(data.retrieval?.questionGenerationFallbackUsed)); resetMockInterview(nextQuestions)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      if (id === requestId.current) setError(err instanceof Error ? err.message : "Could not generate practice questions.")
    } finally { if (id === requestId.current) setLoading(false) }
  }

  const effectiveContext = context ?? restoredContext
  const currentQuestion = questions?.[questionIndex]
  const role = effectiveContext?.role?.trim() || "this role"
  const company = effectiveContext?.company?.trim()
  const roleAlreadyNamesCompany = Boolean(company && role.toLowerCase().includes(company.toLowerCase()))
  const roleHeading = `${role}${company && !roleAlreadyNamesCompany ? ` at ${company}` : ""}`
  async function startMockInterview() {
    if (!effectiveContext || !questions?.length || sessionLoading) return
    setSessionLoading(true); setError(null)
    try {
      const response = await fetch("/api/interview-prep/sessions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ resumeId: effectiveContext.resumeId, jobDescription: effectiveContext.jobDescription, role: effectiveContext.role, company: effectiveContext.company, questions }) })
      const data = await response.json()
      if (!response.ok || !data.success) throw new Error(data.message || "Could not start the mock interview.")
      applySession(data.session as SavedSession)
    } catch (err) { setError(err instanceof Error ? err.message : "Could not start the mock interview.") } finally { setSessionLoading(false) }
  }

  async function requestFeedback() {
    if (!sessionId || !currentQuestion || !activePrompt || !answer.trim() || feedbackLoading) return
    const submittedAnswer = answer
    const submittedSubmissionId = submissionId ?? crypto.randomUUID()
    setSubmissionId(submittedSubmissionId)
    const id = ++feedbackRequestId.current; feedbackController.current?.abort(); const next = new AbortController(); feedbackController.current = next
    setFeedbackLoading(true); setFeedbackError(null)
    try {
      const mockGemini = process.env.NODE_ENV !== "production" && new URLSearchParams(window.location.search).get("mockGemini") === "true"
      const mockFeedback = new URLSearchParams(window.location.search).get("mockFeedback") || "vague"
      const response = await fetch("/api/interview-prep/feedback", { method: "POST", headers: { "Content-Type": "application/json", ...(mockGemini ? { "x-test-mock-interview-feedback": mockFeedback } : {}) }, signal: next.signal, body: JSON.stringify({ sessionId, submissionId: submittedSubmissionId, answer: submittedAnswer }) })
      const data = await response.json()
      if (id !== feedbackRequestId.current) return
      if (!response.ok || !data.success) throw new Error(data.message || "Could not evaluate your answer.")
      applySession(data.session as SavedSession)
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") return
      if (id === feedbackRequestId.current) setFeedbackError(err instanceof Error ? err.message : "Could not evaluate your answer.")
    } finally { if (id === feedbackRequestId.current) setFeedbackLoading(false) }
  }

  function openPractice(record: AnswerRecord) {
    setPracticeTarget(record); setPracticeAnswer(""); setPracticeSubmissionId(null); setPracticeError(null)
  }

  async function requestPracticeFeedback() {
    if (!sessionId || !practiceTarget || !practiceAnswer.trim() || practiceLoading) return
    const submittedAnswer = practiceAnswer
    const submittedSubmissionId = practiceSubmissionId ?? crypto.randomUUID()
    setPracticeSubmissionId(submittedSubmissionId); setPracticeLoading(true); setPracticeError(null)
    try {
      const mockGemini = process.env.NODE_ENV !== "production" && new URLSearchParams(window.location.search).get("mockGemini") === "true"
      const mockFeedback = new URLSearchParams(window.location.search).get("mockFeedback") || "vague"
      const response = await fetch("/api/interview-prep/practice", { method: "POST", headers: { "Content-Type": "application/json", ...(mockGemini ? { "x-test-mock-interview-feedback": mockFeedback } : {}) }, body: JSON.stringify({ sessionId, originalTurnId: practiceTarget.id, submissionId: submittedSubmissionId, answer: submittedAnswer }) })
      const data = await response.json()
      if (!response.ok || !data.success) throw new Error(data.message || "Could not evaluate your revised answer.")
      const saved = data.practiceAttempt as PracticeAttempt
      setPracticeAttempts((current) => current.some((attempt) => attempt.id === saved.id) ? current : [...current, saved])
      setPracticeAnswer(""); setPracticeSubmissionId(null)
    } catch (err) {
      setPracticeError(err instanceof Error ? err.message : "Could not evaluate your revised answer.")
    } finally { setPracticeLoading(false) }
  }

  if (!effectiveContext || effectiveContext.resumeId !== activeResume?.id) return <div className="rounded-2xl bg-white p-8 text-center shadow-sm ring-1 ring-stone-200"><h2 className="text-lg font-bold text-slate-900">Prepare for a matched role</h2><p className="mx-auto mt-2 max-w-md text-sm leading-6 text-slate-600">Run a Job Match first, then choose “Prepare for this interview.” We’ll carry your selected resume and the role’s requirements here.</p></div>

  return <div className="rounded-2xl bg-white p-5 shadow-sm ring-1 ring-stone-200 sm:p-7"><div className="border-b border-stone-200 pb-5"><p className="text-xs font-semibold uppercase tracking-wider text-indigo-600">Interview prep</p><h2 className="mt-1 text-xl font-bold text-slate-950">Practice for {roleHeading}{/[.!?]$/.test(roleHeading) ? "" : "."}</h2><p className="mt-1 text-sm text-slate-600">Evidence is shown only when it appears verbatim in {activeResume.fileName}.</p></div>
    {error && <div role="alert" className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-800"><span>{error}</span><span className="flex gap-3"><button type="button" onClick={generate} className="font-semibold underline">Retry</button><button type="button" onClick={onEditJobDescription} className="font-semibold underline">Edit job description</button></span></div>}
    {fallback && <p className="mt-5 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">Some questions use a simple practice template because a generated question was not usable.</p>}
    {loading && <p role="status" className="mt-5 text-sm text-slate-600">Generating questions…</p>}
    {!questions && !mockStarted && <div className="mt-5 flex flex-wrap gap-2"><button type="button" onClick={generate} disabled={loading} className="rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:opacity-50">Generate questions</button><button type="button" onClick={onEditJobDescription} className="rounded-lg border border-stone-300 px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-stone-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2">Edit job description</button></div>}
    {questions && !mockStarted && <>{questions.length === 0 ? <div className="mt-5 rounded-lg bg-amber-50 p-4 text-sm text-amber-950">We couldn’t find enough job requirements. Edit the job description and try again.<button type="button" onClick={onEditJobDescription} className="ml-2 font-semibold underline">Edit job description</button></div> : <><ol className="mt-5 list-none space-y-4 p-0">{questions.map((item, index) => <li key={`${item.jobRequirement}-${index}`} className="min-w-0 rounded-xl border border-stone-200 p-4"><p className="text-sm font-semibold leading-6 text-slate-900"><span className="mr-2 text-indigo-600">{index + 1}.</span>{item.question}</p>{item.evidenceStatus === "evidence" && item.resumeExcerpt ? <blockquote className="mt-3 break-words border-l-2 border-indigo-500 bg-indigo-50 px-3 py-2 text-sm leading-6 text-slate-800"><span className="font-semibold">From your resume</span><br />“{item.resumeExcerpt}”</blockquote> : <div className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm leading-6 text-amber-950"><span className="font-semibold">Practice topic</span></div>}</li>)}</ol><div className="mt-5 flex flex-wrap gap-2"><button type="button" onClick={() => void startMockInterview()} disabled={sessionLoading} className="rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:opacity-50">{sessionLoading ? "Starting…" : "Start mock interview"}</button><button type="button" onClick={generate} className="rounded-lg border border-stone-300 px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-stone-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2">Regenerate questions</button><button type="button" onClick={onEditJobDescription} className="rounded-lg border border-stone-300 px-4 py-2.5 text-sm font-semibold text-slate-700 hover:bg-stone-50 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2">Edit job description</button></div></>}</>}
    {mockStarted && <section className="mt-5"><div className="rounded-xl border border-stone-200 p-4">{complete ? <><p className="text-xs font-semibold uppercase tracking-wider text-indigo-600">Mock interview complete</p><h3 className="mt-2 text-lg font-bold text-slate-950">You completed all {questions?.length ?? 0} questions.</h3><p className="mt-1 text-sm text-slate-600">Review your answers and feedback below, or generate a new practice set.</p></> : currentQuestion && activePrompt ? <><p className="text-xs font-semibold uppercase tracking-wider text-indigo-600">{turnType === "follow_up" ? "Follow-up" : `Question ${questionIndex + 1} of ${questions?.length ?? 0}`}</p><p className="mt-2 text-sm font-semibold leading-6 text-slate-900">{activePrompt}</p>{turnType === "original" && currentQuestion.resumeExcerpt && <blockquote className="mt-3 border-l-2 border-indigo-500 bg-indigo-50 px-3 py-2 text-sm leading-6 text-slate-800"><span className="font-semibold">Resume context</span><br />“{currentQuestion.resumeExcerpt}”</blockquote>}<form className="mt-4" onSubmit={(event) => { event.preventDefault(); void requestFeedback() }}><label htmlFor="mock-interview-answer" className="text-sm font-semibold text-slate-900">Your answer</label><textarea id="mock-interview-answer" value={answer} onChange={(event) => { setAnswer(event.target.value); setFeedbackError(null) }} rows={7} maxLength={12000} placeholder="Describe your approach, specific actions, and the outcome." className="mt-2 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm leading-6 text-slate-900 outline-none placeholder:text-slate-400 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" disabled={feedbackLoading} /><button type="submit" disabled={!answer.trim() || feedbackLoading} className="mt-3 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50">{feedbackLoading ? "Reviewing…" : "Get feedback"}</button></form>{feedbackError && <div role="alert" className="mt-4 flex items-center justify-between gap-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-800"><span>{feedbackError}</span><button type="button" onClick={() => void requestFeedback()} disabled={feedbackLoading || !answer.trim()} className="font-semibold underline disabled:opacity-50">Retry</button></div>}</> : null}</div>{complete && <InterviewSummary answers={answers} onPractice={openPractice} />}{practiceTarget && <section className="mt-4 rounded-xl border border-indigo-200 bg-indigo-50/40 p-4"><h3 className="text-base font-bold text-slate-950">Practice this question again</h3><p className="mt-2 text-sm font-semibold leading-6 text-slate-900">{practiceTarget.prompt}</p><div className="mt-4 grid gap-4 lg:grid-cols-2"><article className="rounded-lg bg-white p-3 text-sm leading-6 text-slate-800"><h4 className="font-semibold text-slate-950">Original answer and feedback</h4><p className="mt-2 whitespace-pre-wrap">{practiceTarget.answer}</p><p className="mt-3 border-t border-stone-200 pt-3"><span className="font-semibold">What was clear:</span> {practiceTarget.feedback.whatWasClear}</p><p className="mt-2"><span className="font-semibold">What could be improved:</span> {practiceTarget.feedback.whatCouldBeImproved}</p></article><form className="rounded-lg bg-white p-3" onSubmit={(event) => { event.preventDefault(); void requestPracticeFeedback() }}><label htmlFor="mock-interview-practice-answer" className="text-sm font-semibold text-slate-900">Your revised answer</label><textarea id="mock-interview-practice-answer" value={practiceAnswer} onChange={(event) => { setPracticeAnswer(event.target.value); setPracticeError(null) }} rows={7} maxLength={12000} placeholder="Try the same question again with the improvement in mind." className="mt-2 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm leading-6 text-slate-900 outline-none placeholder:text-slate-400 focus:border-indigo-500 focus:ring-2 focus:ring-indigo-500/20" disabled={practiceLoading} /><button type="submit" disabled={!practiceAnswer.trim() || practiceLoading} className="mt-3 rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2 disabled:opacity-50">{practiceLoading ? "Reviewing…" : "Review revised answer"}</button>{practiceError && <div role="alert" className="mt-3 flex items-center justify-between gap-3 rounded-lg bg-rose-50 p-3 text-sm text-rose-800"><span>{practiceError}</span><button type="button" onClick={() => void requestPracticeFeedback()} disabled={practiceLoading || !practiceAnswer.trim()} className="font-semibold underline">Retry</button></div>}</form></div>{practiceAttempts.filter((attempt) => attempt.originalTurnId === practiceTarget.id).map((attempt) => <article key={attempt.id} className="mt-4 rounded-lg border border-indigo-200 bg-white p-4 text-sm leading-6 text-slate-800"><h4 className="font-semibold text-slate-950">Revised answer and feedback</h4><p className="mt-2 whitespace-pre-wrap"><span className="font-semibold">Your revised answer:</span> {attempt.answer}</p><p className="mt-3 border-t border-stone-200 pt-3"><span className="font-semibold">What was clear:</span> {attempt.feedback.whatWasClear}</p><p className="mt-2"><span className="font-semibold">What could be improved:</span> {attempt.feedback.whatCouldBeImproved}</p></article>)}</section>}{answers.length > 0 && <section className="mt-4 space-y-3"><h3 className="text-sm font-semibold text-slate-950">Your interview so far</h3>{answers.map((record, index) => <article key={`${record.prompt}-${index}`} className="rounded-lg bg-stone-50 p-4 text-sm leading-6 text-slate-800"><p className="font-semibold text-slate-950">{record.turnType === "follow_up" ? "Follow-up" : "Question"}: {record.prompt}</p><p className="mt-2 whitespace-pre-wrap"><span className="font-semibold">Your answer:</span> {record.answer}</p><div className="mt-3 space-y-2 border-t border-stone-200 pt-3"><p><span className="font-semibold">What was clear:</span> {record.feedback.whatWasClear}</p><p><span className="font-semibold">What could be improved:</span> {record.feedback.whatCouldBeImproved}</p>{record.feedback.nextAction === "ask_follow_up" && record.feedback.followUpQuestion && <p className="rounded-md border-l-2 border-indigo-500 bg-indigo-50 px-3 py-2"><span className="font-semibold">Follow-up question:</span> {record.feedback.followUpQuestion}</p>}</div></article>)}</section>}</section>}
    {mockStarted && !complete && currentQuestion && activePrompt && <div className="mt-4 rounded-lg border border-stone-200 bg-stone-50 p-3"><p className="text-sm font-semibold text-slate-900">Voice input for your answer</p><VoiceInput disabled={feedbackLoading} onTranscript={(transcript) => setAnswer((current) => current.trim() ? `${current.trim()} ${transcript}` : transcript)} /></div>}
    {practiceTarget && <div className="mt-4 rounded-lg border border-indigo-200 bg-indigo-50/40 p-3"><p className="text-sm font-semibold text-slate-900">Voice input for your revised answer</p><VoiceInput disabled={practiceLoading} onTranscript={(transcript) => setPracticeAnswer((current) => current.trim() ? `${current.trim()} ${transcript}` : transcript)} /></div>}
  </div>
}
