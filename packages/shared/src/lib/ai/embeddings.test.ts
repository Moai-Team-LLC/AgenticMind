import { EMBEDDING_DIMENSIONS } from "@agenticmind/shared/database/schema/knowledge/_config"
import { afterEach, describe, expect, it } from "vitest"

import {
  createOpenAiProvider,
  DEFAULT_EMBED_BATCH_SIZE,
  embedInSlices,
  resolveEmbedBatchSize,
} from "./embeddings"

/** A schema-sized vector whose first value names the input it was made for. */
const vectorFor = (text: string): number[] => {
  const v = Array.from({ length: EMBEDDING_DIMENSIONS }, () => 0)
  v[0] = Number(text.replace("t", ""))
  return v
}

describe("resolveEmbedBatchSize", () => {
  it("uses the default when unset or blank", () => {
    expect(DEFAULT_EMBED_BATCH_SIZE).toBe(16)
    for (const raw of [undefined, "", "   "]) {
      expect(resolveEmbedBatchSize(raw)).toBe(16)
    }
  })

  it("accepts a whole number in range", () => {
    expect(resolveEmbedBatchSize("4")).toBe(4)
    expect(resolveEmbedBatchSize(" 64 ")).toBe(64)
  })

  it("refuses anything else instead of guessing", () => {
    for (const raw of ["0", "-1", "2.5", "abc", "4096"]) {
      expect(() => resolveEmbedBatchSize(raw)).toThrow(/EMBED_BATCH_SIZE/u)
    }
  })
})

describe("embedInSlices", () => {
  it("sends consecutive slices of at most the size and keeps input order", async () => {
    const seen: string[][] = []
    const texts = Array.from({ length: 40 }, (_, i) => `t${i}`)
    const rows = await embedInSlices(texts, 16, async (slice) => {
      seen.push(slice)
      return slice.map((t) => vectorFor(t))
    })
    expect(seen.map((s) => s.length)).toStrictEqual([16, 16, 8])
    expect(seen.flat()).toStrictEqual(texts)
    expect(rows.map((r) => r[0])).toStrictEqual(texts.map((_, i) => i))
  })

  it("fails when a slice comes back short instead of shifting vectors", async () => {
    const texts = ["t0", "t1", "t2"]
    await expect(
      embedInSlices(texts, 2, async (slice) => slice.slice(1).map((t) => vectorFor(t))),
    ).rejects.toThrow("embeddings: got 1 vectors for 2 inputs")
  })
})

describe("createOpenAiProvider.embedBatch", () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })

  it("splits a long material into requests of the batch size", async () => {
    const bodies: string[][] = []
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? init.body : "{}"
      const input = (JSON.parse(body) as { input: string[] }).input
      bodies.push(input)
      return Response.json({
        data: input.map((t) => {
          return { embedding: vectorFor(t) }
        }),
      })
    }) as typeof fetch
    const provider = createOpenAiProvider("bge-m3", "http://embed.test/v1", undefined, false, 16)
    const texts = Array.from({ length: 35 }, (_, i) => `t${i}`)
    const rows = await provider.embedBatch(texts)
    expect(bodies.map((b) => b.length)).toStrictEqual([16, 16, 3])
    expect(rows.map((r) => r[0])).toStrictEqual(texts.map((_, i) => i))
  })
})
