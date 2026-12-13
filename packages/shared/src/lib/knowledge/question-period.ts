/**
 * The period a question asks about, read from its own words: "траты 13–15
 * ноября", "калории 10 августа", "что решили в ноябре", "що я витратив
 * учора", "spending on November 13", "2026-11-13". Materials carry the date
 * their event happened (kl_ingest `occurredAt`), but no client passes a
 * `period` for a question typed by a person, so without this a question about a
 * day was answered from whatever ranked highest, whatever its date.
 *
 * Deterministic, no model call. Recognised, in Russian, Ukrainian and English:
 *
 *   - ISO dates (2026-11-13), and dd.mm or d.mm.yyyy (13.11, 5.11.2026); two
 *     or more of them make a range
 *   - a day or a day range with a month name: "13 ноября", "13–15 ноября",
 *     "с 13 по 15 ноября", "13 ноября – 2 декабря", "November 13–15, 2025"
 *   - a month name after a preposition or before a year: "в ноябре",
 *     "за ноябрь", "у листопаді", "in November", "ноябрь 2026" (a bare
 *     "Марта" is a name, not March)
 *   - today / yesterday / the day before, this or last week (Monday to Sunday),
 *     this or last month
 *
 * A date without a year is the latest such date not after `now`: asked in
 * December, "20 декабря" is last year's. Bounds are whole UTC days, inclusive:
 * day-dated material is stored at noon UTC, inside its day in any time zone.
 * Pure.
 */

export type QuestionPeriod = { readonly from: string; readonly to: string }

type Day = { y: number; m: number; d: number }

const MONTH_FORMS: readonly (readonly string[])[] = [
  ["январь", "января", "январе", "январю", "січень", "січня", "січні", "january", "jan"],
  ["февраль", "февраля", "феврале", "лютий", "лютого", "лютому", "february", "feb"],
  ["март", "марта", "марте", "березень", "березня", "березні", "march", "mar"],
  ["апрель", "апреля", "апреле", "квітень", "квітня", "квітні", "april", "apr"],
  ["май", "мая", "мае", "травень", "травня", "травні", "may"],
  ["июнь", "июня", "июне", "червень", "червня", "червні", "june", "jun"],
  ["июль", "июля", "июле", "липень", "липня", "липні", "july", "jul"],
  ["август", "августа", "августе", "серпень", "серпня", "серпні", "august", "aug"],
  [
    "сентябрь",
    "сентября",
    "сентябре",
    "вересень",
    "вересня",
    "вересні",
    "september",
    "sept",
    "sep",
  ],
  ["октябрь", "октября", "октябре", "жовтень", "жовтня", "жовтні", "october", "oct"],
  ["ноябрь", "ноября", "ноябре", "листопад", "листопада", "листопаді", "november", "nov"],
  ["декабрь", "декабря", "декабре", "грудень", "грудня", "грудні", "december", "dec"],
]

const MONTH_OF = new Map<string, number>(
  MONTH_FORMS.flatMap((forms, i) => forms.map((f): [string, number] => [f, i + 1])),
)
/** Every month form, longest first so "сентября" wins over "sep". */
const M = [...MONTH_OF.keys()].toSorted((a, b) => b.length - a.length).join("|")
const NOT_LETTER_BEFORE = String.raw`(?<![\p{L}\d])`
const NOT_LETTER_AFTER = String.raw`(?![\p{L}])`
const DAY = String.raw`(\d{1,2})(?:-?(?:го|е|th|st|nd|rd))?`
const TO = String.raw`\s*(?:-|по|до|to|until|through)\s*`
const YEAR = String.raw`(?:,?\s+(\d{4}))?`
const MONTH = `(${M})${NOT_LETTER_AFTER}`

/** "13 ноября – 2 декабря [2026]" */
const CROSS_MONTH = new RegExp(
  `${NOT_LETTER_BEFORE}${DAY}\\s+${MONTH}${TO}${DAY}\\s+${MONTH}${YEAR}`,
  "u",
)
/** "13–15 ноября [2026]", "с 13 по 15 ноября" */
const DAY_RANGE = new RegExp(`${NOT_LETTER_BEFORE}${DAY}${TO}${DAY}\\s+${MONTH}${YEAR}`, "u")
/** "13 ноября [2026]", "13th of November" */
const DAY_MONTH = new RegExp(`${NOT_LETTER_BEFORE}${DAY}\\s+(?:of\\s+)?${MONTH}${YEAR}`, "u")
/** "November 13[–15][, 2025]" */
const MONTH_DAY = new RegExp(
  `${NOT_LETTER_BEFORE}${MONTH}\\s+${DAY}(?:${TO}${DAY})?${YEAR}(?!\\d)`,
  "u",
)
/** "в ноябре [2026]", "за ноябрь", "у листопаді", "in November" — a bare month
 * word may be a name (Марта), so it needs a preposition or a year. */
const PREP_MONTH = new RegExp(
  `${NOT_LETTER_BEFORE}(?:в|во|за|у|на|с|со|по|до|от|від|з|із|протягом|in|during|for|since|until|of)\\s+${MONTH}${YEAR}`,
  "u",
)
const MONTH_YEAR = new RegExp(`${NOT_LETTER_BEFORE}${MONTH}\\s+(\\d{4})(?!\\d)`, "u")
const ISO_DATE = /(?<!\d)(\d{4})-(\d{2})-(\d{2})(?!\d)/gu
/** 13.11 or 13.11.2026 (5.11.2026 too); a yearless one needs a two-digit day, so
 * "контракт 1.11" stays a version, not 1 November. */
const DOTTED_DATE = /(?<![\d.])(?:(\d{2})\.(\d{2})|(\d{1,2})\.(\d{2})\.(\d{4}))(?![\d.])/gu

const RELATIVE: readonly { re: RegExp; unit: "day" | "week" | "month"; offset: number }[] = [
  { re: /(?<!\p{L})(?:позавчера|позавчора)(?!\p{L})/u, unit: "day", offset: -2 },
  { re: /(?<!\p{L})(?:вчера|вчора|учора|yesterday)(?!\p{L})/u, unit: "day", offset: -1 },
  { re: /(?<!\p{L})(?:сегодня|сьогодні|today)(?!\p{L})/u, unit: "day", offset: 0 },
  {
    re: /(?<!\p{L})(?:(?:прошл(?:ой|ую|ая|ый)|минул(?:ого|ому|ий))\s+(?:недел|тиж)\p{L}*|last week)/u,
    unit: "week",
    offset: -1,
  },
  {
    re: /(?<!\p{L})(?:(?:этой|эту|этот|цього|цьому|цей)\s+(?:недел|тиж)\p{L}*|this week)/u,
    unit: "week",
    offset: 0,
  },
  {
    re: /(?<!\p{L})(?:(?:прошл(?:ом|ый|ого)|минул(?:ого|ому|ий))\s+(?:месяц|місяц)\p{L}*|last month)/u,
    unit: "month",
    offset: -1,
  },
  {
    re: /(?<!\p{L})(?:(?:этом|этот|этого|цього|цьому|цей)\s+(?:месяц|місяц)\p{L}*|this month)/u,
    unit: "month",
    offset: 0,
  },
]

const utc = (day: Day): number => Date.UTC(day.y, day.m - 1, day.d)
const dayOf = (ms: number): Day => {
  const d = new Date(ms)
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() }
}
/** A real calendar day (no 31 November). */
const valid = (day: Day): boolean => {
  const back = dayOf(utc(day))
  return day.m >= 1 && day.m <= 12 && back.m === day.m && back.d === day.d
}
const lastDayOf = (y: number, m: number): number => dayOf(Date.UTC(y, m, 0)).d
const span = (from: Day, to: Day): QuestionPeriod => {
  return {
    from: new Date(utc(from)).toISOString(),
    to: new Date(utc(to) + 86_400_000 - 1).toISOString(),
  }
}
/** The year of a yearless date: this year, or last year when that is still ahead. */
const yearFor = (m: number, d: number, year: string | undefined, now: Date): number => {
  if (year !== undefined) {
    return Number(year)
  }
  const y = now.getUTCFullYear()
  return Date.UTC(y, m - 1, d) > now.getTime() ? y - 1 : y
}
const monthNo = (word: string | undefined): number => MONTH_OF.get(word ?? "") ?? 0

/** A range from two days; an end before its start falls in the next year. */
const range = (from: Day, to: Day): QuestionPeriod | null => {
  const end = utc(to) < utc(from) ? { ...to, y: to.y + 1 } : to
  return valid(from) && valid(end) ? span(from, end) : null
}

const fromNumericDates = (text: string, now: Date): QuestionPeriod | null => {
  const days: Day[] = [
    ...[...text.matchAll(ISO_DATE)].map((g) => {
      return { y: Number(g[1]), m: Number(g[2]), d: Number(g[3]) }
    }),
    ...[...text.matchAll(DOTTED_DATE)].map((g) => {
      const m = Number(g[2] ?? g[4])
      const d = Number(g[1] ?? g[3])
      return { y: yearFor(m, d, g[5], now), m, d }
    }),
  ].filter((day) => valid(day))
  if (days.length === 0) {
    return null
  }
  const sorted = days.toSorted((a, b) => utc(a) - utc(b))
  return span(sorted[0] as Day, sorted.at(-1) as Day)
}

const fromMonthWords = (text: string, now: Date): QuestionPeriod | null => {
  const cross = CROSS_MONTH.exec(text)
  if (cross !== null) {
    const m1 = monthNo(cross[2])
    const d1 = Number(cross[1])
    const y = yearFor(m1, d1, cross[5], now)
    return range({ y, m: m1, d: d1 }, { y, m: monthNo(cross[4]), d: Number(cross[3]) })
  }
  const dayRange = DAY_RANGE.exec(text)
  if (dayRange !== null) {
    const m = monthNo(dayRange[3])
    const d1 = Number(dayRange[1])
    const y = yearFor(m, d1, dayRange[4], now)
    return range({ y, m, d: d1 }, { y, m, d: Number(dayRange[2]) })
  }
  const dayMonth = DAY_MONTH.exec(text)
  if (dayMonth !== null) {
    const m = monthNo(dayMonth[2])
    const d = Number(dayMonth[1])
    const day = { y: yearFor(m, d, dayMonth[3], now), m, d }
    return valid(day) ? span(day, day) : null
  }
  const monthDay = MONTH_DAY.exec(text)
  if (monthDay !== null) {
    const m = monthNo(monthDay[1])
    const d1 = Number(monthDay[2])
    const y = yearFor(m, d1, monthDay[4], now)
    const d2 = monthDay[3] === undefined ? d1 : Number(monthDay[3])
    return range({ y, m, d: d1 }, { y, m, d: d2 })
  }
  const month = PREP_MONTH.exec(text) ?? MONTH_YEAR.exec(text)
  if (month !== null) {
    const m = monthNo(month[1])
    const y = yearFor(m, 1, month[2], now)
    return span({ y, m, d: 1 }, { y, m, d: lastDayOf(y, m) })
  }
  return null
}

const fromRelativeWords = (text: string, now: Date): QuestionPeriod | null => {
  const hit = RELATIVE.find((r) => r.re.test(text))
  if (hit === undefined) {
    return null
  }
  const today = dayOf(now.getTime())
  if (hit.unit === "day") {
    const day = dayOf(utc(today) + hit.offset * 86_400_000)
    return span(day, day)
  }
  if (hit.unit === "week") {
    // Monday to Sunday.
    const monday = utc(today) - ((now.getUTCDay() + 6) % 7) * 86_400_000
    const start = monday + hit.offset * 7 * 86_400_000
    return span(dayOf(start), dayOf(start + 6 * 86_400_000))
  }
  const first = dayOf(Date.UTC(today.y, today.m - 1 + hit.offset, 1))
  return span(first, { ...first, d: lastDayOf(first.y, first.m) })
}

/** The period the question names, or null when it names none. */
export const inferQuestionPeriod = (question: string, now: Date): QuestionPeriod | null => {
  const text = question.toLowerCase().replaceAll(/[‐‑‒–—―−]/gu, "-")
  return fromNumericDates(text, now) ?? fromMonthWords(text, now) ?? fromRelativeWords(text, now)
}
