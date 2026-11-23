const ASSET_OR_SCRIPT_PATTERN = /fingerprintjsonforcdnpath|\b(?:var|let|const)\s+[a-z_$][\w$]*\s*=|\b(?:webpack|sourcemappingurl|manifest)\b|\/(?:_next|static|assets?|build)\/[\w@./?=&-]+\.(?:js|css|map)\b/i
const APPLICANT_PLATFORM_PATTERN = /^(?:powered by|privacy policy|terms (?:of use|and conditions)|equal opportunity employer|click here to apply|share this job|job alerts?|cookie preferences?)\b/i
const REQUIREMENT_SIGNAL = /\b(required|requirements?|must|need(?:ed)?|should|experience|proficien(?:t|cy)|knowledge|skills?|qualifications?)\b/i
const RESPONSIBILITY_SIGNAL = /\b(build|design|develop|implement|lead|own|deliver|architect|maintain|operate|improve|collaborate)\b/i

function normalizeLine(value: string): string {
  return value
    .replace(/^[\s•*\-–—\d.)]+/, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[;:,]+$/, "")
}

function isAssetManifestLine(value: string): boolean {
  if (ASSET_OR_SCRIPT_PATTERN.test(value)) return true
  const assetPaths = value.match(/(?:\/|(?:^|\s)[\w@.-]+\/)[\w@./-]*\.(?:js|css|map)(?:[?#][^\s,]*)?/gi) ?? []
  return assetPaths.length >= 2
}

/** Removes executable/page-chrome noise while retaining prose and technical terms such as Next.js and Node.js. */
export function sanitizeJobDescription(value: string): string {
  const withoutScriptBlocks = value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "\n")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "\n")
  const lines = withoutScriptBlocks
    .split(/\r?\n/)
    .map(normalizeLine)
    .filter((line) => line.length >= 3)
    .filter((line) => !isAssetManifestLine(line))
    .filter((line) => !APPLICANT_PLATFORM_PATTERN.test(line))
  return lines.join("\n").slice(0, 25000)
}

/** Returns concise, human-readable requirements that are safe to turn into interview topics. */
export function extractValidatedJobRequirements(value: string): string[] {
  const lines = sanitizeJobDescription(value)
    .split(/\r?\n|(?<=[.!?])\s+/)
    .map(normalizeLine)
    .filter((line) => line.length >= 12 && line.length <= 360)
    .filter((line) => !isAssetManifestLine(line) && !APPLICANT_PLATFORM_PATTERN.test(line))
    .filter((line) => REQUIREMENT_SIGNAL.test(line) || RESPONSIBILITY_SIGNAL.test(line))
  const seen = new Set<string>()
  return lines.filter((line) => {
    const key = line.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, 5)
}

export function hasValidatedJobRequirements(value: string): boolean {
  return extractValidatedJobRequirements(value).length > 0
}

export function isUsableInterviewText(value: string): boolean {
  return value.length >= 8 && value.length <= 280 && !isAssetManifestLine(value) && !APPLICANT_PLATFORM_PATTERN.test(value)
}
