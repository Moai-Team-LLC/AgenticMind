/**
 * "The endpoint does not serve this model" is not a transient failure: asking
 * again gets the same answer. A dead CHAT_JUDGE_MODEL on OpenRouter ("no provider
 * serves this model", HTTP 404) was retried ~11 times, about 60 s per answer.
 * This tells that case apart so the LLM helpers fail at once; every other error
 * (429, 5xx, network) keeps its retries.
 *
 * Duck-typed over the AI SDK's errors (APICallError: `statusCode`, `responseBody`;
 * RetryError: `lastError`; wrapped errors: `cause`) so it needs no import from
 * `ai` and reads a provider error however deep it is wrapped. Pure.
 */

/** Provider wording for a model that is unknown or served by no one. */
const MODEL_UNAVAILABLE_TEXT =
  /no (?:allowed )?providers? (?:are )?(?:available|serves?|that (?:can )?serve)|no endpoints found|not a valid model|model_not_found|unknown model|model[^\n]{0,80}(?:not found|does not exist|is not available|is unavailable)/iu

type ErrorProbe = {
  statusCode?: unknown
  responseBody?: unknown
  message?: unknown
  lastError?: unknown
  cause?: unknown
}

const MAX_DEPTH = 5

/** True when the error says the chat endpoint does not serve the requested model. */
export const isModelUnavailableError = (error: unknown, depth = 0): boolean => {
  if (depth > MAX_DEPTH || error === null || typeof error !== "object") {
    return false
  }
  const e = error as ErrorProbe
  if (e.statusCode === 404) {
    return true
  }
  if (typeof e.statusCode === "number" && e.statusCode >= 400 && e.statusCode < 500) {
    const text = [e.message, e.responseBody].filter((t) => typeof t === "string").join(" ")
    if (MODEL_UNAVAILABLE_TEXT.test(text)) {
      return true
    }
  }
  return (
    isModelUnavailableError(e.lastError, depth + 1) || isModelUnavailableError(e.cause, depth + 1)
  )
}
