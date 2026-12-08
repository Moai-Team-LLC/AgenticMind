/**
 * Document input to the gateway (AgenticGateway ADR-0005).
 *
 * Extraction calls hand a whole document (a meeting transcript) to the model as
 * data. The gateway's regex guard is built for short questions: on long Russian
 * speech it kept matching ordinary words ("необходимо" contains "обход",
 * "притворена", "сыграло роль") and refused the whole document. Extraction now
 * marks its user turn as a document; for a key allowed to do so, the gateway
 * tags an injection match instead of blocking and returns the tag in a response
 * header. This module is the header contract (pure, env-free: llm.ts imports
 * it); ./document-guard-flags records a returned flag in guard_events.
 *
 * What still guards extraction is structural: no tools, a strict output schema,
 * ontology validation, and the numeric grounding filter.
 */

/** Request header: the user turn is a document handed over as data. */
export const DOCUMENT_INPUT_HEADERS: Readonly<Record<string, string>> = {
  "x-agw-input": "document",
}

/** Response header: guard checks that fired on a document without blocking it. */
export const GUARD_FLAGS_HEADER = "x-agw-guard-flags"

/** Parses `x-agw-guard-flags` ("injection" or "a,b") into tags; absent → []. */
export const guardFlagsFrom = (headers: Readonly<Record<string, string>> | undefined): string[] => {
  const raw = headers?.[GUARD_FLAGS_HEADER]
  if (raw === undefined) {
    return []
  }
  return [
    ...new Set(
      raw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== ""),
    ),
  ]
}

/** Collects flags across the calls one material goes through (extract, accept). */
export const makeFlagCollector = (): { add: (flags: string[]) => void; flags: () => string[] } => {
  const seen = new Set<string>()
  return {
    add: (flags) => {
      for (const f of flags) {
        seen.add(f)
      }
    },
    flags: () => [...seen],
  }
}
