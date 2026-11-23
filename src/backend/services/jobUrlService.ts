import dns from "dns"
import { promisify } from "util"
import { hasValidatedJobRequirements, sanitizeJobDescription } from "@/backend/services/jobDescriptionService"
import { extractJobPostingWithGemini, MissingApiKeyError, GeminiAnalysisError } from "@/backend/services/aiService"

const lookupAsync = promisify(dns.lookup)

type TestJobPageFixture = { status?: number; html?: string }

type StructuredJobPosting = { title?: string; company?: string; description?: string }

function textFromMarkup(value: string): string {
  return value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<\/(?:p|div|li|h[1-6]|section|article|br)>/gi, "\n")
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"')
    .replace(/[^\S\r\n]+/g, " ").replace(/\n{3,}/g, "\n\n").trim()
}

/** Reads public JobPosting JSON-LD before page scripts are removed. */
function extractStructuredJobPosting(html: string): StructuredJobPosting | null {
  const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) ?? []
  const visit = (value: unknown): StructuredJobPosting | null => {
    if (Array.isArray(value)) return value.map(visit).find(Boolean) ?? null
    if (!value || typeof value !== "object") return null
    const item = value as Record<string, unknown>
    if (item["@graph"]) {
      const graphMatch = visit(item["@graph"])
      if (graphMatch) return graphMatch
    }
    const types = Array.isArray(item["@type"]) ? item["@type"] : [item["@type"]]
    const isJobPosting = types.some((type) => String(type).toLowerCase() === "jobposting")
    const rawDescription = typeof item.description === "string" ? item.description : typeof item.jobDescription === "string" ? item.jobDescription : undefined
    const title = typeof item.title === "string" ? item.title : typeof item.jobTitle === "string" ? item.jobTitle : undefined
    const hasJobLikeFields = Boolean(title && rawDescription && textFromMarkup(rawDescription).length >= 80 && (item.hiringOrganization || item.company || item.organization))
    if (!isJobPosting && !hasJobLikeFields) {
      for (const child of Object.values(item)) {
        const nested = visit(child)
        if (nested) return nested
      }
      return null
    }
    const organization = item.hiringOrganization
    const rawCompany = organization && typeof organization === "object" && "name" in organization ? (organization as Record<string, unknown>).name : item.company ?? item.organization
    const company = typeof rawCompany === "string" ? rawCompany : rawCompany && typeof rawCompany === "object" && "name" in rawCompany ? String((rawCompany as Record<string, unknown>).name ?? "") : undefined
    const description = rawDescription ? textFromMarkup(rawDescription) : undefined
    return { title: title?.trim(), company: company?.trim() || undefined, description: description || undefined }
  }
  for (const script of scripts) {
    if (!/application\/(?:ld\+)?json|__NEXT_DATA__/i.test(script)) continue
    const raw = script.replace(/^<script\b[^>]*>/i, "").replace(/<\/script>$/i, "").trim()
    try {
      const match = visit(JSON.parse(raw))
      if (match?.description) return match
    } catch { /* Invalid publisher JSON-LD is ignored. */ }
  }
  return null
}

async function fetchPublicJobPage(url: string, init: RequestInit): Promise<Response> {
  // Used only by the isolated route test. Production retains the normal public
  // fetch path and all URL validation happens before this helper is called.
  const fixture = process.env.NODE_ENV !== "production"
    ? process.env.INTERVIEW_TEST_JOB_URL_PAGE_FIXTURE
    : undefined
  if (fixture) {
    try {
      const parsed = JSON.parse(fixture) as TestJobPageFixture
      return new Response(parsed.html ?? "", {
        status: parsed.status ?? 200,
        headers: { "Content-Type": "text/html; charset=utf-8" }
      })
    } catch {
      throw new Error("Invalid isolated job URL page fixture.")
    }
  }
  return fetch(url, init)
}

export interface JobUrlFetchResult {
  success: boolean
  url: string
  title?: string
  company?: string
  description?: string
  canPasteManually: boolean
  message?: string
}

/** Remove a known aggregator suffix without treating every "at" as a delimiter. */
export function normalizeJobIdentity(title?: string, company?: string): { title?: string; company?: string } {
  const clean = (value?: string) => value?.replace(/\s+/g, " ").trim() || undefined
  const rawTitle = clean(title)
  const rawCompany = clean(company)
  if (!rawTitle) return { title: rawTitle, company: rawCompany }

  // Some public job aggregators append their own branding after the actual
  // company. Match that named tail only: titles/companies containing "at"
  // otherwise remain untouched and editable in Job Match.
  const noise = /\s+at\s+Lab Automation Jobs(?:\s+at\s+[^|–—]+)?$/i
  const withoutNoise = rawTitle.replace(noise, "").trim()
  const match = withoutNoise.match(/^(.+?)\s+at\s+(.+)$/i)
  if (!match) return { title: withoutNoise, company: rawCompany }
  const parsedTitle = clean(match[1])
  const parsedCompany = clean(match[2])
  return { title: parsedTitle, company: parsedCompany || rawCompany }
}

/**
 * Checks if an IP address string belongs to a private, loopback, or internal range.
 */
function isPrivateIp(ip: string): boolean {
  // IPv4 loopback
  if (ip.startsWith("127.")) return true
  // IPv4 zero network
  if (ip.startsWith("0.")) return true
  // IPv4 private ranges (RFC 1918)
  if (ip.startsWith("10.")) return true
  if (ip.startsWith("192.168.")) return true
  // 172.16.0.0 - 172.31.255.255
  const parts = ip.split(".").map(Number)
  if (parts.length === 4 && parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) {
    return true
  }
  // Link-local / Cloud metadata (169.254.0.0/16)
  if (ip.startsWith("169.254.")) return true

  // IPv6 loopback / internal
  if (ip === "::1" || ip === "::") return true
  // IPv6 ULA (fc00::/7)
  if (ip.toLowerCase().startsWith("fc") || ip.toLowerCase().startsWith("fd")) return true
  // IPv6 link-local (fe80::/10)
  if (ip.toLowerCase().startsWith("fe80:")) return true

  return false
}

/**
 * Validates a URL against SSRF attacks (blocking localhost, private IPs, internal schemes).
 */
export async function validateJobUrl(urlString: string): Promise<{ valid: boolean; error?: string; parsedUrl?: URL }> {
  let parsed: URL
  try {
    parsed = new URL(urlString.trim())
  } catch {
    return { valid: false, error: "Invalid URL syntax. Please enter a valid HTTP or HTTPS job link." }
  }

  // Only allow HTTP and HTTPS
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { valid: false, error: "Only HTTP and HTTPS URLs are allowed." }
  }

  const hostname = parsed.hostname.toLowerCase()

  // Block localhost and common local names
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname === "0.0.0.0"
  ) {
    return { valid: false, error: "Access to local or internal addresses is blocked for security." }
  }

  // Check if hostname is directly an IP
  if (isPrivateIp(hostname)) {
    return { valid: false, error: "Access to private network addresses is blocked for security." }
  }

  // Resolve hostname via DNS to verify resolved IPs
  try {
    const lookupResult = await lookupAsync(hostname, { all: true })
    const records = Array.isArray(lookupResult) ? lookupResult : [lookupResult]

    for (const record of records) {
      if (isPrivateIp(record.address)) {
        return { valid: false, error: "Access to private or internal services is blocked for security." }
      }
    }
  } catch (err) {
    return { valid: false, error: `Could not resolve domain name: ${err instanceof Error ? err.message : "DNS lookup failed"}` }
  }

  return { valid: true, parsedUrl: parsed }
}

/**
 * Strips HTML tags, script, style, and navigation elements to extract clean readable text.
 */
function extractTextFromHtml(html: string): { title?: string; company?: string; text: string } {
  const structured = extractStructuredJobPosting(html)
  // Extract Title
  let title: string | undefined
  const ogTitleMatch = html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i)
  if (ogTitleMatch && ogTitleMatch[1]) {
    title = ogTitleMatch[1].trim()
  } else {
    const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i)
    if (titleMatch && titleMatch[1]) {
      title = titleMatch[1].trim()
    }
  }

  // Extract Company Name
  let company: string | undefined
  const ogSiteMatch = html.match(/<meta[^>]*property=["']og:site_name["'][^>]*content=["']([^"']+)["']/i)
  if (ogSiteMatch && ogSiteMatch[1]) {
    company = ogSiteMatch[1].trim()
  }

  // Clean title if it contains delimiter (e.g., "Full Stack Engineer | Apex Systems")
  if (title) {
    const titleParts = title.split(/[|\-–•]/)
    if (titleParts.length > 1 && !company) {
      company = titleParts[titleParts.length - 1].trim()
    }
  }

  // Strip scripts, styles, svgs, header, footer, nav
  let cleanHtml = html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, " ")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, " ")
    .replace(/<noscript\b[^<]*(?:(?!<\/noscript>)<[^<]*)*<\/noscript>/gi, " ")
    .replace(/<svg\b[^<]*(?:(?!<\/svg>)<[^<]*)*<\/svg>/gi, " ")
    .replace(/<nav\b[^<]*(?:(?!<\/nav>)<[^<]*)*<\/nav>/gi, " ")
    .replace(/<header\b[^<]*(?:(?!<\/header>)<[^<]*)*<\/header>/gi, " ")
    .replace(/<footer\b[^<]*(?:(?!<\/footer>)<[^<]*)*<\/footer>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")

  // Replace block tags with newlines
  cleanHtml = cleanHtml
    .replace(/<\/(p|div|h[1-6]|li|tr|br|section|article)>/gi, "\n")
    .replace(/<br\s*[\/]?>/gi, "\n")

  // Remove remaining HTML tags
  cleanHtml = cleanHtml.replace(/<[^>]+>/g, " ")

  // Decode common HTML entities
  const decoded = cleanHtml
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&rsquo;/g, "'")
    .replace(/&lsquo;/g, "'")
    .replace(/&rdquo;/g, '"')
    .replace(/&ldquo;/g, '"')
    .replace(/&mdash;/g, "—")
    .replace(/&ndash;/g, "–")

  // Collapse excessive whitespace while preserving paragraph breaks
  const lines = decoded
    .split("\n")
    .map((l) => l.trim().replace(/\s+/g, " "))
    .filter((l) => l.length > 0)

  const identity = normalizeJobIdentity(structured?.title ?? title, structured?.company ?? company)
  return {
    title: identity.title,
    company: identity.company,
    text: [structured?.description, lines.join("\n\n")].filter(Boolean).join("\n\n")
  }
}

function isClientRenderedEmptyShell(html: string, extractedText: string): boolean {
  return extractedText.trim().length < 50 &&
    /<div\b[^>]*\bid=["']root["'][^>]*>\s*<\/div>/i.test(html) &&
    /<script\b[^>]*\bsrc=["'][^"']+\.js/i.test(html)
}

function logImportMetadata(metadata: Record<string, unknown>) {
  console.info("[Job URL import]", metadata)
}

/**
 * Safely fetches and parses job description content from a user-supplied URL.
 * Applies strict timeouts, response-size limits, and bot-blocking detection.
 */
export async function fetchJobContentFromUrl(urlString: string): Promise<JobUrlFetchResult> {
  const validation = await validateJobUrl(urlString)
  if (!validation.valid || !validation.parsedUrl) {
    return {
      success: false,
      url: urlString,
      canPasteManually: true,
      message: validation.error || "Invalid or disallowed job URL."
    }
  }

  try {
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 8000)

    const response = await fetchPublicJobPage(urlString, {
      signal: controller.signal,
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9"
      }
    })

    clearTimeout(timeoutId)
    const finalHostname = (() => { try { return new URL(response.url || urlString).hostname } catch { return "unknown" } })()
    const contentType = response.headers.get("content-type") ?? "unknown"

    // Handle bot walls, auth walls, and paywalls (e.g. LinkedIn authwall, Naukri login wall, Cloudflare)
    if (
      response.status === 401 ||
      response.status === 403 ||
      response.status === 429 ||
      response.status === 503
    ) {
      return {
        success: false,
        url: urlString,
        canPasteManually: true,
        message:
          "This job board requires an account login or blocks automated readers. Please copy and paste the job description text manually below."
      }
    }

    if (!response.ok) {
      return {
        success: false,
        url: urlString,
        canPasteManually: true,
        message: `Could not load job page (HTTP ${response.status}). Please paste the job description text manually below.`
      }
    }

    // Read response with 1 MB size limit
    const reader = response.body?.getReader()
    if (!reader) {
      return {
        success: false,
        url: urlString,
        canPasteManually: true,
        message: "No readable content returned from job page. Please paste the job description manually."
      }
    }

    const chunks: Uint8Array[] = []
    let totalBytes = 0
    const MAX_BYTES = 1024 * 1024 // 1 MB

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        totalBytes += value.length
        chunks.push(value)
        if (totalBytes > MAX_BYTES) {
          reader.cancel()
          break
        }
      }
    }

    const decoder = new TextDecoder("utf-8")
    const html = decoder.decode(Buffer.concat(chunks))

    // Detect common anti-bot or login wall phrases
    const lowerHtml = html.toLowerCase()
    if (
      lowerHtml.includes("join linkedin") ||
      lowerHtml.includes("sign in to linkedin") ||
      lowerHtml.includes("please verify you are a human") ||
      lowerHtml.includes("cloudflare ray id") ||
      lowerHtml.includes("attention required! | cloudflare") ||
      lowerHtml.includes("enable javascript and cookies to continue")
    ) {
      return {
        success: false,
        url: urlString,
        canPasteManually: true,
        message:
          "This job posting is behind a sign-in wall or bot protection. Please copy and paste the job description text directly into the text box below."
      }
    }

    const extracted = extractTextFromHtml(html)

    if (!extracted.text || extracted.text.length < 50) {
      const emptyShell = isClientRenderedEmptyShell(html, extracted.text)
      logImportMetadata({ finalHostname, status: response.status, contentType, extractionSource: "none", descriptionLength: extracted.text.length, rejectionReason: emptyShell ? "client_rendered_empty_shell" : "no_readable_posting_text" })
      return {
        success: false,
        url: urlString,
        canPasteManually: true,
        message: emptyShell
          ? "This page loads job details only inside its app and did not provide a public job description to import. Please paste the job description text directly into the text box below."
          : "We could not extract a full job description from this page. Please paste the job description text directly into the text box below."
      }
    }

    // Limit text to 20,000 characters
    const cleanDescription = sanitizeJobDescription(extracted.text).slice(0, 20000)
    logImportMetadata({ finalHostname, status: response.status, contentType, extractionSource: "public_page", descriptionLength: cleanDescription.length, rejectionReason: hasValidatedJobRequirements(cleanDescription) ? undefined : "no_validated_requirements" })

    if ((!hasValidatedJobRequirements(cleanDescription) || cleanDescription.length < 80) && process.env.JOB_URL_EXTRACTION_PROVIDER?.trim().toLowerCase() === "gemini") {
      try {
        // The model receives only cleaned public posting prose, never raw page
        // chrome, scripts, or asset-manifest strings.
        const assisted = await extractJobPostingWithGemini(cleanDescription)
        const description = sanitizeJobDescription(assisted.description).slice(0, 20000)
        if (description.length < 80) throw new GeminiAnalysisError("Gemini could not find a usable job description on this page.", 502)
        const identity = normalizeJobIdentity(assisted.title ?? extracted.title, assisted.company ?? extracted.company)
        return { success: true, url: urlString, title: identity.title, company: identity.company, description, canPasteManually: false }
      } catch (error) {
        const message = error instanceof MissingApiKeyError ? error.message : "We could not extract a usable job description. Please paste the posting text manually."
        return { success: false, url: urlString, canPasteManually: true, message }
      }
    }

    return {
      success: true,
      url: urlString,
      title: extracted.title,
      company: extracted.company,
      description: cleanDescription,
      canPasteManually: false
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (msg.includes("aborted") || msg.includes("Timeout")) {
      return {
        success: false,
        url: urlString,
        canPasteManually: true,
        message:
          "Connecting to the job posting timed out (8s limit). Please paste the job description text manually below."
      }
    }

    return {
      success: false,
      url: urlString,
      canPasteManually: true,
      message: `Failed to load job page: ${msg}. Please paste the job description text manually below.`
    }
  }
}
