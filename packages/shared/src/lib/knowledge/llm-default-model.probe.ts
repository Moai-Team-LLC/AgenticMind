// oxlint-disable node/no-process-env
/**
 * Run by llm-default-model.test.ts in a fresh process (settings are read once, at import).
 * Stubs only the wire, makes the completions the ingest pipeline makes, and prints the
 * model each request carried. Never reaches a real endpoint.
 */
import * as z from "zod"

import { completeKnowledge, completeKnowledgeJson, KNOWLEDGE_CHAT_MODEL } from "./llm"

const sent: string[] = []

const stubFetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
  const body = JSON.parse((await new Response(init?.body).text()) || "{}") as { model?: string }
  sent.push(body.model ?? "<none>")
  return Response.json({
    id: "c1",
    object: "chat.completion",
    created: 0,
    model: "stub",
    choices: [
      { index: 0, message: { role: "assistant", content: '{"ok":true}' }, finish_reason: "stop" },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  })
}
// Reflect.set: `typeof fetch` differs between the Bun and Node type sets (Bun adds preconnect).
Reflect.set(globalThis, "fetch", stubFetch)

const cards = await completeKnowledgeJson({
  system: "s",
  user: "u",
  schema: z.object({ ok: z.boolean() }),
})
const text = await completeKnowledge({ system: "s", user: "u" })
const own = await completeKnowledge({ system: "s", user: "u", model: "probe-own-model" })

// The AI SDK logs its own warnings to stdout, so the result goes last, on a line of its own.
process.stdout.write(
  `\n${JSON.stringify({
    resolved: KNOWLEDGE_CHAT_MODEL,
    sent,
    ok: cards.isOk() && text.isOk() && own.isOk(),
  })}\n`,
)
process.exit(0)
