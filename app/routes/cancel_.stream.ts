// Streaming agent turn for the cancel chat. POST { session, text } and read
// newline-delimited JSON events as the model speaks:
//   {"type":"text","delta":"…"}   a piece of the current assistant bubble
//   {"type":"break"}              the bubble is complete; a new one may follow (after tools)
//   {"type":"final",…}            same shape the non-streaming action returns
//   {"type":"error","message"}    something failed; the chat shows it
// The plain action on /cancel remains the no-JS fallback.
import type { ActionFunctionArgs } from "react-router";

import { requireProfile } from "~/auth/auth";
import { consume, rateLimitMessage } from "~/lib/rate-limit.server";
import { getLimit } from "~/lib/statsig.server";
import { agentConfigured, runAgentTurn } from "~/lib/retention/agent.server";
import { getSession } from "~/lib/retention/queries.server";
import { loadSubscriberState } from "~/lib/retention/subscriber.server";
import { logger } from "~/lib/logger.server";

export async function action({ request }: ActionFunctionArgs) {
  const { userId, name } = await requireProfile(request);
  // Every turn costs model tokens: cap turns per user so a script can't run up the
  // bill or grind the policy with rapid-fire attempts.
  const rl = consume("chat", userId, getLimit("chat"));
  if (!rl.ok) return json400(rateLimitMessage(rl));
  const form = await request.formData();
  const sessionId = String(form.get("session") ?? "");
  const text = String(form.get("text") ?? "")
    .trim()
    .slice(0, 1000);
  const session = await getSession(sessionId, userId);
  if (!session || session.status !== "open") return json400("This conversation has ended.");
  if (!text) return json400("Say something first.");
  if (!agentConfigured()) return json400("The assistant is not configured.");
  const state = await loadSubscriberState(userId);
  if (!state) return json400("No subscription.");

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: Record<string, unknown>) =>
        controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
      try {
        const turn = await runAgentTurn({
          session,
          state,
          userText: text,
          firstName: name.split(" ")[0],
          hooks: {
            onText: (delta) => send({ type: "text", delta }),
            onBreak: () => send({ type: "break" }),
          },
        });
        send({
          type: "final",
          texts: turn.texts,
          done: turn.done,
          outcome: turn.executed?.outcome ?? null,
        });
      } catch (e) {
        logger.error("streaming agent turn failed", { error: e });
        send({
          type: "error",
          message: "Something went wrong on our side. You can still cancel below.",
        });
      } finally {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      // Keep proxies from buffering the stream.
      "x-accel-buffering": "no",
    },
  });
}

function json400(message: string) {
  return new Response(JSON.stringify({ type: "error", message }), {
    status: 400,
    headers: { "content-type": "application/json" },
  });
}
