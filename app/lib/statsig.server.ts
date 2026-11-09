// Statsig seam for the rate-limit thresholds — DORMANT + FAIL-OPEN by default.
//
// The limiter (rate-limit.server.ts) reads its thresholds through getLimit(name).
// This module lets those thresholds be managed remotely from a Statsig **Dynamic
// Config** named after `siteConfig.slug`, so they can be tuned in the Statsig console and
// picked up by running servers within seconds (the SDK background-syncs config
// specs in memory — no restart, no redeploy).
//
// Fail-open contract (rate limiting must NEVER weaken because of Statsig):
//   - STATSIG_SERVER_KEY unset          → client is null, getLimit → hardcoded LIMITS
//   - init not finished / init failed   → getLimit → hardcoded LIMITS
//   - config missing this key           → getLimit → hardcoded LIMITS (per key)
//   - config value invalid/out of bounds→ getLimit → hardcoded LIMITS (per key)
// So an unconfigured, down, or MISCONFIGURED Statsig can only ever fall back to
// the in-code limits — it can never disable or loosen throttling beyond them.
//
// Dormant like posthog.server.ts: with no key set nothing is constructed and
// every read is a cheap object lookup on the hardcoded fallback.
//
// The Dynamic Config value is a JSON object keyed by limit name
// (the keys mirror LIMITS in rate-limit.server.ts), each an { max, windowSec }:
//   {
//     "signin":        { "max": 10, "windowSec": 60 },
//     "signup":        { "max": 10, "windowSec": 600 },
//     "signup:email":  { "max": 3,  "windowSec": 600 },
//     "signup:global": { "max": 50, "windowSec": 3600 },
//     "forgot":        { "max": 5,  "windowSec": 600 },
//     "forgot:email":  { "max": 5,  "windowSec": 300 },
//     "reset":         { "max": 10, "windowSec": 600 },
//     "password":      { "max": 3,  "windowSec": 600 },
//     "altcha:challenge": { "max": 30, "windowSec": 60 }
//   }
// Only the keys you want to override need be present — anything absent uses the
// hardcoded value.

import { Statsig, StatsigUser } from "@statsig/statsig-node-core";
import { z } from "zod";
import { logger } from "./logger.server";
import { LIMITS, type LimitName, type RateLimitOptions } from "./rate-limit.server";
import { siteConfig } from "./site-config";

const KEY = process.env.STATSIG_SERVER_KEY;
const ENVIRONMENT = process.env.NODE_ENV ?? "development";

// Dynamic Config name in the Statsig console that holds the rate-limit overrides.
// This app's own config; the standard apps co-locate in one Statsig project.
// Derived from siteConfig.slug so renaming the app is a ONE-line change there,
// rather than seven hardcoded strings that silently drift from the template.
const RATE_LIMITS_CONFIG = siteConfig.slug;

// Bounds on remotely-supplied values. A console typo (max: 0, windowSec: 0, or
// an absurdly large max) must not be able to effectively disable throttling —
// anything outside these clamps is rejected and falls back to the hardcoded
// limit. 1000/window and 1-day windows are far above anything legitimate.
const limitSchema = z.object({
  max: z.number().int().min(1).max(1000),
  windowSec: z.number().int().min(1).max(86_400),
});

// Singleton across the long-running react-router-serve process. Guard against
// the double-construction Vite HMR can cause in dev by stashing on globalThis
// (mirrors posthog.server.ts). `__statsig === undefined` means "not yet
// constructed"; `null` means "unavailable — use fallback".
const g = globalThis as unknown as {
  __statsig?: Statsig | null;
  __statsigReady?: boolean;
};

let cachedUser: StatsigUser | null = null;
function serverUser(): StatsigUser {
  // These are GLOBAL server limits, not user-targeted, so a constant user id is
  // correct — the config value is the same for everyone.
  return (cachedUser ??= new StatsigUser({ userID: "server" }));
}

// Fire-and-forget init at first import. Until initialize() resolves (or if KEY
// is unset / init fails), the client is treated as not-ready and every read
// falls back to the hardcoded limits. Init must never throw out of module load.
function ensureInit(): void {
  if (!KEY) return;
  if (g.__statsig !== undefined) return; // already constructed (or disabled)

  let client: Statsig;
  try {
    client = new Statsig(KEY, { environment: ENVIRONMENT });
  } catch (error) {
    g.__statsig = null;
    logger.warn("statsig construct failed; using hardcoded rate limits", { error });
    return;
  }

  g.__statsig = client;
  g.__statsigReady = false;
  // Flush + close the client on shutdown (parity with posthog.server.ts).
  // Registered only when a client is actually constructed, so a dormant deploy
  // (no key) adds no signal handlers.
  process.once("SIGTERM", () => void shutdownStatsig());
  process.once("SIGINT", () => void shutdownStatsig());
  client.initialize().then(
    () => {
      g.__statsigReady = true;
      logger.info(`statsig initialized; rate limits sourced from ${RATE_LIMITS_CONFIG} config`);
    },
    (error) => {
      g.__statsig = null;
      g.__statsigReady = false;
      logger.warn("statsig init failed; using hardcoded rate limits", { error });
    },
  );
}

ensureInit();

/**
 * The current Dynamic Config value, or null when Statsig is unavailable
 * (unset, still initializing, or errored). Exposure logging is disabled: these
 * are server-config reads on the hot path, not experiment exposures.
 */
function readRawConfig(): Record<string, unknown> | null {
  const client = g.__statsig;
  if (!client || !g.__statsigReady) return null;
  try {
    const cfg = client.getDynamicConfig(serverUser(), RATE_LIMITS_CONFIG, {
      disableExposureLogging: true,
    });
    return cfg.value ?? null;
  } catch (error) {
    logger.warn("statsig getDynamicConfig failed; using hardcoded rate limits", { error });
    return null;
  }
}

// Warn at most once per key per process so a persistently-bad config entry
// doesn't flood the logs (readRawConfig runs on every throttled request).
const warnedKeys = new Set<string>();
function warnRejected(name: LimitName, value: unknown): void {
  if (warnedKeys.has(name)) return;
  warnedKeys.add(name);
  logger.warn(`statsig ${RATE_LIMITS_CONFIG} entry invalid; using hardcoded fallback`, {
    name,
    value,
  });
}

/**
 * Resolve one limit from a raw config object, validating and falling back to the
 * hardcoded LIMITS[name] per key. Pure and side-effect-light (only a throttled
 * warn) so the fallback/validation logic is unit-testable without a live SDK.
 */
export function pickLimit(name: LimitName, raw: Record<string, unknown> | null): RateLimitOptions {
  const fallback = LIMITS[name];
  if (!raw) return fallback;
  const entry = raw[name];
  if (entry === undefined) return fallback; // no override for this key — normal
  const parsed = limitSchema.safeParse(entry);
  if (!parsed.success) {
    warnRejected(name, entry);
    return fallback;
  }
  return parsed.data;
}

/**
 * The rate-limit thresholds for `name`: the Statsig Dynamic Config override when
 * present and valid, otherwise the hardcoded LIMITS[name]. Synchronous — safe to
 * call inline in a loader/action right before consume()/peek().
 */
export function getLimit(name: LimitName): RateLimitOptions {
  return pickLimit(name, readRawConfig());
}

/** Flush + close the client on shutdown (parity with shutdownPostHog). */
export async function shutdownStatsig(): Promise<void> {
  if (g.__statsig) await g.__statsig.shutdown();
}
