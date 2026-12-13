/**
 * The language a kl_ask_global answer is written in. The synthesis model follows
 * the language of its sources unless told otherwise, so a Russian question over
 * English-ish notes came back in English. The question's words decide,
 * deterministically, with no model call.
 *
 * Script (questionScript): a question with at least one Cyrillic word of two or
 * more letters is Cyrillic — "Что с Unlock?", "Какой MRR у Unlock?" — however
 * many Latin product names and acronyms it carries. The one exception keeps
 * "What did Алекс decide?" Latin: every Cyrillic word is a capitalised name
 * inside a sentence that has lowercase Latin words.
 *
 * Language (detectAnswerLanguage), for a Cyrillic question only, outside quoted
 * text («…», "…", „…“, “…”) so a quoted Ukrainian title does not make a Russian
 * question Ukrainian:
 *
 *   1. a letter only Russian has (ы э ё ъ)                     → Russian
 *   2. a letter only Ukrainian has (і ї є ґ), or an apostrophe
 *      inside a Cyrillic word (п'ять)                           → Ukrainian
 *   3. a common word only one of the two has (что / що,
 *      какой / який, кто / хто …), and none of the other's     → that language
 *   4. otherwise                                               → null
 *
 * null means no forced instruction: the prompt keeps "the language of the
 * question". The answer cache keys on the script and the language together
 * (answerLanguageKey), so an answer cached for a Latin question is never served
 * to a Cyrillic one, whichever language either turned out to be. Pure.
 */

import { POLICY_BLOCK_MESSAGE } from "@agenticmind/shared/lib/knowledge/answer-policy"

export type AnswerLanguage = "Russian" | "Ukrainian"
export type QuestionScript = "cyrillic" | "latin" | "other"

/** A word: letters (and marks), with apostrophes allowed inside (п'ять, don't). */
const WORD = /[\p{L}\p{M}]+(?:['’ʼ][\p{L}\p{M}]+)*/gu
const APOSTROPHES = /['’ʼ]/gu
const CYRILLIC_ONLY = /^\p{Script=Cyrillic}+$/u
const LATIN_ONLY = /^\p{Script=Latin}+$/u
/** Quoted text: a title or phrase cited in another language. */
const QUOTED = /«[^»]*»|„[^“”]*[“”]|“[^”]*”|"[^"]*"/gu
/** Letters Russian has and Ukrainian does not. */
const RUSSIAN_LETTER = /[ыэёъЫЭЁЪ]/u
/** Letters Ukrainian has and Russian does not. */
const UKRAINIAN_LETTER = /[іїєґІЇЄҐ]/u
/** Ukrainian writes an apostrophe where Russian writes ъ (п'ять, сім'я). */
const UKRAINIAN_APOSTROPHE = /\p{Script=Cyrillic}['’ʼ]\p{Script=Cyrillic}/u

/** Common words Russian has and Ukrainian does not (letters 1–2 catch the rest). */
const RUSSIAN_WORDS: ReadonlySet<string> = new Set([
  "что",
  "чего",
  "чем",
  "кто",
  "как",
  "какой",
  "какая",
  "какое",
  "какие",
  "каких",
  "каким",
  "какую",
  "каком",
  "где",
  "когда",
  "почему",
  "зачем",
  "сколько",
  "его",
  "она",
  "они",
  "мне",
  "меня",
  "или",
  "нет",
  "есть",
  "сейчас",
  "сегодня",
  "вчера",
  "из",
  "также",
  "только",
  "очень",
  "можно",
  "нужно",
  "надо",
  "будет",
  "был",
  "сказал",
  "сделал",
  "сделали",
  "решили",
  "мой",
  "такой",
  "такая",
  "такое",
  "такие",
  "всего",
  "еще",
  "после",
  "между",
  "если",
])

/** Common words Ukrainian has and Russian does not. */
const UKRAINIAN_WORDS: ReadonlySet<string> = new Set([
  "що",
  "хто",
  "як",
  "який",
  "яка",
  "яке",
  "яких",
  "яким",
  "яку",
  "коли",
  "чому",
  "це",
  "цей",
  "ця",
  "цього",
  "цьому",
  "був",
  "була",
  "було",
  "були",
  "вона",
  "вони",
  "його",
  "ми",
  "ви",
  "або",
  "чи",
  "вже",
  "також",
  "дуже",
  "можна",
  "треба",
  "такий",
  "така",
  "таке",
  "сказав",
  "зробили",
  "щоб",
  "якщо",
  "буде",
  "ще",
  "вчора",
])

const wordsOf = (text: string): string[] => text.match(WORD) ?? []
const lettersOf = (word: string): string => word.replaceAll(APOSTROPHES, "")
const isCyrillicWord = (word: string): boolean => CYRILLIC_ONLY.test(lettersOf(word))
const isLatinWord = (word: string): boolean => LATIN_ONLY.test(lettersOf(word))
const isCapitalised = (word: string): boolean => {
  const first = word.charAt(0)
  return first !== first.toLowerCase()
}

/** Cyrillic words of two or more letters (a lone "у", "с", "и" does not decide). */
const cyrillicWords = (words: readonly string[]): string[] =>
  words.filter((w) => isCyrillicWord(w) && Array.from(lettersOf(w)).length >= 2)

/** The script a question is written in, by its words (see the module comment). */
export const questionScript = (question: string): QuestionScript => {
  const words = wordsOf(question)
  const cyrillic = cyrillicWords(words)
  if (cyrillic.length > 0) {
    const lowercaseLatin = words.some((w) => isLatinWord(w) && w === w.toLowerCase())
    const onlyNames = words.every((w, i) => !cyrillic.includes(w) || (i > 0 && isCapitalised(w)))
    return lowercaseLatin && onlyNames ? "latin" : "cyrillic"
  }
  return words.some((w) => isLatinWord(w)) ? "latin" : "other"
}

/** The language the question is written in, when its words say so; else null. */
export const detectAnswerLanguage = (question: string): AnswerLanguage | null => {
  if (questionScript(question) !== "cyrillic") {
    return null
  }
  const unquoted = question.replaceAll(QUOTED, " ")
  const text = cyrillicWords(wordsOf(unquoted)).length > 0 ? unquoted : question
  if (RUSSIAN_LETTER.test(text)) {
    return "Russian"
  }
  if (UKRAINIAN_LETTER.test(text) || UKRAINIAN_APOSTROPHE.test(text)) {
    return "Ukrainian"
  }
  const words = wordsOf(text).map((w) => w.toLowerCase())
  const russian = words.some((w) => RUSSIAN_WORDS.has(w))
  const ukrainian = words.some((w) => UKRAINIAN_WORDS.has(w))
  if (russian !== ukrainian) {
    return russian ? "Russian" : "Ukrainian"
  }
  return null
}

/**
 * What the answer cache keys a question's language on: its script and its
 * detected language together. Two questions share cached answers only when both
 * match, so a Latin question's answer never reaches a Cyrillic question (also
 * one whose language stays undetected), and Russian and Ukrainian stay apart.
 */
export const answerLanguageKey = (question: string): string =>
  `${questionScript(question)}:${detectAnswerLanguage(question) ?? "-"}`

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
