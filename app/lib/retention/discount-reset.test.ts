// The discount timer. PayPal keeps a price override forever, so the app ends a
// discount itself: executeRemedy starts the timer, restoreDiscountIfDue puts the
// regular price back once PayPal has run the discounted cycles. PayPal and the
// database are faked here; the policy engine is the real one.
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PayPalSubscription } from "~/lib/paypal.server";
import { decidePolicy, type PolicyInput } from "./policy";
import type { SessionRow, SubscriptionRow } from "./queries.server";
import { executeRemedy, restoreDiscountIfDue, restoreDueDiscounts } from "./subscriber.server";

const pp = vi.hoisted(() => ({
  getSubscription: vi.fn(),
  patchPrice: vi.fn(),
  cancelSubscription: vi.fn(),
  activateSubscription: vi.fn(),
  suspendSubscription: vi.fn(),
  refundCapture: vi.fn(),
  listTransactions: vi.fn(),
}));
// Keep the pure helpers (currentPrice, cyclesCompleted); fake every API call.
vi.mock("~/lib/paypal.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/paypal.server")>()),
  ...pp,
}));

const db = vi.hoisted(() => ({
  setDiscountSchedule: vi.fn(),
  clearDiscountSchedule: vi.fn(),
  claimDiscountChecks: vi.fn(),
  completeSession: vi.fn(),
  markOfferAccepted: vi.fn(),
  updateSubscriptionStatus: vi.fn(),
  duePauses: vi.fn(),
  getSubscriptionForUser: vi.fn(),
  ledgerCounts: vi.fn(),
  ourRefundsForCapture: vi.fn(),
}));
vi.mock("./queries.server", () => db);
vi.mock("./policy-settings.server", () => ({ getRules: vi.fn() }));

const input: PolicyInput = {
  planKey: "premium",
  currentPrice: 29,
  currency: "USD",
  status: "ACTIVE",
  tenureDays: 10,
  totalPaid: 29,
  lastCharge: { amount: 29, ageDays: 10, captureId: "CAP1", refunded: 0 },
  refundsLast365: 0,
  offersLast365: 0,
  abandonedLast90: 0,
};

const row: SubscriptionRow = {
  id: "sub-1",
  user_id: "user-1",
  paypal_subscription_id: "I-TEST",
  plan_key: "premium",
  status: "ACTIVE",
  pause_until: null,
  discount_restore_price: null,
  discount_currency: null,
  discount_until_cycle: null,
  discount_checked_at: null,
  created_at: new Date(),
};

/** A row whose discount ends after PayPal's 4th completed cycle, back to $29. */
const discounted: SubscriptionRow = {
  ...row,
  discount_restore_price: "29.00",
  discount_currency: "USD",
  discount_until_cycle: 4,
};

function session(): SessionRow {
  return {
    id: "sess-1",
    user_id: "user-1",
    subscription_id: "sub-1",
    kind: "cancel",
    status: "open",
    reason: "too_expensive",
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

/** A PayPal subscription; `price` set = a subscription-level override. */
function paypal(
  over: { price?: number; cycles?: number; status?: PayPalSubscription["status"] } = {},
): PayPalSubscription {
  return {
    id: "I-TEST",
    status: over.status ?? "ACTIVE",
    plan_id: "P-NOT-IN-ENV",
    start_time: "2026-11-01T00:00:00Z",
    plan_overridden: over.price !== undefined,
    plan:
      over.price === undefined
        ? undefined
        : {
            billing_cycles: [
              {
                sequence: 1,
                pricing_scheme: {
                  fixed_price: { value: over.price.toFixed(1), currency_code: "USD" },
                },
              },
            ],
          },
    billing_info: {
      cycle_executions: [{ tenure_type: "REGULAR", cycles_completed: over.cycles ?? 1 }],
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("starting the timer (executeRemedy)", () => {
  it("a discount covers the next N charges, then returns to the price before it", async () => {
    const offer = session().policy.allowed.find((r) => r.kind === "discount")!;
    expect(offer.params.discountCycles).toBe(3);
    pp.getSubscription
      .mockResolvedValueOnce(paypal({ cycles: 1 })) // before: list price, 1 cycle run
      .mockResolvedValueOnce(paypal({ cycles: 1, price: offer.params.newPrice }));

    const r = await executeRemedy(session(), row, offer.id);

    expect(r.ok).toBe(true);
    expect(pp.patchPrice).toHaveBeenCalledWith("I-TEST", offer.params.newPrice, "USD");
    expect(db.setDiscountSchedule).toHaveBeenCalledWith("I-TEST", {
      restorePrice: 29,
      currency: "USD",
      untilCycle: 4,
    });
    expect(r.summary).toContain("then back to $29.00");
  });

  it("a downgrade is permanent: it clears any running discount", async () => {
    const offer = session().policy.allowed.find((r) => r.kind === "downgrade")!;
    pp.getSubscription
      .mockResolvedValueOnce(paypal())
      .mockResolvedValueOnce(paypal({ price: offer.params.newPrice }));

    await executeRemedy(session(), discounted, offer.id);

    expect(db.clearDiscountSchedule).toHaveBeenCalledWith("I-TEST");
    expect(db.setDiscountSchedule).not.toHaveBeenCalled();
  });

  it("a cancel ends the timer with the subscription", async () => {
    pp.getSubscription
      .mockResolvedValueOnce(paypal({ price: 23.2 }))
      .mockResolvedValueOnce(paypal({ price: 23.2, status: "CANCELLED" }));

    await executeRemedy(session(), discounted, "cancel");

    expect(db.clearDiscountSchedule).toHaveBeenCalledWith("I-TEST");
  });

  it("a discount PayPal did not apply starts no timer", async () => {
    const offer = session().policy.allowed.find((r) => r.kind === "discount")!;
    pp.getSubscription.mockResolvedValueOnce(paypal()).mockResolvedValueOnce(paypal());

    const r = await executeRemedy(session(), row, offer.id);

    expect(r.ok).toBe(false);
    expect(db.setDiscountSchedule).not.toHaveBeenCalled();
  });
});

describe("ending it (restoreDiscountIfDue)", () => {
  it("does nothing while discounted cycles remain", async () => {
    pp.getSubscription.mockResolvedValueOnce(paypal({ cycles: 3, price: 23.2 }));

    expect(await restoreDiscountIfDue(discounted)).toBe("pending");
    expect(pp.patchPrice).not.toHaveBeenCalled();
    expect(db.clearDiscountSchedule).not.toHaveBeenCalled();
  });

  it("restores the regular price after the last discounted cycle, confirmed from PayPal", async () => {
    pp.getSubscription
      .mockResolvedValueOnce(paypal({ cycles: 4, price: 23.2 }))
      .mockResolvedValueOnce(paypal({ cycles: 4, price: 29 }));

    expect(await restoreDiscountIfDue(discounted)).toBe("restored");
    expect(pp.patchPrice).toHaveBeenCalledWith("I-TEST", 29, "USD");
    expect(db.clearDiscountSchedule).toHaveBeenCalledWith("I-TEST");
  });

  it("keeps the timer when PayPal still shows the discounted price", async () => {
    pp.getSubscription
      .mockResolvedValueOnce(paypal({ cycles: 4, price: 23.2 }))
      .mockResolvedValueOnce(paypal({ cycles: 4, price: 23.2 }));

    await expect(restoreDiscountIfDue(discounted)).rejects.toThrow(/after restoring/);
    expect(db.clearDiscountSchedule).not.toHaveBeenCalled();
  });

  it("drops the timer for a cancelled subscription without touching the price", async () => {
    pp.getSubscription.mockResolvedValueOnce(paypal({ cycles: 9, status: "CANCELLED" }));

    expect(await restoreDiscountIfDue(discounted)).toBe("cleared");
    expect(pp.patchPrice).not.toHaveBeenCalled();
    expect(db.clearDiscountSchedule).toHaveBeenCalledWith("I-TEST");
  });

  it("the sweep restores what is due and survives one PayPal failure", async () => {
    db.claimDiscountChecks.mockResolvedValueOnce([
      { ...discounted, paypal_subscription_id: "I-BROKEN" },
      discounted,
    ]);
    pp.getSubscription
      .mockRejectedValueOnce(new Error("PayPal 503"))
      .mockResolvedValueOnce(paypal({ cycles: 4, price: 23.2 }))
      .mockResolvedValueOnce(paypal({ cycles: 4, price: 29 }));

    expect(await restoreDueDiscounts()).toBe(1);
    expect(pp.patchPrice).toHaveBeenCalledTimes(1);
  });
});
