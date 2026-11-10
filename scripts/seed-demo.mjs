// Demo seed for BeforeYouGo (dev-only, real PayPal sandbox calls, no mocks).
//
//   npm run seed:demo
//
// 1. PayPal catalog: one product + two monthly plans (Basic $5, Premium $15),
//    unless PAYPAL_PLAN_*_ID already exist in .env (then they are reused).
// 2. App users: a merchant (admin@example.com) and four subscriber personas,
//    created through Better Auth's real sign-up (same hasher as the app).
// 3. One PayPal subscription per persona (custom_id = user id) — printed as an
//    APPROVE LINK, because activation needs the sandbox BUYER to consent in a
//    browser. Nothing can fake that step.
// 4. Ledger history that exercises the guardrails: Maya already used her yearly
//    offer; Leo started and abandoned cancellation twice.
//
// Password for every seeded account: SEED_PASSWORD (default "Pass1234").
// Re-runnable: existing users/plans/subscriptions are reused.

import { scrypt as scryptCb, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { betterAuth } from "better-auth";
import { Pool } from "pg";
import { assertDevEnvironment } from "./dev-guard.mjs";
import { writeEnvVars } from "./db-local-lib.mjs";

const scrypt = promisify(scryptCb);
const SEED_PASSWORD = process.env.SEED_PASSWORD || "Pass1234";
const APP_URL = process.env.BETTER_AUTH_URL || "http://localhost:5173";
const PAYPAL = "https://api-m.sandbox.paypal.com";
const MERCHANT_NAME = "Kettle & Crumb";
const PLANS = {
  basic: { name: "Kettle & Crumb — One Bag", price: 16 },
  premium: { name: "Kettle & Crumb — Roaster's Pair", price: 29 },
};

// The fifth persona bills DAILY (same One Bag price) so a sandbox buyer funded with
// only ~$20 pays the first $16 and fails the next day: a real
// BILLING.SUBSCRIPTION.PAYMENT.FAILED for the recovery flow. Approve her link with
// THAT low-balance buyer, not the main one.
const DAILY_PERSONA = {
  email: "priya@example.com",
  name: "Priya Shah",
  plan: "basic_daily",
  note: "daily billing — approve with the LOW-BALANCE buyer; tomorrow's charge fails → recovery flow",
};

const PERSONAS = [
  {
    email: "ava@example.com",
    name: "Ava Chen",
    plan: "premium",
    note: "eligible — the happy path (too expensive → discount)",
  },
  {
    email: "noah@example.com",
    name: "Noah Patel",
    plan: "premium",
    note: "eligible (not using → pause)",
  },
  {
    email: "maya@example.com",
    name: "Maya Rossi",
    plan: "premium",
    note: "used her one offer this year → cancel only",
  },
  {
    email: "leo@example.com",
    name: "Leo Brooks",
    plan: "basic",
    note: "abandoned cancellation twice → cancel only",
  },
  {
    email: "jonah@example.com",
    name: "Jonah Reyes",
    plan: "premium",
    note: "eligible (bad experience → refund of the last charge)",
  },
  // Spares: untouched, eligible subscribers for live demo runs.
  {
    email: "sam@example.com",
    name: "Sam Okafor",
    plan: "premium",
    note: "spare — eligible, untouched",
  },
  {
    email: "nora@example.com",
    name: "Nora Lindqvist",
    plan: "basic",
    note: "spare — eligible, untouched",
  },
];

// --- Better Auth mirror (same as scripts/seed-admin.mjs) ---------------------
async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const key = await scrypt(password, salt, 64);
  return `${salt}:${key.toString("hex")}`;
}
async function verifyPassword({ hash, password }) {
  const [salt, keyHex] = hash.split(":");
  const key = Buffer.from(keyHex, "hex");
  const derived = await scrypt(password, salt, key.length || 64);
  return key.length === derived.length && timingSafeEqual(key, derived);
}
function makeAuth(pool) {
  return betterAuth({
    database: pool,
    secret: process.env.BETTER_AUTH_SECRET || "dev-insecure-secret-change-me-0000000000",
    baseURL: APP_URL,
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      password: { hash: hashPassword, verify: verifyPassword },
    },
    emailVerification: { sendOnSignUp: false },
    advanced: { database: { generateId: "uuid" } },
  });
}
async function upsertUser(pool, auth, { name, email, role }) {
  const existing = await pool.query('SELECT id FROM "user" WHERE email = $1', [email]);
  if (!existing.rows[0]) {
    const res = await auth.api.signUpEmail({
      body: { email, password: SEED_PASSWORD, name },
      asResponse: true,
    });
    if (!res.ok) throw new Error(`sign-up failed for ${email}: ${res.status} ${await res.text()}`);
  }
  const { rows } = await pool.query(
    'UPDATE "user" SET "emailVerified" = true, name = $2 WHERE email = $1 RETURNING id',
    [email, name],
  );
  const id = rows[0].id;
  await pool.query(
    `INSERT INTO profile (id, role) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role`,
    [id, role],
  );
  return id;
}

// --- PayPal ---------------------------------------------------------------------
let token;
async function pp(method, path, body) {
  if (!token) {
    const auth =
      process.env.PAYPAL_BASIC_AUTH ||
      Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`).toString(
        "base64",
      );
    const r = await fetch(`${PAYPAL}/v1/oauth2/token`, {
      method: "POST",
      headers: { Authorization: `Basic ${auth}` },
      body: "grant_type=client_credentials",
    });
    if (!r.ok) throw new Error(`paypal token: ${r.status} ${await r.text()}`);
    token = (await r.json()).access_token;
  }
  const r = await fetch(`${PAYPAL}${path}`, {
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
  if (!r.ok) throw new Error(`paypal ${method} ${path}: ${r.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function ensureCatalog() {
  let basic = process.env.PAYPAL_PLAN_BASIC_ID;
  let premium = process.env.PAYPAL_PLAN_PREMIUM_ID;
  if (basic && premium) {
    console.log(`seed-demo: reusing PayPal plans ${basic} / ${premium}`);
    return { basic, premium };
  }
  const product = await pp("POST", "/v1/catalogs/products", {
    name: MERCHANT_NAME,
    description: "Monthly single-origin coffee subscription",
    type: "SERVICE",
    category: "SOFTWARE",
  });
  const plan = (key) =>
    pp("POST", "/v1/billing/plans", {
      product_id: product.id,
      name: PLANS[key].name,
      status: "ACTIVE",
      billing_cycles: [
        {
          frequency: { interval_unit: "MONTH", interval_count: 1 },
          tenure_type: "REGULAR",
          sequence: 1,
          total_cycles: 0,
          pricing_scheme: {
            fixed_price: { value: PLANS[key].price.toFixed(2), currency_code: "USD" },
          },
        },
      ],
      payment_preferences: { auto_bill_outstanding: true, payment_failure_threshold: 1 },
    });
  basic = (await plan("basic")).id;
  premium = (await plan("premium")).id;
  writeEnvVars({
    PAYPAL_PRODUCT_ID: product.id,
    PAYPAL_PLAN_BASIC_ID: basic,
    PAYPAL_PLAN_PREMIUM_ID: premium,
  });
  console.log(
    `seed-demo: created PayPal product ${product.id}, plans basic=${basic} premium=${premium} (written to .env)`,
  );
  return { basic, premium };
}

/** The daily-billing Basic plan for the failed-payment persona (created once). */
async function ensureDailyPlan() {
  if (process.env.PAYPAL_PLAN_BASIC_DAILY_ID) return process.env.PAYPAL_PLAN_BASIC_DAILY_ID;
  const productId = process.env.PAYPAL_PRODUCT_ID;
  if (!productId) throw new Error("PAYPAL_PRODUCT_ID missing; run the seed once first");
  const plan = await pp("POST", "/v1/billing/plans", {
    product_id: productId,
    name: `${PLANS.basic.name} (daily, demo)`,
    status: "ACTIVE",
    billing_cycles: [
      {
        frequency: { interval_unit: "DAY", interval_count: 1 },
        tenure_type: "REGULAR",
        sequence: 1,
        total_cycles: 0,
        pricing_scheme: {
          fixed_price: { value: PLANS.basic.price.toFixed(2), currency_code: "USD" },
        },
      },
    ],
    payment_preferences: { auto_bill_outstanding: true, payment_failure_threshold: 1 },
  });
  writeEnvVars({ PAYPAL_PLAN_BASIC_DAILY_ID: plan.id });
  console.log(`seed-demo: created DAILY plan ${plan.id} (written to .env)`);
  return plan.id;
}

async function ensureSubscription(pool, userId, planKey, planId) {
  const existing = await pool.query(
    `SELECT paypal_subscription_id, status FROM subscription WHERE user_id = $1 AND status NOT IN ('CANCELLED','EXPIRED') ORDER BY created_at DESC LIMIT 1`,
    [userId],
  );
  if (existing.rows[0]) {
    const live = await pp(
      "GET",
      `/v1/billing/subscriptions/${existing.rows[0].paypal_subscription_id}`,
    );
    await pool.query(
      `UPDATE subscription SET status = $2, updated_at = now() WHERE paypal_subscription_id = $1`,
      [live.id, live.status],
    );
    return {
      id: live.id,
      status: live.status,
      approveUrl: live.links?.find((l) => l.rel === "approve")?.href ?? null,
      reused: true,
    };
  }
  const sub = await pp("POST", "/v1/billing/subscriptions", {
    plan_id: planId,
    custom_id: userId,
    application_context: {
      brand_name: MERCHANT_NAME,
      user_action: "SUBSCRIBE_NOW",
      return_url: `${APP_URL}/paypal/return`,
      cancel_url: `${APP_URL}/pricing?cancelled=1`,
    },
  });
  await pool.query(
    `INSERT INTO subscription (user_id, paypal_subscription_id, plan_key, status) VALUES ($1, $2, $3, $4)`,
    [userId, sub.id, planKey === "basic_daily" ? "basic" : planKey, sub.status],
  );
  return {
    id: sub.id,
    status: sub.status,
    approveUrl: sub.links.find((l) => l.rel === "approve")?.href ?? null,
    reused: false,
  };
}

/** Guardrail history. Idempotent: skipped when rows already exist for the user. */
async function seedHistory(pool, persona, userId) {
  const subRow = (
    await pool.query(
      `SELECT id FROM subscription WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [userId],
    )
  ).rows[0];
  const policy = JSON.stringify({
    allowed: [],
    blocked: [],
    offerEligible: true,
    eligibilityBlockers: [],
    input: {},
    horizonCycles: 3,
    note: "seeded history",
  });
  if (persona.email === "maya@example.com") {
    const n = await pool.query(`SELECT count(*) FROM offer_ledger WHERE user_id = $1`, [userId]);
    if (Number(n.rows[0].count) === 0) {
      const s = await pool.query(
        `INSERT INTO retention_session (user_id, subscription_id, kind, status, reason, remedy, policy, transcript, revenue_kept, offer_cost, net_saved, started_at, ended_at)
         VALUES ($1, $2, 'cancel', 'completed', 'too_expensive', 'discount_20', $3, '[]', 36, 9, 27, now() - interval '200 days', now() - interval '200 days') RETURNING id`,
        [userId, subRow.id, policy],
      );
      await pool.query(
        `INSERT INTO offer_ledger (user_id, subscription_id, session_id, remedy, cost, accepted, offered_at) VALUES ($1, $2, $3, 'discount_20', 9, true, now() - interval '200 days')`,
        [userId, subRow.id, s.rows[0].id],
      );
      console.log("seed-demo: Maya — recorded a retention offer accepted 200 days ago");
    }
  }
  if (persona.email === "leo@example.com") {
    const n = await pool.query(
      `SELECT count(*) FROM retention_session WHERE user_id = $1 AND status = 'abandoned'`,
      [userId],
    );
    if (Number(n.rows[0].count) === 0) {
      for (const days of [40, 12]) {
        await pool.query(
          `INSERT INTO retention_session (user_id, subscription_id, kind, status, policy, transcript, started_at, ended_at)
           VALUES ($1, $2, 'cancel', 'abandoned', $3, '[]', now() - ($4 || ' days')::interval, now() - ($4 || ' days')::interval + interval '3 minutes')`,
          [userId, subRow.id, policy, String(days)],
        );
      }
      console.log("seed-demo: Leo — recorded two abandoned cancel attempts (40 and 12 days ago)");
    }
  }
}

const DATABASE_URL = assertDevEnvironment("seed-demo");
const pool = new Pool({ connectionString: DATABASE_URL });
const auth = makeAuth(pool);
let failed = false;
try {
  const plans = await ensureCatalog();
  await upsertUser(pool, auth, {
    name: "Kettle & Crumb (merchant)",
    email: process.env.ADMIN_EMAIL || "admin@example.com",
    role: "merchant",
  });
  console.log(
    `seed-demo: merchant ${process.env.ADMIN_EMAIL || "admin@example.com"} / ${SEED_PASSWORD} → /merchant`,
  );
  const pending = [];
  for (const p of PERSONAS) {
    const userId = await upsertUser(pool, auth, {
      name: p.name,
      email: p.email,
      role: "subscriber",
    });
    const sub = await ensureSubscription(pool, userId, p.plan, plans[p.plan]);
    await seedHistory(pool, p, userId);
    console.log(
      `seed-demo: ${p.name} <${p.email}> ${p.plan} → PayPal ${sub.id} [${sub.status}] — ${p.note}`,
    );
    if (sub.status === "APPROVAL_PENDING" && sub.approveUrl)
      pending.push({ ...p, url: sub.approveUrl });
  }
  {
    const dailyPlanId = await ensureDailyPlan();
    const userId = await upsertUser(pool, auth, {
      name: DAILY_PERSONA.name,
      email: DAILY_PERSONA.email,
      role: "subscriber",
    });
    const sub = await ensureSubscription(pool, userId, DAILY_PERSONA.plan, dailyPlanId);
    console.log(
      `seed-demo: ${DAILY_PERSONA.name} <${DAILY_PERSONA.email}> daily → PayPal ${sub.id} [${sub.status}] — ${DAILY_PERSONA.note}`,
    );
    if (sub.status === "APPROVAL_PENDING" && sub.approveUrl)
      pending.push({ ...DAILY_PERSONA, url: sub.approveUrl });
  }
  if (pending.length) {
    console.log(
      "\nAPPROVE each subscription as the sandbox BUYER (personal account, private window):",
    );
    for (const p of pending) console.log(`  ${p.name.padEnd(12)} ${p.url}`);
    console.log(
      "\nThen sign in to the app as each persona (password above) — the account page reads live state from PayPal.",
    );
  } else {
    console.log("\nAll subscriptions already approved.");
  }
} catch (err) {
  failed = true;
  console.error("seed-demo FAILED:", err);
} finally {
  await pool.end();
}
process.exitCode = failed ? 1 : 0;
