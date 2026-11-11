// Database access for the retention feature. Every query is scoped by the
// owning user id (or runs for the merchant dashboard behind requireMerchant).

import { pool } from "~/db/db.server";
import type { PolicyDecision, Remedy } from "./policy";
import type { PlanKey } from "./plans";
import type Anthropic from "@anthropic-ai/sdk";

export interface SubscriptionRow {
  id: string;
  user_id: string;
  paypal_subscription_id: string;
  plan_key: PlanKey;
  status: string;
  pause_until: Date | null;
  /** Price to go back to when the discount ends (pg numeric arrives as a string). */
  discount_restore_price: string | null;
  discount_currency: string | null;
  /** Restore once PayPal's completed billing cycles reach this number. */
  discount_until_cycle: number | null;
  discount_checked_at: Date | null;
  created_at: Date;
}

export interface SessionRow {
  id: string;
  user_id: string;
  subscription_id: string;
  kind: "cancel" | "recovery";
  status: "open" | "abandoned" | "completed";
  reason: string | null;
  remedy: string | null;
  remedy_params: Record<string, unknown> | null;
  policy: PolicyDecision;
  transcript: Anthropic.MessageParam[];
  paypal_before: unknown;
  paypal_after: unknown;
  revenue_kept: string | null;
  offer_cost: string | null;
  net_saved: string | null;
  simulated: boolean;
  started_at: Date;
  ended_at: Date | null;
}

export async function getSubscriptionForUser(userId: string): Promise<SubscriptionRow | null> {
  const r = await pool.query<SubscriptionRow>(
    `SELECT * FROM subscription WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
    [userId],
  );
  return r.rows[0] ?? null;
}

export async function getSubscriptionByPaypalId(paypalId: string): Promise<SubscriptionRow | null> {
  const r = await pool.query<SubscriptionRow>(
    `SELECT * FROM subscription WHERE paypal_subscription_id = $1`,
    [paypalId],
  );
  return r.rows[0] ?? null;
}

export async function upsertSubscription(
  userId: string,
  paypalId: string,
  planKey: PlanKey,
  status: string,
): Promise<SubscriptionRow> {
  const r = await pool.query<SubscriptionRow>(
    `INSERT INTO subscription (user_id, paypal_subscription_id, plan_key, status)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (paypal_subscription_id)
     DO UPDATE SET status = EXCLUDED.status, plan_key = EXCLUDED.plan_key, updated_at = now()
     RETURNING *`,
    [userId, paypalId, planKey, status],
  );
  return r.rows[0];
}

export async function updateSubscriptionStatus(
  id: string,
  status: string,
  pauseUntil?: Date | null,
): Promise<void> {
  if (pauseUntil === undefined) {
    await pool.query(`UPDATE subscription SET status = $2, updated_at = now() WHERE id = $1`, [
      id,
      status,
    ]);
  } else {
    await pool.query(
      `UPDATE subscription SET status = $2, pause_until = $3, updated_at = now() WHERE id = $1`,
      [id, status, pauseUntil],
    );
  }
}

/** Subscriptions whose pause has elapsed (for the auto-resume job). */
export async function duePauses(): Promise<SubscriptionRow[]> {
  const r = await pool.query<SubscriptionRow>(
    `SELECT * FROM subscription WHERE pause_until IS NOT NULL AND pause_until <= now()`,
  );
  return r.rows;
}

// --- Discount timer ---------------------------------------------------------------
//
// PayPal keeps a price override forever, so the app ends discounts itself: a
// discount records the price to restore and the billing cycle after which to do
// it; restoreDueDiscounts() / restoreDiscountIfDue() in subscriber.server.ts act on it.

/**
 * Start the timer for a discount on this PayPal subscription. An existing
 * restore price is kept, so a second discount never "restores" to the first
 * discounted price; the end cycle is the new one.
 */
export async function setDiscountSchedule(
  paypalId: string,
  s: { restorePrice: number; currency: string; untilCycle: number },
): Promise<void> {
  await pool.query(
    `UPDATE subscription
        SET discount_restore_price = COALESCE(discount_restore_price, $2),
            discount_currency = COALESCE(discount_currency, $3),
            discount_until_cycle = $4,
            discount_checked_at = NULL,
            updated_at = now()
      WHERE paypal_subscription_id = $1`,
    [paypalId, s.restorePrice, s.currency, s.untilCycle],
  );
}

/** The discount is over, replaced by a downgrade, or the subscription ended. */
export async function clearDiscountSchedule(paypalId: string): Promise<void> {
  await pool.query(
    `UPDATE subscription
        SET discount_restore_price = NULL, discount_currency = NULL,
            discount_until_cycle = NULL, discount_checked_at = NULL, updated_at = now()
      WHERE paypal_subscription_id = $1 AND discount_until_cycle IS NOT NULL`,
    [paypalId],
  );
}

/**
 * Claim the discounted subscriptions not checked against PayPal in the last
 * `minutes`, stamping them in the same statement so concurrent page loads
 * never check the same one twice.
 */
export async function claimDiscountChecks(minutes = 15): Promise<SubscriptionRow[]> {
  const r = await pool.query<SubscriptionRow>(
    `UPDATE subscription SET discount_checked_at = now()
      WHERE discount_until_cycle IS NOT NULL
        AND (discount_checked_at IS NULL OR discount_checked_at < now() - make_interval(mins => $1))
      RETURNING *`,
    [minutes],
  );
  return r.rows;
}

// --- Policy inputs from our ledger --------------------------------------------

export async function ledgerCounts(
  userId: string,
): Promise<{ offersLast365: number; abandonedLast90: number }> {
  const r = await pool.query<{ offers: string; abandoned: string }>(
    `SELECT
       (SELECT count(*) FROM offer_ledger WHERE user_id = $1 AND offered_at > now() - interval '365 days') AS offers,
       (SELECT count(*) FROM retention_session WHERE user_id = $1 AND kind = 'cancel' AND status = 'abandoned'
          AND started_at > now() - interval '90 days') AS abandoned`,
    [userId],
  );
  return { offersLast365: Number(r.rows[0].offers), abandonedLast90: Number(r.rows[0].abandoned) };
}

// --- Sessions -------------------------------------------------------------------

/** Any still-open session for the user becomes `abandoned` (counts toward the guardrail). */
export async function abandonOpenSessions(userId: string): Promise<number> {
  const r = await pool.query(
    `UPDATE retention_session SET status = 'abandoned', ended_at = now()
     WHERE user_id = $1 AND status = 'open' AND kind = 'cancel'`,
    [userId],
  );
  return r.rowCount ?? 0;
}

export async function createSession(opts: {
  userId: string;
  subscriptionId: string;
  kind: "cancel" | "recovery";
  policy: PolicyDecision;
  paypalBefore: unknown;
  transcript?: Anthropic.MessageParam[];
  simulated?: boolean;
}): Promise<SessionRow> {
  const r = await pool.query<SessionRow>(
    `INSERT INTO retention_session (user_id, subscription_id, kind, status, policy, paypal_before, transcript, simulated)
     VALUES ($1, $2, $3, 'open', $4, $5, $6, $7) RETURNING *`,
    [
      opts.userId,
      opts.subscriptionId,
      opts.kind,
      JSON.stringify(opts.policy),
      JSON.stringify(opts.paypalBefore ?? null),
      JSON.stringify(opts.transcript ?? []),
      opts.simulated ?? false,
    ],
  );
  return r.rows[0];
}

export async function getSession(id: string, userId: string): Promise<SessionRow | null> {
  const r = await pool.query<SessionRow>(
    `SELECT * FROM retention_session WHERE id = $1 AND user_id = $2`,
    [id, userId],
  );
  return r.rows[0] ?? null;
}

export async function getOpenSession(
  userId: string,
  kind: "cancel" | "recovery",
): Promise<SessionRow | null> {
  const r = await pool.query<SessionRow>(
    `SELECT * FROM retention_session WHERE user_id = $1 AND kind = $2 AND status = 'open'
     ORDER BY started_at DESC LIMIT 1`,
    [userId, kind],
  );
  return r.rows[0] ?? null;
}

export async function saveTranscript(
  id: string,
  transcript: Anthropic.MessageParam[],
): Promise<void> {
  await pool.query(`UPDATE retention_session SET transcript = $2 WHERE id = $1`, [
    id,
    JSON.stringify(transcript),
  ]);
}

export async function setSessionReason(id: string, reason: string): Promise<void> {
  await pool.query(`UPDATE retention_session SET reason = $2 WHERE id = $1`, [id, reason]);
}

export async function completeSession(opts: {
  id: string;
  remedy: Remedy;
  paypalAfter: unknown;
  netSaved: number;
}): Promise<void> {
  await pool.query(
    `UPDATE retention_session
     SET status = 'completed', ended_at = now(), remedy = $2, remedy_params = $3, paypal_after = $4,
         revenue_kept = $5, offer_cost = $6, net_saved = $7
     WHERE id = $1`,
    [
      opts.id,
      opts.remedy.id,
      JSON.stringify(opts.remedy.params),
      JSON.stringify(opts.paypalAfter ?? null),
      opts.remedy.revenueKept,
      opts.remedy.offerCost,
      opts.netSaved,
    ],
  );
}

export async function recordOffer(opts: {
  userId: string;
  subscriptionId: string;
  sessionId: string;
  remedy: Remedy;
  accepted: boolean;
}): Promise<void> {
  // One ledger row per presented remedy per session; acceptance flips the flag.
  await pool.query(
    `INSERT INTO offer_ledger (user_id, subscription_id, session_id, remedy, cost, accepted)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      opts.userId,
      opts.subscriptionId,
      opts.sessionId,
      opts.remedy.id,
      opts.remedy.offerCost,
      opts.accepted,
    ],
  );
}

export async function markOfferAccepted(sessionId: string, remedyId: string): Promise<void> {
  await pool.query(
    `UPDATE offer_ledger SET accepted = true WHERE session_id = $1 AND remedy = $2`,
    [sessionId, remedyId],
  );
}

// --- Webhooks ---------------------------------------------------------------------

export async function insertWebhookEvent(opts: {
  id: string;
  eventType: string;
  verified: boolean;
  simulated: boolean;
  resourceId: string | null;
  payload: unknown;
  note?: string;
}): Promise<boolean> {
  // Returns false when the event id was already stored (PayPal retried), so a
  // retry is never processed twice. Simulated events are the exception for
  // bookkeeping only: PayPal's simulator reuses ONE event id per type, so a
  // re-delivery refreshes received_at (the dashboard can see it arrive) while
  // still returning false (nothing is processed again).
  const r = await pool.query(
    `INSERT INTO webhook_event (id, event_type, verified, simulated, resource_id, payload, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO ${
       opts.simulated
         ? "UPDATE SET received_at = now(), verified = EXCLUDED.verified WHERE webhook_event.simulated"
         : "NOTHING"
     }
     RETURNING (xmax = 0) AS inserted`,
    [
      opts.id,
      opts.eventType,
      opts.verified,
      opts.simulated,
      opts.resourceId,
      JSON.stringify(opts.payload),
      opts.note ?? null,
    ],
  );
  // xmax = 0 only for a freshly inserted row; an updated (re-delivered) one is not fresh.
  return Boolean(r.rows[0]?.inserted);
}

export async function markWebhookProcessed(id: string, note?: string): Promise<void> {
  await pool.query(
    `UPDATE webhook_event SET processed_at = now(), note = COALESCE($2, note) WHERE id = $1`,
    [id, note ?? null],
  );
}

// --- Merchant dashboard -----------------------------------------------------------

export interface DashboardSession {
  id: string;
  started_at: Date;
  ended_at: Date | null;
  kind: string;
  status: string;
  subscriber: string;
  email: string;
  plan_key: string;
  reason: string | null;
  remedy: string | null;
  revenue_kept: string | null;
  offer_cost: string | null;
  net_saved: string | null;
  offer_eligible: boolean;
  blockers: string[];
  simulated: boolean;
  turns: number;
}

export async function listSessionsForDashboard(limit = 500): Promise<DashboardSession[]> {
  const r = await pool.query<DashboardSession>(
    `SELECT s.id, s.started_at, s.ended_at, s.kind, s.status, u.name AS subscriber, u.email,
            sub.plan_key, s.reason, s.remedy, s.revenue_kept, s.offer_cost, s.net_saved,
            (s.policy->>'offerEligible')::boolean AS offer_eligible,
            COALESCE(ARRAY(SELECT jsonb_array_elements_text(s.policy->'eligibilityBlockers')), '{}') AS blockers,
            s.simulated,
            jsonb_array_length(s.transcript) AS turns
     FROM retention_session s
     JOIN "user" u ON u.id = s.user_id
     JOIN subscription sub ON sub.id = s.subscription_id
     ORDER BY s.started_at DESC LIMIT $1`,
    [limit],
  );
  return r.rows;
}

export async function getSessionForDashboard(
  id: string,
): Promise<
  (SessionRow & { subscriber: string; email: string; paypal_subscription_id: string }) | null
> {
  const r = await pool.query(
    `SELECT s.*, u.name AS subscriber, u.email, sub.paypal_subscription_id
     FROM retention_session s JOIN "user" u ON u.id = s.user_id JOIN subscription sub ON sub.id = s.subscription_id
     WHERE s.id = $1`,
    [id],
  );
  return r.rows[0] ?? null;
}

export interface WebhookRow {
  id: string;
  event_type: string;
  verified: boolean;
  simulated: boolean;
  resource_id: string | null;
  note: string | null;
  received_at: Date;
  processed_at: Date | null;
}

export async function listWebhookEvents(limit = 200): Promise<WebhookRow[]> {
  const r = await pool.query<WebhookRow>(
    `SELECT id, event_type, verified, simulated, resource_id, note, received_at, processed_at
     FROM webhook_event ORDER BY received_at DESC LIMIT $1`,
    [limit],
  );
  return r.rows;
}

export async function getRole(userId: string): Promise<"subscriber" | "merchant"> {
  const r = await pool.query<{ role: "subscriber" | "merchant" }>(
    `INSERT INTO profile (id) VALUES ($1) ON CONFLICT (id) DO UPDATE SET id = profile.id RETURNING role`,
    [userId],
  );
  return r.rows[0].role;
}

// --- Demo outbox (NOTIFY_EMAIL_TRANSPORT=demo) ---------------------------------------

export interface SentEmailRow {
  id: string;
  to_email: string;
  subject: string;
  text: string;
  html: string | null;
  type: string;
  created_at: Date;
}

export async function listSentEmails(limit = 50): Promise<SentEmailRow[]> {
  const r = await pool.query<SentEmailRow>(
    `SELECT id, to_email, subject, text, html, type, created_at FROM sent_email ORDER BY created_at DESC LIMIT $1`,
    [limit],
  );
  return r.rows;
}

export async function getSentEmail(id: string): Promise<SentEmailRow | null> {
  const r = await pool.query<SentEmailRow>(`SELECT * FROM sent_email WHERE id = $1`, [id]);
  return r.rows[0] ?? null;
}

/** Amount our own completed refund remedies already took from a PayPal capture. */
export async function ourRefundsForCapture(captureId: string): Promise<number> {
  const r = await pool.query<{ sum: string | null }>(
    `SELECT sum((remedy_params->>'refundAmount')::numeric) AS sum
     FROM retention_session
     WHERE status = 'completed' AND remedy LIKE 'refund%' AND remedy_params->>'captureId' = $1`,
    [captureId],
  );
  return Number(r.rows[0]?.sum ?? 0);
}

// --- Win-back reminders ----------------------------------------------------------------

export interface WinbackRow {
  id: string;
  user_id: string;
  subscription_id: string | null;
  session_id: string | null;
  reason: string | null;
  kind: "price_check_in" | "feature_update" | "annual_check_in";
  offer: { pct: number; cycles: number } | null;
  due_at: Date;
  status: "scheduled" | "sent" | "redeemed" | "cancelled";
  sent_at: Date | null;
  redeemed_at: Date | null;
  created_at: Date;
}

export async function createWinback(opts: {
  userId: string;
  subscriptionId: string | null;
  sessionId: string | null;
  reason: string | null;
  kind: WinbackRow["kind"];
  offer: WinbackRow["offer"];
  dueAt: Date;
}): Promise<WinbackRow> {
  const r = await pool.query<WinbackRow>(
    `INSERT INTO winback_reminder (user_id, subscription_id, session_id, reason, kind, offer, due_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [
      opts.userId,
      opts.subscriptionId,
      opts.sessionId,
      opts.reason,
      opts.kind,
      opts.offer ? JSON.stringify(opts.offer) : null,
      opts.dueAt,
    ],
  );
  return r.rows[0];
}

export async function getWinbackForSession(sessionId: string): Promise<WinbackRow | null> {
  const r = await pool.query<WinbackRow>(`SELECT * FROM winback_reminder WHERE session_id = $1`, [
    sessionId,
  ]);
  return r.rows[0] ?? null;
}

export async function getWinback(id: string): Promise<WinbackRow | null> {
  const r = await pool.query<WinbackRow>(`SELECT * FROM winback_reminder WHERE id = $1`, [id]);
  return r.rows[0] ?? null;
}

export async function dueWinbacks(): Promise<WinbackRow[]> {
  const r = await pool.query<WinbackRow>(
    `SELECT * FROM winback_reminder WHERE status = 'scheduled' AND due_at <= now() ORDER BY due_at`,
  );
  return r.rows;
}

export async function markWinback(id: string, status: WinbackRow["status"]): Promise<void> {
  const col = status === "sent" ? "sent_at" : status === "redeemed" ? "redeemed_at" : null;
  await pool.query(
    `UPDATE winback_reminder SET status = $2${col ? `, ${col} = now()` : ""} WHERE id = $1`,
    [id, status],
  );
}

export interface WinbackDashboardRow extends WinbackRow {
  subscriber: string;
  email: string;
}

export async function listWinbacks(limit = 200): Promise<WinbackDashboardRow[]> {
  const r = await pool.query<WinbackDashboardRow>(
    `SELECT w.*, u.name AS subscriber, u.email
     FROM winback_reminder w JOIN "user" u ON u.id = w.user_id
     ORDER BY w.due_at ASC LIMIT $1`,
    [limit],
  );
  return r.rows;
}

/** Scheduled (not yet sent) reminders of one kind, for the merchant's early sends. */
export async function scheduledWinbacks(kind: WinbackRow["kind"]): Promise<WinbackRow[]> {
  const r = await pool.query<WinbackRow>(
    `SELECT * FROM winback_reminder WHERE status = 'scheduled' AND kind = $1 ORDER BY created_at`,
    [kind],
  );
  return r.rows;
}
