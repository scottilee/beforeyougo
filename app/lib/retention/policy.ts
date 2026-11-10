// Deterministic retention policy engine. PURE: no I/O, no randomness, no model.
//
// Given facts about a subscriber (from PayPal + our ledger) it returns the exact
// list of remedies the agent may offer, each with FIXED parameters and a cost.
// The language model picks from this list by id and never supplies amounts,
// percentages or durations. Anything not in `allowed` cannot be executed —
// executeRemedy() re-derives the decision and refuses ids outside it.
//
// Revenue model ("net revenue saved" on the dashboard):
//   horizon H = 3 billing cycles.
//   revenueKept = what the merchant expects to bill over H if the subscriber stays
//                 on the remedy's terms; a cancel keeps 0.
//   offerCost   = what the remedy gives away vs. the current price over H
//                 (refund amount, discount delta × H, paused cycles × price).
//   netSaved    = revenueKept − offerCost.
// It's a simple, explicit forecast — not an attribution model.

import { PLANS, type PlanKey } from "./plans";

export const HORIZON_CYCLES = 3;

export type CancelReason =
  "too_expensive" | "not_using" | "missing_content" | "bad_experience" | "switching" | "other";

export const CANCEL_REASONS: Record<CancelReason, string> = {
  too_expensive: "Too expensive",
  not_using: "Not using it enough (bags piling up)",
  missing_content: "Not what I expected (roast, variety, grind)",
  bad_experience: "Something went wrong (a bad bag, shipping, billing)",
  switching: "Switching to something else",
  other: "Other",
};

export type RemedyKind = "pause" | "discount" | "downgrade" | "refund" | "resume" | "cancel";

export type RemedyId =
  | "pause_1"
  | "pause_2"
  | "discount_20"
  | "discount_30"
  | "downgrade_basic"
  | "refund_full"
  | "refund_half"
  | "resume"
  | "cancel";

export interface Remedy {
  id: RemedyId;
  kind: RemedyKind;
  /** Short label for UI and transcript. */
  label: string;
  /** One sentence the agent may use to describe it. */
  description: string;
  /** Fixed execution parameters. The model never sets these. */
  params: {
    pauseCycles?: number;
    /** New monthly price after a discount or downgrade. */
    newPrice?: number;
    /** Cycles the discounted price applies for (then the agent's job is done; restoring is a merchant policy). */
    discountCycles?: number;
    /** Refund amount in USD. */
    refundAmount?: number;
    /** Capture id to refund (filled in by the executor, not the policy). */
    captureId?: string;
  };
  revenueKept: number;
  offerCost: number;
  /** Reasons this remedy is a natural fit for. Guidance for the agent, not a restriction. */
  fits: CancelReason[];
}

export interface PolicyInput {
  planKey: PlanKey;
  /** Live monthly price from PayPal (may already be discounted). */
  currentPrice: number;
  /** PayPal subscription status. */
  status: string;
  /** Days since the subscription started. */
  tenureDays: number;
  /** Sum of completed captures. */
  totalPaid: number;
  /** Most recent completed capture, if any. */
  lastCharge: { amount: number; ageDays: number; captureId: string } | null;
  /** Refunds we see on the subscription in the last 365 days. */
  refundsLast365: number;
  /** Retention offers presented (offer_ledger) in the last 365 days. */
  offersLast365: number;
  /** Cancel sessions started and abandoned in the last 90 days. */
  abandonedLast90: number;
  /**
   * Why the session opened. A failed-payment recovery has its own remedy set:
   * PayPal has usually SUSPENDED the subscription by then, pausing is moot,
   * refunding a failed charge is nonsense, and "resume" (reactivate) appears.
   */
  kind?: "cancel" | "recovery";
}

export interface PolicyDecision {
  allowed: Remedy[];
  /** Remedies the engine refused, with the rule that blocked them (shown on the dashboard). */
  blocked: { id: RemedyId; rule: string }[];
  /** Whether ANY retention offer may be made. False => only `cancel`. */
  offerEligible: boolean;
  /** Human-readable blockers behind offerEligible=false. */
  eligibilityBlockers: string[];
  input: PolicyInput;
  horizonCycles: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

function remedy(
  id: RemedyId,
  kind: RemedyKind,
  label: string,
  description: string,
  params: Remedy["params"],
  revenueKept: number,
  offerCost: number,
  fits: CancelReason[],
): Remedy {
  return {
    id,
    kind,
    label,
    description,
    params,
    revenueKept: round2(revenueKept),
    offerCost: round2(offerCost),
    fits,
  };
}

/** Compute the allowed remedies for a subscriber. Pure and total. */
export function decidePolicy(input: PolicyInput): PolicyDecision {
  const H = HORIZON_CYCLES;
  const price = input.currentPrice;
  const allowed: Remedy[] = [];
  const blocked: PolicyDecision["blocked"] = [];

  const recovery = input.kind === "recovery";

  // --- Offer eligibility (applies to everything except an immediate cancel) ---
  const eligibilityBlockers: string[] = [];
  const okStatus = recovery ? ["ACTIVE", "SUSPENDED"] : ["ACTIVE"];
  if (!okStatus.includes(input.status)) {
    eligibilityBlockers.push(`subscription is ${input.status}, not ${okStatus.join(" or ")}`);
  }
  if (input.offersLast365 > 0) {
    eligibilityBlockers.push("already received a retention offer in the last 365 days");
  }
  if (input.abandonedLast90 >= 2) {
    eligibilityBlockers.push(
      `started and abandoned cancellation ${input.abandonedLast90} times in 90 days`,
    );
  }
  const offerEligible = eligibilityBlockers.length === 0;

  const consider = (r: Remedy, rule: string | null) => {
    if (!offerEligible) blocked.push({ id: r.id, rule: eligibilityBlockers.join("; ") });
    else if (rule) blocked.push({ id: r.id, rule });
    else allowed.push(r);
  };

  // --- Pause: 1 cycle for everyone eligible, 2 cycles after 90 days of tenure ---
  consider(
    remedy(
      "pause_1",
      "pause",
      "Pause for 1 month",
      "Billing stops for one month and resumes automatically; nothing is lost.",
      { pauseCycles: 1 },
      price * (H - 1),
      price * 1,
      ["not_using", "other"],
    ),
    recovery ? "billing is already stopped after the failed payment" : null,
  );
  consider(
    remedy(
      "pause_2",
      "pause",
      "Pause for 2 months",
      "Billing stops for two months and resumes automatically.",
      { pauseCycles: 2 },
      price * (H - 2),
      price * 2,
      ["not_using"],
    ),
    recovery
      ? "billing is already stopped after the failed payment"
      : input.tenureDays >= 90
        ? null
        : "2-month pause requires 90 days of tenure",
  );

  // --- Discount on the current plan: 20% (<90 days) or 30% (>=90 days), 3 cycles ---
  const basePrice = PLANS[input.planKey].price;
  const alreadyDiscounted = price < basePrice - 0.001;
  const pct = input.tenureDays >= 90 ? 0.3 : 0.2;
  const discounted = round2(basePrice * (1 - pct));
  const discountId: RemedyId = pct === 0.3 ? "discount_30" : "discount_20";
  consider(
    remedy(
      discountId,
      "discount",
      `${Math.round(pct * 100)}% off for 3 months`,
      `Stay on ${PLANS[input.planKey].name} at $${discounted.toFixed(2)}/month for the next ${H} months.`,
      { newPrice: discounted, discountCycles: H },
      discounted * H,
      (basePrice - discounted) * H,
      ["too_expensive"],
    ),
    alreadyDiscounted ? "price is already discounted" : null,
  );

  // --- Downgrade: premium -> basic pricing on the same subscription ---
  consider(
    remedy(
      "downgrade_basic",
      "downgrade",
      `Switch to ${PLANS.basic.name}`,
      `Drop to the ${PLANS.basic.name} plan at $${PLANS.basic.price.toFixed(2)}/month: ${PLANS.basic.blurb}`,
      { newPrice: PLANS.basic.price },
      PLANS.basic.price * H,
      (price - PLANS.basic.price) * H,
      ["too_expensive", "not_using"],
    ),
    input.planKey === "premium" ? null : `already on the ${PLANS.basic.name} plan`,
  );

  // --- Refund of the last charge: full within 14 days of the charge, half otherwise ---
  const lc = input.lastCharge;
  let refundRule: string | null = null;
  if (recovery) refundRule = "the latest payment failed; there is nothing new to refund";
  else if (!lc) refundRule = "no completed charge to refund";
  else if (lc.ageDays > 180)
    refundRule = "last charge is older than PayPal's 180-day refund window";
  else if (input.refundsLast365 > 0) refundRule = "already refunded in the last 365 days";
  if (lc) {
    const full = lc.ageDays <= 14;
    const amount = full ? lc.amount : round2(lc.amount / 2);
    consider(
      remedy(
        full ? "refund_full" : "refund_half",
        "refund",
        full ? "Refund the last charge" : "Refund half of the last charge",
        `Refund $${amount.toFixed(2)} of the ${lc.ageDays}-day-old charge to the original payment method and keep the subscription.`,
        { refundAmount: amount, captureId: lc.captureId },
        price * H,
        amount,
        ["bad_experience", "missing_content"],
      ),
      refundRule,
    );
  } else {
    blocked.push({ id: "refund_full", rule: refundRule! });
  }

  // --- Resume (recovery only): reactivate on the same terms once payment is fixed.
  // Costs nothing and is not a retention "offer", so the cool-down doesn't apply.
  if (recovery) {
    allowed.push(
      remedy(
        "resume",
        "resume",
        "Keep the plan and resume billing",
        "Once the payment method is sorted in PayPal, billing continues on the same terms.",
        {},
        price * H,
        0,
        ["bad_experience", "other"],
      ),
    );
  }

  // --- Cancel: always allowed, costs nothing, keeps nothing ---
  allowed.push(
    remedy(
      "cancel",
      "cancel",
      "Cancel now",
      "Cancel immediately. Nothing else ships and nothing else is charged.",
      {},
      0,
      0,
      ["switching", "other"],
    ),
  );

  return { allowed, blocked, offerEligible, eligibilityBlockers, input, horizonCycles: H };
}

/** Find a remedy in a decision, or null when the model picked something not allowed. */
export function allowedRemedy(decision: PolicyDecision, id: string): Remedy | null {
  return decision.allowed.find((r) => r.id === id) ?? null;
}

/** Net revenue saved for an executed remedy (same formula everywhere). */
export function netSaved(r: Remedy): number {
  return round2(r.revenueKept - r.offerCost);
}
