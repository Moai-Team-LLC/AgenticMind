// oxlint-disable node/no-process-env
// Settings modules are the only place in this repository where direct process.env access is allowed.

import { createEnv } from "@t3-oss/env-core"
import * as z from "zod"

/**
 * MCP auth configuration.
 *
 * - `AUTH_SECRET` signs/verifies per-token MCP bearer JWTs (typ="mcp"), the
 *   least-privilege, revocable path (mint with `issue-token`).
 * - `MCP_API_KEY` is the simple single-tenant alternative: one shared static
 *   bearer. When set, a request whose bearer equals it is granted full scopes
 *   with no JWT and no DB token row — no minting dance. Use a long random value
 *   (>=24 chars); for least-privilege or multi-client setups, use minted JWTs.
 *
 * Both are optional; with neither set the MCP endpoint is unreachable
 * (fail-closed).
 *
 * - `MCP_API_KEY_TENANT` is the tenant a static-key request runs in. There is
 *   no implicit default: a static key without it is refused at the tool layer
 *   ("token has no tenant"). Single-tenant installs set the default tenant
 *   00000000-0000-0000-0000-000000000000 explicitly.
 */
export const mcpSettings = createEnv({
  server: {
    AUTH_SECRET: z.string().optional(),
    MCP_API_KEY: z.string().min(24).optional(),
    // An empty value means unset (static-key calls refused), not a start failure.
    MCP_API_KEY_TENANT: z.preprocess((v) => (v === "" ? undefined : v), z.uuid().optional()),
  },
  runtimeEnv: {
    AUTH_SECRET: process.env.AUTH_SECRET,
    MCP_API_KEY: process.env.MCP_API_KEY,
    MCP_API_KEY_TENANT: process.env.MCP_API_KEY_TENANT,
  },
  isServer: typeof window === "undefined",
  skipValidation: process.env.SKIP_VALIDATION?.toLowerCase() === "true",
})
