// oxlint-disable node/no-process-env
import { spawn } from "node:child_process"
import { once } from "node:events"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

/**
 * KNOWLEDGE_CHAT_MODEL is the ingest model: fact cards, the acceptance gate, and every
 * knowledge completion that names no model. Settings are read once, at import, and
 * `bun test` shares one module cache across files, so each case runs the probe in a
 * fresh process under its own environment. The probe stubs only `fetch` — no module
 * mock of `ai` (no-ai-module-mock.test.ts) — and reports the model each request carried.
 */

const REPO = fileURLToPath(new URL("../../../../../", import.meta.url))
const PROBE = fileURLToPath(new URL("llm-default-model.probe.ts", import.meta.url))
const IS_BUN = (globalThis as { Bun?: unknown }).Bun !== undefined

type ProbeResult = { resolved: string; sent: string[]; ok: boolean }

const runProbe = async (extra: Record<string, string>): Promise<ProbeResult> => {
  const args = IS_BUN ? [PROBE] : ["--import", "tsx", PROBE]
  const child = spawn(process.execPath, args, {
    cwd: REPO,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      SKIP_VALIDATION: "true",
      ...extra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  let stderr = ""
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8")
  })
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8")
  })
  const timer = setTimeout(() => {
    child.kill("SIGKILL")
  }, 30_000)
  const [code] = (await once(child, "exit")) as [number | null]
  clearTimeout(timer)
  expect(code, `probe exited ${String(code)}: ${stderr.slice(0, 400)}`).toBe(0)
  // The AI SDK may log warnings to stdout first; the probe prints its result last.
  const last = stdout.trimEnd().split("\n").at(-1) ?? ""
  expect(last.startsWith("{"), `probe printed no result line: ${stdout.slice(0, 400)}`).toBe(true)
  return JSON.parse(last) as ProbeResult
}

describe("KNOWLEDGE_CHAT_MODEL — the model ingest completions are sent to", () => {
  it("sends cards and other unnamed completions to the model set in the environment", async () => {
    const r = await runProbe({ KNOWLEDGE_CHAT_MODEL: "openrouter/openai/gpt-6.1-terra" })
    expect(r).toEqual({
      resolved: "openrouter/openai/gpt-6.1-terra",
      sent: [
        "openrouter/openai/gpt-6.1-terra",
        "openrouter/openai/gpt-6.1-terra",
        "probe-own-model",
      ],
      ok: true,
    })
  }, 40_000)

  it("falls back to gpt-4o when the variable is not set", async () => {
    const r = await runProbe({})
    expect(r).toEqual({
      resolved: "gpt-4o",
      sent: ["gpt-4o", "gpt-4o", "probe-own-model"],
      ok: true,
    })
  }, 40_000)
})
