// Deterministic retention policy engine. PURE: no I/O, no randomness, no model.
//
// Given facts about a subscriber (from PayPal + our ledger) it returns the exact
// list of remedies the agent may offer, each with FIXED parameters and a cost.
// The language model picks from this list by id and never supplies amounts,
// percentages or durations. Anything not in `allowed` cannot be executed —
// executeRemedy() re-derives the decision and refuses ids outside it.
//
// Product-agnostic: everything merchant-specific comes from ./plans (catalog) and
// the RULES object below. Nothing in here knows what the subscription sells.
//
// Revenue model ("net revenue saved" on the dashboard):
//   horizon H = RULES.horizonCycles billing cycles.
//   revenueKept = what the merchant expects to bill over H if the subscriber stays
//                 on the remedy's terms; a cancel keeps 0.
//   offerCost   = what the remedy gives away vs. the current price over H
//                 (refund amount, discount delta × H, paused cycles × price).
//   netSaved    = revenueKept − offerCost.
// It's a simple, explicit forecast — not an attribution model.

import { PLANS, type Plan, type PlanKey } from "./plans";

/** Every tunable in the policy — the DEFAULTS. A merchant overrides them in
 * Settings (policy_settings table); decidePolicy() takes the merged result. */
export const DEFAULT_RULES = {
  horizonCycles: 3,
  offers: {
    /** One retention offer per subscriber per this many days. */
    cooldownDays: 365,
    /** Cancel attempts started and abandoned within the window that forfeit offers. */
    abandonLimit: 2,
    abandonWindowDays: 90,
  },
  pause: { shortCycles: 1, longCycles: 2, longTenureDays: 90 },
  discount: { shortPct: 0.2, longPct: 0.3, longTenureDays: 90, cycles: 3 },
  refund: {
    /** A charge this recent is refunded in full… */
    fullWindowDays: 14,
    /** …older ones at this ratio of what is still refundable. */
    partialRatio: 0.5,
    /** PayPal's own limit for refunding a capture. */
    maxAgeDays: 180,
    /** No second refund within this many days (counts PayPal refunds AND ours). */
    cooldownDays: 365,
    /** Below this the refund isn't worth a transaction. */
    minAmount: 1,
  },
  winback: {
    /** "Too expensive": check in later with a discount. */
    price: { dueInDays: 180, pct: 0.3, cycles: 3 },
    /** "Missing something": tell them what shipped, no discount needed. */
    feature: { dueInDays: 30 },
    /** Everyone else: a yearly hello with a first-cycle deal. */
    annual: { dueInDays: 365, pct: 0.5, cycles: 1 },
  },
} as const;

/** The rules as used at runtime (defaults with a merchant's overrides applied). */
export type Rules = {
  horizonCycles: number;
  offers: { cooldownDays: number; abandonLimit: number; abandonWindowDays: number };
  pause: { shortCycles: number; longCycles: number; longTenureDays: number };
  discount: { shortPct: number; longPct: number; longTenureDays: number; cycles: number };
  refund: {
    fullWindowDays: number;
    partialRatio: number;
    maxAgeDays: number;
    cooldownDays: number;
    minAmount: number;
  };
  winback: {
    price: { dueInDays: number; pct: number; cycles: number };
    feature: { dueInDays: number };
    annual: { dueInDays: number; pct: number; cycles: number };
  };
};

/** Back-compat alias: the defaults. */
export const RULES: Rules = DEFAULT_RULES;
export const HORIZON_CYCLES = DEFAULT_RULES.horizonCycles;

/**
 * Every overridable number, as a flat path, with the label and bounds the
 * merchant settings form uses. mergeRules() accepts only these paths.
 */
export const RULE_FIELDS: {
  path: string;
  label: string;
  min: number;
  max: number;
  step?: number;
  group: string;
}[] = [
  {
    path: "horizonCycles",
    label: "Revenue horizon (billing cycles)",
    min: 1,
    max: 24,
    group: "Revenue model",
  },
  {
    path: "offers.cooldownDays",
    label: "Days between retention offers per subscriber",
    min: 0,
    max: 3650,
    group: "Guardrails",
  },
  {
    path: "offers.abandonLimit",
    label: "Abandoned cancel attempts that forfeit offers",
    min: 1,
    max: 20,
    group: "Guardrails",
  },
  {
    path: "offers.abandonWindowDays",
    label: "…within this many days",
    min: 1,
    max: 3650,
    group: "Guardrails",
  },
  { path: "pause.shortCycles", label: "Short pause (cycles)", min: 1, max: 12, group: "Pause" },
  { path: "pause.longCycles", label: "Long pause (cycles)", min: 1, max: 12, group: "Pause" },
  {
    path: "pause.longTenureDays",
    label: "Tenure needed for the long pause (days)",
    min: 0,
    max: 3650,
    group: "Pause",
  },
  {
    path: "discount.shortPct",
    label: "Discount for newer subscribers (0–1)",
    min: 0,
    max: 0.9,
    step: 0.05,
    group: "Discount",
  },
  {
    path: "discount.longPct",
    label: "Discount for long-tenure subscribers (0–1)",
    min: 0,
    max: 0.9,
    step: 0.05,
    group: "Discount",
  },
  {
    path: "discount.longTenureDays",
    label: "Tenure for the larger discount (days)",
    min: 0,
    max: 3650,
    group: "Discount",
  },
  {
    path: "discount.cycles",
    label: "Discount length (cycles)",
    min: 1,
    max: 24,
    group: "Discount",
  },
  {
    path: "refund.fullWindowDays",
    label: "Full refund if the charge is younger than (days)",
    min: 0,
    max: 180,
    group: "Refund",
  },
  {
    path: "refund.partialRatio",
    label: "Partial refund ratio (0–1)",
    min: 0,
    max: 1,
    step: 0.05,
    group: "Refund",
  },
  {
    path: "refund.maxAgeDays",
    label: "Oldest refundable charge (days, PayPal allows 180)",
    min: 1,
    max: 180,
    group: "Refund",
  },
  {
    path: "refund.cooldownDays",
    label: "Days between refunds",
    min: 0,
    max: 3650,
    group: "Refund",
  },
  {
    path: "refund.minAmount",
    label: "Smallest refund worth issuing",
    min: 0,
    max: 1000,
    step: 0.5,
    group: "Refund",
  },
  {
    path: "winback.price.dueInDays",
    label: "Price check-in after (days)",
    min: 1,
    max: 3650,
    group: "Win-back",
  },
  {
    path: "winback.price.pct",
    label: "Price check-in offer (0–1)",
    min: 0,
    max: 0.9,
    step: 0.05,
    group: "Win-back",
  },
  {
    path: "winback.price.cycles",
    label: "Price check-in offer length (cycles)",
    min: 1,
    max: 24,
    group: "Win-back",
  },
  {
    path: "winback.feature.dueInDays",
    label: "What's-new note after (days)",
    min: 1,
    max: 3650,
    group: "Win-back",
  },
  {
    path: "winback.annual.dueInDays",
    label: "Check-in after (days)",
    min: 1,
    max: 3650,
    group: "Win-back",
  },
  {
    path: "winback.annual.pct",
    label: "Check-in offer (0–1)",
    min: 0,
    max: 0.9,
    step: 0.05,
    group: "Win-back",
  },
  {
    path: "winback.annual.cycles",
    label: "Check-in offer length (cycles)",
    min: 1,
    max: 24,
    group: "Win-back",
  },
];

/** Read a flat path ("refund.maxAgeDays") from a rules object. */
export function ruleValue(rules: Rules, path: string): number {
  return path
    .split(".")
    .reduce<unknown>((o, k) => (o as Record<string, unknown>)[k], rules) as number;
}

/**
 * Defaults with a merchant's overrides applied. Pure. Unknown paths and values
 * outside the field's bounds are ignored, so a bad row can't break the engine.
 */
export function mergeRules(overrides: Record<string, unknown> | null | undefined): Rules {
  const rules = JSON.parse(JSON.stringify(DEFAULT_RULES)) as Rules;
  if (!overrides) return rules;
  for (const f of RULE_FIELDS) {
    const raw = overrides[f.path];
    const v =
      typeof raw === "number"
        ? raw
        : typeof raw === "string" && raw.trim() !== ""
          ? Number(raw)
          : NaN;
    if (!Number.isFinite(v) || v < f.min || v > f.max) continue;
    const keys = f.path.split(".");
    let o = rules as unknown as Record<string, unknown>;
    for (const k of keys.slice(0, -1)) o = o[k] as Record<string, unknown>;
    o[keys[keys.length - 1]] = v;
  }
  return rules;
}

export type CancelReason =
  "too_expensive" | "not_using" | "missing_content" | "bad_experience" | "switching" | "other";

/** Generic labels. Merchant-specific examples live in MERCHANT.reasonHints. */
export const CANCEL_REASONS: Record<CancelReason, string> = {
  too_expensive: "Too expensive",
  not_using: "Not using it enough",
  missing_content: "Not what I expected or missing something",
  bad_experience: "Something went wrong",
  switching: "Switching to something else",
  other: "Other",
};

export type RemedyKind =
  "pause" | "discount" | "downgrade" | "refund" | "refund_cancel" | "resume" | "cancel";

/** Stable identifiers, e.g. "pause_1", "discount_20", "downgrade_basic", "refund_full_cancel". */
export type RemedyId = string;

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
    /** New per-cycle price after a discount or downgrade. */
    newPrice?: number;
    /** Plan the subscription moves to (downgrade). */
    targetPlan?: PlanKey;
    /** Cycles the discounted price applies for (then the agent's job is done; restoring is a merchant policy). */
    discountCycles?: number;
    /** Refund amount in the subscription's currency. */
    refundAmount?: number;
    /** Capture to refund. */
    captureId?: string;
  };
  revenueKept: number;
  offerCost: number;
  /** Reasons this remedy is a natural fit for. Guidance for the agent, not a restriction. */
  fits: CancelReason[];
}

export interface PolicyInput {
  planKey: PlanKey;
  /** Live per-cycle price from PayPal (may already be discounted). */
  currentPrice: number;
  /** ISO 4217 code of the subscription's charges. */
  currency: string;
  /** PayPal subscription status. */
  status: string;
  /** Days since the subscription started. */
  tenureDays: number;
  /** Sum of completed captures. */
  totalPaid: number;
  /** Most recent completed capture, if any. */
  lastCharge: {
    amount: number;
    ageDays: number;
    captureId: string;
    /** Already refunded from THIS capture (PayPal status + our ledger). */
    refunded: number;
  } | null;
  /** Refunds (PayPal's or ours) on the subscription within RULES.refund.cooldownDays. */
  refundsLast365: number;
  /** Retention offers presented (offer_ledger) within RULES.offers.cooldownDays. */
  offersLast365: number;
  /** Cancel sessions started and abandoned within RULES.offers.abandonWindowDays. */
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
  /** Whether ANY retention offer may be made. False => only exits (cancel). */
  offerEligible: boolean;
  /** Human-readable blockers behind offerEligible=false. */
  eligibilityBlockers: string[];
  input: PolicyInput;
  horizonCycles: number;
  /** The rules this decision was made with (defaults + merchant overrides). */
  rules?: Rules;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Money for prompts/labels: "$23.20", "€23.20", "23.20 CHF". */
export function money(amount: number, currency: string): string {
  const symbols: Record<string, string> = { USD: "$", EUR: "€", GBP: "£", AUD: "A$", CAD: "C$" };
  const sym = symbols[currency];
  return sym ? `${sym}${amount.toFixed(2)}` : `${amount.toFixed(2)} ${currency}`;
}

/** Plans cheaper than the given one, most expensive first (the natural downgrade target first). */
export function cheaperPlans(planKey: PlanKey): Plan[] {
  const current = PLANS[planKey];
  return Object.values(PLANS)
    .filter((p) => p.price < current.price)
    .sort((a, b) => b.price - a.price);
}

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
export function decidePolicy(input: PolicyInput, rules: Rules = DEFAULT_RULES): PolicyDecision {
  const H = rules.horizonCycles;
  const price = input.currentPrice;
  const cur = input.currency;
  const plan = PLANS[input.planKey];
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
    eligibilityBlockers.push(
      `already received a retention offer in the last ${rules.offers.cooldownDays} days`,
    );
  }
  if (input.abandonedLast90 >= rules.offers.abandonLimit) {
    eligibilityBlockers.push(
      `started and abandoned cancellation ${input.abandonedLast90} times in ${rules.offers.abandonWindowDays} days`,
    );
  }
  const offerEligible = eligibilityBlockers.length === 0;

  const consider = (r: Remedy, rule: string | null) => {
    if (!offerEligible) blocked.push({ id: r.id, rule: eligibilityBlockers.join("; ") });
    else if (rule) blocked.push({ id: r.id, rule });
    else allowed.push(r);
  };

  // --- Pause: short for everyone eligible, long after enough tenure ---
  const pauseBlock = recovery ? "billing is already stopped after the failed payment" : null;
  const { shortCycles, longCycles, longTenureDays } = rules.pause;
  consider(
    remedy(
      `pause_${shortCycles}`,
      "pause",
      `Pause for ${shortCycles} ${shortCycles === 1 ? "cycle" : "cycles"}`,
      `Billing stops for ${shortCycles} billing ${shortCycles === 1 ? "cycle" : "cycles"} and resumes automatically; nothing is lost.`,
      { pauseCycles: shortCycles },
      price * (H - shortCycles),
      price * shortCycles,
      ["not_using", "other"],
    ),
    pauseBlock,
  );
  consider(
    remedy(
      `pause_${longCycles}`,
      "pause",
      `Pause for ${longCycles} cycles`,
      `Billing stops for ${longCycles} billing cycles and resumes automatically.`,
      { pauseCycles: longCycles },
      price * Math.max(0, H - longCycles),
      price * Math.min(H, longCycles),
      ["not_using"],
    ),
    pauseBlock ??
      (input.tenureDays >= longTenureDays
        ? null
        : `${longCycles}-cycle pause requires ${longTenureDays} days of tenure`),
  );

  // --- Discount on the current plan: a % off list price for a few cycles ---
  const basePrice = plan.price;
  const alreadyDiscounted = price < basePrice - 0.001;
  const pct =
    input.tenureDays >= rules.discount.longTenureDays
      ? rules.discount.longPct
      : rules.discount.shortPct;
  const discounted = round2(basePrice * (1 - pct));
  consider(
    remedy(
      `discount_${Math.round(pct * 100)}`,
      "discount",
      `${Math.round(pct * 100)}% off for ${rules.discount.cycles} cycles`,
      `Stay on ${plan.name} at ${money(discounted, cur)} per cycle for the next ${rules.discount.cycles} billing cycles.`,
      { newPrice: discounted, discountCycles: rules.discount.cycles },
      discounted * H,
      (basePrice - discounted) * H,
      ["too_expensive"],
    ),
    alreadyDiscounted ? "price is already discounted" : null,
  );

  // --- Downgrade: the next cheaper plan, priced on the same subscription ---
  const target = cheaperPlans(input.planKey)[0];
  if (target) {
    consider(
      remedy(
        `downgrade_${target.key}`,
        "downgrade",
        `Switch to ${target.name}`,
        `Move to the ${target.name} plan at ${money(target.price, cur)} per cycle: ${target.blurb}`,
        { newPrice: target.price, targetPlan: target.key },
        target.price * H,
        (price - target.price) * H,
        ["too_expensive", "not_using"],
      ),
      target.price < price ? null : "current price is already at or below that plan",
    );
  } else {
    blocked.push({ id: "downgrade", rule: `already on the cheapest plan (${plan.name})` });
  }

  // --- Refund of the last charge: full if recent, partial otherwise; capped by what's left ---
  const lc = input.lastCharge;
  const refundable = lc ? round2(Math.max(0, lc.amount - lc.refunded)) : 0;
  let refundRule: string | null = null;
  if (recovery) refundRule = "the latest payment failed; there is nothing new to refund";
  else if (!lc) refundRule = "no completed charge to refund";
  else if (lc.ageDays > rules.refund.maxAgeDays)
    refundRule = `last charge is older than PayPal's ${rules.refund.maxAgeDays}-day refund window`;
  else if (input.refundsLast365 > 0)
    refundRule = `already refunded in the last ${rules.refund.cooldownDays} days`;
  else if (refundable < rules.refund.minAmount)
    refundRule = `only ${money(refundable, cur)} of that charge is still refundable`;
  if (lc) {
    const full = lc.ageDays <= rules.refund.fullWindowDays;
    const amount = full ? refundable : round2(refundable * rules.refund.partialRatio);
    const partial = lc.refunded > 0 ? " (what's left of it)" : "";
    const base = full ? "refund_full" : "refund_half";
    consider(
      remedy(
        base,
        "refund",
        full ? `Refund the last charge${partial}` : `Refund half of the last charge${partial}`,
        `Refund ${money(amount, cur)} of the ${lc.ageDays}-day-old charge to the original payment method and keep the subscription.`,
        { refundAmount: amount, captureId: lc.captureId },
        price * H,
        amount,
        ["bad_experience", "missing_content"],
      ),
      refundRule,
    );
    // The fair exit: same refund, then cancel. Keeps nothing, costs the refund.
    consider(
      remedy(
        `${base}_cancel`,
        "refund_cancel",
        full ? "Refund the last charge and cancel" : "Refund half of the last charge and cancel",
        `Refund ${money(amount, cur)} to the original payment method, then cancel so nothing else is charged.`,
        { refundAmount: amount, captureId: lc.captureId },
        0,
        amount,
        // Only a bad experience earns money back on the way out; a switcher gets a clean cancel.
        ["bad_experience"],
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
      "Cancel immediately. Nothing else is delivered and nothing else is charged.",
      {},
      0,
      0,
      ["switching", "other"],
    ),
  );

  return { allowed, blocked, offerEligible, eligibilityBlockers, input, horizonCycles: H, rules };
}

/** Find a remedy in a decision, or null when the model picked something not allowed. */
export function allowedRemedy(decision: PolicyDecision, id: string): Remedy | null {
  return decision.allowed.find((r) => r.id === id) ?? null;
}

/** Net revenue saved for an executed remedy (same formula everywhere). */
export function netSaved(r: Remedy): number {
  return round2(r.revenueKept - r.offerCost);
}

/** Remedies that end the subscription (the session is over after them). */
export function isExit(r: Remedy): boolean {
  return r.kind === "cancel" || r.kind === "refund_cancel";
}

// --- Win-back reminders ---------------------------------------------------------
//
// When a subscriber leaves, the reason decides whether and when to check back,
// and with what. Deterministic like everything else; the subscriber opts in.

export type WinbackKind = "price_check_in" | "feature_update" | "annual_check_in";

export interface WinbackPlan {
  kind: WinbackKind;
  dueInDays: number;
  /** Shown to the subscriber when asked to opt in. */
  prompt: string;
  /** Fixed rejoin offer applied to the new subscription, or null for a plain check-in. */
  offer: { pct: number; cycles: number } | null;
}

export function decideWinback(
  reason: CancelReason | null,
  rules: Rules = DEFAULT_RULES,
): WinbackPlan | null {
  switch (reason) {
    case "too_expensive":
      return {
        kind: "price_check_in",
        dueInDays: rules.winback.price.dueInDays,
        prompt: `Want a note in ${Math.round(rules.winback.price.dueInDays / 30)} months with ${Math.round(rules.winback.price.pct * 100)}% off your first ${rules.winback.price.cycles} cycles if you'd like to come back?`,
        offer: { pct: rules.winback.price.pct, cycles: rules.winback.price.cycles },
      };
    case "missing_content":
      return {
        kind: "feature_update",
        dueInDays: rules.winback.feature.dueInDays,
        prompt: `Want one email in about a month with what's new, in case it's what you were missing?`,
        offer: null,
      };
    case "bad_experience":
      // They had a bad time; a follow-up sales nudge is the wrong move.
      return null;
    case "not_using":
    case "switching":
    case "other":
    case null:
      return {
        kind: "annual_check_in",
        dueInDays: rules.winback.annual.dueInDays,
        prompt: `Want a single check-in email in a year with ${Math.round(rules.winback.annual.pct * 100)}% off your first cycle back?`,
        offer: { pct: rules.winback.annual.pct, cycles: rules.winback.annual.cycles },
      };
  }
}
