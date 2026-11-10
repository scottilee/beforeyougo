// The demo merchant's catalog: Kettle & Crumb, a monthly coffee subscription.
// Two PayPal billing plans (created by scripts/seed-demo.mjs, ids come from env)
// with fixed prices the policy engine reasons about. Prices here MUST match the
// PayPal plans — the seed creates the plans from these values, and executeRemedy
// re-reads the live price from PayPal before changing it.

export type PlanKey = "basic" | "premium";

export interface Plan {
  key: PlanKey;
  /** Tier label shown above the name. */
  tier: string;
  name: string;
  /** Monthly price in USD. */
  price: number;
  blurb: string;
  features: string[];
}

export const PLANS: Record<PlanKey, Plan> = {
  basic: {
    key: "basic",
    tier: "Basic",
    name: "One Bag",
    price: 16,
    blurb: "250 g of the month's single origin.",
    features: [
      "One 250 g bag, roasted to order",
      "Whole bean or ground for your brewer",
      "Free shipping",
    ],
  },
  premium: {
    key: "premium",
    tier: "Premium",
    name: "Roaster's Pair",
    price: 29,
    blurb: "Two 250 g bags from two origins, a tasting card, and first pick of limited lots.",
    features: [
      "Two 250 g bags from two origins",
      "Tasting card with every shipment",
      "First pick of limited lots",
      "Free shipping",
    ],
  },
};

/** The fictional merchant the retention agent works for. */
export const MERCHANT = {
  name: "Kettle & Crumb",
  tagline: "Fresh coffee every month. Nothing sneaky after.",
  /** Product-specific examples for the generic cancel reasons (prompt + UI). */
  reasonHints: {
    not_using: "bags piling up",
    missing_content: "roast, variety or grind",
    bad_experience: "a bad bag, shipping or billing",
  } as Partial<Record<string, string>>,
  description:
    "Small-batch beans, roasted the week they ship, from a different farm each month. Billing goes through PayPal, and leaving is a button that works.",
  roast: {
    label: "This month's roast",
    name: "Huila, Colombia: washed, medium-light",
    notes: "Panela, red apple, cocoa nib · 250 g",
    brews: [
      ["Pour-over", "15 g : 250 g"],
      ["AeroPress", "17 g : 220 g"],
      ["French press", "30 g : 500 g"],
    ] as [string, string][],
  },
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
  // Demo-only daily-billing variant of Basic (the seed's failed-payment persona):
  // same price and features, but bills every day so a sandbox buyer funded with a
  // small balance produces a REAL payment failure within a day.
  if (id && id === process.env.PAYPAL_PLAN_BASIC_DAILY_ID) return "basic";
  if (id === process.env.PAYPAL_PLAN_PREMIUM_ID) return "premium";
  return null;
}
