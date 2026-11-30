// oxlint-disable node/no-process-env
// oxlint-disable import/no-unassigned-import
import "@agenticmind/shared/lib/knowledge/_test-env"
import type * as RtRoleHelper from "@agenticmind/shared/database/_test-rt-role"

import { spawn } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { once } from "node:events"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

/**
 * The token scripts shipped in the server image, run as real processes under a
 * production-shaped runtime login. The token itself must never reach stdout or
 * stderr: it lives only in the 0600 file named by --out.
 */

const DB_URL = process.env.DATABASE_URL ?? ""
const SERVER_DIR = fileURLToPath(new URL("..", import.meta.url))
const ROLE = "rt_token_scripts_test"

type Run = { code: number | null; stdout: string; stderr: string }

const runScript = async (
  script: "mint-token" | "revoke-token",
  args: string[],
  env: Record<string, string>,
): Promise<Run> => {
  const child = spawn(process.execPath, [`scripts/${script}.ts`, ...args], {
    cwd: SERVER_DIR,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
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
  return { code, stdout, stderr }
}

describe.skipIf(DB_URL === "")("mint-token and revoke-token (runtime login)", () => {
  const TENANT = randomUUID()
  const PRINCIPAL = randomUUID()
  const LABEL = `token-scripts-${randomUUID().slice(0, 8)}`
  const SECRET = randomBytes(32).toString("hex")
  let admin: Pool
  let rtHelper: typeof RtRoleHelper
  let env: Record<string, string>
  let dir = ""

  const rowsByLabel = async (): Promise<
    { jti: string; tenant: string; user: string; scopes: string[]; revoked: boolean }[]
  > => {
    const res = await admin.query<{
      jti: string
      tenant: string
      user: string
      scopes: string[]
      revoked: boolean
    }>(
      `select jti, tenant_id::text as tenant, user_uuid as user, scopes,
              revoked_at is not null as revoked
         from mcp_tokens where label = $1 order by created_at`,
      [LABEL],
    )
    return res.rows
  }

  beforeAll(async () => {
    rtHelper = await import("@agenticmind/shared/database/_test-rt-role")
    admin = new Pool({ connectionString: DB_URL, max: 2 })
    const rtUrl = await rtHelper.provisionRtRole(admin, ROLE)
    env = { DATABASE_URL: rtUrl, AUTH_SECRET: SECRET, SKIP_VALIDATION: "true" }
    dir = await mkdtemp(path.join(tmpdir(), "token-scripts-"))
  }, 30_000)

  afterAll(async () => {
    await admin.query("delete from mcp_tokens where label = $1", [LABEL])
    await rtHelper.dropRtRole(admin, ROLE)
    await admin.end()
    await rm(dir, { recursive: true, force: true })
  })

  it("refuses to mint without a tenant, without --out, or with an unknown scope", async () => {
    const out = path.join(dir, "refused.token")
    const noTenant = await runScript("mint-token", ["--out", out, "--label", LABEL], env)
    expect(noTenant.code, noTenant.stderr).toBe(2)
    expect(noTenant.stderr).toContain("--tenant <uuid> is required")
    const noOut = await runScript("mint-token", ["--tenant", TENANT, "--label", LABEL], env)
    expect(noOut.code, noOut.stderr).toBe(2)
    expect(noOut.stderr).toContain("--out <file> is required")
    const badScope = await runScript(
      "mint-token",
      ["--tenant", TENANT, "--out", out, "--scopes", "knowledge:read,knowledge:everything"],
      env,
    )
    expect(badScope.code, badScope.stderr).toBe(2)
    expect(badScope.stderr).toContain("unknown scope(s): knowledge:everything")
    await expect(stat(out)).rejects.toThrow()
    expect(await rowsByLabel()).toEqual([])
  })

  it("mints into a new 0600 file only; the token is never printed", async () => {
    const out = path.join(dir, "write.token")
    const run = await runScript(
      "mint-token",
      [
        "--tenant",
        TENANT,
        "--principal",
        PRINCIPAL,
        "--scopes",
        "knowledge:read,knowledge:write",
        "--label",
        LABEL,
        "--ttl-days",
        "2",
        "--out",
        out,
      ],
      env,
    )
    expect(run.code, run.stderr).toBe(0)
    console.log(`[token-scripts] ${run.stdout.trim()}`)
    const token = (await readFile(out, "utf8")).trim()
    expect(token.split(".")).toHaveLength(3)
    expect(run.stdout).not.toContain(token)
    expect(run.stderr).not.toContain(token)
    expect(run.stdout.trim().split("\n")).toHaveLength(1)
    const mode = (await stat(out)).mode.toString(8).slice(-3)
    expect(mode).toBe("600")

    const rows = await rowsByLabel()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      tenant: TENANT,
      user: PRINCIPAL,
      scopes: ["knowledge:read", "knowledge:write"],
      revoked: false,
    })
    expect(run.stdout.trim()).toMatch(
      new RegExp(`^minted jti=${rows[0]?.jti} tenant=${TENANT} principal=${PRINCIPAL} `, "u"),
    )
  })

  it("never overwrites an existing file", async () => {
    const out = path.join(dir, "existing.token")
    await writeFile(out, "keep me\n", { mode: 0o600 })
    const before = await rowsByLabel()
    const run = await runScript(
      "mint-token",
      ["--tenant", TENANT, "--out", out, "--label", LABEL],
      env,
    )
    expect(run.code, run.stderr).toBe(2)
    expect(run.stderr).toContain("EEXIST")
    expect(await readFile(out, "utf8")).toBe("keep me\n")
    expect(await rowsByLabel()).toEqual(before)
  })

  it("removes the file when the token cannot be registered", async () => {
    const out = path.join(dir, "unregistered.token")
    const unreachable = { ...env, DATABASE_URL: "postgres://nobody:nothing@127.0.0.1:1/none" }
    const run = await runScript(
      "mint-token",
      ["--tenant", TENANT, "--out", out, "--label", LABEL],
      unreachable,
    )
    expect(run.code, run.stderr).toBe(1)
    expect(run.stderr).toContain(`registration failed, ${out} removed`)
    await expect(stat(out)).rejects.toThrow()
  })

  it("revokes by jti, reports already revoked and unknown ones", async () => {
    const [row] = await rowsByLabel()
    const jti = row?.jti ?? ""
    expect(jti).not.toBe("")
    const first = await runScript("revoke-token", ["--jti", jti, "--reason", "test"], env)
    expect(first.code, first.stderr).toBe(0)
    expect(first.stdout).toBe(`revoked jti=${jti}\n`)
    expect((await rowsByLabel())[0]?.revoked).toBe(true)

    const again = await runScript("revoke-token", ["--jti", jti], env)
    expect(again.code, again.stderr).toBe(0)
    expect(again.stdout).toBe(`already_revoked jti=${jti}\n`)

    const missing = randomUUID()
    const mixed = await runScript("revoke-token", ["--jti", `${jti},${missing}`], env)
    expect(mixed.code, mixed.stderr).toBe(1)
    expect(mixed.stdout).toBe(`already_revoked jti=${jti}\nunknown jti=${missing}\n`)

    const bad = await runScript("revoke-token", ["--jti", "not-a-uuid"], env)
    expect(bad.code, bad.stderr).toBe(2)
    const none = await runScript("revoke-token", [], env)
    expect(none.code, none.stderr).toBe(2)
  })
})
