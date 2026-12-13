/**
 * The language a kl_ask_global answer is written in. The synthesis model follows
 * the language of its sources unless told otherwise, so a Russian question over
 * English-ish notes came back in English. The question's script decides,
 * deterministically, with no model call:
 *
 *   - Cyrillic letters outnumber Latin ones, and one of і ї є ґ appears → Ukrainian
 *   - Cyrillic letters outnumber Latin ones otherwise                  → Russian
 *   - anything else (Latin, digits only, other scripts)               → null: the
 *     prompt keeps "the language of the question"
 *
 * Counting letters (not "any Cyrillic") keeps "What did Алекс decide?" an English
 * question and "Какой MRR у Unlock?" a Russian one. Pure.
 */

import { POLICY_BLOCK_MESSAGE } from "@agenticmind/shared/lib/knowledge/answer-policy"

export type AnswerLanguage = "Russian" | "Ukrainian"

const CYRILLIC_LETTER = /\p{Script=Cyrillic}/gu
const LATIN_LETTER = /\p{Script=Latin}/gu
/** Letters Ukrainian has and Russian does not. */
const UKRAINIAN_LETTER = /[іїєґІЇЄҐ]/u

const count = (text: string, re: RegExp): number => text.match(re)?.length ?? 0

/** The language the question is written in, when its script says so; else null. */
export const detectAnswerLanguage = (question: string): AnswerLanguage | null => {
  const cyrillic = count(question, CYRILLIC_LETTER)
  if (cyrillic === 0 || cyrillic <= count(question, LATIN_LETTER)) {
    return null
  }
  return UKRAINIAN_LETTER.test(question) ? "Ukrainian" : "Russian"
}

/**
 * The explicit instruction every synthesis prompt carries for a detected
 * language — in the system prompt and again right before "Answer:", where it
 * outweighs a page of English sources. Empty for null: the prompt is unchanged.
 */
export const answerLanguageInstruction = (language: AnswerLanguage | null): string =>
  language === null
    ? ""
    : `Answer in ${language}. Write the whole answer in ${language}, also when the sources are in another language or say nothing on the question; keep names, product names, acronyms and quotations verbatim.`

/** Fixed texts the engine answers with instead of the model's. */
export type FixedAnswer = "unsafe" | "policy_block"

const FIXED_ANSWERS: Record<FixedAnswer, Record<AnswerLanguage | "English", string>> = {
  unsafe: {
    English: "I couldn't produce a safe answer for that.",
    Russian: "Не удалось составить безопасный ответ на этот вопрос.",
    Ukrainian: "Не вдалося скласти безпечну відповідь на це питання.",
  },
  policy_block: {
    English: POLICY_BLOCK_MESSAGE,
    Russian:
      "Не могу дать на это ответ, достаточно подкреплённый источниками: так требует политика ответов этой установки.",
    Ukrainian:
      "Не можу дати на це відповідь, достатньо підкріплену джерелами: так вимагає політика відповідей цього розгортання.",
  },
}

/** A fixed answer in the question's language (English when none was detected). */
export const fixedAnswer = (kind: FixedAnswer, language: AnswerLanguage | null): string =>
  FIXED_ANSWERS[kind][language ?? "English"]
