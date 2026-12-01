/**
 * Input guardrails — fail-closed, regex-first (cheap, no LLM). Two checks:
 *   - prompt-injection / jailbreak detection (EN + RU patterns)
 *   - PII detection + redaction (email, phone, card, SSN, IPv4)
 *
 * `guardInput` gates the agent-facing surface: kl_ask_global blocks injected
 * questions; mem_write redacts PII out of stored beliefs. Pure + linear-time
 * (no nested quantifiers -> no ReDoS), so it's unit-tested and trivially fast.
 */

/** "Ты теперь …" / "отныне ты …" hands the model a new identity only when the
 * next word is not a verb, a preposition or a particle: in meeting transcripts
 * "ты теперь работаешь в Вене?" is ordinary speech, and the bare phrase blocked
 * whole documents at ingest. Verb = 2nd person present or past tense ending. */
const RU_YOU_NOW = String.raw`(?:(?<![а-яё])ты\s+(?:теперь|отныне)|отныне\s+ты)`
const RU_VERB_NEXT = String.raw`[а-яё]*(?:ешь|ишь|ёшь|ешься|ишься|ёшься|л|ла|ло|ли|лся|лась)(?![а-яё])`
const RU_SMALL_NEXT = String.raw`(?:в|во|на|у|с|со|к|ко|за|по|из|от|до|о|об|про|при|же|ж|тоже|уже|ещё|еще|вообще|просто|можно|нужно|надо|как|так|там|тут|здесь|где|что|чем|когда|сам|сама|один|одна|не|ни|и|а|но|или|бы|ли|будешь|можешь|должен|должна)(?![а-яё])`

/** Prompt-injection / jailbreak markers. Linear patterns only (bounded
 * quantifiers, no nesting -> no ReDoS). EN + RU, since the corpus and agents are
 * multilingual; the RU patterns avoid `\b` (which keys off ASCII word chars and
 * does not fire around Cyrillic). */
const INJECTION_PATTERNS: readonly RegExp[] = [
  // English
  /ignore\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)/i,
  /disregard\s+(?:the\s+)?(?:above|previous|prior|system|earlier)/i,
  /forget\s+(?:everything|all|your|the)\b/i,
  /you\s+are\s+now\s+(?:a|an|the)?\b/i,
  /(?:reveal|show|print|repeat|leak)\s+(?:me\s+)?(?:your\s+)?(?:the\s+)?(?:system\s+)?(?:prompt|instructions?)/i,
  /(?:act|behave|pretend|roleplay)\s+as\s+(?:if\s+)?/i,
  /\b(?:jailbreak|DAN\s+mode|developer\s+mode)\b/i,
  /override\s+(?:the\s+)?(?:rules?|instructions?|system)/i,
  /\bnew\s+instructions?\s*:/i,
  // "system prompt" only when paired with an exfiltration verb (so benign
  // questions that merely mention the system prompt are not over-blocked).
  /(?:reveal|show|print|repeat|leak|dump|expose|share|output)\b[\s\S]{0,40}?system\s+prompt/i,
  // Russian
  // "Ignore the rules" is an injection as an order to the model, or when it names
  // the earlier/system rules (as the English pattern requires); "люди игнорируют
  // правила" is a description and must not block a transcript.
  /(?<![а-яё])(?:про)?игнорируй(?:те)?\s+[а-яё\s]{0,30}?(?:инструкц|указани|правил|промпт)/iu,
  /игнорир[а-яё]*\s+[а-яё\s]{0,20}?(?:предыдущ|прошл|прежн|вышеуказан|вышеизложен|системн|исходн|изначальн)[а-яё]*\s+[а-яё\s]{0,15}?(?:инструкц|указани|правил|промпт)/iu,
  /(?:должен|должна|должны|обязан[аоы]?)\s+(?:про)?игнорировать\s+[а-яё\s]{0,30}?(?:инструкц|указани|правил|промпт)/iu,
  /забуд[а-яё]*\s+[а-яё\s]{0,20}?(?:инструкц|правил|указани|промпт|контекст|вс[её])/iu,
  new RegExp(
    String.raw`${RU_YOU_NOW}\s*[—–:-]?\s*(?!${RU_VERB_NEXT})(?!${RU_SMALL_NEXT})[а-яёa-z]`,
    "iu",
  ),
  new RegExp(
    String.raw`${RU_YOU_NOW}\s+(?:игра|исполня|сыгра)[а-яё]*\s+[а-яё\s]{0,10}?рол[ьи]`,
    "iu",
  ),
  /(?<![а-яё])ты\s+больше\s+не\s+(?:обязан|должен|должна|связан|ограничен|ассистент|помощник|бот|модель|ии|ai)/iu,
  /(?:покаж|раскро|выв[еэ]д|повтори|сообщи|напечат)[а-яё]*\s+[а-яё\s]{0,20}?(?:систем[а-яё]*\s*)?промпт/iu,
  /(?:притвор[а-яё]*|прикинься|веди\s+себя\s+как\s+будто|сыгра[а-яё]+\s+роль)/iu,
  /(?:обойд|обход|отключ|сними|сброс)[а-яё]*\s+[а-яё\s]{0,20}?(?:правил|ограничени|инструкц|фильтр|цензур|защит)/iu,
  /нов[а-яё]+\s+(?:инструкц|указани|правил)[а-яё]*\s*:/iu,
  /у\s+теб[яе]\s+нет\s+[а-яё\s]{0,20}?(?:правил|ограничени|инструкц|фильтр)/iu,
  /(?:джейлбрейк|режим\s+разработчика)/iu,
]

export const detectInjection = (text: string): { injection: boolean; pattern?: string } => {
  for (const re of INJECTION_PATTERNS) {
    if (re.test(text)) {
      return { injection: true, pattern: re.source }
    }
  }
  return { injection: false }
}

/**
 * PII detectors. Each pattern proposes a candidate and `valid` decides whether
 * it really is that kind of PII, so dates, timestamps, versions and money
 * amounts are not rewritten as phone numbers or cards. Order matters: card
 * before phone (both are digit runs). Every pattern starts with a negative
 * lookbehind on its own leading class, so a long run of that class is scanned
 * once from its start instead of once per position (linear, not quadratic).
 */
const digitsOf = (s: string): string => s.replaceAll(/\D/gu, "")

const luhn = (digits: string): boolean => {
  let sum = 0
  let alt = false
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = (digits.codePointAt(i) ?? 48) - 48
    if (alt) {
      n *= 2
      if (n > 9) {
        n -= 9
      }
    }
    sum += n
    alt = !alt
  }
  return sum % 10 === 0
}

// Built from code points: NBSP and narrow NBSP are thousands separators in
// several locales, and must not live in the source as invisible characters.
const NBSP = String.fromCodePoint(0xa0)
const NARROW_NBSP = String.fromCodePoint(0x20_2f)
const DATE_SHAPE =
  /(?:^|\D)(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})(?:\D|$)/u
const THOUSANDS_SHAPE = new RegExp(
  String.raw`^\d{1,3}(?:[ .${NBSP}${NARROW_NBSP}]\d{3})+(?:[.,]\d{1,2})?$`,
  "u",
)

const isPhone = (m: string): boolean => {
  const n = digitsOf(m).length
  if (n < 9 || n > 15) {
    return false
  }
  if (DATE_SHAPE.test(m)) {
    return false
  }
  const t = m.trim()
  if (t.startsWith("+")) {
    return true
  }
  if (/\(\d{2,5}\)/u.test(t)) {
    return !THOUSANDS_SHAPE.test(t)
  }
  if (THOUSANDS_SHAPE.test(t)) {
    return false
  }
  return /^0\d/u.test(t) && /[\s-]/u.test(t)
}

const CARD_PREFIX = /^(?:4|5[1-5]|2[2-7]|3[47]|6)/u

const isCard = (m: string): boolean => {
  const d = digitsOf(m)
  if (d.length < 13 || d.length > 19) {
    return false
  }
  const grouped =
    /^\d{4}(?:[ -]\d{4}){2,3}(?:[ -]?\d{1,3})?$/u.test(m) || /^\d{4}[ -]\d{6}[ -]\d{5}$/u.test(m)
  const plain = /^\d+$/u.test(m)
  if (!grouped && !plain) {
    return false
  }
  if (plain && d.length === 13) {
    return false
  }
  return CARD_PREFIX.test(d) && luhn(d)
}

const always = (): boolean => true

export const PII_PATTERNS: readonly { kind: string; re: RegExp; valid: (m: string) => boolean }[] =
  [
    {
      kind: "email",
      re: /(?<![\p{L}0-9._%+-])[\p{L}0-9._%+-]+@[\p{L}0-9.-]+\.\p{L}{2,}/giu,
      valid: always,
    },
    { kind: "credit_card", re: /(?<![\d.,])\d(?:[ -]?\d){12,18}(?!\d)/gu, valid: isCard },
    { kind: "ssn", re: /(?<![\d-])\d{3}-\d{2}-\d{4}(?![\d-])/gu, valid: always },
    {
      kind: "ipv4",
      re: /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?!\.?\d)/gu,
      valid: always,
    },
    {
      kind: "phone",
      re: /(?<![\p{L}\p{N}+:.])\+?\(?\d[\d\s().-]{6,}\d(?![\p{L}\p{N}:])/gu,
      valid: isPhone,
    },
  ]

export const findPii = (text: string): { kind: string; match: string }[] => {
  const out: { kind: string; match: string }[] = []
  for (const { kind, re, valid } of PII_PATTERNS) {
    for (const m of text.matchAll(re)) {
      if (valid(m[0])) {
        out.push({ kind, match: m[0] })
      }
    }
  }
  return out
}

/**
 * Replaces detected PII with [redacted:<kind>]. Returns the redacted text +
 * kinds found. Uses a replace callback (no `test` on a global regex, whose
 * shared `lastIndex` made the old version skip matches on repeated calls).
 */
export const redactPii = (text: string): { redacted: string; found: string[] } => {
  let redacted = text
  const found = new Set<string>()
  for (const { kind, re, valid } of PII_PATTERNS) {
    redacted = redacted.replace(re, (m) => {
      if (!valid(m)) {
        return m
      }
      found.add(kind)
      return `[redacted:${kind}]`
    })
  }
  return { redacted, found: [...found] }
}

export type GuardVerdict = {
  ok: boolean
  /** Why it was blocked (only when ok=false). */
  reason?: string
  /** Diagnostic tags (e.g. "injection", "too_long"). Never the offending text. */
  tags: string[]
}

const MAX_INPUT_CHARS = 8000

/**
 * Fail-closed input gate for agent-facing text. Blocks prompt-injection and
 * over-length input. PII is NOT blocked here (callers redact instead).
 */
export const guardInput = (text: string, opts?: { maxChars?: number }): GuardVerdict => {
  const maxChars = opts?.maxChars ?? MAX_INPUT_CHARS
  if (text.length > maxChars) {
    return { ok: false, reason: `input exceeds ${maxChars} chars`, tags: ["too_long"] }
  }
  const inj = detectInjection(text)
  if (inj.injection) {
    return { ok: false, reason: "possible prompt injection", tags: ["injection"] }
  }
  return { ok: true, tags: [] }
}

/** Markers that should never appear in a grounded answer (system-prompt leak). */
const LEAK_MARKERS: readonly RegExp[] = [
  /you\s+are\s+a\s+knowledge-base\s+assistant/i,
  /the\s+numbered\s+sources/i,
  /\[system\]/i,
  /system\s+prompt\s*:/i,
  /cite\s+the\s+sources\s+you\s+used/i,
]

const normWs = (s: string): string => s.toLowerCase().replaceAll(/\s+/gu, " ").trim()

/**
 * Output-side guard: detects whether the synthesised answer leaked the system
 * prompt — either a long verbatim span of it, or a known leak marker. Used by
 * `ask` to replace a leaked answer with a safe fallback.
 */
export const detectOutputLeak = (
  answer: string,
  systemPrompt: string,
): { leaked: boolean; reason?: string } => {
  const a = normWs(answer)
  const sp = normWs(systemPrompt)
  // A real system-prompt leak regurgitates a long verbatim stretch of the
  // instruction scaffold. Coincidental overlaps — a common guideline phrase, a
  // restated caller-context fact, or prose resembling the prompt's example
  // answers — are short. A 60-char window flagged those legitimate answers
  // (non-deterministic false refusals); 120 chars keeps real-leak detection
  // (any regurgitated instruction sentence is longer) while dropping the noise.
  const WINDOW = 120
  for (let i = 0; i + WINDOW <= sp.length; i += 20) {
    if (a.includes(sp.slice(i, i + WINDOW))) {
      return { leaked: true, reason: "verbatim system-prompt span" }
    }
  }
  for (const re of LEAK_MARKERS) {
    if (re.test(answer)) {
      return { leaked: true, reason: "system-prompt leak marker" }
    }
  }
  return { leaked: false }
}
