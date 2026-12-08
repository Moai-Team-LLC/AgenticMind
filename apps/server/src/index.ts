/**
 * AgenticMind MCP server — headless and runtime-agnostic. A minimal HTTP host
 * that serves the MCP streamable-HTTP endpoint and a health check through a
 * single Web-standard `fetch` handler. It runs on plain Node (via
 * @hono/node-server) or on Bun (native Bun.serve) — no web framework, no React,
 * no Next. The only consumers are agents over MCP.
 *
 *   GET  /health        → { ok: true }
 *   *    /mcp[/*]        → MCP streamable HTTP (bearer typ="mcp" JWT required)
 */

import { enforceDbRoleGuard } from "@agenticmind/shared/database/role-guard"
import { isClientDisconnectError } from "@agenticmind/shared/lib/client-disconnect"
import { resolveActiveProfile } from "@agenticmind/shared/lib/profile"

import { bootRefusals } from "@/boot"
import { hooksAuditFetch } from "@/hooks-audit"
import { mcpFetch } from "@/mcp"
import { initTracing } from "@/tracing"

// Register the OTLP trace exporter before serving, if configured (no-op otherwise).
initTracing()

// Resilience: a dropped/timed-out MCP client whose response stream is already
// closed makes mcp-handler write to it from inside the stream pump, throwing
// asynchronously ("Controller is already closed") outside any request try/catch.
// Swallow that benign disconnect class so one bad client can't take the whole
// service down; let every genuine fault stay loud (and, if uncaught, fatal).
process.on("unhandledRejection", (reason: unknown) => {
  if (isClientDisconnectError(reason)) {
    console.warn(
      "[SERVER] client dropped mid-stream (ignored):",
      reason instanceof Error ? reason.message : reason,
    )
    return
  }
  console.error("[SERVER] unhandledRejection:", reason)
})
process.on("uncaughtException", (err: Error) => {
  if (isClientDisconnectError(err)) {
    console.warn("[SERVER] client dropped mid-stream (ignored):", err.message)
    return
  }
  console.error("[SERVER] uncaughtException — exiting:", err)
  process.exit(1)
})

// Resolve the deployment profile before serving. An unknown AGENTICMIND_PROFILE
// refuses to start rather than silently running as `standard`.
const profile = resolveActiveProfile()
if (profile.isErr()) {
  console.error(`[SERVER] ${profile.error.message} — refusing to start`)
  process.exit(1)
}
console.log(`[SERVER] profile: ${profile.value}`)
const refusals = await bootRefusals(profile.value)
if (refusals.length > 0) {
  for (const reason of refusals) {
    console.error(`[SERVER] ${reason}`)
  }
  console.error("[SERVER] boot checks failed — refusing to start")
  process.exit(1)
}

const PORT = Number(process.env.PORT ?? 3000)

/** Web-standard request handler — identical under every runtime. */
const fetchHandler = (req: Request): Response | Promise<Response> => {
  const { pathname } = new URL(req.url)

  if (pathname === "/health" || pathname === "/") {
    return Response.json({ ok: true, service: "agenticmind-mcp" })
  }

  if (pathname === "/mcp" || pathname.startsWith("/mcp/")) {
    return mcpFetch(req)
  }

  if (pathname === "/hooks/audit") {
    return hooksAuditFetch(req)
  }

  return new Response("Not found", { status: 404 })
}

// Multi-tenant boot guard (AGENTICMIND_REQUIRE_RLS=1): prove row-level security
// holds for this login before serving a single request; exits 78 otherwise.
await enforceDbRoleGuard("server")

// Serve on whichever runtime is actually present. Bun ships a native HTTP
// server; on Node we use @hono/node-server, which runs a `fetch` handler with
// correct streaming for the MCP streamable-HTTP transport. The handler above is
// byte-for-byte identical across both — only the listener differs.
// Bind 0.0.0.0 so the port is reachable from outside the container (Bun.serve
// otherwise defaults to loopback, which a Docker/host port map can't reach).
// PORT=0 lets the OS pick a free port; the line below reports the one bound.
let boundPort: number = PORT
if ((globalThis as { Bun?: unknown }).Bun !== undefined) {
  const server = Bun.serve({
    port: PORT,
    hostname: "0.0.0.0",
    idleTimeout: 120,
    fetch: fetchHandler,
  })
  boundPort = server.port ?? PORT
} else {
  const { serve } = await import("@hono/node-server")
  const server = serve({ port: PORT, hostname: "0.0.0.0", fetch: fetchHandler })
  await new Promise<void>((resolve) => {
    server.once("listening", () => {
      resolve()
    })
  })
  const address = server.address()
  boundPort = typeof address === "object" && address !== null ? address.port : PORT
}

console.log(`[SERVER] AgenticMind MCP server listening on :${boundPort} (MCP at /mcp)`)
