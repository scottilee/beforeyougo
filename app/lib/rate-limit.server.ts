// Minimal fixed-window rate limiter for the auth form actions.
//
// Why this exists: the login/signup/forgot/reset actions call `auth.api.*`
// SERVER-SIDE, which bypasses Better Auth's built-in rate limiter (it only
// guards requests routed through the /api/auth/* handler). Without this, those
// actions allow unlimited password brute-force and reset-email sending.
//
// In-memory on purpose: correct for a single-process deployment (the current
// form). When scaling to multiple instances, swap the Map for a shared store
// (Postgres or Redis) — callers only depend on the consume() contract.

import { recordRateLimit } from "~/lib/metrics.server";

interface FixedWindow {
  count: number;
  resetAt: number; // epoch ms when this window expires
}

export interface RateLimitOptions {
  /** Max attempts allowed per window. */
  max: number;
  /** Window length in seconds. */
  windowSec: number;
}

// Single source of truth for the auth rate-limit thresholds. Keys are the
// canonical action names passed to consume(); call sites index into this table
// instead of inlining numbers, so limits stay consistent and auditable in one
// place. (Domain-specific actions a cloned app adds — uploads, posts, etc. —
// can extend this table with their own entries.)
export const LIMITS = {
  signin: { max: 10, windowSec: 60 },
  signup: { max: 10, windowSec: 600 },
  "signup:email": { max: 3, windowSec: 600 },
  // Global cap across ALL IPs — a floodgate against distributed bot-signup that
  // slips under the per-IP `signup` and per-email `signup:email` limits.
  "signup:global": { max: 50, windowSec: 3600 },
  forgot: { max: 5, windowSec: 600 },
  "forgot:email": { max: 5, windowSec: 300 },
  reset: { max: 10, windowSec: 600 },
  // Per-IP cap on issuing ALTCHA challenges (the adaptive signup/reset PoW): the
  // widget fetches one per form load, so a generous ceiling that still bounds a
  // script hammering the endpoint.
  "altcha:challenge": { max: 30, windowSec: 60 },
  // Per-user failed-password-login lockout (keyed by email, not IP): counts only
  // FAILED sign-ins so distributed brute force can't grind one account. Consumed
  // on failure, cleared on success — see the login action.
  password: { max: 3, windowSec: 600 },
  // Per-address throttle on verification-email SENDS (keyed by email). Better
  // Auth calls sendVerificationEmail on sign-up and again on every sign-in
  // attempt by an unverified user, so without a cap repeated sign-ins (or a
  // script hitting sign-up) would spray mail. max:1 over 2h = one real send per
  // address per 2 hours; the prior link stays valid meanwhile.
  "verify:email": { max: 1, windowSec: 2 * 60 * 60 },
  // Retention chat turns per user (each one is a model call): plenty for a real
  // conversation, a wall for a script.
  chat: { max: 20, windowSec: 600 },
} as const satisfies Record<string, RateLimitOptions>;

/** The set of known limit keys — the source of truth for getLimit() lookups. */
export type LimitName = keyof typeof LIMITS;

export interface RateLimitResult {
  ok: boolean;
  /** Seconds until the window resets — for a "try again in Ns" message. */
  retryAfterSeconds: number;
}

const windows = new Map<string, FixedWindow>();

// Sweep expired windows occasionally so abandoned keys don't accumulate.
const SWEEP_INTERVAL_MS = 10 * 60_000;
let lastSweep = 0;

function sweep(now: number) {
  if (now - lastSweep < SWEEP_INTERVAL_MS) return;
  lastSweep = now;
  for (const [key, w] of windows) {
    if (w.resetAt <= now) windows.delete(key);
  }
}

/**
 * Count one attempt against `name:key` (e.g. "login" + client IP) and report
 * whether it is within the limit. `now` is injectable for tests.
 */
export function consume(
  name: string,
  key: string,
  { max, windowSec }: RateLimitOptions,
  now: number = Date.now(),
): RateLimitResult {
  sweep(now);
  const mapKey = `${name}:${key}`;
  let w = windows.get(mapKey);
  if (!w || w.resetAt <= now) {
    w = { count: 0, resetAt: now + windowSec * 1000 };
    windows.set(mapKey, w);
  }
  w.count += 1;
  const ok = w.count <= max;
  recordRateLimit(name, ok);
  return {
    ok,
    retryAfterSeconds: Math.max(1, Math.ceil((w.resetAt - now) / 1000)),
  };
}

/**
 * Read-only check: would a following consume() for `name:key` be within the
 * limit? Does NOT increment. Use to block an action BEFORE doing work (e.g. the
 * failed-login lockout must reject before calling auth.api.signIn, so a botnet
 * rotating IPs can't keep guessing one account). `ok` here matches what the next
 * consume() would return.
 */
export function peek(
  name: string,
  key: string,
  { max }: RateLimitOptions,
  now: number = Date.now(),
): RateLimitResult {
  // Sweep here too, not just in consume(). peek() never INSERTS, so it can't
  // grow the map by itself — but after a burst of consume() traffic that goes
  // peek-dominated (the failed-login lockout path rejects via peek), the expired
  // entries would otherwise sit until the next consume() happens to sweep.
  sweep(now);
  const w = windows.get(`${name}:${key}`);
  const active = w !== undefined && w.resetAt > now;
  const count = active ? w.count : 0;
  return {
    ok: count < max,
    retryAfterSeconds: active ? Math.max(1, Math.ceil((w.resetAt - now) / 1000)) : 0,
  };
}

/** Drop a single counter — e.g. clear the failed-login count on a good sign-in. */
export function clearLimit(name: string, key: string): void {
  windows.delete(`${name}:${key}`);
}

/** Reset all counters — for tests. */
export function resetRateLimits(): void {
  windows.clear();
  lastSweep = 0;
}

/**
 * Number of trusted reverse-proxy hops in front of the app, from the
 * TRUSTED_PROXY_HOPS env var (default 1: a single edge proxy such as Caddy that
 * appends/overwrites X-Forwarded-For with the connecting IP). Set it to the
 * number of proxies you control when there is more than one (e.g. 2 for a
 * CDN in front of your own proxy). Read per call so it is cheap to test; it is
 * never below 1 — 0 would mean "trust the client's own header".
 */
function trustedProxyHops(): number {
  const n = Number(process.env.TRUSTED_PROXY_HOPS);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}

/**
 * Best-effort client IP for rate-limit keying. We read the entry
 * TRUSTED_PROXY_HOPS positions from the RIGHT of X-Forwarded-For: the rightmost
 * entries are appended by our own trusted infra, while anything to their LEFT
 * is attacker-controllable (any client can send its own XFF header). Reading
 * the FIRST entry would let a client land in a fresh rate-limit bucket on every
 * request just by spoofing XFF. If the hop count exceeds the entries present
 * (e.g. a direct connection with no real proxy), fall back to the shared
 * "direct" bucket rather than trust a forged value — fine for a single box.
 */
export function clientIp(request: Request): string {
  const xff = request.headers.get("x-forwarded-for");
  if (xff) {
    const parts = xff
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const ip = parts[parts.length - trustedProxyHops()];
    if (ip) return ip;
  }
  // `?.trim() || "direct"` rather than `?? "direct"`: `??` only catches null, so
  // a header that is present but empty or whitespace (`X-Real-Ip: `) would key
  // the bucket on "" instead of falling back.
  return request.headers.get("x-real-ip")?.trim() || "direct";
}

/**
 * Human-readable wait time. Windows here run from 60s to an hour, and "try again
 * in 3599 seconds" is a number nobody can act on — so anything from two minutes
 * up is rendered in minutes.
 */
export function formatRetryAfter(seconds: number): string {
  if (seconds < 120) return `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return `${minutes} minutes`;
}

/** Standard user-facing message for a rejected attempt. */
export function rateLimitMessage(result: RateLimitResult): string {
  return `Too many attempts. Please try again in ${formatRetryAfter(result.retryAfterSeconds)}.`;
}
