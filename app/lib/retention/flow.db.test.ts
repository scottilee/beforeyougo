// Database-backed flow tests for the retention session lifecycle. Run with
// `npm run test:db` (needs the local Postgres + migrations). No PayPal, no model:
// this covers what the queries and the policy inputs do with real rows —
// abandonment counting, the offer cool-down, completion, win-back scheduling,
// webhook idempotency, the merchant's policy overrides and the discount timer.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const gated = describe.skipIf(!process.env.AUTH_DB_TEST);

gated("retention flow (database)", async () => {
  const { pool } = await import("~/db/db.server");
  const q = await import("./queries.server");
  const { decidePolicy, mergeRules } = await import("./policy");
  const settings = await import("./policy-settings.server");

  const email = `flow-${randomUUID().slice(0, 8)}@example.test`;
  let userId = "";
  let subId = "";
  const paypalId = `I-FLOW${randomUUID().slice(0, 8).toUpperCase()}`;

  beforeAll(async () => {
    const u = await pool.query<{ id: string }>(
      `INSERT INTO "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       VALUES (gen_random_uuid(), 'Flow Tester', $1, true, now(), now()) RETURNING id`,
      [email],
    );
    userId = u.rows[0].id;
    const sub = await q.upsertSubscription(userId, paypalId, "premium", "ACTIVE");
    subId = sub.id;
  });

  afterAll(async () => {
    await pool.query(`DELETE FROM "user" WHERE id = $1`, [userId]); // cascades
    await pool.query(`DELETE FROM webhook_event WHERE id LIKE 'WH-FLOW-%'`);
    await settings.resetOverrides();
  });

  const input = (over: Partial<Parameters<typeof decidePolicy>[0]> = {}) => ({
    planKey: "premium" as const,
    currentPrice: 29,
    currency: "USD",
    status: "ACTIVE",
    tenureDays: 10,
    totalPaid: 29,
    lastCharge: { amount: 29, ageDays: 10, captureId: "CAP", refunded: 0 },
    refundsLast365: 0,
    offersLast365: 0,
    abandonedLast90: 0,
    ...over,
  });

  it("a fresh subscriber has no ledger history", async () => {
    expect(await q.ledgerCounts(userId)).toEqual({ offersLast365: 0, abandonedLast90: 0 });
  });

  it("an open session left behind becomes abandoned, and the policy counts it", async () => {
    const ledger = await q.ledgerCounts(userId);
    const policy = decidePolicy(input(ledger));
    const s1 = await q.createSession({
      userId,
      subscriptionId: subId,
      kind: "cancel",
      policy,
      paypalBefore: null,
    });
    expect(s1.status).toBe("open");
    expect((await q.getOpenSession(userId, "cancel"))?.id).toBe(s1.id);

    expect(await q.abandonOpenSessions(userId)).toBe(1);
    expect((await q.getSession(s1.id, userId))?.status).toBe("abandoned");
    expect((await q.ledgerCounts(userId)).abandonedLast90).toBe(1);
    // One abandon is tolerated; the guardrail trips at the limit.
    expect(decidePolicy(input(await q.ledgerCounts(userId))).offerEligible).toBe(true);
    await q.abandonOpenSessions(userId); // nothing open now
    const s2 = await q.createSession({
      userId,
      subscriptionId: subId,
      kind: "cancel",
      policy,
      paypalBefore: null,
    });
    await q.abandonOpenSessions(userId);
    expect((await q.ledgerCounts(userId)).abandonedLast90).toBe(2);
    const blocked = decidePolicy(input(await q.ledgerCounts(userId)));
    expect(blocked.offerEligible).toBe(false);
    expect(blocked.allowed.map((r) => r.id)).toEqual(["cancel"]);
    // Clean the abandons so the remaining tests see an eligible subscriber.
    await pool.query(`DELETE FROM retention_session WHERE id IN ($1, $2)`, [s1.id, s2.id]);
  });

  it("presenting an offer writes the ledger and starts the cool-down; completion records revenue", async () => {
    const ledger = await q.ledgerCounts(userId);
    const policy = decidePolicy(input(ledger));
    const remedy = policy.allowed.find((r) => r.id === "discount_20")!;
    const session = await q.createSession({
      userId,
      subscriptionId: subId,
      kind: "cancel",
      policy,
      paypalBefore: null,
    });
    await q.setSessionReason(session.id, "too_expensive");
    await q.recordOffer({
      userId,
      subscriptionId: subId,
      sessionId: session.id,
      remedy,
      accepted: false,
    });
    expect((await q.ledgerCounts(userId)).offersLast365).toBe(1);
    // A second attempt right after is ineligible — one offer per year.
    expect(decidePolicy(input(await q.ledgerCounts(userId))).offerEligible).toBe(false);

    await q.completeSession({
      id: session.id,
      remedy,
      paypalAfter: { status: "ACTIVE", price: 23.2 },
      netSaved: 52.2,
    });
    await q.markOfferAccepted(session.id, remedy.id);
    const done = (await q.getSession(session.id, userId))!;
    expect(done.status).toBe("completed");
    expect(done.remedy).toBe("discount_20");
    expect(Number(done.net_saved)).toBe(52.2);
    const accepted = await pool.query(`SELECT accepted FROM offer_ledger WHERE session_id = $1`, [
      session.id,
    ]);
    expect(accepted.rows[0].accepted).toBe(true);
    const dash = await q.listSessionsForDashboard();
    expect(dash.find((d) => d.id === session.id)?.reason).toBe("too_expensive");
  });

  it("our refunds on a capture are summed for the policy's refundable amount", async () => {
    const policy = decidePolicy(input());
    const refund = policy.allowed.find((r) => r.id === "refund_full")!;
    const session = await q.createSession({
      userId,
      subscriptionId: subId,
      kind: "cancel",
      policy,
      paypalBefore: null,
    });
    await q.completeSession({
      id: session.id,
      remedy: { ...refund, params: { refundAmount: 10, captureId: "CAP-X" } },
      paypalAfter: null,
      netSaved: 0,
    });
    expect(await q.ourRefundsForCapture("CAP-X")).toBe(10);
    expect(await q.ourRefundsForCapture("CAP-NONE")).toBe(0);
  });

  it("win-back: one reminder per session, due rows are found, status transitions stick", async () => {
    const policy = decidePolicy(input());
    const session = await q.createSession({
      userId,
      subscriptionId: subId,
      kind: "cancel",
      policy,
      paypalBefore: null,
    });
    const past = new Date(Date.now() - 60_000);
    const row = await q.createWinback({
      userId,
      subscriptionId: subId,
      sessionId: session.id,
      reason: "too_expensive",
      kind: "price_check_in",
      offer: { pct: 0.3, cycles: 3 },
      dueAt: past,
    });
    expect((await q.getWinbackForSession(session.id))?.id).toBe(row.id);
    expect((await q.dueWinbacks()).some((w) => w.id === row.id)).toBe(true);
    await q.markWinback(row.id, "sent");
    expect((await q.getWinback(row.id))?.status).toBe("sent");
    expect((await q.dueWinbacks()).some((w) => w.id === row.id)).toBe(false);
    await q.markWinback(row.id, "redeemed");
    expect((await q.getWinback(row.id))?.redeemed_at).not.toBeNull();
  });

  it("webhook events are stored once per PayPal event id", async () => {
    const id = `WH-FLOW-${randomUUID().slice(0, 8)}`;
    const first = await q.insertWebhookEvent({
      id,
      eventType: "BILLING.SUBSCRIPTION.UPDATED",
      verified: true,
      simulated: false,
      resourceId: paypalId,
      payload: { id },
    });
    const retry = await q.insertWebhookEvent({
      id,
      eventType: "BILLING.SUBSCRIPTION.UPDATED",
      verified: true,
      simulated: false,
      resourceId: paypalId,
      payload: { id },
    });
    expect(first).toBe(true);
    expect(retry).toBe(false);
    await q.markWebhookProcessed(id, "processed");
    expect((await q.listWebhookEvents()).find((w) => w.id === id)?.note).toBe("processed");
  });

  it("merchant overrides are saved, merged into decisions, and reset", async () => {
    await settings.saveOverrides({
      "offers.cooldownDays": "30",
      "refund.maxAgeDays": "999",
      "discount.shortPct": "0.2",
    });
    const overrides = await settings.getOverrides();
    expect(overrides).toEqual({ "offers.cooldownDays": 30 }); // out-of-bounds dropped, default-equal dropped
    const rules = await settings.getRules();
    expect(rules.offers.cooldownDays).toBe(30);
    expect(decidePolicy(input({ offersLast365: 1 }), rules).eligibilityBlockers[0]).toMatch(
      /30 days/,
    );
    await settings.resetOverrides();
    expect(await settings.getRules()).toEqual(mergeRules(null));
  });

  it("the discount timer: first restore price wins, checks are claimed once per window, clear ends it", async () => {
    const mine = async () => (await q.getSubscriptionByPaypalId(paypalId))!;
    await q.setDiscountSchedule(paypalId, { restorePrice: 29, currency: "USD", untilCycle: 4 });
    // A second discount on top keeps the regular price to go back to.
    await q.setDiscountSchedule(paypalId, { restorePrice: 23.2, currency: "USD", untilCycle: 6 });
    const s = await mine();
    expect(s.discount_restore_price).toBe("29.00");
    expect(s.discount_until_cycle).toBe(6);

    const claimed = (await q.claimDiscountChecks(15)).filter((r) => r.id === subId);
    expect(claimed).toHaveLength(1);
    // Within the window nobody re-checks it; a zero-minute window does.
    expect((await q.claimDiscountChecks(15)).some((r) => r.id === subId)).toBe(false);
    await pool.query(
      `UPDATE subscription SET discount_checked_at = now() - interval '1 minute' WHERE id = $1`,
      [subId],
    );
    expect((await q.claimDiscountChecks(0)).some((r) => r.id === subId)).toBe(true);

    await q.clearDiscountSchedule(paypalId);
    const cleared = await mine();
    expect(cleared.discount_until_cycle).toBeNull();
    expect(cleared.discount_restore_price).toBeNull();
    expect((await q.claimDiscountChecks(0)).some((r) => r.id === subId)).toBe(false);
  });
});
