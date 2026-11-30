/**
 * Log-safe description of a failure: the error class plus, when there is one, the
 * Postgres SQLSTATE or the system error code. Never the message: drizzle's
 * DrizzleQueryError puts the query parameters into it, and Postgres quotes the
 * offending value (`invalid input syntax for type uuid: "…"`) in its own. Both are
 * tenant content, and process logs are not protected by row-level security.
 */

// SQLSTATE: five characters whose two-character class is a digit pair or one of
// The lettered classes. Node's own codes like EPIPE are five letters as well.
const SQLSTATE = /^(?:[0-9][0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}$/
const SYSTEM_CODE = /^E[A-Z0-9_]{2,31}$/
const CLASS_NAME = /^[A-Za-z_$][\w$]{0,63}$/
const MAX_CAUSE_DEPTH = 5

type ErrorLike = { readonly code?: unknown; readonly cause?: unknown }

const codeOf = (error: unknown, pattern: RegExp): string | undefined => {
  let current: unknown = error
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== "object" || current === null) {
      return undefined
    }
    const { code, cause } = current as ErrorLike
    if (typeof code === "string" && pattern.test(code)) {
      return code
    }
    current = cause
  }
  return undefined
}

/** The first SQLSTATE on the error or along its `cause` chain. */
export const sqlstateOf = (error: unknown): string | undefined => codeOf(error, SQLSTATE)

const errorClass = (error: unknown): string => {
  if (!(error instanceof Error)) {
    return typeof error
  }
  const name = error.name === "Error" ? error.constructor.name : error.name
  return CLASS_NAME.test(name) ? name : "Error"
}

/** `<ErrorClass>[ sqlstate=<code>| code=<errno>]` — nothing the failing query carried. */
export const safeErrorSummary = (error: unknown): string => {
  const name = errorClass(error)
  const state = sqlstateOf(error)
  if (state !== undefined) {
    return `${name} sqlstate=${state}`
  }
  const code = codeOf(error, SYSTEM_CODE)
  return code === undefined ? name : `${name} code=${code}`
}
