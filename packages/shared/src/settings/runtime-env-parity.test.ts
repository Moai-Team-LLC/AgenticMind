import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

// t3-env takes values only from `runtimeEnv`. A key declared under `server` but missing
// there is always undefined: setting it in the environment silently does nothing, and the
// zod default (or nothing) applies. CHAT_STRUCTURED_OUTPUTS was dead this way. Every key a
// settings module declares must also be passed through its runtimeEnv.

const dir = import.meta.dirname
const modules = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))

const keysIn = (block: string): string[] =>
  [...block.matchAll(/^\s+([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1] ?? "")

describe("settings modules pass every declared key through runtimeEnv", () => {
  it("finds settings modules to check", () => {
    expect(modules.length, `modules: ${modules.join(", ")}`).toBeGreaterThan(0)
  })

  for (const file of modules) {
    it(file, () => {
      const src = readFileSync(join(dir, file), "utf8")
      const serverAt = src.indexOf("server: {")
      const runtimeAt = src.indexOf("runtimeEnv:")
      expect(serverAt, "a createEnv `server` block").toBeGreaterThan(-1)
      expect(runtimeAt, "a `runtimeEnv` block after it").toBeGreaterThan(serverAt)
      const declared = keysIn(src.slice(serverAt, runtimeAt))
      const passed = new Set(keysIn(src.slice(runtimeAt)))
      expect(declared.length, `declared: ${declared.join(", ")}`).toBeGreaterThan(0)
      expect(declared.filter((key) => !passed.has(key))).toEqual([])
    })
  }
})
