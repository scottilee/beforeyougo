// Win-back reminders: an opt-in follow-up after a subscriber leaves.
//
//   offerWinback()      the plan the policy picked for this exit (or null)
//   scheduleWinback()   the subscriber said yes → a row with a due date
//   sendDueWinbacks()   due rows → one email each (through the notify seam) with a
//                       rejoin link that carries the reminder id
//   claimWinback()      a returning subscriber's new subscription gets the fixed
//                       rejoin price for the offer's cycles (a real PayPal change)
//
// The policy (decideWinback) fixes kind, timing and offer from the cancel reason;
// nothing here invents terms. Sending runs lazily from loaders (like pause
// auto-resume) and from the merchant's "send now" button.

import { logger } from "~/lib/logger.server";
import { recordDomainAction } from "~/lib/metrics.server";
import { sendEmail } from "~/lib/notify/email.server";
import { winbackEmail } from "~/lib/notify/email-templates.server";
import {
  listTransactions,
  patchPrice,
  refundCapture,
  type PayPalSubscription,
} from "~/lib/paypal.server";
import { pool } from "~/db/db.server";
import { MERCHANT, PLANS, type PlanKey } from "./plans";
import { decideWinback, money, type CancelReason, type WinbackPlan } from "./policy";
import {
  createWinback,
  dueWinbacks,
  getWinback,
  getWinbackForSession,
  markWinback,
  scheduledWinbacks,
  setDiscountSchedule,
  type SessionRow,
  type WinbackRow,
} from "./queries.server";

const DAY = 24 * 3600 * 1000;

/** The reminder a finished exit session may opt into, if the policy allows one. */
export function offerWinback(session: SessionRow): WinbackPlan | null {
  if (session.status !== "completed") return null;
  if (!session.remedy || !/^(cancel|refund_.*_cancel)$/.test(session.remedy)) return null;
  return decideWinback((session.reason as CancelReason | null) ?? null, session.policy.rules);
}

/** Record consent: one reminder per session. Returns the existing row when asked twice. */
export async function scheduleWinback(session: SessionRow): Promise<WinbackRow | null> {
  const plan = offerWinback(session);
  if (!plan) return null;
  const existing = await getWinbackForSession(session.id);
  if (existing) return existing;
  const row = await createWinback({
    userId: session.user_id,
    subscriptionId: session.subscription_id,
    sessionId: session.id,
    reason: session.reason,
    kind: plan.kind,
    offer: plan.offer,
    dueAt: new Date(Date.now() + plan.dueInDays * DAY),
  });
  recordDomainAction("winback_schedule", "success");
  return row;
}

/** Send one reminder now (due or merchant-triggered). Idempotent on status. */
export async function sendWinback(
  row: WinbackRow,
  origin: string,
  /** Merchant's one-line note for a "what's new" send (feature_update reminders). */
  note?: string,
): Promise<boolean> {
  if (row.status !== "scheduled") return false;
  const u = (
    await pool.query<{ email: string; name: string | null }>(
      `SELECT email, name FROM "user" WHERE id = $1`,
      [row.user_id],
    )
  ).rows[0];
  if (!u) return false;
  const link = `${origin}/pricing?offer=${row.id}`;
  const offer = row.offer
    ? `If you'd like to come back, your first ${row.offer.cycles === 1 ? "cycle is" : `${row.offer.cycles} cycles are`} ${Math.round(row.offer.pct * 100)}% off. The link below applies it automatically after you subscribe.`
    : null;
  const { subject, text, html } = await winbackEmail({
    merchant: MERCHANT.name,
    name: u.name,
    kind: row.kind,
    offer,
    note: note?.trim() || null,
    url: link,
  });
  await sendEmail({ to: u.email, subject, text, html, type: "other", tracking: false });
  await markWinback(row.id, "sent");
  recordDomainAction("winback_send", "success");
  return true;
}

/**
 * "What's new": the merchant shipped something, so every subscriber who left
 * because something was missing — and asked to hear about it — gets their one
 * note now, with the merchant's sentence, instead of on the scheduled date.
 */
export async function sendWhatsNew(origin: string, note: string): Promise<number> {
  let n = 0;
  for (const row of await scheduledWinbacks("feature_update")) {
    try {
      if (await sendWinback(row, origin, note)) n += 1;
    } catch (e) {
      logger.error("what's-new send failed", { id: row.id, error: e });
    }
  }
  return n;
}

/** Send everything that is due. Returns how many went out. */
export async function sendDueWinbacks(origin: string): Promise<number> {
  let n = 0;
  for (const row of await dueWinbacks()) {
    try {
      if (await sendWinback(row, origin)) n += 1;
    } catch (e) {
      logger.error("win-back send failed", { id: row.id, error: e });
    }
  }
  return n;
}

/** A reminder is claimable when it was sent, belongs to this user and carries an offer. */
export async function claimableWinback(
  id: string | null,
  userId: string,
): Promise<WinbackRow | null> {
  if (!id) return null;
  const row = await getWinback(id);
  if (!row || row.user_id !== userId || row.status !== "sent" || !row.offer) return null;
  return row;
}

/**
 * Apply a reminder's rejoin offer to a freshly approved subscription, literally:
 * PayPal charges the first cycle at approval, before we get control, so the
 * first cycle's discount is a REFUND of that share of the first capture; any
 * further discounted cycles are a price override on the subscription. Both are
 * real PayPal calls. Returns what was applied, or null when nothing could be.
 */
export async function redeemWinback(
  row: WinbackRow,
  paypal: PayPalSubscription,
  planKey: PlanKey,
): Promise<{ refunded: number; newPrice: number | null; cycles: number } | null> {
  if (!row.offer) return null;
  const plan = PLANS[planKey];
  const { pct, cycles } = row.offer;
  const currency =
    paypal.billing_info?.last_payment?.amount.currency_code ?? process.env.PAYPAL_CURRENCY ?? "USD";
  const round = (n: number) => Math.round(n * 100) / 100;

  // 1. First cycle: refund the discount share of the approval charge, if it exists yet.
  let refunded = 0;
  const since = new Date(Date.now() - DAY).toISOString();
  const first = (await listTransactions(paypal.id, since)).find((t) => t.status === "COMPLETED");
  if (first) {
    const gross = Number(first.amount_with_breakdown?.gross_amount?.value ?? 0);
    refunded = round(gross * pct);
    if (refunded >= 1) {
      await refundCapture(
        first.id,
        refunded,
        `${MERCHANT.name} welcome back: ${Math.round(pct * 100)}% off your first cycle`,
        currency,
      );
    } else refunded = 0;
  }

  // 2. Further cycles: a price override, ended by the app's discount timer once
  //    PayPal has run `cycles` cycles on this new subscription (the first charge
  //    at approval is cycle 1), when the list price comes back.
  let newPrice: number | null = null;
  if (cycles > 1) {
    newPrice = round(plan.price * (1 - pct));
    await patchPrice(paypal.id, newPrice, currency);
    await setDiscountSchedule(paypal.id, {
      restorePrice: plan.price,
      currency,
      untilCycle: cycles,
    });
  }

  await markWinback(row.id, "redeemed");
  recordDomainAction("winback_redeem", "success");
  logger.info("win-back offer redeemed", {
    reminder: row.id,
    subscription: paypal.id,
    refunded: money(refunded, currency),
    newPrice: newPrice === null ? null : money(newPrice, currency),
  });
  return { refunded, newPrice, cycles };
}
