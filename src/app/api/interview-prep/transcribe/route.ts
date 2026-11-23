import { NextResponse } from "next/server"
import { z } from "zod"
import { authenticateApiUser } from "@/backend/auth/session"
import { LocalTranscriptionError, maxTranscriptLength, transcribeLocally } from "@/backend/services/localTranscriptionService"

export const runtime = "nodejs"
export const maxDuration = 130

const MAX_AUDIO_BYTES = 10 * 1024 * 1024
const acceptedAudioTypes = new Set(["audio/webm", "audio/ogg", "audio/wav", "audio/x-wav", "audio/mp4", "video/mp4"])
const transcriptSchema = z.string().trim().min(1).max(maxTranscriptLength)
let activeTranscriptions = 0

function concurrencyLimit() {
  const value = Number(process.env.LOCAL_TRANSCRIPTION_MAX_CONCURRENCY ?? "1")
  return Number.isInteger(value) && value > 0 ? Math.min(value, 4) : 1
}

export async function POST(request: Request) {
  const auth = await authenticateApiUser()
  if (auth.errorResponse) return auth.errorResponse
  const contentLength = Number(request.headers.get("content-length") || 0)
  if (Number.isFinite(contentLength) && contentLength > MAX_AUDIO_BYTES + 32_768) return NextResponse.json({ success: false, message: "The recording exceeds the 10 MB limit." }, { status: 413 })
  if (activeTranscriptions >= concurrencyLimit()) return NextResponse.json({ success: false, message: "Another local transcription is running. Please retry in a moment." }, { status: 429 })

  let file: File
  try {
    const formData = await request.formData()
    const value = formData.get("audio")
    if (!(value instanceof File)) return NextResponse.json({ success: false, message: "A recording is required." }, { status: 400 })
    file = value
  } catch {
    return NextResponse.json({ success: false, message: "The recording upload was invalid." }, { status: 400 })
  }
  if (file.size === 0) return NextResponse.json({ success: false, message: "The recording is empty." }, { status: 400 })
  if (file.size > MAX_AUDIO_BYTES) return NextResponse.json({ success: false, message: "The recording exceeds the 10 MB limit." }, { status: 413 })
  const mimeType = file.type.toLowerCase().split(";", 1)[0].trim()
  if (!acceptedAudioTypes.has(mimeType)) return NextResponse.json({ success: false, message: "Use a WebM, MP4, Ogg, or WAV recording." }, { status: 415 })

  activeTranscriptions += 1
  try {
    const transcript = transcriptSchema.parse(await transcribeLocally(Buffer.from(await file.arrayBuffer()), mimeType))
    return NextResponse.json({ success: true, transcript })
  } catch (error) {
    if (error instanceof LocalTranscriptionError) return NextResponse.json({ success: false, message: error.message }, { status: error.code === "unavailable" ? 503 : error.code === "timeout" ? 504 : 422 })
    return NextResponse.json({ success: false, message: "Local transcription could not process this recording. Your draft is still here—please retry or keep typing." }, { status: 500 })
  } finally {
    activeTranscriptions -= 1
  }
}
