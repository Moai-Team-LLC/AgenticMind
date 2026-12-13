// oxlint-disable-next-line import/no-unassigned-import -- side-effect import; must run before settings
import "@agenticmind/shared/lib/knowledge/_test-env"
import type { Source } from "@agenticmind/shared/lib/knowledge/synth"

import {
  answerLanguageInstruction,
  answerLanguageKey,
  detectAnswerLanguage,
  fixedAnswer,
  questionScript,
} from "@agenticmind/shared/lib/knowledge/answer-language"
import { POLICY_BLOCK_MESSAGE } from "@agenticmind/shared/lib/knowledge/answer-policy"
import {
  buildPromptWithGraphContext,
  buildSystemPromptWithContext,
  SOURCE_ORIGIN_CARD,
  SOURCE_ORIGIN_CHUNK,
  SYSTEM_PROMPT,
} from "@agenticmind/shared/lib/knowledge/synth"
import { describe, expect, it } from "vitest"

/**
 * A Russian question over English-ish sources came back in English: the system
 * prompt said "Answer in clear English". The question's script now decides the
 * answer's language, and every synthesis prompt says it explicitly.
 */

describe("detectAnswerLanguage", () => {
  it.each([
    ["Сколько длится экспорт?", "Russian"],
    ["Скільки триває експорт?", "Ukrainian"],
    ["Що вирішили на зустрічі з Ґрантом?", "Ukrainian"],
    ["Какой MRR у Unlock в ноябре?", "Russian"],
    ["How long does the export take?", null],
    ["What did Алекс decide?", null],
    ["Wie lange dauert der Export?", null],
    ["2026-10-14?", null],
  ])("%s → %s", (question, expected) => {
    expect(detectAnswerLanguage(question)).toBe(expected)
  })

  // Review of #142: the language was counted by letters, so a short question
  // carrying a product name lost it, and a quoted Ukrainian title or a Ukrainian
  // question without і/ї/є/ґ got the wrong one. Words decide now.
  it.each([
    ["Какой MRR у Unlock?", "Russian"],
    ["Что с Unlock?", "Russian"],
    ["Что решили по AgenticMind?", "Russian"],
    ["Что сказала Ника про «Архівувати курс»?", "Russian"],
    ['Что сказала Ника про "Архівувати курс"?', "Russian"],
    ["Хто такий Олег?", "Ukrainian"],
    ["Що з бюджетом?", "Ukrainian"],
    ["Скільки коштує п'ять підписок?", "Ukrainian"],
    ["Дедлайн по Unlock?", null],
  ])("%s → %s", (question, expected) => {
    expect(detectAnswerLanguage(question)).toBe(expected)
  })
})

describe("questionScript and the cache key", () => {
  it.each([
    ["Что с Unlock?", "cyrillic"],
    ["Дедлайн по Unlock?", "cyrillic"],
    ["What was decided about AgenticMind?", "latin"],
    ["What did Алекс decide?", "latin"],
    ["2026-10-14?", "other"],
  ])("%s → %s", (question, expected) => {
    expect(questionScript(question)).toBe(expected)
  })

  it("a Latin question never shares a cache key with a Cyrillic one", () => {
    const english = answerLanguageKey("What was decided about AgenticMind?")
    for (const cyrillic of [
      "Что решили по AgenticMind?",
      "Дедлайн по AgenticMind?",
      "Що вирішили по AgenticMind?",
    ]) {
      expect(answerLanguageKey(cyrillic), cyrillic).not.toBe(english)
    }
    expect(answerLanguageKey("Что решили по Unlock?")).toBe(
      answerLanguageKey("Сколько стоит Unlock?"),
    )
    expect(answerLanguageKey("Что решили по Unlock?")).not.toBe(
      answerLanguageKey("Що вирішили по Unlock?"),
    )
  })
})

describe("answer language in the synthesis prompts", () => {
  const source = (over: Partial<Source>): Source => {
    return {
      number: 1,
      chunkId: "c1",
      materialId: "m1",
      title: "Weekly sync",
      body: "The export takes ten minutes.",
      score: 1,
      updatedAt: null,
      origin: SOURCE_ORIGIN_CHUNK,
      ...over,
    }
  }
  const paths: [string, Source[]][] = [
    ["chunk sources (synth)", [source({})]],
    ["a card source (card_synth)", [source({ origin: SOURCE_ORIGIN_CARD, chunkId: "card-1" })]],
    ["no sources (abstention)", []],
  ]

  it.each(paths)("Russian and Ukrainian questions name their language: %s", (_path, sources) => {
    for (const [question, language] of [
      ["Сколько длится экспорт?", "Russian"],
      ["Скільки триває експорт?", "Ukrainian"],
    ] as const) {
      const detected = detectAnswerLanguage(question)
      expect(detected).toBe(language)
      const user = buildPromptWithGraphContext(question, sources, [], detected)
      const system = buildSystemPromptWithContext({ intent: "weekly digest" }, detected)
      expect(user).toContain(`Answer in ${language}.`)
      expect(user.endsWith(`${answerLanguageInstruction(detected)}\n\nAnswer:`)).toBe(true)
      expect(system).toContain(`Answer in ${language}.`)
      expect(system).toContain("- goal: weekly digest")
    }
  })

  it("an English question keeps the prompt as it was, minus the forced English", () => {
    const user = buildPromptWithGraphContext(
      "How long does the export take?",
      [source({})],
      [],
      null,
    )
    expect(user).toBe(
      "Sources:\n[1] Weekly sync\nThe export takes ten minutes.\n\nQuestion: How long does the export take?\n\nAnswer:",
    )
    expect(buildSystemPromptWithContext(null, null)).toBe(SYSTEM_PROMPT)
    expect(SYSTEM_PROMPT).toContain("Answer in the language of the question")
    expect(SYSTEM_PROMPT).not.toContain("Answer in clear English")
  })

  it("fixed answers follow the question's language; English stays the policy text", () => {
    expect(fixedAnswer("policy_block", null)).toBe(POLICY_BLOCK_MESSAGE)
    expect(fixedAnswer("policy_block", "Russian")).toMatch(/^Не могу/u)
    expect(fixedAnswer("unsafe", "Ukrainian")).toMatch(/^Не вдалося/u)
    expect(answerLanguageInstruction(null)).toBe("")
  })
})
