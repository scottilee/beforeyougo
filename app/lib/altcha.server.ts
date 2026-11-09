// Adaptive ALTCHA proof-of-work challenge for the signup flow.
//
// Why this exists: the per-IP (`signup`) and per-email (`signup:email`) limiters
// don't stop a DISTRIBUTED burst — many IPs, many unique emails, one request each.
// Every successful signup sends a verification email (auth.server.ts,
// `sendOnSignUp: true`), so that burst turns the app into a spam cannon and burns
// sending reputation. This module gates signup behind a PoW challenge that is
// invisible normally and ARMS when signups spike, then disarms once they settle.
//
// In-memory / single-process on purpose (mirrors rate-limit.server.ts): correct
// for the current single-box deployment; state resets on redeploy (fail-open — the
// challenge is off until re-tripped, acceptable). `now` is injectable for tests.

// ALTCHA v2 protocol (pairs with the altcha@^3 client widget). We use the
// framework-agnostic `verify()` helper + a CappedMap store (which gives replay
// protection for free) and the PBKDF2/SHA-256 key-derivation, which the browser
// solves with WebCrypto — no WASM. The signed challenge is stateless: `verify()`
// checks the signature + solution + expiry without the server storing challenges.
import { createChallenge, CappedMap } from "altcha-lib";
import { deriveKey } from "altcha-lib/algorithms/pbkdf2";
import { verify } from "altcha-lib/frameworks/shared";
import { logger } from "~/lib/logger.server";

// A signing secret is mandatory in production; in dev/test fall back to a fixed
// insecure value so the app/tests run without a .env (mirrors BETTER_AUTH_SECRET).
const secret =
  process.env.ALTCHA_HMAC_SECRET ||
  (process.env.NODE_ENV === "production" ? "" : "dev-insecure-altcha-secret-change-me-0000");

if (!secret) {
  throw new Error("ALTCHA_HMAC_SECRET is required in production.");
}

// Flows the challenge protects. Each has its OWN armed state so a burst on one
// (e.g. signup spam) doesn't force challenges on an unrelated flow (e.g. resets).
export type ChallengeScope = "signup" | "reset";

// Adaptive trigger tuning.
const TRIP = 5; // arm when MORE than this many attempts occur in the trailing window
const WINDOW_SEC = 3600; // trailing window the trip count is measured over (1h)
const COOLDOWN_SEC = 300; // stay armed until the rate has been below TRIP this long (5m)
// Challenge tuning.
const CHALLENGE_TTL_SEC = 600; // a solved challenge is valid for 10 minutes
const KDF_COST = 100_000; // PBKDF2 iterations per attempt — ~0.5s desktop / ~2s mobile
const ALGORITHM = "PBKDF2/SHA-256";
// Bounds the replay-tracking store (solved payloads are single-use until expiry).
const REPLAY_STORE_MAX = 10_000;

// Dev/test override: force the challenge on regardless of volume (manual testing).
function alwaysOn(): boolean {
  return process.env.ALTCHA_ALWAYS === "1";
}

// --- Adaptive trigger state -------------------------------------------------
// Per-scope state, so a burst on one flow doesn't gate the other. `attempts` are
// timestamps (ms) of recent ATTEMPTS, ascending. Counting attempts (not successes)
// arms the challenge fast under a burst; an attacker "arming" it only raises their
// own per-attempt cost.
interface TriggerState {
  attempts: number[];
  armed: boolean;
  lastAboveAt: number; // last time the trailing-window count was above TRIP
}

const triggers = new Map<ChallengeScope, TriggerState>();

function stateFor(scope: ChallengeScope): TriggerState {
  let s = triggers.get(scope);
  if (!s) {
    s = { attempts: [], armed: false, lastAboveAt: 0 };
    triggers.set(scope, s);
  }
  return s;
}

// Recompute a scope's armed flag from its current window. Hysteresis: arm the
// moment the count exceeds TRIP; disarm only after the count has stayed at/below
// TRIP for a full COOLDOWN (so a brief dip mid-attack doesn't flap it off).
function recompute(scope: ChallengeScope, now: number): boolean {
  const s = stateFor(scope);
  const cutoff = now - WINDOW_SEC * 1000;
  while (s.attempts.length && s.attempts[0]! < cutoff) s.attempts.shift();
  const count = s.attempts.length;
  if (count > TRIP) {
    if (!s.armed) logger.warn("altcha challenge armed", { scope, attemptsLastHour: count });
    s.armed = true;
    s.lastAboveAt = now;
  } else if (s.armed && now - s.lastAboveAt >= COOLDOWN_SEC * 1000) {
    logger.info("altcha challenge disarmed", { scope, attemptsLastHour: count });
    s.armed = false;
  }
  return s.armed;
}

// Scopes whose challenge is ALWAYS required (never adaptive): password reset is
// gated every time — reset-email abuse is high-value and low-volume, so the
// friction is worth it. signup stays adaptive (armed only when a burst trips the
// trailing-window threshold).
const ALWAYS_ON_SCOPES = new Set<ChallengeScope>(["reset"]);

/** Record one attempt for `scope` and return whether its challenge is now armed. */
export function recordChallengeAttempt(scope: ChallengeScope, now: number = Date.now()): boolean {
  stateFor(scope).attempts.push(now);
  // recompute() also prunes attempts older than the window: run it for every
  // scope, so an always-on scope's attempt list can't grow without bound.
  const armed = recompute(scope, now);
  return alwaysOn() || ALWAYS_ON_SCOPES.has(scope) || armed;
}

/** Read a scope's armed state WITHOUT recording an attempt (for a loader). */
export function isChallengeArmed(scope: ChallengeScope, now: number = Date.now()): boolean {
  return alwaysOn() || ALWAYS_ON_SCOPES.has(scope) || recompute(scope, now);
}

// --- Challenge issue / verify ----------------------------------------------

// Single-use replay guard, shared across verifications. The v2 `verify()` helper
// records each accepted payload here and rejects a repeat. Capped so it can't grow
// unbounded; entries naturally age out as the map fills.
let replayStore = new CappedMap<string, boolean>({ maxSize: REPLAY_STORE_MAX });

/** Issue a fresh challenge for the widget (served by /altcha/challenge). */
export function issueChallenge() {
  return createChallenge({
    algorithm: ALGORITHM,
    cost: KDF_COST,
    deriveKey,
    hmacSignatureSecret: secret,
    expiresAt: new Date(Date.now() + CHALLENGE_TTL_SEC * 1000),
  });
}

/**
 * Verify a solved ALTCHA payload (the base64 value of the `altcha` form field).
 * `verify()` checks the challenge signature (tamper), the solution, and expiry,
 * and rejects a replayed payload via the shared store. Any thrown/malformed input
 * fails closed.
 */
export async function verifyChallenge(payload: string): Promise<boolean> {
  if (!payload) return false;
  try {
    const { error, verification } = await verify(
      payload,
      deriveKey,
      secret,
      undefined,
      replayStore,
    );
    return !error && verification?.verified === true;
  } catch {
    return false; // malformed payload
  }
}

/** How many attempts `scope` is holding in memory — for tests. */
export function attemptsHeld(scope: ChallengeScope): number {
  return stateFor(scope).attempts.length;
}

/** Reset all module state — for tests. */
export function resetAltchaState(): void {
  triggers.clear();
  replayStore = new CappedMap<string, boolean>({ maxSize: REPLAY_STORE_MAX });
}
