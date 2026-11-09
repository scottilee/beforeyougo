// Plain-Node integration smoke for the email+PASSWORD flow against a real local
// Postgres. Lives here (not in Vitest) because Better Auth's credential sign-up
// uses @noble/hashes' async scrypt, whose timer-based yielding stalls under
// Vite's SSR test transform — but runs fine under real Node, which is what
// production uses. Mirrors the email+password config in app/auth/auth.server.ts.
//
//   npm run db:local:up && npm run db:deploy && npm run smoke:auth
//
// Exits non-zero on any failed assertion.

import assert from "node:assert/strict";
import { scrypt as scryptCb, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { betterAuth } from "better-auth";
import { Pool } from "pg";

const scrypt = promisify(scryptCb);
const KEY_LEN = 64;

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

// `||` not `??`: a BLANK `DATABASE_URL=` / `BETTER_AUTH_SECRET=` line in .env must
// fall back to the dev default rather than hand an empty string to pg/Better Auth.
// Connects as the runtime role — the same role the app uses.
const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL || "postgres://beforeyougo_runtime:runtime@127.0.0.1:5432/beforeyougo",
});

// Verification emails captured in-process (mirrors the console notify transport).
const sentEmails = [];

const auth = betterAuth({
  database: pool,
  secret: process.env.BETTER_AUTH_SECRET || "dev-insecure-secret-change-me-0000000000",
  baseURL: process.env.BETTER_AUTH_URL || "http://localhost:5173",
  emailAndPassword: {
    enabled: true,
    // Mirrors the app config: password sign-in is blocked until verified.
    requireEmailVerification: true,
    password: { hash: hashPassword, verify: verifyPassword },
  },
  emailVerification: {
    sendOnSignUp: true,
    sendVerificationEmail: async ({ user, url }) => {
      sentEmails.push({ to: user.email, url });
    },
  },
  advanced: { database: { generateId: "uuid" } },
});

// Same get-or-create the app uses (app/routes/profile/queries.ts).
async function getProfile(userId) {
  const { rows } = await pool.query(
    `INSERT INTO profile (id) VALUES ($1)
     ON CONFLICT (id) DO UPDATE SET id = profile.id
     RETURNING id, created_at`,
    [userId],
  );
  return rows[0];
}

function cookieHeader(res) {
  const cookies = res.headers.getSetCookie().map((c) => c.split(";")[0]);
  const headers = new Headers();
  headers.set("Cookie", cookies.join("; "));
  return headers;
}

const email = `pw-smoke-${Date.now()}@example.com`;
let failed = false;

try {
  // Sign up with email + password.
  const signUp = await auth.api.signUpEmail({
    body: { email, password: "Password123", name: "" },
    asResponse: true,
  });
  assert.equal(signUp.ok, true, "sign-up should succeed");
  assert.equal(sentEmails.at(-1)?.to, email, "sign-up should send a verification email");

  // requireEmailVerification: password sign-in is blocked until verified.
  const blocked = await auth.api.signInEmail({
    body: { email, password: "Password123" },
    asResponse: true,
  });
  assert.equal(blocked.ok, false, "sign-in should be blocked before email verification");

  // Mark the address verified (the app does this via the emailed link).
  await pool.query('UPDATE "user" SET "emailVerified" = true WHERE email = $1', [email]);

  // Session is live and the profile extension row is created on first access.
  const verifiedSignIn = await auth.api.signInEmail({
    body: { email, password: "Password123" },
    asResponse: true,
  });
  assert.equal(verifiedSignIn.ok, true, "sign-in should succeed once verified");
  const session = await auth.api.getSession({ headers: cookieHeader(verifiedSignIn) });
  assert.ok(session, "verified sign-in should establish a session");
  const profile = await getProfile(session.user.id);
  assert.equal(profile.id, session.user.id, "profile row should exist for the user");

  // Sign back in with the same credentials.
  const signIn = await auth.api.signInEmail({
    body: { email, password: "Password123" },
    asResponse: true,
  });
  assert.equal(signIn.ok, true, "sign-in should succeed");
  const reSession = await auth.api.getSession({ headers: cookieHeader(signIn) });
  assert.equal(reSession?.user.email, email, "sign-in should restore the session");

  // Wrong password is rejected.
  const bad = await auth.api.signInEmail({
    body: { email, password: "WrongPassword1" },
    asResponse: true,
  });
  assert.equal(bad.ok, false, "wrong password should be rejected");

  // Regression guard: sign-in for a NON-EXISTENT user must be rejected AND fast.
  // (Better Auth's default JS scrypt made this enumeration-protection path take
  // ~3 minutes; the native hasher keeps it sub-second.)
  const t = Date.now();
  const unknown = await auth.api.signInEmail({
    body: { email: `missing-${Date.now()}@example.com`, password: "Password123" },
    asResponse: true,
  });
  const elapsed = Date.now() - t;
  assert.equal(unknown.ok, false, "unknown user should be rejected");
  assert.ok(elapsed < 5000, `unknown-user sign-in should be fast, took ${elapsed}ms`);

  console.log(`auth smoke: email+password flow OK (unknown-user path ${elapsed}ms)`);
} catch (err) {
  failed = true;
  console.error("auth smoke FAILED:", err);
} finally {
  await pool.query('DELETE FROM "user" WHERE email = $1', [email]);
  await pool.end();
}

process.exit(failed ? 1 : 0);
