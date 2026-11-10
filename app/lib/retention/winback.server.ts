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
import { patchPrice, type PayPalSubscription } from "~/lib/paypal.server";
import { pool } from "~/db/db.server";
import { MERCHANT, PLANS, type PlanKey } from "./plans";
import { decideWinback, money, type CancelReason, type WinbackPlan } from "./policy";
import {
  createWinback,
  dueWinbacks,
  getWinback,
  getWinbackForSession,
  markWinback,
  type SessionRow,
  type WinbackRow,
} from "./queries.server";

const DAY = 24 * 3600 * 1000;

/** The reminder a finished exit session may opt into, if the policy allows one. */
export function offerWinback(session: SessionRow): WinbackPlan | null {
  if (session.status !== "completed") return null;
  if (!session.remedy || !/^(cancel|refund_.*_cancel)$/.test(session.remedy)) return null;
  return decideWinback((session.reason as CancelReason | null) ?? null);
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

function subjectFor(row: WinbackRow): string {
  switch (row.kind) {
    case "price_check_in":
      return `A better price to come back to ${MERCHANT.name}`;
    case "feature_update":
      return `What's new at ${MERCHANT.name} since you left`;
    case "annual_check_in":
      return `It's been a while — a small welcome back from ${MERCHANT.name}`;
  }
}

function bodyFor(
  row: WinbackRow,
  name: string | null,
  link: string,
  currency: string,
): { text: string; html: string } {
  const hi = `Hi ${name ?? "there"},`;
  const offer = row.offer
    ? `If you'd like to come back, your first ${row.offer.cycles === 1 ? "cycle" : `${row.offer.cycles} cycles`} ${row.offer.cycles === 1 ? "is" : "are"} ${Math.round(row.offer.pct * 100)}% off — the link below applies it automatically after you subscribe.`
    : null;
  const lines: string[] = [hi, ""];
  switch (row.kind) {
    case "price_check_in":
      lines.push(
        `When you left ${MERCHANT.name} you said the price was the problem, and you asked us to check back once. This is that one check-in.`,
      );
      break;
    case "feature_update":
      lines.push(
        `You asked for one note about what's new at ${MERCHANT.name}. Here it is — have a look at the current plans and what they include.`,
      );
      break;
    case "annual_check_in":
      lines.push(
        `It's been about a year since you left ${MERCHANT.name}, and you asked us to say hello once. Hello.`,
      );
      break;
  }
  if (offer) lines.push("", offer);
  lines.push(
    "",
    `Plans: ${link}`,
    "",
    "This is the only reminder you asked for; we won't send another.",
    "",
    `— ${MERCHANT.name}`,
  );
  const text = lines.join("\n");
  const html = `<div style="font-family:system-ui,sans-serif;line-height:1.55;color:#12264A">${lines
    .map((l) =>
      l === ""
        ? "<br>"
        : l.startsWith("Plans: ")
          ? `<p><a href="${link}">See the plans</a></p>`
          : `<p>${l}</p>`,
    )
    .join("")}</div>`;
  void currency; // amounts are percentages; currency only matters at redemption
  return { text, html };
}

/** Send one reminder now (due or merchant-triggered). Idempotent on status. */
export async function sendWinback(row: WinbackRow, origin: string): Promise<boolean> {
  if (row.status !== "scheduled") return false;
  const u = (
    await pool.query<{ email: string; name: string | null }>(
      `SELECT email, name FROM "user" WHERE id = $1`,
      [row.user_id],
    )
  ).rows[0];
  if (!u) return false;
  const link = `${origin}/pricing?offer=${row.id}`;
  const { text, html } = bodyFor(row, u.name, link, process.env.PAYPAL_CURRENCY || "USD");
  await sendEmail({
    to: u.email,
    subject: subjectFor(row),
    text,
    html,
    type: "other",
    tracking: false,
  });
  await markWinback(row.id, "sent");
  recordDomainAction("winback_send", "success");
  return true;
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
 * Apply a reminder's rejoin offer to a freshly approved subscription: a real
 * PayPal price override for the offer's cycles. Returns the new price or null.
 */
export async function redeemWinback(
  row: WinbackRow,
  paypal: PayPalSubscription,
  planKey: PlanKey,
): Promise<{ newPrice: number; cycles: number } | null> {
  if (!row.offer) return null;
  const plan = PLANS[planKey];
  const newPrice = Math.round(plan.price * (1 - row.offer.pct) * 100) / 100;
  const currency =
    paypal.billing_info?.last_payment?.amount.currency_code ?? process.env.PAYPAL_CURRENCY ?? "USD";
  await patchPrice(paypal.id, newPrice, currency);
  await markWinback(row.id, "redeemed");
  recordDomainAction("winback_redeem", "success");
  logger.info("win-back offer redeemed", {
    reminder: row.id,
    subscription: paypal.id,
    newPrice: money(newPrice, currency),
  });
  return { newPrice, cycles: row.offer.cycles };
}
