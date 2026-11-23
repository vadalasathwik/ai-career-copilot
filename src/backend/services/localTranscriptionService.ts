import { spawn } from "node:child_process"
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

const MAX_TRANSCRIPT_LENGTH = 12_000

export class LocalTranscriptionError extends Error {
  constructor(readonly code: "unavailable" | "timeout" | "failed" | "empty") {
    super(code === "timeout"
      ? "Local transcription took too long. Your draft is still here—please retry."
      : code === "unavailable"
        ? "Local transcription is not configured. Install FFmpeg and whisper.cpp, then try again."
        : code === "empty"
          ? "Local transcription did not detect speech. Your draft is still here—please retry or keep typing."
          : "Local transcription could not process this recording. Your draft is still here—please retry or keep typing.")
    this.name = "LocalTranscriptionError"
  }
}

function configuredTimeout() {
  const value = Number(process.env.LOCAL_TRANSCRIPTION_TIMEOUT_MS ?? "120000")
  return Number.isFinite(value) ? Math.min(Math.max(value, 10_000), 180_000) : 120_000
}

function inputExtension(mimeType: string) {
  if (mimeType.includes("mp4")) return ".m4a"
  if (mimeType.includes("ogg")) return ".ogg"
  if (mimeType.includes("wav")) return ".wav"
  return ".webm"
}

async function runBinary(command: string, args: string[], timeoutMs: number) {
  await new Promise<void>((resolve, reject) => {
    let timedOut = false
    const child = spawn(command, args, { shell: false, stdio: "ignore" })
    const timer = setTimeout(() => {
      timedOut = true
      child.kill("SIGTERM")
      setTimeout(() => child.kill("SIGKILL"), 1_000).unref()
    }, timeoutMs)
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer)
      reject(new LocalTranscriptionError(error.code === "ENOENT" ? "unavailable" : "failed"))
    })
    child.once("close", (code) => {
      clearTimeout(timer)
      if (timedOut) reject(new LocalTranscriptionError("timeout"))
      else if (code === 0) resolve()
      else reject(new LocalTranscriptionError("failed"))
    })
  })
}

/**
 * Converts one in-memory recording and invokes local whisper.cpp. Audio and
 * transcript data are never logged or persisted; the entire work directory is
 * removed in finally regardless of process outcome.
 */
export async function transcribeLocally(audio: Buffer, mimeType: string) {
  const directory = await mkdtemp(path.join(tmpdir(), "ai-career-copilot-transcribe-"))
  try {
    const input = path.join(directory, `recording${inputExtension(mimeType)}`)
    const wav = path.join(directory, "recording.wav")
    const outputPrefix = path.join(directory, "transcript")
    const ffmpeg = process.env.LOCAL_TRANSCRIPTION_FFMPEG_PATH?.trim() || "ffmpeg"
    const whisper = process.env.LOCAL_TRANSCRIPTION_WHISPER_PATH?.trim() || "whisper-cli"
    const model = process.env.LOCAL_TRANSCRIPTION_MODEL_PATH?.trim() || path.join(process.cwd(), "models", "ggml-base.en.bin")
    const timeoutMs = configuredTimeout()

    try { await access(model) } catch { throw new LocalTranscriptionError("unavailable") }
    await writeFile(input, audio)
    await runBinary(ffmpeg, ["-y", "-i", input, "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", wav], timeoutMs)
    await runBinary(whisper, ["-m", model, "-f", wav, "-otxt", "-of", outputPrefix, "-nt"], timeoutMs)
    const transcript = (await readFile(`${outputPrefix}.txt`, "utf8")).trim()
    if (!transcript) throw new LocalTranscriptionError("empty")
    return transcript.slice(0, MAX_TRANSCRIPT_LENGTH)
  } catch (error) {
    if (error instanceof LocalTranscriptionError) throw error
    throw new LocalTranscriptionError("failed")
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
  }
}

export const maxTranscriptLength = MAX_TRANSCRIPT_LENGTH
