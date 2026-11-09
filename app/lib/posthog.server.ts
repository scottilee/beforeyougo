// PostHog server seam — the product-analytics analog of metrics.server.ts.
//
// metrics.server.ts records ANONYMOUS aggregate counters for ops/SLOs (Prometheus
// has no user dimension). This module records PER-USER product events for funnels,
// retention, and correlation. The two are complementary: most action success
// branches call BOTH — recordDomainAction(...) for the ops counter and
// captureServer(...) for the product event. Keep the stores separate; never try
// to derive funnels from Prometheus or error-rates from PostHog.
//
// Dormant by default: if POSTHOG_KEY is unset the client is null and every helper
// is a no-op, so a deploy without analytics configured costs nothing.
//
// PRIVACY RULE (same as privacy.ts / metrics.server.ts): this app has no PHI, but
// it still must never leak user content. Only event names, booleans, counts,
// fixed enums, and opaque slugs leave here as event properties. NEVER pass an
// item NAME, REVIEW TEXT, or SEARCH QUERY string as a property. Email and name
// ARE sent, deliberately, as person-identity traits (see identityTraits below):
// they only ever leave from HERE (server-side), never through the client
// before_send redactor, which still blanks them as a defense-in-depth guard.

import { PostHog } from "posthog-node";

const KEY = process.env.POSTHOG_KEY;
// Server events go straight to PostHog's ingestion host — the browser-only
// reverse proxy (/ingest) doesn't apply to server-to-server calls. Honor an
// explicit upstream override, else default to US cloud.
const HOST = process.env.POSTHOG_UPSTREAM_HOST ?? "https://us.i.posthog.com";
const ENVIRONMENT = process.env.NODE_ENV ?? "development";

// Singleton across the long-running react-router-serve process. flushAt/interval
// batch events so capture() is cheap and fire-and-forget. Guard against the
// double-construction Vite HMR can cause in dev by stashing on globalThis.
const g = globalThis as unknown as { __posthog?: PostHog | null };

function client(): PostHog | null {
  if (!KEY) return null;
  if (g.__posthog === undefined) {
    g.__posthog = new PostHog(KEY, {
      host: HOST,
      flushAt: 20,
      flushInterval: 10_000,
    });
  }
  return g.__posthog ?? null;
}

// The browser's PostHog distinct_id lives in a cookie named `ph_<KEY>_posthog`
// (URL-encoded JSON). Reading it server-side means our server events share the
// SAME identity as client pageviews/events, so funnels stitch correctly across
// the SSR boundary — including anonymous→identified journeys (signup/login).
function distinctIdFromCookie(request: Request): string | null {
  if (!KEY) return null;
  const cookie = request.headers.get("cookie");
  if (!cookie) return null;
  const name = `ph_${KEY}_posthog`;
  const match = cookie.split(/;\s*/).find((c) => c.startsWith(`${name}=`));
  if (!match) return null;
  try {
    const raw = decodeURIComponent(match.slice(name.length + 1));
    const parsed = JSON.parse(raw) as { distinct_id?: unknown };
    return typeof parsed.distinct_id === "string" ? parsed.distinct_id : null;
  } catch {
    return null;
  }
}

type ServerEvent = {
  /**
   * Request, used to recover the browser's distinct_id for identity stitching.
   *
   * Optional so background hooks that have no request (e.g. Better Auth's
   * afterEmailVerification) can still report. Without it the event is attributed
   * to `userId`, which merges with the browser session once that user is
   * identified — pass a request whenever one is available.
   */
  request?: Request;
  /** Authenticated user id, used as the distinct_id when no PostHog cookie exists. */
  userId?: string | null;
  event: string;
  properties?: Record<string, unknown>;
  /**
   * Person properties to set ($set) — overwritten each call. Non-PII segmentation
   * traits, or the email/name identity traits from identityTraits(): those are PII
   * sent DELIBERATELY and SERVER-SIDE only, never through the client before_send
   * redactor.
   */
  setPersonProperties?: Record<string, unknown>;
  /** Person properties to set only once ($set_once). Same rule as setPersonProperties. */
  setPersonPropertiesOnce?: Record<string, unknown>;
};

/**
 * Capture one product event server-side. No-op if PostHog is unconfigured or no
 * distinct_id can be resolved (an unidentifiable visitor isn't worth a synthetic
 * id that would never merge with their browser session).
 */
export function captureServer({
  request,
  userId,
  event,
  properties,
  setPersonProperties,
  setPersonPropertiesOnce,
}: ServerEvent): void {
  const ph = client();
  if (!ph) return;
  const distinctId = (request ? distinctIdFromCookie(request) : null) ?? userId;
  if (!distinctId) return;

  ph.capture({
    distinctId,
    event,
    properties: {
      environment: ENVIRONMENT,
      ...properties,
      ...(setPersonProperties ? { $set: setPersonProperties } : {}),
      ...(setPersonPropertiesOnce ? { $set_once: setPersonPropertiesOnce } : {}),
    },
  });
}

/**
 * Build the PostHog person-identity trait object ($set) from a user.
 *
 * email and name are PII, sent DELIBERATELY and ONLY from the server (posthog-node
 * never runs the client `before_send` redactor, so the browser scrubber stays
 * strict as defense-in-depth). Falsy fields are omitted so we never $set empty
 * values — e.g. a pseudonymous/absent name is simply skipped.
 */
export function identityTraits(u: {
  email?: string | null;
  name?: string | null;
  emailVerified?: boolean;
}): Record<string, unknown> {
  const $set: Record<string, unknown> = {};
  if (u.email) $set.email = u.email;
  if (u.name) $set.name = u.name;
  if (u.emailVerified !== undefined) $set.email_verified = u.emailVerified;
  return $set;
}

/**
 * Capture a background/system event that belongs to no user — a cron tick, a
 * pipeline run, a webhook from a third party. There is no session and so no
 * distinct_id to stitch to. We send a fixed "system" distinct_id and set
 * $process_person_profile: false so PostHog records the event for aggregate
 * analysis WITHOUT creating or mutating a phantom person. Privacy rule still
 * applies: counts and fixed enums only.
 */
export function captureSystem({
  event,
  properties,
}: {
  event: string;
  properties?: Record<string, unknown>;
}): void {
  const ph = client();
  if (!ph) return;
  ph.capture({
    distinctId: "system",
    event,
    properties: {
      environment: ENVIRONMENT,
      $process_person_profile: false,
      ...properties,
    },
  });
}

/** Flush + close the client on shutdown so batched events aren't lost. */
export async function shutdownPostHog(): Promise<void> {
  if (g.__posthog) await g.__posthog.shutdown();
}
