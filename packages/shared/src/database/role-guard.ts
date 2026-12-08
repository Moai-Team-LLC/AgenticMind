/**
 * Boot guard for multi-tenant deployments (AGENTICMIND_REQUIRE_RLS=1).
 *
 * Row-level security protects tenants only if the runtime login cannot bypass
 * it, nothing runs outside a tenant by accident, and every table the runtime
 * can reach carries a tenant policy. None of that is visible to the type
 * checker or to unit tests, so the server and the worker prove it against the
 * live database before they serve anything, and refuse to start otherwise.
 *
 * The check runs on its own fresh connection: a pooled connection that once ran
 * `set_config(..., true)` reports an empty tenant even when the role default is
 * unset, which would make check (d) pass for the wrong reason.
 */

import { databaseSettings } from "@agenticmind/shared/settings/database-settings"
import { knowledgeFeatureSettings } from "@agenticmind/shared/settings/knowledge-feature-settings"
import { Client } from "pg"

/**
 * Tables without row-level security that the runtime may still read. Each one
 * holds no tenant content, or is read before a tenant is known. Any other
 * table without `tenant_id` stops the boot, so a new table cannot leak just
 * because default privileges granted the runtime role access to it.
 */
export const GLOBAL_TABLES: ReadonlyMap<string, string> = new Map([
  // The bearer is checked against this registry before any tenant is known;
  // each row carries the tenant the token belongs to.
  ["mcp_tokens", "token registry, read before the tenant is known"],
  // Principal directory shared by all tenants; holds identities, not content.
  ["users", "principal directory"],
  // Assurance drift history. The drift sweep runs only for the default tenant
  // until this table gets tenant_id and RLS (see the worker's tenant list).
  ["assurance_runs", "default-tenant assurance history"],
  // Hook audit trail written by the audit endpoint: tool-call metadata only.
  ["tool_audit_events", "tool-call audit metadata"],
  // Human-in-the-loop queue. It has no tenant_id yet, so the hitl_* tools
  // refuse every tenant but the default one (apps/server/src/mcp.ts), and the
  // remediation proposals come from the default-tenant drift sweep.
  ["hitl_requests", "default-tenant human-in-the-loop queue"],
])

/** Valid unquoted SQL role identifier, same rule as withTenant. */
const ROLE_NAME = /^[A-Za-z_][A-Za-z0-9_$]*$/u

const TENANT_GUC = "app.current_tenant"

export type RoleGuardInput = {
  databaseUrl: string
  appRole: string | undefined
  graphragEnabled: boolean
  ssl: boolean
  /** Upper bound for the whole check; a database that never answers is a refusal. */
  timeoutMs?: number
}

export type RoleGuardResult = {
  ok: boolean
  /** Lines to print (summary and composition), present on success and on a coverage refusal. */
  lines: string[]
  /** Why the boot is refused (only when ok=false); names the offending object. */
  reason?: string
}

type PgError = { code?: string; message?: string }

const errorCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null ? (error as PgError).code : undefined

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

type CoverageRow = {
  oid: number
  relname: string
  kind: string
  rls: boolean
  reloptions: string[] | null
  has_tenant: boolean
}

type PolicyRow = {
  relid: number
  polname: string
  cmd: string
  permissive: boolean
  qual: string
  wcheck: string
  applies: boolean
}

const isSecurityInvoker = (options: string[] | null): boolean =>
  (options ?? []).some((o) => /^security_invoker=(?:true|on|yes|1)$/iu.test(o))

/** Classifies one reachable object; returns a label for the composition or a problem. */
const classify = (row: CoverageRow, policies: PolicyRow[]): { label: string; problem?: string } => {
  const name = row.relname
  if (row.kind === "v") {
    return isSecurityInvoker(row.reloptions)
      ? { label: "view-invoker" }
      : { label: "view", problem: `view ${name} is not security_invoker` }
  }
  if (row.kind === "m") {
    return {
      label: "matview",
      problem: `materialized view ${name} cannot carry row level security`,
    }
  }
  if (row.kind === "f") {
    return { label: "foreign", problem: `foreign table ${name} cannot carry row level security` }
  }
  if (GLOBAL_TABLES.has(name)) {
    return { label: "global" }
  }
  if (!row.has_tenant) {
    return {
      label: "no-tenant",
      problem: `table ${name} has no tenant_id and is not in GLOBAL_TABLES`,
    }
  }
  if (!row.rls) {
    return { label: "no-rls", problem: `table ${name} has tenant_id but row level security is off` }
  }
  const mine = policies.filter((p) => p.relid === row.oid && p.applies && p.permissive)
  const open = mine.find(
    (p) =>
      (p.qual !== "" && !p.qual.includes(TENANT_GUC)) ||
      (p.wcheck !== "" && !p.wcheck.includes(TENANT_GUC)) ||
      (p.qual === "" && p.wcheck === ""),
  )
  if (open !== undefined) {
    return {
      label: "open-policy",
      problem: `table ${name}: policy ${open.polname} does not reference ${TENANT_GUC}`,
    }
  }
  const readsScoped = mine.some(
    (p) => (p.cmd === "*" || p.cmd === "r") && p.qual.includes(TENANT_GUC),
  )
  if (!readsScoped) {
    return { label: "no-policy", problem: `table ${name}: no policy scopes reads by ${TENANT_GUC}` }
  }
  return { label: "rls" }
}

type Refusal = { refused: string }

const isRefusal = (value: unknown): value is Refusal =>
  typeof value === "object" && value !== null && "refused" in value

// (a) the login role cannot bypass row-level security.
const checkLogin = async (client: Client): Promise<Refusal | { login: string }> => {
  const who = await client.query<{ login: string; rolsuper: boolean; rolbypassrls: boolean }>(
    "select current_user as login, r.rolsuper, r.rolbypassrls from pg_roles r where r.rolname = current_user",
  )
  const me = who.rows[0]
  if (me === undefined) {
    return { refused: "login role is not visible in pg_roles" }
  }
  if (me.rolsuper) {
    return { refused: `login role ${me.login} is SUPERUSER` }
  }
  if (me.rolbypassrls) {
    return { refused: `login role ${me.login} has BYPASSRLS` }
  }
  return { login: me.login }
}

// (b) the app role exists, cannot bypass RLS, and the login can assume it.
const checkAppRole = async (
  client: Client,
  login: string,
  appRole: string,
): Promise<Refusal | undefined> => {
  if (appRole === "") {
    return { refused: "DATABASE_APP_ROLE is not set" }
  }
  if (!ROLE_NAME.test(appRole)) {
    return { refused: `DATABASE_APP_ROLE ${JSON.stringify(appRole)} is not a valid role name` }
  }
  const app = await client.query<{ rolsuper: boolean; rolbypassrls: boolean; member: boolean }>(
    "select rolsuper, rolbypassrls, pg_has_role(current_user, oid, 'MEMBER') as member from pg_roles where rolname = $1",
    [appRole],
  )
  const row = app.rows[0]
  if (row === undefined) {
    return { refused: `app role ${appRole} does not exist` }
  }
  if (row.rolsuper) {
    return { refused: `app role ${appRole} is SUPERUSER` }
  }
  if (row.rolbypassrls) {
    return { refused: `app role ${appRole} has BYPASSRLS` }
  }
  if (!row.member) {
    return { refused: `login role ${login} is not a member of app role ${appRole}` }
  }
  return undefined
}

// (c) neither role owns anything in public (owners bypass RLS unless FORCE is set).
const checkOwnership = async (client: Client, appRole: string): Promise<Refusal | undefined> => {
  const owned = await client.query<{ relname: string; owner: string }>(
    `select c.relname, pg_get_userbyid(c.relowner) as owner
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')
        and (pg_has_role(current_user, c.relowner, 'MEMBER') or pg_has_role($1::name, c.relowner, 'MEMBER'))
      order by c.relname`,
    [appRole],
  )
  if (owned.rows.length === 0) {
    return undefined
  }
  const list = owned.rows
    .slice(0, 10)
    .map((r) => `${r.relname} (owner ${r.owner})`)
    .join(", ")
  return { refused: `runtime roles own ${owned.rows.length} public objects: ${list}` }
}

// (d) the default is closed: no tenant unless a transaction sets one.
const checkClosedDefault = async (client: Client, login: string): Promise<Refusal | undefined> => {
  const guc = await client.query<{ v: string | null }>(
    "select current_setting('app.current_tenant', true) as v",
  )
  const tenantDefault = guc.rows[0]?.v ?? null
  if (tenantDefault === null) {
    return {
      refused: `default tenant for login role ${login} is unset (expected empty: ALTER ROLE ${login} SET app.current_tenant = '')`,
    }
  }
  if (tenantDefault !== "") {
    return {
      refused: `default tenant for login role ${login} is ${JSON.stringify(tenantDefault)} (expected empty)`,
    }
  }
  try {
    const leaked = await client.query<{ n: number }>("select count(*)::int as n from materials")
    return {
      refused: `query on materials outside a tenant was not refused (it returned ${leaked.rows[0]?.n ?? 0} rows)`,
    }
  } catch (error: unknown) {
    if (errorCode(error) === "22P02") {
      return undefined
    }
    return {
      refused: `query on materials outside a tenant failed with SQLSTATE ${errorCode(error) ?? "unknown"}, expected 22P02: ${errorMessage(error)}`,
    }
  }
}

// (e) functional probe: the app role in a fresh tenant sees nothing.
const checkProbe = async (client: Client, appRole: string): Promise<Refusal | undefined> => {
  let probe = -1
  await client.query("begin")
  try {
    await client.query(`set local role "${appRole}"`)
    await client.query("select set_config('app.current_tenant', gen_random_uuid()::text, true)")
    const seen = await client.query<{ n: number }>("select count(*)::int as n from materials")
    probe = seen.rows[0]?.n ?? -1
  } finally {
    await client.query("rollback")
  }
  return probe === 0
    ? undefined
    : { refused: `RLS probe as ${appRole} in a fresh tenant saw ${probe} rows in materials` }
}

// (f) coverage of every public object either runtime role can reach.
const checkCoverage = async (
  client: Client,
  appRole: string,
): Promise<{ checked: number; composition: string[]; uncovered: string[]; problems: string[] }> => {
  const privileges = "SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER"
  const columnPrivileges = "SELECT,INSERT,UPDATE,REFERENCES"
  const reachable = await client.query<CoverageRow>(
    `select c.oid::int as oid, c.relname, c.relkind::text as kind, c.relrowsecurity as rls, c.reloptions,
            exists (select 1 from pg_attribute a
                     where a.attrelid = c.oid and a.attname = 'tenant_id' and a.attnum > 0 and not a.attisdropped) as has_tenant
       from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p', 'v', 'm', 'f')
        and (has_table_privilege(current_user, c.oid, $2) or has_table_privilege($1::name, c.oid, $2)
             or has_any_column_privilege(current_user, c.oid, $3) or has_any_column_privilege($1::name, c.oid, $3))
      order by c.relname`,
    [appRole, privileges, columnPrivileges],
  )
  const policies = await client.query<PolicyRow>(
    `select p.polrelid::int as relid, p.polname, p.polcmd::text as cmd, p.polpermissive as permissive,
            coalesce(pg_get_expr(p.polqual, p.polrelid), '') as qual,
            coalesce(pg_get_expr(p.polwithcheck, p.polrelid), '') as wcheck,
            exists (select 1 from unnest(p.polroles) r
                     where case when r = 0 then true
                                else pg_has_role(current_user, r, 'MEMBER') or pg_has_role($1::name, r, 'MEMBER') end) as applies
       from pg_policy p join pg_class c on c.oid = p.polrelid join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public'`,
    [appRole],
  )
  const composition: string[] = []
  const uncovered: string[] = []
  const problems: string[] = []
  for (const row of reachable.rows) {
    const verdict = classify(row, policies.rows)
    composition.push(`${row.relname}=${verdict.label}`)
    if (verdict.problem !== undefined) {
      uncovered.push(row.relname)
      problems.push(verdict.problem)
    }
  }
  return { checked: reachable.rows.length, composition, uncovered, problems }
}

const runChecks = async (client: Client, input: RoleGuardInput): Promise<RoleGuardResult> => {
  const refuse = (reason: string, lines: string[] = []): RoleGuardResult => {
    return { ok: false, lines, reason }
  }
  const me = await checkLogin(client)
  if (isRefusal(me)) {
    return refuse(me.refused)
  }
  const appRole = input.appRole ?? ""
  for (const check of [
    async () => checkAppRole(client, me.login, appRole),
    async () => checkOwnership(client, appRole),
    async () => checkClosedDefault(client, me.login),
    async () => checkProbe(client, appRole),
  ]) {
    // Sequential on purpose: each check assumes the previous ones passed.
    // oxlint-disable-next-line no-await-in-loop
    const outcome = await check()
    if (outcome !== undefined) {
      return refuse(outcome.refused)
    }
  }

  const coverage = await checkCoverage(client, appRole)
  // The summary verdict is the final one: GraphRAG on, or nothing checked,
  // also refuses, so it must not print OK.
  const passes = coverage.problems.length === 0 && coverage.checked > 0 && !input.graphragEnabled
  const verdict = passes ? "OK" : "FAIL"
  const summary =
    `db-role-guard: login=${me.login} super=false bypassrls=false app_role=${appRole} owns_tables=0 ` +
    `default_tenant=empty outside_tenant=refused rls_probe=0 tables_checked=${coverage.checked} ` +
    `uncovered=${coverage.uncovered.length === 0 ? "none" : coverage.uncovered.join(",")} ${verdict}`
  const lines = [summary, `db-role-guard: tables ${coverage.composition.join(" ")}`]
  if (coverage.checked === 0) {
    return refuse("no public table is reachable by the runtime roles (nothing was checked)", lines)
  }
  if (coverage.problems.length > 0) {
    return refuse(`uncovered public objects: ${coverage.problems.join("; ")}`, lines)
  }

  // (g) GraphRAG's graph store queries through the shared pool, outside the
  // caller's tenant transaction, so it cannot run under a closed default.
  if (input.graphragEnabled) {
    return refuse(
      "KNOWLEDGE_GRAPHRAG_ENABLED=true: the graph store queries outside the tenant transaction",
      lines,
    )
  }

  // (h) all checks passed.
  return { ok: true, lines }
}

const closeQuietly = async (client: Client): Promise<void> => {
  try {
    await client.end()
  } catch {
    // The verdict is already decided; a failed close changes nothing.
  }
}

/**
 * Runs checks (a)–(h) on a dedicated connection with a hard time limit. Never
 * throws: an unreachable or silent database is a refusal, not a hang.
 */
export const checkDbRole = async (input: RoleGuardInput): Promise<RoleGuardResult> => {
  const timeoutMs = input.timeoutMs ?? 20_000
  const client = new Client({
    connectionString: input.databaseUrl,
    ssl: input.ssl ? { rejectUnauthorized: false } : false,
    connectionTimeoutMillis: 5000,
    statement_timeout: 10_000,
    query_timeout: 12_000,
    application_name: "agenticmind-role-guard",
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<RoleGuardResult>((resolve) => {
    timer = setTimeout(() => {
      resolve({
        ok: false,
        lines: [],
        reason: `database did not answer the role check within ${timeoutMs} ms`,
      })
    }, timeoutMs)
  })
  const work = (async (): Promise<RoleGuardResult> => {
    try {
      await client.connect()
      return await runChecks(client, input)
    } catch (error: unknown) {
      return {
        ok: false,
        lines: [],
        reason: `role check failed (code ${errorCode(error) ?? "n/a"}): ${errorMessage(error)}`,
      }
    }
  })()
  try {
    return await Promise.race([work, deadline])
  } finally {
    clearTimeout(timer)
    // Closing must not hold the boot either; a stuck socket is dropped by exit.
    void closeQuietly(client)
  }
}

/** True when AGENTICMIND_REQUIRE_RLS is "1" (raw string under SKIP_VALIDATION too). */
export const roleGuardRequired = (): boolean =>
  String(databaseSettings.AGENTICMIND_REQUIRE_RLS) === "1"

/** EX_CONFIG from sysexits.h: the configuration, not the code, is wrong. */
export const ROLE_GUARD_EXIT_CODE = 78

/**
 * Called first thing by `apps/server` and `apps/worker`. With the guard on, it
 * prints the summary and composition, or `refusing to start: <reason>` and
 * exits with 78. With the guard off it says so in one line.
 */
export const enforceDbRoleGuard = async (service: string): Promise<void> => {
  if (!roleGuardRequired()) {
    console.warn(`db-role-guard: disabled for ${service} (AGENTICMIND_REQUIRE_RLS is not 1)`)
    return
  }
  const result = await checkDbRole({
    databaseUrl: databaseSettings.DATABASE_URL,
    appRole: databaseSettings.DATABASE_APP_ROLE,
    graphragEnabled: knowledgeFeatureSettings.KNOWLEDGE_GRAPHRAG_ENABLED === "true",
    ssl: String(databaseSettings.DATABASE_SSL) === "true",
  })
  for (const line of result.lines) {
    console.log(line)
  }
  if (!result.ok) {
    console.error(`refusing to start: ${result.reason ?? "unknown reason"}`)
    process.exit(ROLE_GUARD_EXIT_CODE)
  }
}
