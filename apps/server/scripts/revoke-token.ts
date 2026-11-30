/**
 * Revoke MCP tokens by jti, inside the server image.
 *
 *   bun scripts/revoke-token.ts --jti <uuid> [--jti <uuid> | --jti a,b] [--reason <text>]
 *
 * Prints one line per jti: `revoked jti=…`, `already_revoked jti=…` or
 * `unknown jti=…`. Revoking twice is safe: an already revoked token keeps its
 * original revocation time and reason.
 *
 * Needs DATABASE_URL. Exit codes: 0 every jti is revoked now, 1 some jti is
 * unknown or the database failed, 2 bad arguments.
 */
import { createClient } from "@agenticmind/shared/database/client"
import { mcpTokens } from "@agenticmind/shared/database/schema"
import { databaseSettings } from "@agenticmind/shared/settings/database-settings"
import { and, eq, isNull, sql } from "drizzle-orm"
import { parseArgs } from "node:util"

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

const fail = (message: string): never => {
  console.error(`revoke-token: ${message}`)
  process.exit(2)
}

const parse = (argv: string[]): { jtis: string[]; reason: string } => {
  let values: { jti?: string[]; reason?: string }
  try {
    ;({ values } = parseArgs({
      args: argv,
      options: {
        jti: { type: "string", multiple: true },
        reason: { type: "string" },
      },
      strict: true,
      allowPositionals: false,
    }))
  } catch (error: unknown) {
    return fail(error instanceof Error ? error.message : String(error))
  }
  const jtis = [
    ...new Set(
      (values.jti ?? [])
        .flatMap((v) => v.split(","))
        .map((v) => v.trim().toLowerCase())
        .filter((v) => v !== ""),
    ),
  ]
  if (jtis.length === 0) {
    return fail("--jti <uuid> is required")
  }
  const bad = jtis.filter((j) => !UUID.test(j))
  if (bad.length > 0) {
    return fail(`not a uuid: ${bad.join(",")}`)
  }
  const reason = (values.reason ?? "").trim()
  return { jtis, reason: reason === "" ? "revoked" : reason }
}

type Outcome = "revoked" | "already_revoked" | "unknown"

const main = async (): Promise<number> => {
  const { jtis, reason } = parse(process.argv.slice(2))
  const db = createClient(databaseSettings.DATABASE_URL)
  const outcomes: Outcome[] = []
  try {
    for (const jti of jtis) {
      // oxlint-disable-next-line no-await-in-loop -- one line per jti, in order
      const updated = await db
        .update(mcpTokens)
        .set({ revokedAt: sql`now()`, revokedReason: reason })
        .where(and(eq(mcpTokens.jti, jti), isNull(mcpTokens.revokedAt)))
        .returning({ jti: mcpTokens.jti })
      let outcome: Outcome = "revoked"
      if (updated.length === 0) {
        // oxlint-disable-next-line no-await-in-loop -- one line per jti, in order
        const existing = await db
          .select({ jti: mcpTokens.jti })
          .from(mcpTokens)
          .where(eq(mcpTokens.jti, jti))
        outcome = existing.length > 0 ? "already_revoked" : "unknown"
      }
      outcomes.push(outcome)
      console.log(`${outcome} jti=${jti}`)
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    console.error(`revoke-token: database error: ${message}`)
    return 1
  } finally {
    const pool = (db as unknown as { $client: { end: () => Promise<void> } }).$client
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      pool.end(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, 5000)
      }),
    ])
    clearTimeout(timer)
  }
  return outcomes.includes("unknown") ? 1 : 0
}

process.exit(await main())
