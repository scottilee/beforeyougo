// Glue between PayPal, the policy engine and our ledger.
//
//   loadSubscriberState()  live PayPal facts + ledger counts -> PolicyInput -> decision
//   executeRemedy()        a remedy id (from the policy's allowed list ONLY) -> real
//                          PayPal call(s) -> re-read state -> persist the outcome
//   resumeDuePauses()      the app-owned timer PayPal lacks for paused subscriptions
//   restoreDueDiscounts()  the same for discounts: PayPal keeps a price override
//                          forever, so after the discounted cycles the app puts
//                          the regular price back
//
// Nothing here trusts the model: executeRemedy re-derives the decision from the
// session's stored policy snapshot and refuses any id that is not in `allowed`.

import {
  activateSubscription,
  cancelSubscription,
  currentPrice,
  cyclesCompleted,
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
  decideWinback,
  isExit,
  money,
  netSaved,
  type CancelReason,
  type PolicyDecision,
  type PolicyInput,
  type Remedy,
  type Rules,
  type WinbackPlan,
} from "./policy";
import { getRules } from "./policy-settings.server";
import {
  claimDiscountChecks,
  clearDiscountSchedule,
  completeSession,
  duePauses,
  getSubscriptionForUser,
  ledgerCounts,
  markOfferAccepted,
  ourRefundsForCapture,
  setDiscountSchedule,
  updateSubscriptionStatus,
  type SessionRow,
  type SubscriptionRow,
} from "./queries.server";

const DAY = 24 * 3600 * 1000;
/** Used only when a subscription has no charge yet to read the currency from. */
const DEFAULT_CURRENCY = process.env.PAYPAL_CURRENCY || "USD";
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
  rules: Rules,
) {
  const planKey = planKeyForPaypalId(paypal.plan_id) ?? row.plan_key;
  const price = await currentPrice(paypal, PLANS[planKey].price);
  const now = new Date();
  // Every successful charge, newest first. PayPal keeps a refunded capture in the
  // list with status REFUNDED / PARTIALLY_REFUNDED and its ORIGINAL gross amount.
  const charges = transactions
    .filter((t) => ["COMPLETED", "PARTIALLY_REFUNDED", "REFUNDED"].includes(t.status))
    .sort((a, b) => b.time.localeCompare(a.time));
  const last = charges[0];
  const gross = (t: PayPalTransaction) => Number(t.amount_with_breakdown?.gross_amount?.value ?? 0);
  const totalPaid = charges.reduce((s, t) => s + gross(t), 0);
  const refundsLast365 = transactions.filter(
    (t) =>
      (t.status === "REFUNDED" || t.status === "PARTIALLY_REFUNDED") &&
      daysBetween(new Date(t.time), now) <= rules.refund.cooldownDays,
  ).length;
  // How much of the last charge is already gone: all of it when PayPal says
  // REFUNDED; for a partial refund, what our own sessions refunded from that
  // capture (PayPal's list does not carry the refunded amount).
  let refunded = 0;
  if (last?.status === "REFUNDED") refunded = gross(last);
  else if (last?.status === "PARTIALLY_REFUNDED") refunded = await ourRefundsForCapture(last.id);
  const currency = last?.amount_with_breakdown?.gross_amount?.currency_code ?? DEFAULT_CURRENCY;
  const ledger = await ledgerCounts(row.user_id);
  const input: PolicyInput = {
    planKey,
    currentPrice: price,
    currency,
    status: paypal.status,
    tenureDays: daysBetween(new Date(paypal.start_time), now),
    totalPaid: Math.round(totalPaid * 100) / 100,
    lastCharge: last
      ? {
          amount: gross(last),
          ageDays: daysBetween(new Date(last.time), now),
          captureId: last.id,
          refunded,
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
  // The merchant's current rules (defaults + overrides) decide this session.
  const rules = await getRules();
  const { input, price, planKey } = await buildInput(row, paypal, transactions, rules);
  if (paypal.status !== row.status || planKey !== row.plan_key) {
    await updateSubscriptionStatus(row.id, paypal.status);
    row = { ...row, status: paypal.status, plan_key: planKey };
  }
  return { row, paypal, transactions, input, decision: decidePolicy(input, rules), price };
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
  currency: string;
  /** For exits: the win-back reminder the subscriber may opt into (null = none offered). */
  winback: WinbackPlan | null;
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
  const cur = session.policy.input.currency ?? DEFAULT_CURRENCY;
  const before = await getSubscription(ppId);
  const suspended = before.status === "SUSPENDED";
  // The price a discount ends at: what the subscriber pays right now.
  const priceBefore = await currentPrice(
    before,
    PLANS[planKeyForPaypalId(before.plan_id) ?? row.plan_key].price,
  );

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
      await patchPrice(ppId, newPrice, cur);
      // A recovery price change only helps if billing runs again.
      if (suspended && session.kind === "recovery") await activateSubscription(ppId, note);
      const target = remedy.params.targetPlan ? PLANS[remedy.params.targetPlan].name : null;
      summary =
        remedy.kind === "discount"
          ? `Price changed to ${money(newPrice, cur)} per cycle for the next ${remedy.params.discountCycles} billing cycles, then back to ${money(priceBefore, cur)}.`
          : `Switched to ${target ?? "the cheaper plan"}: ${money(newPrice, cur)} per cycle from the next billing date.`;
      if (suspended && session.kind === "recovery") summary += " Billing is active again.";
      break;
    }
    case "refund":
    case "refund_cancel": {
      const amount = remedy.params.refundAmount!;
      const captureId = remedy.params.captureId!;
      const r = await refundCapture(captureId, amount, note, cur);
      refund = { id: r.id, amount };
      summary = `Refund of ${money(amount, cur)} issued (PayPal refund ${r.id}, ${r.status}).`;
      if (remedy.kind === "refund_cancel") {
        await cancelSubscription(ppId, session.reason ? `subscriber: ${session.reason}` : note);
        summary += " Subscription cancelled; nothing else will be charged.";
      } else {
        summary += " Subscription unchanged.";
      }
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
    refund_cancel: after.status === "CANCELLED",
    resume: after.status === "ACTIVE",
    cancel: after.status === "CANCELLED",
  };
  const ok = expected[remedy.kind];
  if (!ok)
    logger.warn("remedy executed but PayPal state did not match", { remedy: remedy.id, after });

  await updateSubscriptionStatus(row.id, paypal.status, pauseUntil);
  // Start the timer that ends a discount: the next `discountCycles` charges are
  // discounted, so the regular price returns once PayPal has run that many more
  // cycles. A downgrade's new price is permanent, and an exit ends everything.
  const discountCycles = remedy.params.discountCycles ?? 0;
  if (ok && remedy.kind === "discount" && discountCycles > 0) {
    await setDiscountSchedule(ppId, {
      restorePrice: priceBefore,
      currency: cur,
      untilCycle: cyclesCompleted(before) + discountCycles,
    });
  } else if (ok && (remedy.kind === "downgrade" || isExit(remedy))) {
    await clearDiscountSchedule(ppId);
  }
  const saved = netSaved(remedy);
  await completeSession({ id: session.id, remedy, paypalAfter: after, netSaved: saved });
  if (!isExit(remedy)) await markOfferAccepted(session.id, remedy.id);
  recordDomainAction(
    isExit(remedy) ? "retention_cancel" : "retention_remedy",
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
    currency: cur,
    winback: isExit(remedy)
      ? decideWinback((session.reason as CancelReason | null) ?? null, session.policy.rules)
      : null,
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

/**
 * End one subscription's discount if its cycles are used up: put the restore
 * price back on PayPal, confirm it from PayPal, then clear the timer. The
 * cycle count always comes from PayPal, so calling this early (or from an
 * unexpected webhook) only ever checks; it never restores ahead of time.
 */
export async function restoreDiscountIfDue(
  row: SubscriptionRow,
): Promise<"restored" | "pending" | "cleared"> {
  if (row.discount_until_cycle === null || row.discount_restore_price === null) return "cleared";
  const ppId = row.paypal_subscription_id;
  const paypal = await getSubscription(ppId);
  if (paypal.status === "CANCELLED" || paypal.status === "EXPIRED") {
    await clearDiscountSchedule(ppId);
    return "cleared";
  }
  if (cyclesCompleted(paypal) < row.discount_until_cycle) return "pending";

  const price = Number(row.discount_restore_price);
  const currency = row.discount_currency ?? DEFAULT_CURRENCY;
  await patchPrice(ppId, price, currency);
  const after = await getSubscription(ppId);
  const planKey = planKeyForPaypalId(after.plan_id) ?? row.plan_key;
  const now = await currentPrice(after, PLANS[planKey].price);
  if (Math.abs(now - price) >= 0.005) {
    recordDomainAction("discount_restore", "error");
    // Keep the timer so the next check tries again.
    throw new Error(
      `PayPal reports ${money(now, currency)} after restoring ${money(price, currency)}`,
    );
  }
  await clearDiscountSchedule(ppId);
  recordDomainAction("discount_restore", "success");
  logger.info("discount ended, regular price restored", {
    subscription: ppId,
    price: money(price, currency),
    cyclesCompleted: cyclesCompleted(paypal),
  });
  return "restored";
}

/**
 * Check every discounted subscription not checked in the last 15 minutes and
 * restore the ones whose discount is over. Runs on account and dashboard loads
 * and, per subscription, on each PAYMENT.SALE.COMPLETED webhook. Returns how
 * many were restored.
 */
export async function restoreDueDiscounts(): Promise<number> {
  let n = 0;
  for (const row of await claimDiscountChecks()) {
    try {
      if ((await restoreDiscountIfDue(row)) === "restored") n += 1;
    } catch (e) {
      logger.error("discount restore failed", { subscription: row.id, error: e });
    }
  }
  return n;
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
