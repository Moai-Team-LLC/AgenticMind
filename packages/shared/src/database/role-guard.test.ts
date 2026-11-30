// oxlint-disable node/no-process-env
// oxlint-disable import/no-unassigned-import
import "@agenticmind/shared/lib/knowledge/_test-env"
import { spawn } from "node:child_process"
import { once } from "node:events"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Pool } from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import type { RoleGuardResult } from "./role-guard"

import { dropRtRole, provisionRtRole, TEST_APP_ROLE, TEST_DB_URL, urlAs } from "./_test-rt-role"
import { checkDbRole, GLOBAL_TABLES } from "./role-guard"

/**
 * The boot guard against a real database, logged in as a production-shaped
 * runtime role. The green run must print the composition; every mutant must be
 * refused with a reason that names the offending object. The last block starts
 * the real server and worker entrypoints and checks the exit code 78.
 */

const ROLE = "rt_guard_test"
const REPO = fileURLToPath(new URL("../../../..", import.meta.url))
const SUPER_USER = TEST_DB_URL === "" ? "" : decodeURIComponent(new URL(TEST_DB_URL).username)

const parseSummary = (line: string): Record<string, string> => {
  const out: Record<string, string> = {}
  for (const token of line.replace(/^db-role-guard:\s*/u, "").split(/\s+/u)) {
    const eq = token.indexOf("=")
    if (eq > 0) {
      out[token.slice(0, eq)] = token.slice(eq + 1)
    }
  }
  return out
}

const show = (label: string, r: RoleGuardResult): void => {
  console.log(`[${label}] ok=${r.ok} reason=${r.reason ?? "-"}`)
  for (const line of r.lines) {
    console.log(`[${label}] ${line}`)
  }
}

type EntryRun = { code: number | null; out: string; sawLine: boolean }

/**
 * Starts a real entrypoint under the current runtime and collects its output.
 * Stops it once `until` matches; a hard limit kills it if it never answers.
 */
const runEntry = async (
  app: "server" | "worker",
  env: Record<string, string>,
  until?: RegExp,
  limitMs = 45_000,
): Promise<EntryRun> => {
  const child = spawn(process.execPath, ["src/index.ts"], {
    cwd: path.join(REPO, "apps", app),
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let out = ""
  let sawLine = false
  const onData = (chunk: Buffer): void => {
    out += chunk.toString("utf8")
    if (until !== undefined && !sawLine && until.test(out)) {
      sawLine = true
      child.kill("SIGTERM")
    }
  }
  child.stdout.on("data", onData)
  child.stderr.on("data", onData)
  const timer = setTimeout(() => {
    out += `\n[runEntry] killed after ${limitMs} ms`
    child.kill("SIGKILL")
  }, limitMs)
  const [code] = (await once(child, "exit")) as [number | null]
  clearTimeout(timer)
  return { code, out, sawLine }
}

describe.skipIf(TEST_DB_URL === "")("db role guard (live database)", () => {
  let admin: Pool
  let rtUrl = ""

  const check = async (over: Partial<Parameters<typeof checkDbRole>[0]> = {}) =>
    checkDbRole({
      databaseUrl: rtUrl,
      appRole: TEST_APP_ROLE,
      graphragEnabled: false,
      ssl: false,
      ...over,
    })

  const dropLeftovers = async (): Promise<void> => {
    await admin.query("drop view if exists v_mut, v_ok")
    await admin.query("drop table if exists t_mut, g_mut, o_mut")
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: TEST_DB_URL, max: 2 })
    rtUrl = await provisionRtRole(admin, ROLE)
    await dropLeftovers()
  })

  afterAll(async () => {
    await dropLeftovers()
    await dropRtRole(admin, ROLE)
    await admin.end()
  })

  it("green: closed default, refused outside a tenant, empty probe, full coverage", async () => {
    const r = await check()
    show("green", r)
    expect(r.reason).toBeUndefined()
    expect(r.ok).toBe(true)
    const kv = parseSummary(r.lines[0] ?? "")
    expect(kv).toMatchObject({
      login: ROLE,
      super: "false",
      bypassrls: "false",
      app_role: TEST_APP_ROLE,
      owns_tables: "0",
      default_tenant: "empty",
      outside_tenant: "refused",
      rls_probe: "0",
      uncovered: "none",
    })
    expect(r.lines[0]?.endsWith(" OK")).toBe(true)
    const checked = Number(kv.tables_checked)
    const composition = (r.lines[1] ?? "").replace(/^db-role-guard: tables /u, "").split(" ")
    expect(checked, `composition: ${composition.join(" ")}`).toBeGreaterThan(0)
    expect(composition).toHaveLength(checked)
    expect(composition).toContain("materials=rls")
    for (const global of GLOBAL_TABLES.keys()) {
      expect(composition).toContain(`${global}=global`)
    }
  })

  it("mutant 1: superuser URL is refused", async () => {
    const r = await check({ databaseUrl: TEST_DB_URL })
    show("m1-superuser", r)
    expect(r.ok).toBe(false)
    expect(r.reason).toBe(`login role ${SUPER_USER} is SUPERUSER`)
  })

  it("mutant 2: RESET of the default tenant is refused", async () => {
    await admin.query(`alter role ${ROLE} reset app.current_tenant`)
    try {
      const r = await check()
      show("m2-reset", r)
      expect(r.ok).toBe(false)
      expect(r.reason).toContain(`default tenant for login role ${ROLE} is unset`)
    } finally {
      await admin.query(`alter role ${ROLE} set app.current_tenant = ''`)
    }
  })

  it("mutant 3: a tenant_id table without RLS is refused", async () => {
    await admin.query("create table t_mut (tenant_id uuid)")
    try {
      const r = await check()
      show("m3-t_mut", r)
      expect(r.ok).toBe(false)
      expect(r.reason).toContain("table t_mut has tenant_id but row level security is off")
      expect(parseSummary(r.lines[0] ?? "").uncovered).toBe("t_mut")
    } finally {
      await admin.query("drop table if exists t_mut")
    }
  })

  it("mutant 4: a table outside GLOBAL_TABLES without tenant_id is refused", async () => {
    await admin.query("create table g_mut (x int)")
    try {
      const r = await check()
      show("m4-g_mut", r)
      expect(r.ok).toBe(false)
      expect(r.reason).toContain("table g_mut has no tenant_id and is not in GLOBAL_TABLES")
    } finally {
      await admin.query("drop table if exists g_mut")
    }
  })

  it("mutant 5: a view without security_invoker is refused; with it, accepted", async () => {
    await admin.query("create view v_mut as select * from materials")
    await admin.query("create view v_ok with (security_invoker = true) as select * from materials")
    try {
      const r = await check()
      show("m5-v_mut", r)
      expect(r.ok).toBe(false)
      expect(r.reason).toContain("view v_mut is not security_invoker")
      expect(r.reason).not.toContain("v_ok")
      expect(r.lines[1]).toContain("v_ok=view-invoker")
    } finally {
      await admin.query("drop view if exists v_mut, v_ok")
    }
  })

  const withoutPolicy = async (table: string, fn: () => Promise<void>): Promise<void> => {
    const saved = await admin.query<{ qual: string; wcheck: string | null }>(
      `select pg_get_expr(p.polqual, p.polrelid) as qual, pg_get_expr(p.polwithcheck, p.polrelid) as wcheck
         from pg_policy p join pg_class c on c.oid = p.polrelid
        where c.relname = $1 and p.polname = 'tenant_isolation' and p.polcmd = '*' and p.polpermissive`,
      [table],
    )
    const policy = saved.rows[0]
    expect(policy, `tenant_isolation policy on ${table}`).toBeDefined()
    if (policy === undefined) {
      return
    }
    await admin.query(`drop policy tenant_isolation on ${table}`)
    try {
      await fn()
    } finally {
      const withCheck = policy.wcheck === null ? "" : ` with check (${policy.wcheck})`
      await admin.query(
        `create policy tenant_isolation on ${table} as permissive for all to public using (${policy.qual})${withCheck}`,
      )
    }
    const restored = await check()
    expect(restored.ok, `restored policy on ${table}: ${restored.reason ?? "ok"}`).toBe(true)
  }

  it("mutant 6: dropping the tenant policy on materials is refused", async () => {
    await withoutPolicy("materials", async () => {
      const r = await check()
      show("m6-materials-policy", r)
      expect(r.ok).toBe(false)
      expect(r.reason).toContain("materials")
    })
  })

  it("mutant 7: dropping the tenant policy on another table is caught by coverage", async () => {
    await withoutPolicy("chunks", async () => {
      const r = await check()
      show("m7-chunks-policy", r)
      expect(r.ok).toBe(false)
      expect(r.reason).toContain("table chunks: no policy scopes reads by app.current_tenant")
    })
  })

  it("mutant 8: a public table owned by the runtime login is refused", async () => {
    await admin.query("create table o_mut (tenant_id uuid)")
    await admin.query(`alter table o_mut owner to ${ROLE}`)
    try {
      const r = await check()
      show("m8-owner", r)
      expect(r.ok).toBe(false)
      expect(r.reason).toBe(`runtime roles own 1 public objects: o_mut (owner ${ROLE})`)
    } finally {
      await admin.query("drop table if exists o_mut")
    }
  })

  it("mutant 9: login outside the app role is refused", async () => {
    await admin.query(`revoke ${TEST_APP_ROLE} from ${ROLE}`)
    try {
      const r = await check()
      show("m9-membership", r)
      expect(r.ok).toBe(false)
      expect(r.reason).toBe(`login role ${ROLE} is not a member of app role ${TEST_APP_ROLE}`)
    } finally {
      await admin.query(`grant ${TEST_APP_ROLE} to ${ROLE}`)
    }
  })

  it("mutant 10: GraphRAG enabled is refused", async () => {
    const r = await check({ graphragEnabled: true })
    show("m10-graphrag", r)
    expect(r.ok).toBe(false)
    expect(r.reason).toContain("KNOWLEDGE_GRAPHRAG_ENABLED=true")
    // The summary carries the final verdict, not the coverage one.
    expect(r.lines[0]?.split(" ").at(-1)).toBe("FAIL")
  })

  it("mutant 11: unset app role is refused", async () => {
    const r = await check({ appRole: undefined })
    expect(r.ok).toBe(false)
    expect(r.reason).toBe("DATABASE_APP_ROLE is not set")
  })

  it("an unreachable database is a refusal within the time limit, not a hang", async () => {
    const dead = urlAs(TEST_DB_URL, "nobody", "nothing").replace(/:\d+\//u, ":1/")
    const t0 = performance.now()
    const r = await check({ databaseUrl: dead, timeoutMs: 8000 })
    const ms = performance.now() - t0
    show("unreachable", r)
    expect(r.ok).toBe(false)
    expect(r.reason).toMatch(/role check failed|did not answer/u)
    expect(ms).toBeLessThan(9000)
  }, 15_000)

  describe("real entrypoints", () => {
    const baseEnv = (url: string): Record<string, string> => {
      return {
        DATABASE_URL: url,
        DATABASE_APP_ROLE: TEST_APP_ROLE,
        AGENTICMIND_REQUIRE_RLS: "1",
        SKIP_VALIDATION: "true",
        PORT: "0",
      }
    }

    it("server refuses a superuser login with exit 78", async () => {
      const run = await runEntry("server", baseEnv(TEST_DB_URL))
      console.log(`[entry server superuser] code=${run.code}\n${run.out}`)
      expect(run.code).toBe(78)
      expect(run.out).toContain(`refusing to start: login role ${SUPER_USER} is SUPERUSER`)
    }, 60_000)

    it("worker refuses a superuser login with exit 78", async () => {
      const run = await runEntry("worker", baseEnv(TEST_DB_URL))
      console.log(`[entry worker superuser] code=${run.code}\n${run.out}`)
      expect(run.code).toBe(78)
      expect(run.out).toContain(`refusing to start: login role ${SUPER_USER} is SUPERUSER`)
    }, 60_000)

    it("server under the runtime login prints the OK line", async () => {
      const run = await runEntry("server", baseEnv(rtUrl), /db-role-guard: login=.* OK\n/u)
      console.log(`[entry server rt] code=${run.code}\n${run.out}`)
      expect(run.sawLine, run.out).toBe(true)
      expect(run.out).toContain(`db-role-guard: login=${ROLE} super=false bypassrls=false`)
      expect(run.out).toContain("db-role-guard: tables ")
      expect(run.out).not.toContain("refusing to start")
    }, 60_000)

    it("worker under the runtime login prints the OK line and its tenants", async () => {
      const run = await runEntry("worker", baseEnv(rtUrl), /worker-tenants: [^\n]*\n/u)
      console.log(`[entry worker rt] code=${run.code}\n${run.out}`)
      expect(run.sawLine, run.out).toBe(true)
      expect(run.out).toContain(`db-role-guard: login=${ROLE} super=false bypassrls=false`)
      expect(run.out).toContain(
        "worker-tenants: allow=00000000-0000-0000-0000-000000000000 assurance=00000000-0000-0000-0000-000000000000",
      )
    }, 60_000)

    it.each([
      ["empty", "", "WORKER_TENANTS is set but empty"],
      ["not a uuid", "tenant-a", 'WORKER_TENANTS has a value that is not a UUID: "tenant-a"'],
    ])(
      "worker refuses WORKER_TENANTS %s with exit 78",
      async (_label, value, reason) => {
        const run = await runEntry("worker", { ...baseEnv(rtUrl), WORKER_TENANTS: value })
        console.log(`[entry worker tenants=${JSON.stringify(value)}] code=${run.code}\n${run.out}`)
        expect(run.code).toBe(78)
        expect(run.out).toContain(`refusing to start: ${reason}`)
      },
      60_000,
    )
  })
})
