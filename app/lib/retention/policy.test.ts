import { describe, expect, it } from "vitest";
import { allowedRemedy, decidePolicy, netSaved, type PolicyInput } from "./policy";

const base: PolicyInput = {
  planKey: "premium",
  currentPrice: 29,
  status: "ACTIVE",
  tenureDays: 10,
  totalPaid: 29,
  lastCharge: { amount: 29, ageDays: 10, captureId: "CAP1" },
  refundsLast365: 0,
  offersLast365: 0,
  abandonedLast90: 0,
};

const ids = (d: ReturnType<typeof decidePolicy>) => d.allowed.map((r) => r.id);

describe("policy engine", () => {
  it("new premium subscriber: pause 1, 20% off, downgrade, full refund, cancel", () => {
    const d = decidePolicy(base);
    expect(d.offerEligible).toBe(true);
    expect(ids(d)).toEqual(["pause_1", "discount_20", "downgrade_basic", "refund_full", "cancel"]);
    expect(d.blocked.map((b) => b.id)).toContain("pause_2");
    // Fixed amounts, never model-supplied.
    expect(allowedRemedy(d, "discount_20")?.params.newPrice).toBe(23.2);
    expect(allowedRemedy(d, "refund_full")?.params.refundAmount).toBe(29);
  });

  it("long tenure unlocks 2-month pause, 30% off and halves an older refund", () => {
    const d = decidePolicy({
      ...base,
      tenureDays: 400,
      totalPaid: 380,
      lastCharge: { amount: 29, ageDays: 20, captureId: "CAP2" },
    });
    expect(ids(d)).toEqual([
      "pause_1",
      "pause_2",
      "discount_30",
      "downgrade_basic",
      "refund_half",
      "cancel",
    ]);
    expect(allowedRemedy(d, "discount_30")?.params.newPrice).toBe(20.3);
    expect(allowedRemedy(d, "refund_half")?.params.refundAmount).toBe(14.5);
  });

  it("one offer per year: a prior offer leaves only cancel", () => {
    const d = decidePolicy({ ...base, offersLast365: 1 });
    expect(d.offerEligible).toBe(false);
    expect(ids(d)).toEqual(["cancel"]);
    expect(d.eligibilityBlockers[0]).toMatch(/365 days/);
  });

  it("repeat start-and-abandon (2+ in 90 days) gets no offer", () => {
    const d = decidePolicy({ ...base, abandonedLast90: 2 });
    expect(d.offerEligible).toBe(false);
    expect(ids(d)).toEqual(["cancel"]);
    expect(decidePolicy({ ...base, abandonedLast90: 1 }).offerEligible).toBe(true);
  });

  it("basic plan cannot downgrade; already-discounted price gets no discount", () => {
    const d = decidePolicy({ ...base, planKey: "basic", currentPrice: 12 });
    expect(ids(d)).not.toContain("downgrade_basic");
    expect(ids(d)).not.toContain("discount_20");
    expect(d.blocked.find((b) => b.id === "discount_20")?.rule).toMatch(/already discounted/);
  });

  it("refund rules: no charge, too old, or already refunded", () => {
    expect(ids(decidePolicy({ ...base, lastCharge: null }))).not.toContain("refund_full");
    expect(
      ids(decidePolicy({ ...base, lastCharge: { amount: 29, ageDays: 200, captureId: "x" } })),
    ).not.toContain("refund_half");
    expect(ids(decidePolicy({ ...base, refundsLast365: 1 }))).not.toContain("refund_full");
  });

  it("non-ACTIVE subscriptions only cancel", () => {
    expect(ids(decidePolicy({ ...base, status: "SUSPENDED" }))).toEqual(["cancel"]);
  });

  it("revenue model: kept minus cost over a 3-cycle horizon", () => {
    const d = decidePolicy(base);
    const discount = allowedRemedy(d, "discount_20")!;
    expect(discount.revenueKept).toBe(69.6); // 23.20 × 3
    expect(discount.offerCost).toBe(17.4); // 5.80 × 3
    expect(netSaved(discount)).toBe(52.2);
    const pause = allowedRemedy(d, "pause_1")!;
    expect(pause.revenueKept).toBe(58);
    expect(pause.offerCost).toBe(29);
    const refund = allowedRemedy(d, "refund_full")!;
    expect(netSaved(refund)).toBe(58); // 87 − 29
    expect(netSaved(allowedRemedy(d, "cancel")!)).toBe(0);
  });

  it("rejects ids outside the allowed list", () => {
    expect(allowedRemedy(decidePolicy({ ...base, offersLast365: 1 }), "refund_full")).toBeNull();
    expect(allowedRemedy(decidePolicy(base), "refund_everything")).toBeNull();
  });
});

describe("recovery policy (failed payment)", () => {
  const recovery: PolicyInput = { ...base, kind: "recovery", status: "SUSPENDED" };

  it("suspended after a failed payment: resume, cheaper price, downgrade, cancel — no pause, no refund", () => {
    const d = decidePolicy(recovery);
    expect(d.offerEligible).toBe(true);
    expect(ids(d)).toEqual(["discount_20", "downgrade_basic", "resume", "cancel"]);
    expect(d.blocked.find((b) => b.id === "pause_1")?.rule).toMatch(/already stopped/);
    expect(d.blocked.find((b) => b.id === "refund_full")?.rule).toMatch(/nothing new to refund/);
    const resume = allowedRemedy(d, "resume")!;
    expect(resume.offerCost).toBe(0);
    expect(resume.revenueKept).toBe(87);
  });

  it("recovery still honours the yearly offer cool-down, but resume and cancel remain", () => {
    const d = decidePolicy({ ...recovery, offersLast365: 1 });
    expect(d.offerEligible).toBe(false);
    expect(ids(d)).toEqual(["resume", "cancel"]);
  });

  it("a cancel attempt on a suspended subscription still only cancels", () => {
    expect(ids(decidePolicy({ ...base, status: "SUSPENDED" }))).toEqual(["cancel"]);
  });
});
