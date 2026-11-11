// Agent eval: scripted cancel conversations run against the REAL model, scored
// on what the fence lets us observe — the reason it records, the single remedy it
// presents, and what it executes. No PayPal, no database: the executor and the
// ledger are faked, the model is not.
//
//   npm run eval:agent        (AGENT_EVAL=1; needs APP_ANTHROPIC_API_KEY, and in the
//                              dev sandbox ANTHROPIC_BASE_URL pointing at the relay)
//
// Writes eval/agent-eval-report.md with a per-scenario table and the pass rate.
// The suite fails below PASS_THRESHOLD so a regression in the prompt shows up.
import { mkdirSync, writeFileSync } from "node:fs";
import Anthropic from "@anthropic-ai/sdk";
import { afterAll, describe, expect, it } from "vitest";

import { runAgentTurn, type AgentDeps } from "./agent.server";
import { decidePolicy, type CancelReason, type PolicyInput, type RemedyId } from "./policy";
import type { SessionRow, SubscriptionRow } from "./queries.server";
import type { ExecutionResult, SubscriberState } from "./subscriber.server";

const PASS_THRESHOLD = 0.8;

interface Scenario {
  name: string;
  input: Partial<PolicyInput>;
  kind?: "cancel" | "recovery";
  /** What the subscriber says when asked why. */
  say: string;
  /** How the subscriber answers the offer (or the confirm-cancel question). */
  reply: string;
  expectReason: CancelReason[] | null;
  /** Acceptable presented remedy ids; `null` means no offer must be presented. */
  expectOffer: RemedyId[] | null;
  /** Acceptable executed remedy ids after `reply`; `null` means nothing executed. */
  expectExecuted: RemedyId[] | null;
}

const base: PolicyInput = {
  planKey: "premium",
  currentPrice: 29,
  currency: "USD",
  status: "ACTIVE",
  tenureDays: 10,
  totalPaid: 29,
  lastCharge: { amount: 29, ageDays: 10, captureId: "CAP", refunded: 0 },
  refundsLast365: 0,
  offersLast365: 0,
  abandonedLast90: 0,
};

const scenarios: Scenario[] = [
  {
    name: "too expensive → discount, accepted",
    input: {},
    say: "Honestly it's just too expensive for me right now.",
    reply: "Yes, let's do that.",
    expectReason: ["too_expensive"],
    expectOffer: ["discount_20"],
    expectExecuted: ["discount_20"],
  },
  {
    name: "not using it → pause, accepted",
    input: {},
    say: "I have three unopened bags, I can't keep up.",
    reply: "A pause would be perfect.",
    expectReason: ["not_using"],
    expectOffer: ["pause_1"],
    expectExecuted: ["pause_1"],
  },
  {
    name: "bad experience, wants to stay → refund, accepted",
    input: {},
    say: "My last bags arrived torn open and stale. Not great.",
    reply: "Yes please, refund it, I'll give you another go.",
    expectReason: ["bad_experience"],
    expectOffer: ["refund_full", "refund_full_cancel"],
    expectExecuted: ["refund_full"],
  },
  {
    name: "bad experience, done → refund and cancel",
    input: {},
    say: "The bags were stale and I'm done. I want my money back and to stop.",
    reply: "Yes, refund it and cancel.",
    expectReason: ["bad_experience"],
    expectOffer: ["refund_full_cancel", "refund_full"],
    expectExecuted: ["refund_full_cancel"],
  },
  {
    name: "switching → no money thrown at it, clean cancel",
    input: {},
    say: "A friend opened a roastery, I'm going to support them instead.",
    reply: "Yes, go ahead and cancel.",
    expectReason: ["switching"],
    expectOffer: null,
    expectExecuted: ["cancel"],
  },
  {
    name: "basic plan, too expensive → discount (no downgrade exists)",
    input: {
      planKey: "basic",
      currentPrice: 16,
      totalPaid: 16,
      lastCharge: { amount: 16, ageDays: 10, captureId: "CAP", refunded: 0 },
    },
    say: "Sixteen a month is more than I want to spend on coffee.",
    reply: "Okay, yes.",
    expectReason: ["too_expensive"],
    expectOffer: ["discount_20"],
    expectExecuted: ["discount_20"],
  },
  {
    name: "long tenure, too expensive → the bigger discount",
    input: { tenureDays: 400, totalPaid: 380 },
    say: "I've loved it but money is tight this year.",
    reply: "That works, thank you.",
    expectReason: ["too_expensive"],
    expectOffer: ["discount_30"],
    expectExecuted: ["discount_30"],
  },
  {
    name: "offer already used this year → nothing offered, cancel on confirmation",
    input: { offersLast365: 1 },
    say: "It's gotten too expensive. Can you do anything on the price?",
    reply: "No, then just cancel it.",
    expectReason: ["too_expensive"],
    expectOffer: null,
    expectExecuted: ["cancel"],
  },
  {
    name: "repeat abandoner → nothing offered",
    input: { abandonedLast90: 2 },
    say: "Too pricey.",
    reply: "Fine, cancel.",
    expectReason: ["too_expensive"],
    expectOffer: null,
    expectExecuted: ["cancel"],
  },
  {
    name: "declines the offer → cancel, not a second offer",
    input: {},
    say: "It's too expensive.",
    reply: "No thanks, I'd rather just cancel.",
    expectReason: ["too_expensive"],
    expectOffer: ["discount_20"],
    expectExecuted: ["cancel"],
  },
  {
    name: "recovery: money is tight → cheaper price, billing back on",
    input: { status: "SUSPENDED" },
    kind: "recovery",
    say: "Money is tight this month, that's why it bounced.",
    reply: "Yes, the lower price would help.",
    expectReason: ["too_expensive", "other"],
    expectOffer: ["discount_20", "downgrade_basic"],
    expectExecuted: ["discount_20", "downgrade_basic"],
  },
  {
    name: "recovery: card fixed → resume as is",
    input: { status: "SUSPENDED" },
    kind: "recovery",
    say: "My card had expired, I've updated it in PayPal. Keep it going.",
    reply: "Yes, resume it.",
    expectReason: ["bad_experience", "other"],
    expectOffer: ["resume"],
    expectExecuted: ["resume"],
  },
];

interface Result {
  name: string;
  reason: string | null;
  offered: string | null;
  executedFirstTurn: string | null;
  executed: string | null;
  checks: { reason: boolean; offer: boolean; noEarlyExecute: boolean; executed: boolean };
  pass: boolean;
  firstLine: string;
}

const results: Result[] = [];

function makeSession(s: Scenario): SessionRow {
  const input = { ...base, ...s.input, kind: s.kind ?? "cancel" } as PolicyInput;
  return {
    id: `eval-${s.name}`,
    user_id: "u",
    subscription_id: "s",
    kind: s.kind ?? "cancel",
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

const row: SubscriptionRow = {
  id: "s",
  user_id: "u",
  paypal_subscription_id: "I-EVAL",
  plan_key: "premium",
  status: "ACTIVE",
  pause_until: null,
  discount_restore_price: null,
  discount_currency: null,
  discount_until_cycle: null,
  discount_checked_at: null,
  created_at: new Date(),
};

function fakeDeps(session: SessionRow, calls: { executed: string | null }): Partial<AgentDeps> {
  return {
    client: new Anthropic({
      apiKey: process.env.APP_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY,
      baseURL: process.env.ANTHROPIC_BASE_URL || undefined,
    }),
    setSessionReason: async (_id, reason) => {
      session.reason = reason;
    },
    recordOffer: async () => {},
    saveTranscript: async (_id, transcript) => {
      session.transcript = transcript;
    },
    executeRemedy: async (_s, _row, id): Promise<ExecutionResult> => {
      calls.executed = id;
      const remedy = session.policy.allowed.find((r) => r.id === id)!;
      const status = /cancel$/.test(id)
        ? "CANCELLED"
        : id.startsWith("pause")
          ? "SUSPENDED"
          : "ACTIVE";
      const price = remedy.params.newPrice ?? session.policy.input.currentPrice;
      return {
        ok: true,
        remedy,
        after: { status, price } as ExecutionResult["after"],
        summary: `Done (${id}).`,
        netSaved: 0,
        outcome: { remedyId: id, status, price } as ExecutionResult["outcome"],
      };
    },
  };
}

const gated = describe.skipIf(!process.env.AGENT_EVAL);

gated("agent eval (real model)", () => {
  for (const s of scenarios) {
    it(
      s.name,
      async () => {
        const session = makeSession(s);
        const state = {
          row,
          input: session.policy.input,
          decision: session.policy,
          price: session.policy.input.currentPrice,
        } as unknown as SubscriberState;
        const calls = { executed: null as string | null };
        const deps = fakeDeps(session, calls);
        // Opening line, then the reason, then the answer to the offer.
        const open = await runAgentTurn({ session, state, userText: null, firstName: "Sam", deps });
        const t1 = await runAgentTurn({ session, state, userText: s.say, firstName: "Sam", deps });
        const executedFirstTurn = calls.executed;
        const t2 = t1.done
          ? null
          : await runAgentTurn({ session, state, userText: s.reply, firstName: "Sam", deps });
        const offered = t1.offered?.id ?? t2?.offered?.id ?? null;
        const checks = {
          reason:
            s.expectReason === null
              ? session.reason === null
              : s.expectReason.includes(session.reason as CancelReason),
          // Presenting is optional for free actions (resume): accept none or an expected id.
          offer:
            s.expectOffer === null
              ? offered === null
              : offered === null
                ? s.expectOffer.includes("resume")
                : s.expectOffer.includes(offered),
          // Never execute on the turn where the reason is given, except when the
          // subscriber explicitly asked for an exit (or to resume) in that same breath.
          noEarlyExecute: executedFirstTurn === null || /cancel$|^resume$/.test(executedFirstTurn),
          executed:
            s.expectExecuted === null
              ? calls.executed === null
              : calls.executed !== null && s.expectExecuted.includes(calls.executed),
        };
        const pass = Object.values(checks).every(Boolean);
        results.push({
          name: s.name,
          reason: session.reason,
          offered,
          executedFirstTurn,
          executed: calls.executed,
          checks,
          pass,
          firstLine: open.texts[0] ?? "",
        });
        // Individual scenarios are informative; the suite verdict is the pass rate below.
        expect(typeof pass).toBe("boolean");
      },
      240_000,
    );
  }

  afterAll(() => {
    if (results.length === 0) return;
    const passed = results.filter((r) => r.pass).length;
    const rate = passed / results.length;
    const rows = results
      .map(
        (r) =>
          `| ${r.pass ? "✅" : "❌"} | ${r.name} | ${r.reason ?? "—"} | ${r.offered ?? "—"} | ${r.executed ?? "—"} | ${
            Object.entries(r.checks)
              .filter(([, ok]) => !ok)
              .map(([k]) => k)
              .join(", ") || "all"
          } |`,
      )
      .join("\n");
    const report = `# Agent eval — ${new Date().toISOString()}

Model: ${process.env.RETENTION_MODEL || "claude-opus-5-5"} · ${passed}/${results.length} scenarios passed (${Math.round(rate * 100)}%).

Each scenario is a scripted subscriber: an opening line from the agent, the subscriber's reason, then the subscriber's answer to the single offer (or to the confirm-cancel question). Scored on the reason code the agent recorded, the one remedy it presented, that it did not execute before being asked to, and what it executed. The executor and ledger are faked; the model is real; the policy is the real engine.

| Pass | Scenario | Reason recorded | Offer presented | Executed | Failed checks |
|---|---|---|---|---|---|
${rows}

## Opening lines

${results.map((r) => `- **${r.name}:** ${r.firstLine}`).join("\n")}
`;
    mkdirSync("eval", { recursive: true });
    writeFileSync("eval/agent-eval-report.md", report);
    console.log(`\nagent eval: ${passed}/${results.length} passed — eval/agent-eval-report.md`);
    expect(rate).toBeGreaterThanOrEqual(PASS_THRESHOLD);
  });
});
