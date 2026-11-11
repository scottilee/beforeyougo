// PayPal REST client (server-only). Sandbox by default; PAYPAL_ENV=live switches
// hosts. Every function here is a real API call — nothing is mocked anywhere in
// the app. Verified against the sandbox on 2026-11-10 (scripts/paypal/spike.mjs):
//   suspend / activate / cancel / capture refund / subscription-level price PATCH
//   all execute WITHOUT buyer re-approval; revise to another plan_id returns an
//   `approve` link and leaves the plan unchanged until the buyer consents.
//
// Auth: PAYPAL_BASIC_AUTH = base64("client_id:secret") — in the dev sandbox this
// is a proxy placeholder swapped on egress; in prod set PAYPAL_CLIENT_ID +
// PAYPAL_CLIENT_SECRET instead and we build the header here.

import { logger } from "~/lib/logger.server";

const HOSTS = {
  sandbox: "https://api-m.sandbox.paypal.com",
  live: "https://api-m.paypal.com",
} as const;

/** PayPal's own web UI for a subscription — the merchant's view (proof outside our app). */
export function paypalMerchantSubscriptionUrl(subscriptionId: string): string {
  const host = paypalEnv() === "live" ? "https://www.paypal.com" : "https://www.sandbox.paypal.com";
  return `${host}/billing/subscriptions/${encodeURIComponent(subscriptionId)}`;
}

/** Where a subscriber manages their automatic payments in their own PayPal account. */
export function paypalBuyerAutopayUrl(): string {
  const host = paypalEnv() === "live" ? "https://www.paypal.com" : "https://www.sandbox.paypal.com";
  return `${host}/myaccount/autopay/`;
}

export function paypalEnv(): keyof typeof HOSTS {
  return process.env.PAYPAL_ENV === "live" ? "live" : "sandbox";
}
const base = () => HOSTS[paypalEnv()];

export function paypalConfigured(): boolean {
  return Boolean(
    process.env.PAYPAL_BASIC_AUTH ||
    (process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET),
  );
}

function basicAuth(): string {
  if (process.env.PAYPAL_BASIC_AUTH) return process.env.PAYPAL_BASIC_AUTH;
  const id = process.env.PAYPAL_CLIENT_ID;
  const secret = process.env.PAYPAL_CLIENT_SECRET;
  if (!id || !secret)
    throw new Error("PayPal is not configured (PAYPAL_BASIC_AUTH or client id + secret)");
  return Buffer.from(`${id}:${secret}`).toString("base64");
}

// Token cache: PayPal tokens live ~9 h; refresh a minute early.
let cached: { token: string; expiresAt: number } | null = null;
export async function accessToken(): Promise<string> {
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  const r = await fetch(`${base()}/v1/oauth2/token`, {
    method: "POST",
    headers: { Authorization: `Basic ${basicAuth()}` },
    body: "grant_type=client_credentials",
  });
  if (!r.ok) throw new PayPalError("oauth", r.status, await r.text());
  const j = (await r.json()) as { access_token: string; expires_in: number };
  cached = { token: j.access_token, expiresAt: Date.now() + (j.expires_in - 60) * 1000 };
  return cached.token;
}

export class PayPalError extends Error {
  constructor(
    public op: string,
    public status: number,
    public body: string,
  ) {
    super(`PayPal ${op} failed: HTTP ${status} ${body.slice(0, 300)}`);
  }
}

async function call<T>(method: string, path: string, body?: unknown, op = path): Promise<T> {
  const r = await fetch(`${base()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${await accessToken()}`,
      "Content-Type": "application/json",
      "PayPal-Request-Id": crypto.randomUUID(),
      Prefer: "return=representation",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) {
    logger.warn("paypal call failed", { op, status: r.status });
    throw new PayPalError(op, r.status, text);
  }
  return (text ? JSON.parse(text) : null) as T;
}

// --- Types (the subset we read) --------------------------------------------

export interface PayPalSubscription {
  id: string;
  status: "APPROVAL_PENDING" | "APPROVED" | "ACTIVE" | "SUSPENDED" | "CANCELLED" | "EXPIRED";
  plan_id: string;
  start_time: string;
  custom_id?: string;
  plan_overridden?: boolean;
  plan?: {
    billing_cycles?: {
      sequence: number;
      pricing_scheme?: { fixed_price?: { value: string; currency_code: string } };
    }[];
  };
  billing_info?: {
    next_billing_time?: string;
    failed_payments_count?: number;
    last_payment?: { amount: { value: string; currency_code: string }; time: string };
    outstanding_balance?: { value: string };
    /** Per tenure: how many billing cycles PayPal has run so far. */
    cycle_executions?: { tenure_type: "REGULAR" | "TRIAL"; cycles_completed: number }[];
  };
  subscriber?: { email_address?: string; name?: { given_name?: string; surname?: string } };
  links?: { rel: string; href: string }[];
}

export interface PayPalTransaction {
  id: string;
  status: "COMPLETED" | "REFUNDED" | "PARTIALLY_REFUNDED" | "PENDING" | "DECLINED" | string;
  time: string;
  amount_with_breakdown?: { gross_amount?: { value: string; currency_code?: string } };
}

// --- Reads -----------------------------------------------------------------

/** Full subscription incl. the subscription-level plan override (needs fields=plan). */
export function getSubscription(id: string): Promise<PayPalSubscription> {
  return call("GET", `/v1/billing/subscriptions/${id}?fields=plan`, undefined, "get_subscription");
}

/** Monthly price currently in force: the override if present, else the plan's. */
export async function currentPrice(sub: PayPalSubscription, planPrice: number): Promise<number> {
  const v = sub.plan?.billing_cycles?.find((c) => c.sequence === 1)?.pricing_scheme?.fixed_price
    ?.value;
  return v ? Number(v) : planPrice;
}

/**
 * Billing cycles PayPal has run on the regular tenure (the first charge at
 * approval counts as one). The app's discount timer is measured in these.
 */
export function cyclesCompleted(sub: PayPalSubscription): number {
  return (
    sub.billing_info?.cycle_executions?.find((c) => c.tenure_type === "REGULAR")
      ?.cycles_completed ?? 0
  );
}

export async function listTransactions(id: string, sinceIso: string): Promise<PayPalTransaction[]> {
  const end = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  const r = await call<{ transactions?: PayPalTransaction[] }>(
    "GET",
    `/v1/billing/subscriptions/${id}/transactions?start_time=${encodeURIComponent(sinceIso)}&end_time=${encodeURIComponent(end)}`,
    undefined,
    "list_transactions",
  ).catch((e: unknown) => {
    // PayPal returns 404 for a subscription with no transactions yet.
    if (e instanceof PayPalError && e.status === 404) return { transactions: [] };
    throw e;
  });
  return r.transactions ?? [];
}

// --- Writes (each verified sandbox-side: no buyer approval) -------------------

export async function suspendSubscription(id: string, reason: string): Promise<void> {
  await call("POST", `/v1/billing/subscriptions/${id}/suspend`, { reason }, "suspend");
}

export async function activateSubscription(id: string, reason: string): Promise<void> {
  await call("POST", `/v1/billing/subscriptions/${id}/activate`, { reason }, "activate");
}

export async function cancelSubscription(id: string, reason: string): Promise<void> {
  await call("POST", `/v1/billing/subscriptions/${id}/cancel`, { reason }, "cancel");
}

/** Change the price of THIS subscription (plan_overridden=true). No approval needed. */
export async function patchPrice(id: string, newPrice: number, currency = "USD"): Promise<void> {
  await call(
    "PATCH",
    `/v1/billing/subscriptions/${id}`,
    [
      {
        op: "replace",
        path: "/plan/billing_cycles/@sequence==1/pricing_scheme/fixed_price",
        value: { value: newPrice.toFixed(2), currency_code: currency },
      },
    ],
    "patch_price",
  );
}

/** Switch plans. Returns the approve URL the BUYER must visit (plan unchanged until then). */
export async function revisePlan(
  id: string,
  planId: string,
): Promise<{ approveUrl: string | null }> {
  const r = await call<{ links?: { rel: string; href: string }[] }>(
    "POST",
    `/v1/billing/subscriptions/${id}/revise`,
    { plan_id: planId },
    "revise",
  );
  return { approveUrl: r.links?.find((l) => l.rel === "approve")?.href ?? null };
}

export async function refundCapture(
  captureId: string,
  amount: number,
  note: string,
  currency = "USD",
): Promise<{ id: string; status: string }> {
  return call(
    "POST",
    `/v2/payments/captures/${captureId}/refund`,
    { amount: { value: amount.toFixed(2), currency_code: currency }, note_to_payer: note },
    "refund",
  );
}

// --- Catalog (used by the seed) ----------------------------------------------

export async function createProduct(name: string, description: string): Promise<{ id: string }> {
  return call(
    "POST",
    "/v1/catalogs/products",
    { name, description, type: "SERVICE", category: "SOFTWARE" },
    "create_product",
  );
}

export async function createMonthlyPlan(
  productId: string,
  name: string,
  price: number,
): Promise<{ id: string }> {
  return call(
    "POST",
    "/v1/billing/plans",
    {
      product_id: productId,
      name,
      status: "ACTIVE",
      billing_cycles: [
        {
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          tenure_type: "REGULAR",
          sequence: 1,
          total_cycles: 0,
          pricing_scheme: { fixed_price: { value: price.toFixed(2), currency_code: "USD" } },
        },
      ],
      payment_preferences: { auto_bill_outstanding: true, payment_failure_threshold: 1 },
    },
    "create_plan",
  );
}

export async function createSubscription(opts: {
  planId: string;
  customId: string;
  returnUrl: string;
  cancelUrl: string;
  brandName: string;
}): Promise<{ id: string; status: string; approveUrl: string | null }> {
  const r = await call<PayPalSubscription>(
    "POST",
    "/v1/billing/subscriptions",
    {
      plan_id: opts.planId,
      custom_id: opts.customId,
      application_context: {
        brand_name: opts.brandName,
        user_action: "SUBSCRIBE_NOW",
        return_url: opts.returnUrl,
        cancel_url: opts.cancelUrl,
      },
    },
    "create_subscription",
  );
  return {
    id: r.id,
    status: r.status,
    approveUrl: r.links?.find((l) => l.rel === "approve")?.href ?? null,
  };
}

// --- Webhooks ------------------------------------------------------------------

export interface WebhookEvent {
  id: string;
  event_type: string;
  resource_type?: string;
  create_time?: string;
  resource?: Record<string, unknown> & {
    id?: string;
    billing_agreement_id?: string;
    custom_id?: string;
  };
}

/**
 * Verify a webhook delivery with PayPal (the documented method for REST webhooks).
 * Returns true only for verification_status SUCCESS. Requires PAYPAL_WEBHOOK_ID.
 */
/** Event types the merchant may fire from the dashboard (must be ones the webhook subscribes to). */
export const SIMULATABLE_EVENTS = [
  "BILLING.SUBSCRIPTION.PAYMENT.FAILED",
  "BILLING.SUBSCRIPTION.SUSPENDED",
  "BILLING.SUBSCRIPTION.CANCELLED",
  "PAYMENT.SALE.COMPLETED",
] as const;
export type SimulatableEvent = (typeof SIMULATABLE_EVENTS)[number];

/**
 * Ask PayPal's webhook simulator to send a signed sample event to our webhook.
 * PayPal fills in its own sample resource (a subscription that isn't ours), so
 * the receiver verifies it and files it as simulated without touching anyone.
 * Returns PayPal's event id so the dashboard can watch for its arrival.
 */
export async function simulateWebhookEvent(eventType: SimulatableEvent): Promise<{ id: string }> {
  const webhookId = process.env.PAYPAL_WEBHOOK_ID;
  if (!webhookId) throw new Error("PAYPAL_WEBHOOK_ID is not set");
  return call<{ id: string }>(
    "POST",
    "/v1/notifications/simulate-event",
    { webhook_id: webhookId, event_type: eventType },
    "simulate_event",
  );
}

export async function verifyWebhookSignature(headers: Headers, rawBody: string): Promise<boolean> {
  const webhookId = process.env.PAYPAL_WEBHOOK_ID;
  if (!webhookId) {
    logger.warn("PAYPAL_WEBHOOK_ID unset; webhook cannot be verified");
    return false;
  }
  const r = await call<{ verification_status: string }>(
    "POST",
    "/v1/notifications/verify-webhook-signature",
    {
      auth_algo: headers.get("paypal-auth-algo"),
      cert_url: headers.get("paypal-cert-url"),
      transmission_id: headers.get("paypal-transmission-id"),
      transmission_sig: headers.get("paypal-transmission-sig"),
      transmission_time: headers.get("paypal-transmission-time"),
      webhook_id: webhookId,
      webhook_event: JSON.parse(rawBody),
    },
    "verify_webhook",
  );
  return r.verification_status === "SUCCESS";
}
