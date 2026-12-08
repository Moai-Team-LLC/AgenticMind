// oxlint-disable node/no-process-env
/**
 * Test-only helper: provisions a production-shaped runtime login for RLS tests.
 *
 * The role is LOGIN NOSUPERUSER NOBYPASSRLS, a member of the app role, and has
 * an EMPTY default tenant (`ALTER ROLE … SET app.current_tenant = ''`), exactly
 * like the runtime login in a multi-tenant deployment. Any query it makes
 * outside `withTenant` therefore fails with SQLSTATE 22P02 instead of falling
 * back to the default tenant. Each test file uses its own role name, so files
 * never share a role. The password is random per run and never printed.
 */
import type { Pool } from "pg"

import { randomUUID } from "node:crypto"

export const TEST_DB_URL = process.env.DATABASE_URL ?? ""

/** The NOLOGIN runtime role created by migration 0004. */
export const TEST_APP_ROLE = "agenticmind_app"

const ROLE_NAME = /^[a-z_][a-z0-9_]*$/u

/** Same database URL with another user and password. */
export const urlAs = (base: string, user: string, password: string): string => {
  const u = new URL(base)
  u.username = user
  u.password = password
  return u.toString()
}

/** Creates (or resets) the login role and returns a URL that logs in as it. */
export const provisionRtRole = async (admin: Pool, role: string): Promise<string> => {
  if (!ROLE_NAME.test(role)) {
    throw new Error(`provisionRtRole: bad role name ${role}`)
  }
  const password = randomUUID()
  await admin.query(`
    do $$ begin
      if not exists (select from pg_roles where rolname = '${role}') then
        create role ${role} login;
      end if;
    end $$`)
  await admin.query(`alter role ${role} login nosuperuser nobypassrls password '${password}'`)
  await admin.query(`grant ${TEST_APP_ROLE} to ${role}`)
  await admin.query(`alter role ${role} set app.current_tenant = ''`)
  return urlAs(TEST_DB_URL, role, password)
}

/** Drops the role and anything it owns. */
export const dropRtRole = async (admin: Pool, role: string): Promise<void> => {
  if (!ROLE_NAME.test(role)) {
    throw new Error(`dropRtRole: bad role name ${role}`)
  }
  await admin.query(`
    do $$ begin
      if exists (select from pg_roles where rolname = '${role}') then
        execute 'drop owned by ${role}';
        execute 'drop role ${role}';
      end if;
    end $$`)
}
