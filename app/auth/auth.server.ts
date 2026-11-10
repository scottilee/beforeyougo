// Better Auth server instance — the app's authentication core.
//
// Stores users/sessions/accounts/verification tokens in the app's own Postgres
// (the shared pool from db.server). The HTTP endpoints are mounted at
// /api/auth/* by app/routes/api.auth.$.ts; server code reads the session via
// auth.api.getSession (see app/auth/auth.ts).
//
// Auth methods enabled here (the starter's "profile"):
//   - email + password           (core)
//
// To extend per app, add plugins below:
//   - phone OTP:  import { phoneNumber } from "better-auth/plugins";
//                 phoneNumber({ sendOTP: ({ phoneNumber, code }) =>
//                   sendSms({ to: phoneNumber, body: `Your code is ${code}` }) })
//                 (sms transport is already shipped in lib/notify/sms.server.ts)
//   - magic link: import { magicLink } from "better-auth/plugins";
//                 magicLink({ sendMagicLink: ({ email, url }) =>
//                   sendEmail({ to: email, subject: "Your sign-in link", text: url }) })
//   - social:     socialProviders: { github: { clientId, clientSecret } }  (guard on env)

import { scrypt as scryptCb, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { betterAuth, APIError } from "better-auth";
import { pool } from "~/db/db.server";
import { sendEmail } from "~/lib/notify/email.server";
import {
  changeEmailEmail,
  resetPasswordEmail,
  verifyEmail,
} from "~/lib/notify/email-templates.server";
import { logger } from "~/lib/logger.server";
import { recordAuthEvent } from "~/lib/metrics.server";
import { consume, type RateLimitOptions } from "~/lib/rate-limit.server";
import { getLimit } from "~/lib/statsig.server";
import { PASSWORD_MAX } from "~/lib/validation";

const scrypt = promisify(scryptCb);
const KEY_LEN = 64;

// Password hashing via Node's NATIVE (C) scrypt rather than Better Auth's default
// pure-JS @noble/hashes scrypt: the JS version's timer-based async yielding
// degrades to MINUTES on the enumeration-protection (user-not-found) sign-in
// path. Native scrypt is fast and constant-ish time. Format: "<saltHex>:<keyHex>".
// (Changing the hasher invalidates any pre-existing password hashes — fine for
// a greenfield app; coordinate a rehash-on-login if ever swapped post-launch.)

// scrypt's cost grows with input size, and Node runs it on the libuv threadpool
// (4 threads by default) — a few multi-megabyte passwords in flight stall ALL
// async crypto and filesystem work process-wide, not just auth.
//
// The zod `.max(PASSWORD_MAX)` caps only guard the app's own route actions. A POST
// straight to /api/auth/sign-up/email or /api/auth/reset-password skips them
// entirely, so the cap is enforced here as well — the one point both paths share.
function assertPasswordLength(password: string): void {
  if (password.length > PASSWORD_MAX) {
    throw new APIError("BAD_REQUEST", { message: "Password is too long." });
  }
}

async function hashPassword(password: string): Promise<string> {
  assertPasswordLength(password);
  const salt = randomBytes(16).toString("hex");
  const key = (await scrypt(password, salt, KEY_LEN)) as Buffer;
  return `${salt}:${key.toString("hex")}`;
}

async function verifyPassword({
  hash,
  password,
}: {
  hash: string;
  password: string;
}): Promise<boolean> {
  // Reject before scrypt, not with an error: hashPassword refuses anything longer,
  // so no stored hash can ever have come from an over-length password. This is a
  // genuine "wrong password" AND it keeps the sign-in path off the threadpool.
  if (password.length > PASSWORD_MAX) return false;
  const [salt, keyHex] = hash.split(":");
  if (!salt || !keyHex) return false;
  const key = Buffer.from(keyHex, "hex");
  const derived = (await scrypt(password, salt, key.length || KEY_LEN)) as Buffer;
  return key.length === derived.length && timingSafeEqual(key, derived);
}

// Better Auth expresses a rate limit as { window, max } in seconds; our limiter
// uses { windowSec, max }. One adapter so the two never drift by field name.
const asRule = (limit: RateLimitOptions) => ({ window: limit.windowSec, max: limit.max });

// Blank counts as unset, like the secret below.
const baseURL = process.env.BETTER_AUTH_URL?.trim() || "http://localhost:5173";

// A signing secret is mandatory in production; in dev/test fall back to a fixed
// insecure value so the app/tests run without a .env. Never reaches production.
// Blank counts as unset (`||`): .env.example ships `BETTER_AUTH_SECRET=` empty, and
// a .env copied from it (`db:local:up` does that) must still boot in dev.
const secret =
  process.env.BETTER_AUTH_SECRET ||
  (process.env.NODE_ENV === "production" ? "" : "dev-insecure-secret-change-me-0000000000");

if (!secret) {
  throw new Error("BETTER_AUTH_SECRET is required (min 32 chars) in production.");
}

export const auth = betterAuth({
  database: pool,
  baseURL,
  secret,
  // Production trusts exactly one origin. Dev also trusts any loopback port,
  // because Vite silently moves to 5174+ when 5173 is taken and every auth call
  // then fails the origin check ("Invalid origin: http://localhost:5174").
  trustedOrigins:
    process.env.NODE_ENV === "production"
      ? [baseURL]
      : [baseURL, "http://localhost:*", "http://127.0.0.1:*"],
  // Rate-limit requests routed through the /api/auth/* handler. Server-side
  // auth.api.* calls (the login/signup/forgot/reset route actions) BYPASS this and
  // are throttled by the consume() limiter in lib/rate-limit.server instead.
  //
  // The reverse is also true, and is the reason customRules exists below: anyone
  // can POST directly to a native endpoint and skip our route actions entirely.
  rateLimit: {
    enabled: true,
    window: 60,
    max: 100,
    // The four password paths resolve per request via getLimit(), NOT snapshotted
    // from LIMITS at module load: the route actions read their budgets from the
    // Statsig dynamic config (LIMITS is only the fallback), so a literal here would
    // freeze the native path at the hardcoded numbers and silently diverge the
    // moment a limit is tuned. Same source of truth, same request, both paths.
    //
    // /reset-password in particular matched NO Better Auth default rule, so it
    // inherited the global budget — reset-token guessing at 100/60s against a
    // 10/600s intent. Pinning every sensitive path explicitly also stops a Better
    // Auth upgrade from silently loosening these.
    //
    // Keyed by IP only — that is a library constraint. The per-EMAIL budgets
    // (LIMITS.password, forgot:email, signup:email) still apply on the route
    // actions alone; closing that on the native path needs a before-hook.
    customRules: {
      "/sign-in/email": () => asRule(getLimit("signin")),
      "/sign-up/email": () => asRule(getLimit("signup")),
      "/request-password-reset": () => asRule(getLimit("forgot")),
      "/reset-password": () => asRule(getLimit("reset")),
      // Verification-email resend — a separate endpoint from sign-up, so
      // signup:email doesn't cover it; throttle to stop inbox-bombing.
      "/send-verification-email": { window: 300, max: 5 },
    },
  },
  // Use Postgres UUIDs for ids so app tables can keep `uuid` foreign keys to
  // the Better Auth `user` table.
  advanced: {
    database: { generateId: "uuid" },
  },
  emailAndPassword: {
    enabled: true,
    // Block sign-in until the address is verified — otherwise anyone can
    // register (and squat) an account under someone else's email.
    // DEMO_MODE=1 (hosted demo): verification mail is not delivered (demo transport),
    // so judges who sign up can log in straight away.
    requireEmailVerification: process.env.DEMO_MODE !== "1",
    // Native-scrypt hasher (see above) — avoids the slow default JS scrypt.
    password: { hash: hashPassword, verify: verifyPassword },
    // Password reset link, emailed via the notify seam.
    // Reset link validity — pin the 1-hour default explicitly so the expiry
    // stated in the email copy below can't silently drift from the token TTL.
    resetPasswordTokenExpiresIn: 60 * 60,
    // A reset usually means the password leaked: sign out every other session so
    // whoever holds one loses it (Better Auth's default keeps them alive).
    revokeSessionsOnPasswordReset: true,
    sendResetPassword: async ({ user, url }) => {
      const { subject, html, text } = await resetPasswordEmail({ url });
      // tracking:false — never wrap a security link in a redirect domain.
      await sendEmail({
        to: user.email,
        subject,
        html,
        text,
        tracking: false,
        type: "password_reset",
      });
    },
  },
  emailVerification: {
    // Email the verification link right after sign-up, and establish the
    // session when the user clicks it (they just proved address ownership).
    sendOnSignUp: true,
    autoSignInAfterVerification: true,
    // Link validity — pin the 1-hour default explicitly so the expiry stated in
    // the email copy / signup card can't silently drift from the token TTL.
    expiresIn: 60 * 60,
    sendVerificationEmail: async ({ user, url }) => {
      // Throttle actual sends per address (LIMITS["verify:email"]). Better Auth
      // calls this on sign-up, on every sign-in attempt by an unverified user,
      // and from the public /send-verification-email endpoint — so without this
      // a resend loop sprays mail. When throttled we no-op: the prior link is
      // still valid and Better Auth ignores the return value either way.
      if (!consume("verify:email", user.email, getLimit("verify:email")).ok) {
        logger.info("verification email throttled");
        return;
      }
      const { subject, html, text } = await verifyEmail({ url });
      // tracking:false — never wrap a security link in a redirect domain.
      await sendEmail({
        to: user.email,
        subject,
        html,
        text,
        tracking: false,
        type: "email_verification",
      });
      // Auth funnel: verification email dispatched.
      recordAuthEvent("email_verification", "password", "sent");
    },
    // Auth funnel: user clicked the link and proved address ownership.
    afterEmailVerification: async () => {
      recordAuthEvent("email_verification", "password", "success");
    },
  },
  user: {
    changeEmail: {
      enabled: true,
      // Confirmation link sent to the CURRENT address before the change applies.
      // Better Auth 1.7 only calls `sendChangeEmailConfirmation`; the older
      // `sendChangeEmailVerification` name is never invoked, which silently sent
      // the change straight to the NEW address without asking the current one.
      sendChangeEmailConfirmation: async ({ user, url }) => {
        const { subject, html, text } = await changeEmailEmail({ url });
        // tracking:false — never wrap a security link in a redirect domain.
        await sendEmail({
          to: user.email,
          subject,
          html,
          text,
          tracking: false,
          type: "email_change",
        });
      },
    },
  },
});

export type Session = typeof auth.$Infer.Session;

/**
 * Run a Better Auth server endpoint (called with `asResponse: true`) from inside
 * a loader/action, forwarding its Set-Cookie headers so a subsequent redirect
 * keeps the session. Returns a friendly error message instead of throwing for
 * the expected auth failures (bad credentials, duplicate email, ...).
 */
export async function withAuthCookies(
  fn: () => Promise<Response>,
): Promise<{ ok: true; headers: Headers } | { ok: false; message: string }> {
  try {
    const res = await fn();
    if (!res.ok) {
      let message = "Something went wrong. Please try again.";
      try {
        const body = (await res.clone().json()) as { message?: string };
        if (body.message) message = body.message;
      } catch {
        // non-JSON body — keep the generic message
      }
      return { ok: false, message };
    }
    const headers = new Headers();
    for (const cookie of res.headers.getSetCookie()) {
      headers.append("Set-Cookie", cookie);
    }
    return { ok: true, headers };
  } catch (e) {
    if (e instanceof APIError) {
      return { ok: false, message: e.message };
    }
    throw e;
  }
}
