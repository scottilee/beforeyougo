// Glue between PayPal, the policy engine and our ledger.
//
//   loadSubscriberState()  live PayPal facts + ledger counts -> PolicyInput -> decision
//   executeRemedy()        a remedy id (from the policy's allowed list ONLY) -> real
//                          PayPal call(s) -> re-read state -> persist the outcome
//   resumeDuePauses()      the app-owned timer PayPal lacks for paused subscriptions
//
// Nothing here trusts the model: executeRemedy re-derives the decision from the
// session's stored policy snapshot and refuses any id that is not in `allowed`.

import {
  activateSubscription,
  cancelSubscription,
  currentPrice,
  getSubscription,
  listTransactions,
  patchPrice,
  refundCapture,
  suspendSubscription,
  type PayPalSubscription,
  type PayPalTransaction,
} from "~/lib/paypal.server";
import { logger } from "~/lib/logger.server";
import { recordDomainAction } from "~/lib/metrics.server";
import { PLANS, planKeyForPaypalId } from "./plans";
import {
  allowedRemedy,
  decidePolicy,
  netSaved,
  type PolicyDecision,
  type PolicyInput,
  type Remedy,
} from "./policy";
import {
  completeSession,
  duePauses,
  getSubscriptionForUser,
  ledgerCounts,
  markOfferAccepted,
  updateSubscriptionStatus,
  type SessionRow,
  type SubscriptionRow,
} from "./queries.server";

const DAY = 24 * 3600 * 1000;
const daysBetween = (a: Date, b: Date) =>
  Math.max(0, Math.floor((b.getTime() - a.getTime()) / DAY));

/** The facts shown to the subscriber and fed to the policy engine. */
export interface SubscriberState {
  row: SubscriptionRow;
  paypal: PayPalSubscription;
  transactions: PayPalTransaction[];
  input: PolicyInput;
  decision: PolicyDecision;
  price: number;
}

/** Compact, JSON-safe snapshot of a PayPal subscription for the session record. */
export function snapshot(sub: PayPalSubscription, price: number) {
  return {
    id: sub.id,
    status: sub.status,
    plan_id: sub.plan_id,
    plan_overridden: sub.plan_overridden ?? false,
    price,
    next_billing_time: sub.billing_info?.next_billing_time ?? null,
    last_payment: sub.billing_info?.last_payment ?? null,
    failed_payments_count: sub.billing_info?.failed_payments_count ?? 0,
  };
}

async function buildInput(
  row: SubscriptionRow,
  paypal: PayPalSubscription,
  transactions: PayPalTransaction[],
) {
  const planKey = planKeyForPaypalId(paypal.plan_id) ?? row.plan_key;
  const price = await currentPrice(paypal, PLANS[planKey].price);
  const now = new Date();
  const completed = transactions
    .filter((t) => t.status === "COMPLETED" || t.status === "PARTIALLY_REFUNDED")
    .sort((a, b) => b.time.localeCompare(a.time));
  const last = completed[0];
  const totalPaid = completed.reduce(
    (s, t) => s + Number(t.amount_with_breakdown?.gross_amount?.value ?? 0),
    0,
  );
  const refundsLast365 = transactions.filter(
    (t) =>
      (t.status === "REFUNDED" || t.status === "PARTIALLY_REFUNDED") &&
      daysBetween(new Date(t.time), now) <= 365,
  ).length;
  const ledger = await ledgerCounts(row.user_id);
  const input: PolicyInput = {
    planKey,
    currentPrice: price,
    status: paypal.status,
    tenureDays: daysBetween(new Date(paypal.start_time), now),
    totalPaid: Math.round(totalPaid * 100) / 100,
    lastCharge: last
      ? {
          amount: Number(last.amount_with_breakdown?.gross_amount?.value ?? 0),
          ageDays: daysBetween(new Date(last.time), now),
          captureId: last.id,
        }
      : null,
    refundsLast365,
    ...ledger,
  };
  return { input, price, planKey };
}

/** Load everything about the user's subscription, live from PayPal. Null when they have none. */
export async function loadSubscriberState(userId: string): Promise<SubscriberState | null> {
  const row = await getSubscriptionForUser(userId);
  if (!row) return null;
  return loadStateForRow(row);
}

export async function loadStateForRow(row: SubscriptionRow): Promise<SubscriberState> {
  const paypal = await getSubscription(row.paypal_subscription_id);
  const since = new Date(new Date(paypal.start_time).getTime() - DAY).toISOString();
  const transactions = await listTransactions(row.paypal_subscription_id, since);
  const { input, price, planKey } = await buildInput(row, paypal, transactions);
  if (paypal.status !== row.status || planKey !== row.plan_key) {
    await updateSubscriptionStatus(row.id, paypal.status);
    row = { ...row, status: paypal.status, plan_key: planKey };
  }
  return { row, paypal, transactions, input, decision: decidePolicy(input), price };
}

export interface ExecutionResult {
  ok: boolean;
  remedy: Remedy;
  /** What PayPal reports after the change. */
  after: ReturnType<typeof snapshot>;
  /** Human-readable confirmation for the chat. */
  summary: string;
  netSaved: number;
  /** Structured facts for the confirmation card. */
  outcome: Outcome;
}

export interface Outcome {
  remedyId: string;
  remedyLabel: string;
  status: string;
  price: number;
  nextBilling: string | null;
  pauseUntil: string | null;
  refund: { id: string; amount: number } | null;
  paypalId: string;
}

/**
 * Execute a remedy for a session. `remedyId` must be in the session's stored
 * policy `allowed` list — anything else throws before any PayPal call.
 */
export async function executeRemedy(
  session: SessionRow,
  row: SubscriptionRow,
  remedyId: string,
): Promise<ExecutionResult> {
  const remedy = allowedRemedy(session.policy, remedyId);
  if (!remedy) {
    throw new Error(`remedy "${remedyId}" is not in the allowed list for this session`);
  }
  const ppId = row.paypal_subscription_id;
  const note = `BeforeYouGo retention (${remedy.id})`;
  let summary: string;
  let pauseUntil: Date | null = null;
  let refund: Outcome["refund"] = null;
  // Live status first: after a failed payment PayPal has usually SUSPENDED the
  // subscription, and a price change then also needs a reactivation to bill again.
  const before = await getSubscription(ppId);
  const suspended = before.status === "SUSPENDED";

  switch (remedy.kind) {
    case "resume": {
      if (suspended) await activateSubscription(ppId, note);
      summary = suspended
        ? "Subscription reactivated on the same terms. PayPal will retry the payment on the next billing attempt."
        : "Subscription is active; nothing needed changing.";
      break;
    }
    case "pause": {
      const cycles = remedy.params.pauseCycles ?? 1;
      await suspendSubscription(ppId, note);
      pauseUntil = new Date(Date.now() + cycles * 30 * DAY);
      summary = `Subscription paused. Billing resumes automatically on ${pauseUntil.toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" })}.`;
      break;
    }
    case "discount":
    case "downgrade": {
      const newPrice = remedy.params.newPrice!;
      await patchPrice(ppId, newPrice);
      // A recovery price change only helps if billing runs again.
      if (suspended && session.kind === "recovery") await activateSubscription(ppId, note);
      summary =
        remedy.kind === "discount"
          ? `Price changed to $${newPrice.toFixed(2)}/month for the next ${remedy.params.discountCycles} billing cycles.`
          : `Switched to ${PLANS.basic.name} pricing: $${newPrice.toFixed(2)}/month from the next billing date.`;
      if (suspended && session.kind === "recovery") summary += " Billing is active again.";
      break;
    }
    case "refund": {
      const amount = remedy.params.refundAmount!;
      const captureId = remedy.params.captureId!;
      const r = await refundCapture(captureId, amount, note);
      refund = { id: r.id, amount };
      summary = `Refund of $${amount.toFixed(2)} issued (PayPal refund ${r.id}, ${r.status}). Subscription unchanged.`;
      break;
    }
    case "cancel": {
      await cancelSubscription(ppId, session.reason ? `subscriber: ${session.reason}` : note);
      summary = "Subscription cancelled. No further charges.";
      break;
    }
  }

  // Confirm from PayPal, never from our own expectation.
  const paypal = await getSubscription(ppId);
  const planKey = planKeyForPaypalId(paypal.plan_id) ?? row.plan_key;
  const price = await currentPrice(paypal, PLANS[planKey].price);
  const after = snapshot(paypal, price);
  const expected: Record<Remedy["kind"], boolean> = {
    pause: after.status === "SUSPENDED",
    discount: Math.abs(after.price - (remedy.params.newPrice ?? -1)) < 0.005,
    downgrade: Math.abs(after.price - (remedy.params.newPrice ?? -1)) < 0.005,
    refund: after.status === "ACTIVE",
    resume: after.status === "ACTIVE",
    cancel: after.status === "CANCELLED",
  };
  const ok = expected[remedy.kind];
  if (!ok)
    logger.warn("remedy executed but PayPal state did not match", { remedy: remedy.id, after });

  await updateSubscriptionStatus(row.id, paypal.status, pauseUntil);
  const saved = netSaved(remedy);
  await completeSession({ id: session.id, remedy, paypalAfter: after, netSaved: saved });
  if (remedy.kind !== "cancel") await markOfferAccepted(session.id, remedy.id);
  recordDomainAction(
    remedy.kind === "cancel" ? "retention_cancel" : "retention_remedy",
    ok ? "success" : "error",
  );

  const outcome: Outcome = {
    remedyId: remedy.id,
    remedyLabel: remedy.label,
    status: after.status,
    price: after.price,
    nextBilling: after.status === "ACTIVE" ? after.next_billing_time : null,
    pauseUntil: pauseUntil ? pauseUntil.toISOString() : null,
    refund,
    paypalId: ppId,
  };
  return {
    ok,
    remedy,
    after,
    summary: ok
      ? summary
      : `${summary} (PayPal now reports ${after.status} at $${after.price.toFixed(2)}.)`,
    netSaved: saved,
    outcome,
  };
}

/** Reactivate every subscription whose pause has elapsed. Returns how many resumed. */
export async function resumeDuePauses(): Promise<number> {
  const due = await duePauses();
  let n = 0;
  for (const row of due) {
    try {
      await activateSubscription(row.paypal_subscription_id, "BeforeYouGo: pause ended");
      const paypal = await getSubscription(row.paypal_subscription_id);
      await updateSubscriptionStatus(row.id, paypal.status, null);
      n += 1;
    } catch (e) {
      logger.error("auto-resume failed", { subscription: row.id, error: e });
    }
  }
  return n;
}
