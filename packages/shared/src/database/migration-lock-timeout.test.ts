// oxlint-disable node/no-process-env
import { sqlstateOf } from "@agenticmind/shared/lib/observability/safe-error"
import { drizzle } from "drizzle-orm/node-postgres"
import { migrate } from "drizzle-orm/node-postgres/migrator"
import { randomUUID } from "node:crypto"
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { Client, Pool } from "pg"
import { describe, expect, it } from "vitest"

/**
 * Migrations run in one transaction while the previous server keeps serving.
 * A step that locks a live table (a foreign key on materials, a column on chunks)
 * must give up after a bounded wait instead of queueing every write — and, for
 * chunks, every search — behind the longest open ingest. A failed run rolls back,
 * so the previous server keeps working and the deploy is simply run again.
 */

const DB_URL = process.env.DATABASE_URL ?? ""
const FOLDER = fileURLToPath(new URL("../../../../drizzle", import.meta.url))
const EXTENSIONS = fileURLToPath(
  new URL("../../../../scripts/db-init/00-extensions.sql", import.meta.url),
)
/** The last migration the deployed servers have; later ones lock live tables. */
const DEPLOYED_UP_TO = 17
const WAIT_LIMIT_MS = 20_000

type Journal = { entries: { idx: number; tag: string }[] }

/** A copy of the migrations folder that stops at `lastIdx`. */
const folderUpTo = (lastIdx: number): string => {
  const dir = mkdtempSync(join(tmpdir(), "am-migrations-"))
  cpSync(FOLDER, dir, { recursive: true })
  const path = join(dir, "meta", "_journal.json")
  const journal = JSON.parse(readFileSync(path, "utf8")) as Journal
  journal.entries = journal.entries.filter((e) => e.idx <= lastIdx)
  writeFileSync(path, JSON.stringify(journal))
  return dir
}

const urlOf = (name: string): string => {
  const u = new URL(DB_URL)
  u.pathname = `/${name}`
  return u.toString()
}

describe("migrations after the deployed ones", () => {
  it("each sets a lock timeout before it touches a table", () => {
    const journal = JSON.parse(
      readFileSync(join(FOLDER, "meta", "_journal.json"), "utf8"),
    ) as Journal
    const later = journal.entries.filter((e) => e.idx > DEPLOYED_UP_TO).map((e) => e.tag)
    expect(later.length, `files: ${readdirSync(FOLDER).length}`).toBeGreaterThan(0)
    const missing = later.filter((tag) => {
      const body = readFileSync(join(FOLDER, `${tag}.sql`), "utf8")
      const first = body
        .split("\n")
        .map((l) => l.trim())
        .find((l) => l !== "" && !l.startsWith("--"))
      return first === undefined || !/^SET LOCAL lock_timeout = '\d+s';/u.test(first)
    })
    expect(missing, `checked: ${later.join(", ")}`).toEqual([])
  })
})

describe.skipIf(DB_URL === "")("migrating under live traffic (real Postgres)", () => {
  it(
    "gives up on a lock held by an open ingest, and succeeds once it is gone",
    async () => {
      const name = `am_lock_${randomUUID().replaceAll("-", "").slice(0, 12)}`
      const admin = new Client({ connectionString: DB_URL })
      await admin.connect()
      await admin.query(`create database ${name}`)
      const pool = new Pool({ connectionString: urlOf(name), max: 2 })
      const holder = new Client({ connectionString: urlOf(name) })
      const partial = folderUpTo(DEPLOYED_UP_TO)
      try {
        await pool.query(readFileSync(EXTENSIONS, "utf8"))
        const db = drizzle({ client: pool })
        await migrate(db, { migrationsFolder: partial })
        // Control: the database is at the deployed schema.
        const before = await pool.query(`select to_regclass('ingestion_jobs') is null as absent`)
        expect(before.rows[0]).toEqual({ absent: true })

        // The previous server's ingest: an insert into materials, still open.
        await holder.connect()
        await holder.query("begin")
        await holder.query(
          `insert into materials (title, source, status) values ('in flight', 'manual', 'ingesting')`,
        )

        const started = Date.now()
        const attempt = (async () => {
          try {
            await migrate(db, { migrationsFolder: FOLDER })
            return "applied"
          } catch (error) {
            return sqlstateOf(error) ?? "failed without a SQLSTATE"
          }
        })()
        const outcome = await Promise.race([
          attempt,
          new Promise<"still waiting">((resolve) => {
            setTimeout(() => {
              resolve("still waiting")
            }, WAIT_LIMIT_MS)
          }),
        ])
        const waited = Date.now() - started
        await holder.query("rollback")
        // lock_not_available, and well before the open ingest would have finished.
        expect({ outcome, quick: waited < WAIT_LIMIT_MS / 2 }).toEqual({
          outcome: "55P03",
          quick: true,
        })
        // The failed run changed nothing, and a rerun after the ingest applies everything.
        const rolledBack = await pool.query(
          `select to_regclass('ingestion_jobs') is null as absent`,
        )
        expect(rolledBack.rows[0]).toEqual({ absent: true })
        await migrate(db, { migrationsFolder: FOLDER })
        const after = await pool.query(`select to_regclass('ingestion_jobs') is null as absent`)
        expect(after.rows[0]).toEqual({ absent: false })
      } finally {
        try {
          await holder.end()
        } catch {
          // Never connected, or already closed.
        }
        await pool.end()
        rmSync(partial, { recursive: true, force: true })
        await admin.query(`drop database if exists ${name} with (force)`)
        await admin.end()
      }
    },
    3 * WAIT_LIMIT_MS,
  )
})
