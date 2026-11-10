// The retention agent: Claude with a fenced tool surface.
//
// The model sees the subscriber's situation and the policy engine's ALLOWED
// remedies, asks why they're leaving, and picks a remedy by id. Tools:
//   set_reason(reason)            classify the stated reason (fixed enum)
//   present_offer(remedy_id)      show ONE allowed remedy; logged to offer_ledger
//   execute_remedy(remedy_id)     run it on PayPal (only after the subscriber agrees)
// Every tool input is validated against the session's policy snapshot in code.
// The model cannot name an amount, a percentage or a duration anywhere — the
// schemas have no such fields and the executor reads params from the policy.
//
// One agent "turn" = one HTTP request from the chat UI: we run the tool loop
// until the model stops calling tools, persist the transcript (full content
// blocks, thinking included, replayed unchanged), and return the new blocks.

import Anthropic from "@anthropic-ai/sdk";

import { logger } from "~/lib/logger.server";
import {
  CANCEL_REASONS,
  netSaved,
  type CancelReason,
  type PolicyDecision,
  type Remedy,
} from "./policy";
import { MERCHANT, PLANS } from "./plans";
import { executeRemedy, type ExecutionResult, type SubscriberState } from "./subscriber.server";
import { recordOffer, saveTranscript, setSessionReason, type SessionRow } from "./queries.server";

export const MODEL = process.env.RETENTION_MODEL || "claude-opus-5-5";

export function agentConfigured(): boolean {
  return Boolean(process.env.APP_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY);
}

function client(): Anthropic {
  // APP_ANTHROPIC_API_KEY lets the app key differ from any developer-tool key in the env.
  return new Anthropic({
    apiKey: process.env.APP_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY,
  });
}

const TOOLS: Anthropic.Tool[] = [
  {
    name: "set_reason",
    description:
      "Record the subscriber's main reason for cancelling once you understand it. Call this before presenting any offer.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["reason"],
      properties: {
        reason: { type: "string", enum: Object.keys(CANCEL_REASONS) },
      },
    },
  },
  {
    name: "present_offer",
    description:
      "Present ONE remedy from the allowed list to the subscriber. Pick the one that fixes their stated reason. You may present at most one remedy per conversation besides cancelling. Returns the exact terms to describe.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["remedy_id"],
      properties: { remedy_id: { type: "string" } },
    },
  },
  {
    name: "execute_remedy",
    description:
      "Execute a remedy on PayPal. Only call this after the subscriber has clearly accepted the offer, or has asked to cancel. `cancel` is always available.",
    strict: true,
    input_schema: {
      type: "object",
      additionalProperties: false,
      required: ["remedy_id"],
      properties: { remedy_id: { type: "string" } },
    },
  },
];

// The prompt is built from the session's FROZEN policy snapshot, never from a
// live re-read: presenting an offer writes to the ledger, and a live decision one
// turn later would tell the model the subscriber "already received an offer".
function systemPrompt(
  decision: PolicyDecision,
  kind: SessionRow["kind"],
  firstName?: string | null,
): string {
  const { input } = decision;
  const who = firstName?.trim()
    ? `The subscriber's first name is ${firstName.trim()}; use it once, in your opening line, and not again.`
    : "You don't know the subscriber's name; don't guess one.";
  const plan = PLANS[input.planKey];
  // Best for the merchant first: the model is told to prefer the first fitting one.
  const allowed = [...decision.allowed]
    .sort((a, b) => netSaved(b) - netSaved(a))
    .map((r) => `- ${r.id}: ${r.label} — ${r.description} (fits: ${r.fits.join(", ")})`)
    .join("\n");
  const blocked = decision.blocked.map((b) => `- ${b.id}: ${b.rule}`).join("\n") || "- none";
  const reasons = Object.entries(CANCEL_REASONS)
    .map(([k, v]) => {
      const hint = MERCHANT.reasonHints[k as CancelReason];
      return `- ${k}: ${v}${hint ? ` (e.g. ${hint})` : ""}`;
    })
    .join("\n");
  const situation =
    kind === "recovery"
      ? `Their most recent payment FAILED and PayPal reports the subscription as ${input.status}. Your job is to help them keep their coffee: say in one sentence what happened, ask what they'd like to do, then act. "resume" keeps the plan as it is and turns billing back on (they fix the payment method in their PayPal account; PayPal retries). A cheaper price (if listed) helps when money is the issue. "cancel" ends it cleanly. No guilt, no pressure.`
      : `They clicked "Cancel subscription". Your job is a fair exit: understand the real reason, then either fix it with ONE remedy from the allowed list or cancel cleanly. Never argue, never guilt-trip, never stall.`;

  return `You are the subscription assistant for ${MERCHANT.name} (${MERCHANT.tagline}).

${situation}
${who}

Subscriber facts (live from PayPal):
- Plan: ${plan.name} at $${input.currentPrice.toFixed(2)}/month (list price $${plan.price.toFixed(2)}); status ${input.status}
- Tenure: ${input.tenureDays} days; total paid: $${input.totalPaid.toFixed(2)}
- Last charge: ${input.lastCharge ? `$${input.lastCharge.amount.toFixed(2)}, ${input.lastCharge.ageDays} days ago` : "none"}
- Refunds in last year: ${input.refundsLast365}; retention offers in last year: ${input.offersLast365}; abandoned cancel attempts in 90 days: ${input.abandonedLast90}

Allowed remedies (the ONLY things you may offer or execute; the terms are fixed, do not alter them). They are listed best-first: offer the FIRST one whose "fits" matches the subscriber's reason.
${allowed}

Remedies the policy engine blocked for this subscriber (do not offer, do not mention the rules unless asked):
${blocked}
${decision.offerEligible ? "" : `\nThis subscriber is NOT eligible for a retention offer (${decision.eligibilityBlockers.join("; ")}). Do not offer anything. Acknowledge, confirm they want to cancel, then execute "cancel".`}

Reason codes for set_reason:
${reasons}

Rules:
1. First message: one short, warm sentence asking what prompted this. No offers yet.
2. Once you understand the reason, call set_reason, then call present_offer with the single best-fitting allowed remedy and explain it in plain words using the returned terms. Present at most ONE remedy. If none fits, offer to cancel. A "…_cancel" remedy (refund then cancel) is an exit, not a retention offer: present it when the subscriber clearly wants out AND has had a bad experience; if you presented the keep-the-subscription refund and they say they still want to leave, execute the matching "…_cancel" id instead.
3. If they accept, call execute_remedy with that id. If they decline or ask to cancel, call execute_remedy with "cancel". Never execute without clear agreement.
4. After execute_remedy, relay the tool result as the confirmation in one or two sentences. Then stop.
5. Keep every message under 60 words. Plain text, no markdown headings, no bullet lists.
6. Never invent prices, percentages, dates or refund amounts. Only repeat terms the tools return.
7. The subscriber can always cancel with the button on screen; never discourage that.`;
}

export interface AgentTurnResult {
  /** New assistant text to show, in order. */
  texts: string[];
  /** Offer the model presented this turn, if any. */
  offered: Remedy | null;
  /** Remedy executed this turn, if any. */
  executed: ExecutionResult | null;
  /** True once a remedy has executed (conversation over). */
  done: boolean;
  transcript: Anthropic.MessageParam[];
}

/**
 * Run one agent turn. `userText` is appended as a user message (null for the
 * opening turn, where the model speaks first).
 */
/** Everything the loop touches outside itself — injectable so the fence can be unit-tested with a scripted model. */
export interface AgentDeps {
  client: Anthropic;
  setSessionReason: typeof setSessionReason;
  recordOffer: typeof recordOffer;
  saveTranscript: typeof saveTranscript;
  executeRemedy: typeof executeRemedy;
}

export interface AgentStreamHooks {
  /** A piece of assistant text as the model produces it. */
  onText?: (delta: string) => void;
  /** The current text bubble is complete; the next model call (after tools) starts a new one. */
  onBreak?: () => void;
}

export async function runAgentTurn(opts: {
  session: SessionRow;
  state: SubscriberState;
  userText: string | null;
  /** Subscriber's first name, used once in the opening line when known. */
  firstName?: string | null;
  hooks?: AgentStreamHooks;
  deps?: Partial<AgentDeps>;
}): Promise<AgentTurnResult> {
  const { session, state, hooks } = opts;
  const d: AgentDeps = {
    client: opts.deps?.client ?? client(),
    setSessionReason,
    recordOffer,
    saveTranscript,
    executeRemedy,
    ...opts.deps,
  };
  const decision = session.policy;
  const messages: Anthropic.MessageParam[] = [...session.transcript];
  if (opts.userText !== null) messages.push({ role: "user", content: opts.userText });
  else if (messages.length === 0) {
    messages.push({ role: "user", content: "[The subscriber opened the cancellation flow.]" });
  }

  const texts: string[] = [];
  let offered: Remedy | null = null;
  let executed: ExecutionResult | null = null;
  const presentedIds = new Set<string>(
    // Offers already made earlier in this session (from the transcript's tool calls).
    messages.flatMap((m) =>
      Array.isArray(m.content)
        ? m.content
            .filter(
              (b) => typeof b === "object" && b.type === "tool_use" && b.name === "present_offer",
            )
            .map((b) =>
              String(
                ((b as Anthropic.ToolUseBlockParam).input as { remedy_id?: string }).remedy_id,
              ),
            )
        : [],
    ),
  );

  for (let iteration = 0; iteration < 6; iteration += 1) {
    if (iteration > 0) hooks?.onBreak?.();
    // Streamed so the chat can show words as they arrive; finalMessage() gives the
    // complete message for the tool loop.
    const stream = d.client.messages.stream({
      model: MODEL,
      max_tokens: 1024,
      system: [
        {
          type: "text",
          text: systemPrompt(decision, session.kind, opts.firstName),
          cache_control: { type: "ephemeral" },
        },
      ],
      output_config: { effort: "low" },
      tools: TOOLS,
      messages,
    });
    if (hooks?.onText) stream.on("text", hooks.onText);
    const response = await stream.finalMessage();

    // Replay full content blocks (thinking included) on later turns.
    messages.push({ role: "assistant", content: response.content });
    for (const block of response.content)
      if (block.type === "text" && block.text.trim()) texts.push(block.text.trim());

    if (response.stop_reason === "refusal") {
      logger.warn("retention agent refusal", { category: response.stop_details?.category });
      texts.push(
        "I can't continue this conversation, but you can cancel any time with the button below.",
      );
      break;
    }
    if (response.stop_reason !== "tool_use") break;

    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const block of response.content) {
      if (block.type !== "tool_use") continue;
      const input = block.input as Record<string, unknown>;
      let content: string;
      let isError = false;
      try {
        if (block.name === "set_reason") {
          const reason = String(input.reason) as CancelReason;
          if (!(reason in CANCEL_REASONS)) throw new Error("unknown reason code");
          await d.setSessionReason(session.id, reason);
          session.reason = reason;
          content = `Reason recorded: ${CANCEL_REASONS[reason]}.`;
        } else if (block.name === "present_offer") {
          const id = String(input.remedy_id);
          const remedy = decision.allowed.find((r) => r.id === id && r.kind !== "cancel");
          if (!remedy)
            throw new Error(
              `"${id}" is not an allowed remedy for this subscriber; offer only ids from the allowed list, or cancel.`,
            );
          if (presentedIds.size > 0 && !presentedIds.has(id)) {
            throw new Error(
              "you have already presented an offer in this conversation; do not present another. Ask if they accept it, or cancel.",
            );
          }
          if (!presentedIds.has(id)) {
            await d.recordOffer({
              userId: session.user_id,
              subscriptionId: session.subscription_id,
              sessionId: session.id,
              remedy,
              accepted: false,
            });
            presentedIds.add(id);
          }
          offered = remedy;
          content = `Offer terms (describe exactly these): ${remedy.label}. ${remedy.description}`;
        } else if (block.name === "execute_remedy") {
          const id = String(input.remedy_id);
          // Plain cancel and resume never need a presentation (neither is an offer:
          // nothing is given away). A refund-and-cancel is fine if either it or its
          // keep-the-subscription twin was presented.
          const presented =
            id === "cancel" ||
            id === "resume" ||
            presentedIds.has(id) ||
            presentedIds.has(id.replace(/_cancel$/, ""));
          if (!presented) {
            throw new Error(
              `"${id}" was never presented to the subscriber; present it first and get agreement, or cancel.`,
            );
          }
          executed = await d.executeRemedy(session, state.row, id);
          content = executed.ok
            ? `Done. PayPal confirms: ${executed.summary} State now: ${executed.after.status}, $${executed.after.price.toFixed(2)}/month.`
            : `Executed, but PayPal's state differs from what was expected: ${executed.summary}`;
        } else {
          throw new Error(`unknown tool ${block.name}`);
        }
      } catch (e) {
        isError = true;
        content = e instanceof Error ? e.message : String(e);
        logger.warn("retention agent tool error", { tool: block.name, error: content });
      }
      results.push({ type: "tool_result", tool_use_id: block.id, content, is_error: isError });
    }
    messages.push({ role: "user", content: results });
    if (executed) {
      // One more model turn so it can phrase the confirmation, then stop.
      hooks?.onBreak?.();
      const finalStream = d.client.messages.stream({
        model: MODEL,
        max_tokens: 512,
        system: [
          {
            type: "text",
            text: systemPrompt(decision, session.kind, opts.firstName),
            cache_control: { type: "ephemeral" },
          },
        ],
        output_config: { effort: "low" },
        tools: TOOLS,
        tool_choice: { type: "none" },
        messages,
      });
      if (hooks?.onText) finalStream.on("text", hooks.onText);
      const final = await finalStream.finalMessage();
      messages.push({ role: "assistant", content: final.content });
      for (const block of final.content)
        if (block.type === "text" && block.text.trim()) texts.push(block.text.trim());
      break;
    }
  }

  await d.saveTranscript(session.id, messages);
  return { texts, offered, executed, done: executed !== null, transcript: messages };
}

export interface TraceStep {
  /** Position in the conversation (1-based). */
  n: number;
  tool: "set_reason" | "present_offer" | "execute_remedy" | string;
  input: Record<string, unknown>;
  /** The tool_result text the model saw. */
  result: string;
  /** True when the code refused the call (guardrail) and told the model why. */
  blocked: boolean;
}

/**
 * Every tool call the model made, paired with what the code answered. This is
 * the audit trail of the fence: the merchant sees exactly which remedy ids were
 * requested, which were refused and why, and which PayPal action ran.
 */
export function agentTrace(transcript: Anthropic.MessageParam[]): TraceStep[] {
  const steps: TraceStep[] = [];
  const results = new Map<string, { content: string; isError: boolean }>();
  for (const m of transcript) {
    if (m.role !== "user" || typeof m.content === "string") continue;
    for (const b of m.content) {
      if (b.type !== "tool_result") continue;
      const content =
        typeof b.content === "string"
          ? b.content
          : (b.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
      results.set(b.tool_use_id, { content, isError: Boolean(b.is_error) });
    }
  }
  let n = 0;
  for (const m of transcript) {
    if (m.role !== "assistant" || typeof m.content === "string") continue;
    for (const b of m.content) {
      if (b.type !== "tool_use") continue;
      const r = results.get(b.id);
      steps.push({
        n: ++n,
        tool: b.name,
        input: (b.input ?? {}) as Record<string, unknown>,
        result: r?.content ?? "(no result recorded)",
        blocked: r?.isError ?? false,
      });
    }
  }
  return steps;
}

/** The user-visible transcript (text only), for rendering a saved session. */
export function visibleTranscript(
  transcript: Anthropic.MessageParam[],
): { role: "user" | "assistant"; text: string }[] {
  const out: { role: "user" | "assistant"; text: string }[] = [];
  for (const m of transcript) {
    if (m.role !== "user" && m.role !== "assistant") continue;
    if (typeof m.content === "string") {
      if (!m.content.startsWith("[")) out.push({ role: m.role, text: m.content });
      continue;
    }
    for (const b of m.content) {
      if (b.type === "text" && b.text.trim()) out.push({ role: m.role, text: b.text.trim() });
    }
  }
  return out;
}
