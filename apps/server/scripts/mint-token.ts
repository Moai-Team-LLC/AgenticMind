/**
 * Mint an MCP bearer token for one tenant, inside the server image.
 *
 *   bun scripts/mint-token.ts --tenant <uuid> --out <file> \
 *     [--principal <uuid>] [--scopes a,b] [--label <text>] [--ttl-days <n>]
 *
 * - `--tenant` is required: a token always belongs to exactly one tenant.
 * - `--out` is required: the token is written ONLY to that file, created new
 *   (it must not exist) with mode 0600, before the token row is registered. If
 *   registration fails the file is removed. The token never goes to stdout or
 *   stderr; stdout gets one line: `minted jti=… tenant=… …`.
 * - `--scopes` defaults to read-only `knowledge:read`; unknown scopes are refused.
 *
 * Needs DATABASE_URL and AUTH_SECRET (the same signing secret as the server).
 * Exit codes: 0 minted, 1 failed, 2 bad arguments or configuration.
 */
import { createClient } from "@agenticmind/shared/database/client"
import { issueMcpToken } from "@agenticmind/shared/database/query/knowledge/mcp-tokens"
import { AUDIT_WRITE_SCOPE } from "@agenticmind/shared/lib/audit/hook-event"
import { KNOWLEDGE_SCOPES } from "@agenticmind/shared/lib/knowledge/mcp-scopes"
import { databaseSettings } from "@agenticmind/shared/settings/database-settings"
import { randomUUID } from "node:crypto"
import { open, unlink } from "node:fs/promises"
import { parseArgs } from "node:util"

import { mintMcpToken } from "@/server/lib/mcp-jwt"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u
const ALLOWED_SCOPES = new Set<string>([...KNOWLEDGE_SCOPES, AUDIT_WRITE_SCOPE])
const MAX_TTL_DAYS = 3650

const fail = (code: number, message: string): never => {
  console.error(`mint-token: ${message}`)
  process.exit(code)
}

type MintArgs = {
  tenant: string
  out: string
  principal: string
  scopes: string[]
  label: string
  ttlDays: number
}

const parse = (argv: string[]): MintArgs => {
  let values: Record<string, string | undefined>
  try {
    ;({ values } = parseArgs({
      args: argv,
      options: {
        tenant: { type: "string" },
        out: { type: "string" },
        principal: { type: "string" },
        scopes: { type: "string" },
        label: { type: "string" },
        "ttl-days": { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }))
  } catch (error: unknown) {
    return fail(2, error instanceof Error ? error.message : String(error))
  }
  const tenant = (values.tenant ?? "").trim().toLowerCase()
  if (!UUID.test(tenant)) {
    return fail(2, "--tenant <uuid> is required")
  }
  const out = values.out ?? ""
  if (out === "") {
    return fail(2, "--out <file> is required (the token is never printed)")
  }
  const principal = (values.principal ?? randomUUID()).trim().toLowerCase()
  if (!UUID.test(principal)) {
    return fail(2, "--principal must be a uuid")
  }
  const scopes = [
    ...new Set(
      (values.scopes ?? "knowledge:read")
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s !== ""),
    ),
  ]
  const unknown = scopes.filter((s) => !ALLOWED_SCOPES.has(s))
  if (scopes.length === 0 || unknown.length > 0) {
    return fail(2, `unknown scope(s): ${unknown.join(",") || "(none given)"}`)
  }
  const ttlRaw = values["ttl-days"] ?? "30"
  const ttlDays = Number(ttlRaw)
  if (!/^\d+$/u.test(ttlRaw) || ttlDays < 1 || ttlDays > MAX_TTL_DAYS) {
    return fail(2, `--ttl-days must be an integer from 1 to ${MAX_TTL_DAYS}`)
  }
  return { tenant, out, principal, scopes, label: values.label ?? "mint-token", ttlDays }
}

const closeWithin = async (end: () => Promise<void>, ms: number): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      end(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const removeQuietly = async (path: string): Promise<void> => {
  try {
    await unlink(path)
  } catch {
    // Already gone; nothing to clean up.
  }
}

const register = async (args: MintArgs, jti: string, expiresAt: Date): Promise<string | null> => {
  const db = createClient(databaseSettings.DATABASE_URL)
  try {
    const res = await issueMcpToken({
      tx: db,
      jti,
      userUuid: args.principal,
      label: args.label,
      expiresAt,
      scopes: args.scopes,
      tenantId: args.tenant,
    })
    return res.isErr() ? res.error.message : null
  } finally {
    const pool = (db as unknown as { $client: { end: () => Promise<void> } }).$client
    await closeWithin(async () => pool.end(), 5000)
  }
}

const main = async (): Promise<number> => {
  const args = parse(process.argv.slice(2))
  const minted = await mintMcpToken({ userUuid: args.principal, ttlDays: args.ttlDays })
  if (minted === null) {
    return fail(2, "AUTH_SECRET is unset")
  }

  // The file exists before the token is valid: a registered token always has
  // its one copy on disk, and any failure before registration removes the file.
  let file: Awaited<ReturnType<typeof open>>
  try {
    file = await open(args.out, "wx", 0o600)
  } catch (error: unknown) {
    return fail(2, `cannot create ${args.out}: ${(error as { code?: string }).code ?? "error"}`)
  }
  let registered = false
  try {
    try {
      await file.chmod(0o600)
      await file.writeFile(`${minted.token}\n`, "utf8")
    } finally {
      await file.close()
    }
    const problem = await register(args, minted.jti, minted.expiresAt)
    if (problem !== null) {
      console.error(`mint-token: registration failed, ${args.out} removed: ${problem}`)
      return 1
    }
    registered = true
  } finally {
    if (!registered) {
      await removeQuietly(args.out)
    }
  }
  console.log(
    `minted jti=${minted.jti} tenant=${args.tenant} principal=${args.principal} scopes=${args.scopes.join(",")} expires=${minted.expiresAt.toISOString()} out=${args.out}`,
  )
  return 0
}

process.exit(await main())
