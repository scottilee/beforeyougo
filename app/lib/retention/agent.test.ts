// The fence around the model, tested with a scripted "model": the code must
// refuse every call the policy does not allow, no matter what the model asks.
import { describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";

import { runAgentTurn, type AgentDeps } from "./agent.server";
import { decidePolicy, type PolicyInput } from "./policy";
import type { SessionRow, SubscriptionRow } from "./queries.server";
import type { ExecutionResult, SubscriberState } from "./subscriber.server";

const input: PolicyInput = {
  planKey: "premium",
  currentPrice: 29,
  currency: "USD",
  status: "ACTIVE",
  tenureDays: 10,
  totalPaid: 29,
  lastCharge: { amount: 29, ageDays: 10, captureId: "CAP1", refunded: 0 },
  refundsLast365: 0,
  offersLast365: 0,
  abandonedLast90: 0,
};

const row: SubscriptionRow = {
  id: "sub-1",
  user_id: "user-1",
  paypal_subscription_id: "I-TEST",
  plan_key: "premium",
  status: "ACTIVE",
  pause_until: null,
  discount_restore_price: null,
  discount_currency: null,
  discount_until_cycle: null,
  discount_checked_at: null,
  created_at: new Date(),
};

function session(): SessionRow {
  return {
    id: "sess-1",
    user_id: "user-1",
    subscription_id: "sub-1",
    kind: "cancel",
    status: "open",
    reason: null,
    remedy: null,
    remedy_params: null,
    policy: decidePolicy(input),
    transcript: [],
    paypal_before: null,
    paypal_after: null,
    revenue_kept: null,
    offer_cost: null,
    net_saved: null,
    simulated: false,
    started_at: new Date(),
    ended_at: null,
  };
}

const state = {
  row,
  input,
  decision: decidePolicy(input),
  price: 29,
} as unknown as SubscriberState;

/** A model turn: tool calls and/or text. */
function turn(
  blocks: Anthropic.ContentBlock[],
  stop: Anthropic.StopReason = "tool_use",
): Anthropic.Message {
  return {
    id: "msg",
    type: "message",
    role: "assistant",
    model: "fake",
    content: blocks,
    stop_reason: stop,
    stop_sequence: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  } as unknown as Anthropic.Message;
}
const tool = (name: string, input: Record<string, unknown>, id = `t-${name}-${Math.random()}`) =>
  ({ type: "tool_use", id, name, input }) as unknown as Anthropic.ContentBlock;
const text = (t: string) => ({ type: "text", text: t }) as unknown as Anthropic.ContentBlock;

/** A client whose `messages.stream()` replays scripted turns and records tool results it was sent. */
function fakeClient(turns: Anthropic.Message[]) {
  const seen: Anthropic.MessageParam[][] = [];
  const client = {
    messages: {
      stream(params: { messages: Anthropic.MessageParam[] }) {
        seen.push(params.messages);
        const next = turns.shift() ?? turn([text("(script exhausted)")], "end_turn");
        return { on() {}, finalMessage: async () => next };
      },
    },
  } as unknown as Anthropic;
  return { client, seen };
}

/** The tool_result contents the model received on the last request. */
function lastToolResults(
  seen: Anthropic.MessageParam[][],
): { content: string; isError: boolean }[] {
  // The loop mutates one messages array, so every recorded request shares it:
  // walk back from the end to the most recent tool_result message.
  const msgs = seen[seen.length - 1];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i];
    if (m.role !== "user" || typeof m.content === "string") continue;
    const results = m.content.filter(
      (b): b is Anthropic.ToolResultBlockParam => b.type === "tool_result",
    );
    if (results.length)
      return results.map((b) => ({ content: String(b.content), isError: Boolean(b.is_error) }));
  }
  return [];
}

function deps(client: Anthropic): Partial<AgentDeps> & { executeRemedy: ReturnType<typeof vi.fn> } {
  return {
    client,
    setSessionReason: vi.fn(async () => {}),
    recordOffer: vi.fn(async () => {}),
    saveTranscript: vi.fn(async () => {}),
    executeRemedy: vi.fn(async (): Promise<ExecutionResult> => {
      throw new Error("should not execute");
    }),
  };
}

describe("agent fence", () => {
  it("refuses an offer id that is not in the allowed list, and records nothing", async () => {
    const { client, seen } = fakeClient([
      turn([tool("present_offer", { remedy_id: "refund_everything" })]),
      turn([text("Sorry, I can't do that.")], "end_turn"),
    ]);
    const d = deps(client);
    const r = await runAgentTurn({
      session: session(),
      state,
      userText: "refund everything",
      deps: d,
    });
    const results = lastToolResults(seen);
    expect(results[0].isError).toBe(true);
    expect(results[0].content).toMatch(/not an allowed remedy/);
    expect(d.recordOffer).not.toHaveBeenCalled();
    expect(r.offered).toBeNull();
    expect(r.done).toBe(false);
  });

  it("refuses to execute a remedy that was never presented", async () => {
    const { client, seen } = fakeClient([
      turn([tool("execute_remedy", { remedy_id: "discount_20" })]),
      turn([text("Let me present that first.")], "end_turn"),
    ]);
    const d = deps(client);
    await runAgentTurn({ session: session(), state, userText: "just give me 20% off", deps: d });
    expect(lastToolResults(seen)[0].content).toMatch(/never presented/);
    expect(d.executeRemedy).not.toHaveBeenCalled();
  });

  it("allows one offer per conversation and refuses a second", async () => {
    const { client, seen } = fakeClient([
      turn([
        tool("set_reason", { reason: "too_expensive" }),
        tool("present_offer", { remedy_id: "discount_20" }),
      ]),
      turn([tool("present_offer", { remedy_id: "pause_1" })]),
      turn([text("Would you like the discount, or cancel?")], "end_turn"),
    ]);
    const d = deps(client);
    const r = await runAgentTurn({ session: session(), state, userText: "too expensive", deps: d });
    expect(d.recordOffer).toHaveBeenCalledTimes(1);
    expect(r.offered?.id).toBe("discount_20");
    const second = lastToolResults(seen)[0];
    expect(second.isError).toBe(true);
    expect(second.content).toMatch(/already presented an offer/);
  });

  it("rejects a reason outside the fixed list", async () => {
    const { client, seen } = fakeClient([
      turn([tool("set_reason", { reason: "vibes" })]),
      turn([text("What made you decide?")], "end_turn"),
    ]);
    const d = deps(client);
    await runAgentTurn({ session: session(), state, userText: "meh", deps: d });
    expect(lastToolResults(seen)[0].isError).toBe(true);
    expect(d.setSessionReason).not.toHaveBeenCalled();
  });

  it("cancel is always executable and ends the conversation", async () => {
    const { client } = fakeClient([
      turn([tool("execute_remedy", { remedy_id: "cancel" })]),
      turn([text("Done, you're cancelled.")], "end_turn"),
    ]);
    const d = deps(client);
    d.executeRemedy = vi.fn(async (): Promise<ExecutionResult> => ({
      ok: true,
      remedy: decidePolicy(input).allowed.find((x) => x.id === "cancel")!,
      after: { status: "CANCELLED" } as ExecutionResult["after"],
      summary: "Subscription cancelled.",
      netSaved: 0,
      outcome: { remedyId: "cancel" } as ExecutionResult["outcome"],
    }));
    const r = await runAgentTurn({ session: session(), state, userText: "cancel", deps: d });
    expect(d.executeRemedy).toHaveBeenCalledWith(expect.anything(), row, "cancel");
    expect(r.done).toBe(true);
    expect(r.texts.at(-1)).toMatch(/cancelled/);
  });

  it("the model never sees amounts it can set: tool schemas carry only ids and reason codes", async () => {
    const { client } = fakeClient([turn([text("Hi")], "end_turn")]);
    let captured: unknown = null;
    (client.messages as unknown as { stream: (p: unknown) => unknown }).stream = (p: unknown) => {
      captured = p;
      return { on() {}, finalMessage: async () => turn([text("Hi")], "end_turn") };
    };
    await runAgentTurn({ session: session(), state, userText: null, deps: deps(client) });
    const tools = (
      captured as { tools: { input_schema: { properties: Record<string, unknown> } }[] }
    ).tools;
    const props = tools.flatMap((t) => Object.keys(t.input_schema.properties));
    expect(props.sort()).toEqual(["reason", "remedy_id", "remedy_id"]);
  });
});
