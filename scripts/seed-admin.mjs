// Dev-only seed: a test admin account that exists ONLY in development.
//
// Creates admin@example.com / "Pass1234" via Better Auth's real sign-up (so the
// password hashes the same way the app verifies it), marks the email verified
// (the app requires verification to sign in), gives it a name so it passes the
// requireProfile gate, and creates its profile row. Idempotent — re-running
// re-asserts verified + name. Dev-only is enforced by scripts/dev-guard.mjs
// (refuses NODE_ENV=production and any non-local DATABASE_URL), so the account
// never exists in a deployed database.
//
//   npm run db:local:up && npm run db:deploy && npm run seed:admin
//
// Defaults (override with env; `||` so a BLANK value in .env still falls back):
//   ADMIN_EMAIL=admin@example.com   SEED_PASSWORD=Pass1234
//
// Connects as the RUNTIME role (DATABASE_URL) — everything here is DML, which is
// exactly what that role may do. A seed that needs DDL or writes reference data
// the runtime role can't touch should use assertDevMigrateUrl instead.
//
// Users must be created through Better Auth's real sign-up rather than by
// INSERTing rows: the password has to be hashed exactly the way the app verifies
// it, and the `account` row Better Auth writes alongside `user` is where the hash
// actually lives. A hand-rolled INSERT produces a user who can never sign in.
// The auth config below MIRRORS app/auth/auth.server.ts (native node:crypto
// scrypt — the default JS scrypt is pathologically slow). Keep the two in step;
// scripts/auth-smoke.mjs carries the same mirror and fails loudly if they drift.
//
// Template note: apps with roles/permissions extend this (e.g. set a role column
// on `profile` after upsert) — keep the dev-guard call first.

import { scrypt as scryptCb, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { betterAuth } from "better-auth";
import { Pool } from "pg";
import { assertDevEnvironment } from "./dev-guard.mjs";

const scrypt = promisify(scryptCb);
const KEY_LEN = 64;

const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "admin@example.com";
const SEED_PASSWORD = process.env.SEED_PASSWORD || "Pass1234";

// Mirror the native-scrypt hasher from app/auth/auth.server.ts.
async function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const key = await scrypt(password, salt, KEY_LEN);
  return `${salt}:${key.toString("hex")}`;
}
async function verifyPassword({ hash, password }) {
  const [salt, keyHex] = hash.split(":");
  if (!salt || !keyHex) return false;
  const key = Buffer.from(keyHex, "hex");
  const derived = await scrypt(password, salt, key.length || KEY_LEN);
  return key.length === derived.length && timingSafeEqual(key, derived);
}

/**
 * Build a Better Auth instance bound to a pool, matching the app's config.
 * @param {import("pg").Pool} pool
 */
function makeAuth(pool) {
  return betterAuth({
    database: pool,
    secret: process.env.BETTER_AUTH_SECRET || "dev-insecure-secret-change-me-0000000000",
    baseURL: process.env.BETTER_AUTH_URL || "http://localhost:5173",
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      password: { hash: hashPassword, verify: verifyPassword },
    },
    // Seeding must not try to deliver mail.
    emailVerification: { sendOnSignUp: false },
    advanced: { database: { generateId: "uuid" } },
  });
}

/**
 * Create-or-update a seed user. Idempotent: safe to re-run.
 *
 * Marks the address verified (the app blocks password sign-in until it is) and
 * sets a name so the account clears the `requireProfile` gate. The profile row is
 * created lazily here the same way the app does it (app/routes/profile/queries.ts)
 * — never in a Better Auth `user.create` hook, which deadlocks against the
 * sign-up transaction.
 *
 * @param {import("pg").Pool} pool
 * @param {ReturnType<typeof makeAuth>} auth
 * @param {{ name: string, email: string, password: string }} user
 * @returns {Promise<{ id: string, created: boolean }>}
 */
async function upsertUser(pool, auth, { name, email, password }) {
  const existing = await pool.query('SELECT id FROM "user" WHERE email = $1', [email]);
  let created = false;

  if (!existing.rows[0]) {
    const res = await auth.api.signUpEmail({ body: { email, password, name }, asResponse: true });
    if (!res.ok) {
      throw new Error(`sign-up failed for ${email}: ${res.status} ${await res.text()}`);
    }
    created = true;
  }

  const { rows } = await pool.query(
    'UPDATE "user" SET "emailVerified" = true, name = $2 WHERE email = $1 RETURNING id',
    [email, name],
  );
  const id = rows[0].id;

  await pool.query(
    `INSERT INTO profile (id) VALUES ($1)
     ON CONFLICT (id) DO UPDATE SET id = profile.id`,
    [id],
  );

  return { id, created };
}

const DATABASE_URL = assertDevEnvironment("seed-admin");

const pool = new Pool({ connectionString: DATABASE_URL });
const auth = makeAuth(pool);

let failed = false;
try {
  const { created } = await upsertUser(pool, auth, {
    name: "Admin",
    email: ADMIN_EMAIL,
    password: SEED_PASSWORD,
  });
  console.log(
    created
      ? `seed-admin: created ${ADMIN_EMAIL} (password "${SEED_PASSWORD}"), verified.`
      : `seed-admin: ${ADMIN_EMAIL} already exists — ensured verified + named.`,
  );
} catch (err) {
  failed = true;
  console.error("seed-admin FAILED:", err);
} finally {
  await pool.end();
}

process.exit(failed ? 1 : 0);
