import { extractValidatedJobRequirements, isUsableInterviewText } from "@/backend/services/jobDescriptionService"

export interface InterviewPracticeQuestion {
  question: string
  jobRequirement: string
  /** The concise, concrete part of the requirement that a resume line can prove. */
  evidenceTopic: string
  resumeExcerpt: string | null
  evidenceStatus: "evidence" | "gap"
  evidenceMethod: "vector" | "semantic" | "keyword" | "none"
  questionGeneration: "gemini" | "template"
  gapExplanation?: string
}

const INTERVIEW_TECH_TOPICS: Array<{ pattern: RegExp; topic: string }> = [
  { pattern: /\b(?:production\s+)?pgvector\b/i, topic: "production pgvector" },
  { pattern: /\bfastapi\b/i, topic: "FastAPI" },
  { pattern: /\bnext\.?(?:js)?\b/i, topic: "Next.js" },
  { pattern: /\breact\b/i, topic: "React" },
  { pattern: /\btypescript\b/i, topic: "TypeScript" },
  { pattern: /\bpython\b/i, topic: "Python" },
  { pattern: /\bnode\.?(?:js)?\b/i, topic: "Node.js" },
  { pattern: /\bkubernetes|\bk8s\b/i, topic: "Kubernetes" },
  { pattern: /\b(?:postgres|postgresql)\b/i, topic: "PostgreSQL" },
  { pattern: /\b(?:retrieval augmented generation|rag)\b/i, topic: "RAG" },
  { pattern: /\b(?:large language models?|llms?)\b/i, topic: "LLMs" }
]

/**
 * A resume line can substantiate a concrete skill, not every phrase in a
 * multi-part posting bullet. Keep the full bullet separately for coaching,
 * but use this narrow topic when deciding whether a verbatim line is safe to
 * display as evidence.
 */
export function evidenceTopicFor(requirement: string): string {
  return INTERVIEW_TECH_TOPICS.find(({ pattern }) => pattern.test(requirement))?.topic ?? requirement
}

// Vector similarity ranks the three candidates; directional evidence validation
// is the conservative citation gate, so no additional similarity cutoff is used.
export const VECTOR_EVIDENCE_MIN_SIMILARITY = 0

const STOP_WORDS = new Set([
  "about", "after", "also", "and", "are", "been", "being", "candidate", "collaborate", "company", "develop", "experience", "for", "from", "have", "ideal", "into", "join", "looking", "must", "our", "required", "requirements", "role", "that", "the", "their", "this", "through", "using", "will", "with", "work", "years", "your"
])

function splitResumeSentences(text: string): string[] {
  const grouped: string[] = []
  let current = ""
  for (const line of text.split(/\r?\n/)) {
    const meaningful = line.trim()
    if (!meaningful) {
      if (current) { grouped.push(current); current = "" }
      continue
    }
    const startsBullet = /^\s*(?:[•*‣▪◦-]|\d+[.)])\s+/.test(line)
    const currentIsSkillsList = /^\s*(?:technical\s+)?(?:skills?|technologies|tools)\s*:/i.test(current)
    const continuation = current && !startsBullet && !currentIsSkillsList && (!/[.!?]\s*$/.test(current) || /^\s+/.test(line))
    if (continuation) current += `\n${line}`
    else {
      if (current) grouped.push(current)
      current = line
    }
  }
  if (current) grouped.push(current)
  return grouped
    // Preserve source characters (including wrapped-line newlines) so every
    // displayed quote is a contiguous substring of extracted text.
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length >= 12)
}

function experienceEvidencePriority(value: string): number {
  const normalized = value.replace(/^[\s•*‣▪◦-]+/, "").trim()
  if (/\b(?:built|connected|developed|designed|implemented|integrated|led|created|delivered|owned|worked)\b/i.test(normalized) && normalized.length >= 40) return 2
  if (/\b(?:skills?|technologies|tools)\b\s*:/i.test(normalized)) return 0
  return 1
}

function keywordTokens(value: string): string[] {
  return Array.from(new Set(
    value
      .normalize("NFKC")
      .toLowerCase()
      .match(/[a-z][a-z0-9+#.-]{1,}/g)
      ?.map((word) => word.replace(/^[.-]+|[.-]+$/g, ""))
      .filter((word) => word.length > 0 && !STOP_WORDS.has(word)) ?? []
  ))
}

/**
 * Split a technology-packed posting bullet into speakable interview topics.
 * This prevents a React/FastAPI resume line from being judged against every
 * unrelated phrase in the same job-description sentence.
 */
export function extractInterviewRequirements(value: string): string[] {
  const requirements = extractValidatedJobRequirements(value)
  const expanded = requirements.flatMap((requirement) => {
    const topics = INTERVIEW_TECH_TOPICS.filter(({ pattern }) => pattern.test(requirement)).map(({ topic }) => topic)
    if (topics.length === 0) return [requirement]
    return topics.map((topic) => `Required: ${topic} experience.`)
  })
  const seen = new Set<string>()
  return expanded.filter((requirement) => {
    const key = requirement.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  }).slice(0, 5)
}

export function isUsableInterviewQuestion(value: string): boolean {
  return isUsableInterviewText(value) && !/\b(?:required|must have|qualifications?)\b/i.test(value) && !/if it arose in this role/i.test(value)
}

/** Removes only leading list labels (including `1.Can`), never version text such as `3.5`. */
export function normalizeInterviewQuestion(value: string): string {
  return value.trim().replace(/^(?:(?:\d+\.(?!\d)|\d+\)|[•*-])\s*)+/u, "").trim()
}

/** Contact/header/summary text is never a useful coaching citation. */
export function isSafeResumeEvidenceExcerpt(value: string): boolean {
  const compact = value.replace(/\s+/g, " ").trim()
  return compact.length >= 20 && compact.length <= 800 &&
    !/\b(?:email|phone|mobile|linkedin|github|professional summary|contact information)\b/i.test(compact) &&
    !/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(compact) &&
    !/\+?\d[\d\s().-]{7,}\d/.test(compact)
}

// Directional synonym rules: a named product can prove a broader capability,
// but a broad concept or sibling product can never prove a named requirement.
const SYNONYM_RULES = [
  { genericPhrases: ["container orchestration"], aliasGroups: [["kubernetes", "k8s"]] },
  { genericPhrases: ["relational database", "sql database"], aliasGroups: [["postgresql"], ["mysql"]] },
  { genericPhrases: ["deployment automation", "automated deployment"], aliasGroups: [["ci/cd"]] }
]

function hasPhrase(tokens: Set<string>, phrase: string): boolean {
  return keywordTokens(phrase).every((token) => tokens.has(token))
}

function findSemanticEvidence(requirement: string, resumeSentences: string[]): string | null {
  const requirementTokens = new Set(keywordTokens(requirement))
  const allowedAliasGroups: string[][] = []
  const consumedTerms = new Set<string>()

  for (const rule of SYNONYM_RULES) {
    const genericRequirement = rule.genericPhrases.some((phrase) => hasPhrase(requirementTokens, phrase))
    if (genericRequirement) {
      allowedAliasGroups.push(rule.aliasGroups.flat())
      rule.genericPhrases.forEach((phrase) => keywordTokens(phrase).forEach((term) => consumedTerms.add(term)))
    }

    for (const aliases of rule.aliasGroups) {
      if (aliases.some((alias) => hasPhrase(requirementTokens, alias))) {
        // Only the requirement's own aliases are eligible; sibling products are not.
        allowedAliasGroups.push(aliases)
        aliases.forEach((alias) => keywordTokens(alias).forEach((term) => consumedTerms.add(term)))
      }
    }
  }

  if (allowedAliasGroups.length === 0) return null
  const remainingTerms = keywordTokens(requirement).filter((term) => !consumedTerms.has(term))

  const matches = resumeSentences.filter((sentence) => {
    const sentenceTokens = new Set(keywordTokens(sentence))
    return (
      allowedAliasGroups.every((aliases) => aliases.some((alias) => hasPhrase(sentenceTokens, alias))) &&
      remainingTerms.every((term) => sentenceTokens.has(term))
    )
  })
  return matches.sort((left, right) => experienceEvidencePriority(right) - experienceEvidencePriority(left))[0] ?? null
}

function findEvidence(requirement: string, resumeSentences: string[]): string | null {
  const terms = keywordTokens(requirement)
  if (terms.length === 0) return null

  let best: { sentence: string; score: number; priority: number } | null = null
  for (const sentence of resumeSentences) {
    const resumeTokens = new Set(keywordTokens(sentence))
    const matched = terms.filter((term) => resumeTokens.has(term)).length
    // A partial keyword overlap is not sufficient evidence for the entire
    // requirement. Mark it as a practice gap instead of implying experience.
    const threshold = terms.length
    const priority = experienceEvidencePriority(sentence)
    if (matched >= threshold && (!best || priority > best.priority || (priority === best.priority && matched > best.score))) {
      best = { sentence, score: matched, priority }
    }
  }
  return best?.sentence ?? null
}

export function ruleBasedCandidates(requirement: string, excerpts: string[]): { keyword: string[]; synonym: string[] } {
  return {
    keyword: excerpts.filter((excerpt) => Boolean(findEvidence(requirement, [excerpt]))).slice(0, 3),
    synonym: excerpts.filter((excerpt) => Boolean(findSemanticEvidence(requirement, [excerpt]))).slice(0, 3)
  }
}

/** Applies the same directional proof rule to a vector-ranked candidate. */
export function evidenceRuleMatches(requirement: string, excerpt: string): boolean {
  return Boolean(findSemanticEvidence(requirement, [excerpt]) ?? findEvidence(requirement, [excerpt]))
}

/**
 * Search routing needs relevance, not proof that a resume line satisfies a full
 * job requirement. The final coach prompt still treats an approved line as
 * optional context rather than evidence of an unspoken candidate claim.
 */
export function searchEvidenceMatches(query: string, excerpt: string): boolean {
  const queryTerms = keywordTokens(query).map((term) => term.replace(/s$/, ""))
  const excerptTerms = new Set(keywordTokens(excerpt).map((term) => term.replace(/s$/, "")))
  const matches = queryTerms.filter((term) => excerptTerms.has(term)).length
  return queryTerms.length <= 1 ? matches === 1 : matches >= Math.min(2, queryTerms.length)
}

export function applyVectorEvidence(
  question: InterviewPracticeQuestion,
  candidates: Array<{ text: string; similarity: number }>
): InterviewPracticeQuestion {
  // Similarity ranks candidates only. Quotes are shown only after the same
  // exact/directional proof rule used by keyword and synonym retrieval.
  const candidate = candidates
    .filter((item) => item.similarity >= VECTOR_EVIDENCE_MIN_SIMILARITY && evidenceRuleMatches(question.evidenceTopic, item.text))
    .sort((left, right) => experienceEvidencePriority(right.text) - experienceEvidencePriority(left.text) || right.similarity - left.similarity)[0]
  if (!candidate) return question
  if (question.resumeExcerpt && experienceEvidencePriority(question.resumeExcerpt) >= experienceEvidencePriority(candidate.text)) return question
  return {
    ...question,
    resumeExcerpt: candidate.text,
    evidenceStatus: "evidence",
    evidenceMethod: "vector",
    gapExplanation: undefined
  }
}

function questionFor(requirement: string, hasEvidence: boolean): string {
  const normalized = requirement.replace(/^(?:required|requirements?|must have|qualifications?)\s*:?\s*/i, "").trim()
  if (/agentic ai|ai agents?/i.test(normalized)) return "How would you decide when an AI agent should call a tool?"
  const topic = normalized.replace(/^(?:experience|skills?)\s+(?:with|in)\s*/i, "").replace(/\s+experience$/i, "").replace(/[.?!]+$/, "").slice(0, 150)
  if (hasEvidence) return `How did you use ${topic} in that work?`
  return `How would you approach ${topic}?`
}

/**
 * Produces retrieval-grounded questions only. It never adds facts absent from the
 * resume; missing supporting text is explicitly marked as a practice gap.
 */
export function createInterviewPracticeQuestions(
  jobDescription: string,
  resumeText: string
): InterviewPracticeQuestion[] {
  const resumeSentences = splitResumeSentences(resumeText)
  return extractInterviewRequirements(jobDescription).filter(isUsableInterviewText).map((jobRequirement) => {
    const evidenceTopic = evidenceTopicFor(jobRequirement)
    const semanticExcerpt = findSemanticEvidence(evidenceTopic, resumeSentences)
    const candidateExcerpt = semanticExcerpt ?? findEvidence(evidenceTopic, resumeSentences)
    const resumeExcerpt = candidateExcerpt && isSafeResumeEvidenceExcerpt(candidateExcerpt) ? candidateExcerpt : null
    const evidenceMethod = semanticExcerpt ? "semantic" : resumeExcerpt ? "keyword" : "none"
    return {
      question: questionFor(evidenceTopic, Boolean(resumeExcerpt)),
      jobRequirement,
      evidenceTopic,
      resumeExcerpt,
      evidenceStatus: resumeExcerpt ? "evidence" : "gap",
      evidenceMethod,
      questionGeneration: "template",
      gapExplanation: resumeExcerpt ? undefined : "No verbatim resume excerpt met the evidence rule for this requirement."
    }
  })
}
