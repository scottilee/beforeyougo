import { describe, expect, it } from "vitest";
import {
  DEFAULT_RULES,
  RULES,
  allowedRemedy,
  cheaperPlans,
  decidePolicy,
  decideWinback,
  isExit,
  mergeRules,
  money,
  netSaved,
  type PolicyInput,
} from "./policy";

const base: PolicyInput = {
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

const ids = (d: ReturnType<typeof decidePolicy>) => d.allowed.map((r) => r.id);

describe("policy engine", () => {
  it("new premium subscriber: pause, 20% off, downgrade, full refund (keep or cancel), cancel", () => {
    const d = decidePolicy(base);
    expect(d.offerEligible).toBe(true);
    expect(ids(d)).toEqual([
      "pause_1",
      "discount_20",
      "downgrade_basic",
      "refund_full",
      "refund_full_cancel",
      "cancel",
    ]);
    expect(d.blocked.map((b) => b.id)).toContain("pause_2");
    // Fixed amounts, never model-supplied.
    expect(allowedRemedy(d, "discount_20")?.params.newPrice).toBe(23.2);
    expect(allowedRemedy(d, "refund_full")?.params.refundAmount).toBe(29);
    expect(allowedRemedy(d, "downgrade_basic")?.params.targetPlan).toBe("basic");
  });

  it("long tenure unlocks the longer pause, 30% off and halves an older refund", () => {
    const d = decidePolicy({
      ...base,
      tenureDays: 400,
      totalPaid: 380,
      lastCharge: { amount: 29, ageDays: 20, captureId: "CAP2", refunded: 0 },
    });
    expect(ids(d)).toEqual([
      "pause_1",
      "pause_2",
      "discount_30",
      "downgrade_basic",
      "refund_half",
      "refund_half_cancel",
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

  it("repeat start-and-abandon gets no offer", () => {
    const d = decidePolicy({ ...base, abandonedLast90: RULES.offers.abandonLimit });
    expect(d.offerEligible).toBe(false);
    expect(ids(d)).toEqual(["cancel"]);
    expect(decidePolicy({ ...base, abandonedLast90: 1 }).offerEligible).toBe(true);
  });

  it("cheapest plan cannot downgrade; already-discounted price gets no discount", () => {
    const d = decidePolicy({ ...base, planKey: "basic", currentPrice: 12 });
    expect(ids(d).some((id) => id.startsWith("downgrade"))).toBe(false);
    expect(ids(d)).not.toContain("discount_20");
    expect(d.blocked.find((b) => b.id === "discount_20")?.rule).toMatch(/already discounted/);
    expect(d.blocked.find((b) => b.id === "downgrade")?.rule).toMatch(/cheapest plan/);
    expect(cheaperPlans("premium").map((p) => p.key)).toEqual(["basic"]);
    expect(cheaperPlans("basic")).toEqual([]);
  });

  it("non-ACTIVE subscriptions only cancel", () => {
    expect(ids(decidePolicy({ ...base, status: "SUSPENDED" }))).toEqual(["cancel"]);
  });

  it("revenue model: kept minus cost over the horizon", () => {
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
    const refundCancel = allowedRemedy(d, "refund_full_cancel")!;
    expect(refundCancel.revenueKept).toBe(0);
    expect(netSaved(refundCancel)).toBe(-29);
    expect(netSaved(allowedRemedy(d, "cancel")!)).toBe(0);
    expect(isExit(refundCancel)).toBe(true);
    expect(isExit(refund)).toBe(false);
  });

  it("rejects ids outside the allowed list", () => {
    expect(allowedRemedy(decidePolicy({ ...base, offersLast365: 1 }), "refund_full")).toBeNull();
    expect(allowedRemedy(decidePolicy(base), "refund_everything")).toBeNull();
  });
});

describe("refund robustness", () => {
  it("no charge yet: no refund, with the reason stated", () => {
    const d = decidePolicy({ ...base, lastCharge: null, totalPaid: 0 });
    expect(ids(d).some((id) => id.startsWith("refund"))).toBe(false);
    expect(d.blocked.find((b) => b.id === "refund_full")?.rule).toMatch(/no completed charge/);
  });

  it("charge older than PayPal's window: blocked", () => {
    const d = decidePolicy({
      ...base,
      lastCharge: { amount: 29, ageDays: RULES.refund.maxAgeDays + 1, captureId: "x", refunded: 0 },
    });
    expect(ids(d).some((id) => id.startsWith("refund"))).toBe(false);
    expect(d.blocked.find((b) => b.id === "refund_half")?.rule).toMatch(/180-day/);
  });

  it("a refund in the last year (PayPal's or ours) blocks another", () => {
    expect(ids(decidePolicy({ ...base, refundsLast365: 1 }))).not.toContain("refund_full");
  });

  it("fully refunded capture: nothing left to refund", () => {
    const d = decidePolicy({
      ...base,
      lastCharge: { amount: 29, ageDays: 3, captureId: "x", refunded: 29 },
    });
    expect(ids(d).some((id) => id.startsWith("refund"))).toBe(false);
    expect(d.blocked.find((b) => b.id === "refund_full")?.rule).toMatch(
      /\$0\.00 .* still refundable/,
    );
  });

  it("partially refunded capture: only the remainder, and the label says so", () => {
    const d = decidePolicy({
      ...base,
      lastCharge: { amount: 29, ageDays: 3, captureId: "x", refunded: 10 },
    });
    const r = allowedRemedy(d, "refund_full")!;
    expect(r.params.refundAmount).toBe(19);
    expect(r.label).toMatch(/what's left/);
  });

  it("partial window applies the ratio to what is left and rounds to cents", () => {
    const d = decidePolicy({
      ...base,
      lastCharge: { amount: 19.99, ageDays: 40, captureId: "x", refunded: 5 },
    });
    expect(allowedRemedy(d, "refund_half")?.params.refundAmount).toBe(7.5); // (19.99 − 5) / 2 = 7.495
  });

  it("tiny remainder is not worth a transaction", () => {
    const d = decidePolicy({
      ...base,
      lastCharge: { amount: 29, ageDays: 3, captureId: "x", refunded: 28.5 },
    });
    expect(ids(d).some((id) => id.startsWith("refund"))).toBe(false);
  });

  it("works in another currency and at other price points", () => {
    const d = decidePolicy({
      ...base,
      currency: "EUR",
      currentPrice: 99,
      lastCharge: { amount: 99, ageDays: 2, captureId: "x", refunded: 0 },
    });
    expect(allowedRemedy(d, "refund_full")?.description).toContain("€99.00");
    expect(allowedRemedy(d, "discount_20")?.params.newPrice).toBe(23.2); // list price of the plan, not the live price
    expect(money(5, "CHF")).toBe("5.00 CHF");
  });
});

describe("recovery policy (failed payment)", () => {
  const recovery: PolicyInput = { ...base, kind: "recovery", status: "SUSPENDED" };

  it("suspended after a failed payment: cheaper price, downgrade, resume, cancel — no pause, no refund", () => {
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

describe("win-back reminders", () => {
  it("price: a discounted check-in in six months", () => {
    const w = decideWinback("too_expensive")!;
    expect(w.kind).toBe("price_check_in");
    expect(w.dueInDays).toBe(180);
    expect(w.offer).toEqual({ pct: 0.3, cycles: 3 });
  });

  it("missing something: a what's-new note in a month, no discount", () => {
    const w = decideWinback("missing_content")!;
    expect(w.kind).toBe("feature_update");
    expect(w.offer).toBeNull();
  });

  it("bad experience: no follow-up", () => {
    expect(decideWinback("bad_experience")).toBeNull();
  });

  it("everyone else, including a one-step cancel with no reason: a yearly check-in with a first-cycle deal", () => {
    for (const r of ["not_using", "switching", "other", null] as const) {
      const w = decideWinback(r)!;
      expect(w.kind).toBe("annual_check_in");
      expect(w.dueInDays).toBe(365);
      expect(w.offer).toEqual({ pct: 0.5, cycles: 1 });
    }
  });
});

describe("merchant rule overrides", () => {
  it("merges known paths within bounds and ignores the rest", () => {
    const r = mergeRules({
      "offers.cooldownDays": 30,
      "refund.maxAgeDays": 400, // above PayPal's 180 → ignored
      "discount.shortPct": "0.5", // strings from a form are fine
      "nonsense.path": 9,
    });
    expect(r.offers.cooldownDays).toBe(30);
    expect(r.refund.maxAgeDays).toBe(DEFAULT_RULES.refund.maxAgeDays);
    expect(r.discount.shortPct).toBe(0.5);
    expect(mergeRules(null)).toEqual(JSON.parse(JSON.stringify(DEFAULT_RULES)));
  });

  it("decisions follow the merged rules and record them in the snapshot", () => {
    const rules = mergeRules({
      "offers.cooldownDays": 30,
      "discount.shortPct": 0.5,
      "pause.shortCycles": 2,
    });
    const d = decidePolicy(base, rules);
    expect(ids(d)).toContain("pause_2");
    expect(allowedRemedy(d, "discount_50")?.params.newPrice).toBe(14.5);
    expect(d.rules).toEqual(rules);
    const blocked = decidePolicy({ ...base, offersLast365: 1 }, rules);
    expect(blocked.eligibilityBlockers[0]).toMatch(/30 days/);
  });

  it("win-back timing follows the rules too", () => {
    const rules = mergeRules({ "winback.price.dueInDays": 60 });
    expect(decideWinback("too_expensive", rules)?.dueInDays).toBe(60);
  });
});
