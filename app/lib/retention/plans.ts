// The demo merchant's catalog. Two PayPal billing plans (created by
// scripts/seed-demo.mjs, ids come from env) with fixed prices the policy engine
// reasons about. Prices here MUST match the PayPal plans — the seed creates the
// plans from these values, and executeRemedy re-reads the live price from PayPal
// before changing it.

export type PlanKey = "basic" | "premium";

export interface Plan {
  key: PlanKey;
  name: string;
  /** Monthly price in USD, as PayPal stores it (string with 2 decimals). */
  price: number;
  blurb: string;
  features: string[];
}

export const PLANS: Record<PlanKey, Plan> = {
  basic: {
    key: "basic",
    name: "Basic",
    price: 5,
    blurb: "The on-demand library.",
    features: ["400+ on-demand classes", "New sessions every week", "Stream on any device"],
  },
  premium: {
    key: "premium",
    name: "Premium",
    price: 15,
    blurb: "Everything, live.",
    features: [
      "Everything in Basic",
      "Daily live classes with instructors",
      "Personal practice plan",
      "Download for offline",
    ],
  },
};

/** The fictional merchant the retention agent works for. */
export const MERCHANT = {
  name: "Summit Yoga",
  tagline: "Live and on-demand yoga, from your living room.",
};

/** PayPal plan id for a plan key, from env (written by the seed). */
export function paypalPlanId(key: PlanKey): string {
  const v = key === "basic" ? process.env.PAYPAL_PLAN_BASIC_ID : process.env.PAYPAL_PLAN_PREMIUM_ID;
  if (!v) throw new Error(`PAYPAL_PLAN_${key.toUpperCase()}_ID is not set — run npm run seed:demo`);
  return v;
}

/** Reverse lookup: which plan key a PayPal plan id belongs to, or null. */
export function planKeyForPaypalId(id: string): PlanKey | null {
  if (id === process.env.PAYPAL_PLAN_BASIC_ID) return "basic";
  if (id === process.env.PAYPAL_PLAN_PREMIUM_ID) return "premium";
  return null;
}
