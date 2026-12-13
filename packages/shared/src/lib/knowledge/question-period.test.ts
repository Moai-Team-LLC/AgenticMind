import { inferQuestionPeriod } from "@agenticmind/shared/lib/knowledge/question-period"
import { describe, expect, it } from "vitest"

/**
 * Review of mind-sync#1: materials carry the date their event happened, but no
 * client passed a period for a question a person types, so "траты 13–15 ноября"
 * was answered from whatever ranked highest. The question's own words name it.
 */

/** Monday 14 December 2026, 10:00 UTC. */
const NOW = new Date("2026-12-14T10:00:00.000Z")
const day = (d: string) => {
  return { from: `${d}T00:00:00.000Z`, to: `${d}T23:59:59.999Z` }
}
const days = (from: string, to: string) => {
  return { from: `${from}T00:00:00.000Z`, to: `${to}T23:59:59.999Z` }
}

describe("inferQuestionPeriod", () => {
  it.each([
    ["Сколько я потратил 13–15 ноября?", days("2026-11-13", "2026-11-15")],
    ["Сколько калорий я съел 10 августа?", day("2026-08-10")],
    ["Что было с 13 по 15 ноября?", days("2026-11-13", "2026-11-15")],
    ["Траты 28 ноября – 2 декабря", days("2026-11-28", "2026-12-02")],
    ["Траты 28 декабря - 3 января", days("2025-12-28", "2026-01-03")],
    ["Какой MRR у Unlock в ноябре?", days("2026-11-01", "2026-11-30")],
    ["Что решили за февраль 2025?", days("2025-02-01", "2025-02-28")],
    ["Що я витратив у листопаді?", days("2026-11-01", "2026-11-30")],
    ["Скільки калорій 10 серпня?", day("2026-08-10")],
    ["What did I spend on November 13?", day("2026-11-13")],
    ["Spending November 13-15, 2025", days("2025-11-13", "2025-11-15")],
    ["Spending on the 13th of November", day("2026-11-13")],
    ["What happened in May?", days("2026-05-01", "2026-05-31")],
    ["Траты 2026-11-13", day("2026-11-13")],
    ["Траты с 2026-11-13 по 2026-11-15", days("2026-11-13", "2026-11-15")],
    ["Траты 13.11.2026", day("2026-11-13")],
    ["Траты 13.11", day("2026-11-13")],
    ["Траты 20 декабря", day("2025-12-20")],
    ["Что я ел вчера?", day("2026-12-13")],
    ["Що я їв учора?", day("2026-12-13")],
    ["Что сегодня в календаре?", day("2026-12-14")],
    ["Сколько я потратил на прошлой неделе?", days("2026-12-07", "2026-12-13")],
    ["Скільки я витратив минулого тижня?", days("2026-12-07", "2026-12-13")],
    ["Траты в прошлом месяце", days("2026-11-01", "2026-11-30")],
    ["What did I eat this week?", days("2026-12-14", "2026-12-20")],
  ])("%s", (question, expected) => {
    expect(inferQuestionPeriod(question, NOW)).toEqual(expected)
  })

  it.each([
    "Что сказала Марта?",
    "Что решили по AgenticMind?",
    "Что нового в контракте 1.11?",
    "Сколько стоит 1.5 часа работы?",
    "May I see the notes?",
    "Траты 31 ноября",
    "Какой MRR у Unlock?",
  ])("%s → no period", (question) => {
    expect(inferQuestionPeriod(question, NOW)).toBeNull()
  })
})
