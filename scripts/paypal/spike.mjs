#!/usr/bin/env node
// PayPal sandbox verification spike — "verify first, before any UI".
//
// Answers, with real API calls, which subscription changes execute without buyer
// re-approval: suspend, activate, price PATCH, plan revise, capture refund, cancel.
// Nothing here is mocked; every step prints the HTTP status and the subscription
// state PayPal reports afterwards.
//
//   node scripts/paypal/spike.mjs setup      # product + 2 plans + 1 subscription (prints approve link)
//   node scripts/paypal/spike.mjs status     # current subscription state
//   node scripts/paypal/spike.mjs test       # run the remedy matrix on the ACTIVE subscription
//
// Auth: PAYPAL_BASIC_AUTH = base64(client_id:secret) (a proxy placeholder in the
// sandbox). State (ids) is kept in SPIKE_STATE (default: scratch file), never in git.
import fs from "node:fs";
import crypto from "node:crypto";

const BASE = "https://api-m.sandbox.paypal.com";
const STATE_PATH = process.env.SPIKE_STATE ?? "/tmp/paypal-spike-state.json";
const state = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, "utf8")) : {};
const save = () => fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));

let token;
async function auth() {
  const r = await fetch(`${BASE}/v1/oauth2/token`, {
    method: "POST",
    headers: { Authorization: `Basic ${process.env.PAYPAL_BASIC_AUTH}` },
    body: "grant_type=client_credentials",
  });
  if (!r.ok) throw new Error(`token ${r.status}: ${await r.text()}`);
  token = (await r.json()).access_token;
}

async function api(method, path, body) {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "PayPal-Request-Id": crypto.randomUUID(),
      Prefer: "return=representation",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: r.status, ok: r.ok, json };
}

const log = (label, res, pick) =>
  console.log(
    `${label}: HTTP ${res.status}`,
    pick && res.json ? JSON.stringify(pick(res.json)) : res.ok ? "" : JSON.stringify(res.json),
  );

// `fields=plan` is required for the subscription-level plan override to appear.
const sub = (id) => api("GET", `/v1/billing/subscriptions/${id}?fields=plan`);
const summary = (s) => ({
  status: s.status,
  plan_id: s.plan_id,
  overridden: s.plan_overridden,
  price: s.plan?.billing_cycles?.[0]?.pricing_scheme?.fixed_price,
  next_billing: s.billing_info?.next_billing_time,
  last_payment: s.billing_info?.last_payment,
});

const plan = (product_id, name, value) => ({
  product_id,
  name,
  status: "ACTIVE",
  billing_cycles: [
    {
      frequency: { interval_unit: "MONTH", interval_count: 1 },
      tenure_type: "REGULAR",
      sequence: 1,
      total_cycles: 0, // until cancelled
      pricing_scheme: { fixed_price: { value, currency_code: "USD" } },
    },
  ],
  payment_preferences: { auto_bill_outstanding: true, payment_failure_threshold: 1 },
});

async function setup() {
  if (!state.product_id) {
    const p = await api("POST", "/v1/catalogs/products", {
      name: "BeforeYouGo Spike Service",
      type: "SERVICE",
      category: "SOFTWARE",
    });
    log("create product", p, (j) => ({ id: j.id }));
    if (!p.ok) return;
    state.product_id = p.json.id;
    save();
  }
  for (const [key, name, value] of [
    ["basic_plan_id", "Basic (spike)", "5.00"],
    ["premium_plan_id", "Premium (spike)", "15.00"],
  ]) {
    if (state[key]) continue;
    const r = await api("POST", "/v1/billing/plans", plan(state.product_id, name, value));
    log(`create plan ${name}`, r, (j) => ({ id: j.id, status: j.status }));
    if (!r.ok) return;
    state[key] = r.json.id;
    save();
  }
  if (!state.subscription_id) {
    const r = await api("POST", "/v1/billing/subscriptions", {
      plan_id: state.premium_plan_id,
      custom_id: "spike-subscriber-1",
      application_context: {
        brand_name: "BeforeYouGo",
        user_action: "SUBSCRIBE_NOW",
        return_url: "https://example.com/paypal/return",
        cancel_url: "https://example.com/paypal/cancel",
      },
    });
    log("create subscription", r, (j) => ({ id: j.id, status: j.status }));
    if (!r.ok) return;
    state.subscription_id = r.json.id;
    state.approve_url = r.json.links.find((l) => l.rel === "approve")?.href;
    save();
  }
  console.log("\nSTATE", JSON.stringify(state, null, 2));
  console.log("\nAPPROVE as the sandbox BUYER (personal account):", state.approve_url);
}

async function status() {
  const r = await sub(state.subscription_id);
  log("subscription", r, summary);
  const t = await api(
    "GET",
    `/v1/billing/subscriptions/${state.subscription_id}/transactions?start_time=2026-01-01T00:00:00Z&end_time=2027-01-01T00:00:00Z`,
  );
  log("transactions", t, (j) =>
    (j.transactions ?? []).map((x) => ({
      id: x.id,
      status: x.status,
      amount: x.amount_with_breakdown?.gross_amount,
      time: x.time,
    })),
  );
}

async function test() {
  const id = state.subscription_id;
  const results = {};
  const check = async (label) => {
    const r = await sub(id);
    log(`  -> state after ${label}`, r, summary);
    return r.json;
  };

  let s = (await sub(id)).json;
  if (s.status !== "ACTIVE") {
    console.log(`subscription is ${s.status}; approve it first (${state.approve_url})`);
    return;
  }

  // 1. suspend (pause)
  let r = await api("POST", `/v1/billing/subscriptions/${id}/suspend`, { reason: "spike: pause" });
  log("1 suspend", r);
  s = await check("suspend");
  results.suspend = r.ok && s.status === "SUSPENDED" ? "no approval needed" : `FAILED ${r.status}`;

  // 2. activate (resume)
  r = await api("POST", `/v1/billing/subscriptions/${id}/activate`, { reason: "spike: resume" });
  log("2 activate", r);
  s = await check("activate");
  results.activate = r.ok && s.status === "ACTIVE" ? "no approval needed" : `FAILED ${r.status}`;

  // 3. PATCH subscription-level price (discount on the same plan)
  r = await api("PATCH", `/v1/billing/subscriptions/${id}`, [
    {
      op: "replace",
      path: "/plan/billing_cycles/@sequence==1/pricing_scheme/fixed_price",
      value: { value: "10.00", currency_code: "USD" },
    },
  ]);
  log("3 PATCH price 15->10", r);
  s = await check("PATCH price");
  results.patch_price =
    r.ok && Number(s.plan?.billing_cycles?.[0]?.pricing_scheme?.fixed_price?.value) === 10
      ? `no approval needed (status ${s.status})`
      : `FAILED/UNCHANGED ${r.status} ${JSON.stringify(r.json?.details ?? r.json)}`;

  // 4. revise to the basic plan (downgrade)
  r = await api("POST", `/v1/billing/subscriptions/${id}/revise`, { plan_id: state.basic_plan_id });
  log("4 revise -> basic", r, (j) => ({
    plan_id: j.plan_id,
    links: (j.links ?? []).map((l) => l.rel),
  }));
  s = await check("revise");
  const approve = (r.json?.links ?? []).find((l) => l.rel === "approve")?.href;
  results.revise_plan = !r.ok
    ? `FAILED ${r.status} ${JSON.stringify(r.json?.details ?? r.json)}`
    : s.plan_id === state.basic_plan_id
      ? "switched WITHOUT approval"
      : `needs buyer approval (plan unchanged; approve link ${approve ? "present" : "absent"})`;
  if (approve) {
    state.revise_approve_url = approve;
    save();
  }

  // 5. refund the last capture (partial)
  const t = await api(
    "GET",
    `/v1/billing/subscriptions/${id}/transactions?start_time=2026-01-01T00:00:00Z&end_time=2027-01-01T00:00:00Z`,
  );
  const completed = (t.json?.transactions ?? []).filter((x) => x.status === "COMPLETED");
  const last = completed.sort((a, b) => b.time.localeCompare(a.time))[0];
  if (!last) results.refund = "no COMPLETED capture to refund";
  else {
    r = await api("POST", `/v2/payments/captures/${last.id}/refund`, {
      amount: { value: "1.00", currency_code: "USD" },
      note_to_payer: "spike: partial refund",
    });
    log(`5 refund $1 of capture ${last.id}`, r, (j) => ({ id: j.id, status: j.status }));
    results.refund = r.ok
      ? `no approval needed (refund ${r.json.status})`
      : `FAILED ${r.status} ${JSON.stringify(r.json?.details ?? r.json)}`;
    await check("refund");
  }

  // 6. cancel (terminal) — only when CANCEL=1
  if (process.env.CANCEL === "1") {
    r = await api("POST", `/v1/billing/subscriptions/${id}/cancel`, { reason: "spike: cancel" });
    log("6 cancel", r);
    s = await check("cancel");
    results.cancel = r.ok && s.status === "CANCELLED" ? "no approval needed" : `FAILED ${r.status}`;
  } else results.cancel = "skipped (set CANCEL=1)";

  console.log("\nRESULTS", JSON.stringify(results, null, 2));
  state.results = results;
  save();
}

await auth();
const cmd = process.argv[2];
if (cmd === "setup") await setup();
else if (cmd === "status") await status();
else if (cmd === "test") await test();
else console.log("usage: spike.mjs setup|status|test");
