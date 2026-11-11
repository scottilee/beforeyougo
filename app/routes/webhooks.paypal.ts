// PayPal webhook receiver. Every delivery is verified with PayPal's
// verify-webhook-signature endpoint, stored once by event id (retries are
// idempotent), and then acted on:
//   BILLING.SUBSCRIPTION.PAYMENT.FAILED -> open a recovery session + email + banner
//   BILLING.SUBSCRIPTION.*              -> mirror the new status
//   PAYMENT.SALE.COMPLETED              -> end a discount whose cycles are used up
// Events whose subscription we don't know (the sandbox simulator sends canned
// payloads) are stored as `simulated` and never shown as real outcomes.
import type { ActionFunctionArgs } from "react-router";

import { logger } from "~/lib/logger.server";
import { recordDomainAction } from "~/lib/metrics.server";
import { sendEmail } from "~/lib/notify/email.server";
import { recoveryEmail } from "~/lib/notify/email-templates.server";
import { getSubscription, verifyWebhookSignature, type WebhookEvent } from "~/lib/paypal.server";
import { MERCHANT, planKeyForPaypalId } from "~/lib/retention/plans";
import { decidePolicy } from "~/lib/retention/policy";
import {
  createSession,
  getOpenSession,
  getSubscriptionByPaypalId,
  insertWebhookEvent,
  markWebhookProcessed,
  updateSubscriptionStatus,
  upsertSubscription,
} from "~/lib/retention/queries.server";
import { loadStateForRow, restoreDiscountIfDue, snapshot } from "~/lib/retention/subscriber.server";
import { pool } from "~/db/db.server";

export async function action({ request }: ActionFunctionArgs) {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const raw = await request.text();
  let event: WebhookEvent;
  try {
    event = JSON.parse(raw);
  } catch {
    return new Response("bad json", { status: 400 });
  }
  if (!event.id || !event.event_type) return new Response("bad event", { status: 400 });

  const verified = await verifyWebhookSignature(request.headers, raw).catch((e) => {
    logger.error("webhook verification call failed", { error: e });
    return false;
  });
  // A subscription event names the subscription in resource.id; a payment event
  // (PAYMENT.SALE.*) names it in billing_agreement_id.
  const resourceId = await resolveSubscriptionId(event);
  let row = resourceId ? await getSubscriptionByPaypalId(resourceId) : null;
  // Self-healing: a subscription we have never seen but whose custom_id is one of
  // our users (we set custom_id = user id at creation) is ours — PayPal's
  // ACTIVATED webhook often arrives before the buyer's browser reaches
  // /paypal/return. Verified events only; the signature check comes first.
  if (!row && verified && resourceId && event.event_type.startsWith("BILLING.SUBSCRIPTION.")) {
    row = await adoptSubscription(resourceId, String(event.resource?.custom_id ?? ""));
  }
  const simulated = !row;

  const fresh = await insertWebhookEvent({
    id: event.id,
    eventType: event.event_type,
    verified,
    simulated,
    resourceId,
    payload: event,
    note: simulated ? "subscription not in our database (simulator or foreign event)" : undefined,
  });
  recordDomainAction("webhook_receive", verified ? "success" : "blocked");
  if (!fresh) return new Response("duplicate", { status: 200 });
  if (!verified) {
    logger.warn("webhook signature NOT verified; stored, not processed", {
      id: event.id,
      type: event.event_type,
    });
    return new Response("unverified", { status: 200 });
  }
  if (!row) {
    await markWebhookProcessed(event.id);
    return new Response("ok (unknown subscription)", { status: 200 });
  }

  try {
    if (event.event_type === "BILLING.SUBSCRIPTION.PAYMENT.FAILED") {
      await handlePaymentFailed(row.id, row.user_id, event);
    } else if (event.event_type.startsWith("BILLING.SUBSCRIPTION.")) {
      const status = String(event.resource?.status ?? "");
      if (status) await updateSubscriptionStatus(row.id, status);
    } else if (event.event_type === "PAYMENT.SALE.COMPLETED") {
      // A charge went through: if it was the last discounted cycle, the regular
      // price goes back now (the cycle count is read from PayPal, not the event).
      await restoreDiscountIfDue(row);
    }
    await markWebhookProcessed(event.id, "processed");
  } catch (e) {
    logger.error("webhook processing failed", { id: event.id, error: e });
    await markWebhookProcessed(event.id, `error: ${e instanceof Error ? e.message : String(e)}`);
  }
  return new Response("ok", { status: 200 });
}

/**
 * Which of our subscriptions an event is about. Subscription events carry it in
 * resource.id, sale events in billing_agreement_id, and a refund event only
 * points at its capture — which we map back through the session that issued it.
 */
async function resolveSubscriptionId(event: WebhookEvent): Promise<string | null> {
  if (event.resource?.billing_agreement_id) return event.resource.billing_agreement_id;
  if (event.event_type === "PAYMENT.CAPTURE.REFUNDED") {
    const links = (event.resource?.links ?? []) as { rel: string; href: string }[];
    const captureId =
      links
        .find((l) => l.rel === "up")
        ?.href.split("/")
        .pop() ?? null;
    if (captureId) {
      const r = await pool.query<{ paypal_subscription_id: string }>(
        `SELECT sub.paypal_subscription_id FROM retention_session s
         JOIN subscription sub ON sub.id = s.subscription_id
         WHERE s.remedy_params->>'captureId' = $1 LIMIT 1`,
        [captureId],
      );
      return r.rows[0]?.paypal_subscription_id ?? null;
    }
  }
  return event.resource?.id ?? null;
}

/** Record a subscription PayPal told us about before the browser did. */
async function adoptSubscription(paypalId: string, customId: string) {
  if (!/^[0-9a-f-]{36}$/.test(customId)) return null;
  const user = (await pool.query(`SELECT id FROM "user" WHERE id = $1`, [customId])).rows[0];
  if (!user) return null;
  const sub = await getSubscription(paypalId).catch(() => null);
  if (!sub || sub.custom_id !== customId) return null;
  const planKey = planKeyForPaypalId(sub.plan_id);
  if (!planKey) return null;
  logger.info("webhook adopted a subscription ahead of /paypal/return", { subscription: paypalId });
  return upsertSubscription(customId, paypalId, planKey, sub.status);
}

async function handlePaymentFailed(subscriptionId: string, userId: string, event: WebhookEvent) {
  // One open recovery session at a time.
  if (await getOpenSession(userId, "recovery")) return;
  const rowRes = await pool.query<{ email: string; name: string | null }>(
    `SELECT email, name FROM "user" WHERE id = $1`,
    [userId],
  );
  const user = rowRes.rows[0];
  const subRow = (await pool.query(`SELECT * FROM subscription WHERE id = $1`, [subscriptionId]))
    .rows[0];
  const state = await loadStateForRow(subRow);
  const session = await createSession({
    userId,
    subscriptionId,
    kind: "recovery",
    // Recovery has its own remedy set (resume / cheaper price / cancel).
    policy: decidePolicy({ ...state.input, kind: "recovery" }, state.decision.rules),
    paypalBefore: { ...snapshot(state.paypal, state.price), webhook_event: event.id },
  });
  const origin = process.env.BETTER_AUTH_URL ?? "http://localhost:5173";
  const link = `${origin}/cancel?session=${session.id}`;
  const { subject, text, html } = await recoveryEmail({
    merchant: MERCHANT.name,
    name: user.name,
    url: link,
  });
  await sendEmail({ to: user.email, subject, text, html, type: "other", tracking: false });
}
