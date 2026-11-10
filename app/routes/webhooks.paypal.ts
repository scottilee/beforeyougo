// PayPal webhook receiver. Every delivery is verified with PayPal's
// verify-webhook-signature endpoint, stored once by event id (retries are
// idempotent), and then acted on:
//   BILLING.SUBSCRIPTION.PAYMENT.FAILED -> open a recovery session + email + banner
//   BILLING.SUBSCRIPTION.*              -> mirror the new status
// Events whose subscription we don't know (the sandbox simulator sends canned
// payloads) are stored as `simulated` and never shown as real outcomes.
import type { ActionFunctionArgs } from "react-router";

import { logger } from "~/lib/logger.server";
import { recordDomainAction } from "~/lib/metrics.server";
import { sendEmail } from "~/lib/notify/email.server";
import { verifyWebhookSignature, type WebhookEvent } from "~/lib/paypal.server";
import { MERCHANT } from "~/lib/retention/plans";
import { decidePolicy } from "~/lib/retention/policy";
import {
  createSession,
  getOpenSession,
  getSubscriptionByPaypalId,
  insertWebhookEvent,
  markWebhookProcessed,
  updateSubscriptionStatus,
} from "~/lib/retention/queries.server";
import { loadStateForRow, snapshot } from "~/lib/retention/subscriber.server";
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
  const resourceId = event.resource?.billing_agreement_id ?? event.resource?.id ?? null;
  const row = resourceId ? await getSubscriptionByPaypalId(resourceId) : null;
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
    }
    await markWebhookProcessed(event.id, "processed");
  } catch (e) {
    logger.error("webhook processing failed", { id: event.id, error: e });
    await markWebhookProcessed(event.id, `error: ${e instanceof Error ? e.message : String(e)}`);
  }
  return new Response("ok", { status: 200 });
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
    policy: decidePolicy({ ...state.input, kind: "recovery" }),
    paypalBefore: { ...snapshot(state.paypal, state.price), webhook_event: event.id },
  });
  const origin = process.env.BETTER_AUTH_URL ?? "http://localhost:5173";
  const link = `${origin}/cancel?session=${session.id}`;
  await sendEmail({
    to: user.email,
    subject: `Your ${MERCHANT.name} payment didn't go through`,
    type: "other",
    tracking: false,
    text: `Hi ${user.name ?? "there"},\n\nPayPal couldn't process your latest ${MERCHANT.name} payment. Nothing is lost yet — PayPal will retry automatically, and you can update your payment method in your PayPal account.\n\nIf money is tight right now, our assistant can pause your subscription or find another option: ${link}\n\n— ${MERCHANT.name}`,
    html: `<p>Hi ${user.name ?? "there"},</p><p>PayPal couldn't process your latest ${MERCHANT.name} payment. Nothing is lost yet — PayPal will retry automatically, and you can update your payment method in your PayPal account.</p><p>If money is tight right now, our assistant can pause your subscription or find another option:<br><a href="${link}">${link}</a></p><p>— ${MERCHANT.name}</p>`,
  });
}
