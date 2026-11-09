// Shared privacy helpers. Anything leaving the browser — error reports (Sentry)
// and any analytics added later — should scrub secrets/PII first. Keeping the
// rules in one place means every pipeline redacts the same fields. Apps that
// handle extra-sensitive data (health, financial, ...) extend SENSITIVE with
// their own domain terms.

// Keys whose values may carry secrets or PII. Matched case-insensitively
// against object keys.
export const SENSITIVE = /pass(word)?|token|secret|cookie|authorization|api[-_]?key|email|phone/i;

// Non-PII keys that collide with SENSITIVE only by substring — e.g. "email" in
// `email_verified`. Whitelisted so legitimate segmentation traits aren't blanked.
// IMPORTANT: bare PII keys like `email`/`name` are deliberately NOT here — the
// client scrubber must still redact them. Fleet convention: send user identity
// (email/name) to analytics SERVER-SIDE only (never through a client before_send),
// so this redactor stays strict as defense-in-depth. Apps add their own colliding
// non-PII trait keys here as they wire product analytics.
export const SAFE_KEYS = /^(email_verified)$/;

// URL query parameters that carry a secret under a short or generic name: an
// OAuth `code`/`state`, a one-tap link token (`t`), a one-time code, a
// signature. Matched EXACTLY (case-insensitive) against parameter names, on top
// of SENSITIVE — as object keys these names are too common to redact.
export const SENSITIVE_PARAMS = /^(t|code|state|otp|sig|signature|ticket|key)$/i;

const sensitiveParam = (key: string) => SENSITIVE.test(key) || SENSITIVE_PARAMS.test(key);

const REDACTED = "[redacted]";

/**
 * Recursively redact object values whose KEY looks sensitive.
 *
 * Must NEVER throw: it runs inside scrubbing hooks (e.g. Sentry's beforeSend)
 * where a thrown error can drop the whole event. A circular reference (which
 * event properties can contain) would otherwise recurse until the stack
 * overflows, so we track visited objects and short-circuit cycles.
 */
export function redact(obj: Record<string, unknown>): Record<string, unknown> {
  const seen = new WeakSet<object>();
  seen.add(obj); // seed the root so a top-level self-reference is caught
  return redactInner(obj, seen);
}

function redactInner(obj: Record<string, unknown>, seen: WeakSet<object>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE.test(k) && !SAFE_KEYS.test(k)) out[k] = REDACTED;
    else if (v && typeof v === "object" && !Array.isArray(v)) {
      if (seen.has(v as object)) {
        out[k] = "[circular]";
        continue;
      }
      seen.add(v as object);
      out[k] = redactInner(v as Record<string, unknown>, seen);
      seen.delete(v as object);
    } else out[k] = v;
  }
  return out;
}

/**
 * Strip sensitive query params from a URL string while keeping the path for
 * analytics. Non-sensitive params (including utm_* used for acquisition
 * attribution) are preserved; the hash is dropped because it can carry ad-hoc
 * state. Returns the input unchanged if it isn't a URL.
 *
 * Every app that wires posthog-js needs this in its `before_send` — a page URL
 * like `/reset-password?token=…` otherwise ships the token to the analytics
 * vendor verbatim.
 */
export function scrubUrl(url: unknown): unknown {
  if (typeof url !== "string") return url;
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (sensitiveParam(key)) u.searchParams.set(key, REDACTED);
    }
    u.hash = "";
    return u.toString();
  } catch {
    return url;
  }
}

const UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUMERIC_SEGMENT = /^\d+$/;

/**
 * Reduce a URL to its SHAPE, for anything leaving this system.
 *
 * `scrubUrl` keeps the path, which is right for first-party analytics. It is
 * not enough for an error report sent to a third party (Sentry), where the path
 * itself can be the disclosure: `/items/<uuid>` names whose record was involved
 * and `?q=term` names what they searched for.
 *
 * So: every uuid or all-digit segment becomes `:id`, and query parameters keep
 * their KEYS but lose their values. What survives is enough to find the bug —
 * which route, with which filters applied — and nothing about whose data it was.
 * Never throws (returns "unknown"): it runs inside error reporting.
 */
export function scrubPath(url: unknown): string {
  if (typeof url !== "string") return "unknown";
  try {
    const u = new URL(url);
    const segments = u.pathname
      .split("/")
      .map((segment) =>
        UUID_SEGMENT.test(segment) || NUMERIC_SEGMENT.test(segment) ? ":id" : segment,
      );
    const keys = [...new Set(u.searchParams.keys())].sort();
    return segments.join("/") + (keys.length ? `?${keys.join("&")}` : "");
  } catch {
    return "unknown";
  }
}

/** The origin of a URL ("https://hooks.slack.com"), or "unknown". Never throws. */
export function originOf(url: unknown): string {
  if (typeof url !== "string") return "unknown";
  try {
    return new URL(url).origin;
  } catch {
    return "unknown";
  }
}

interface SentryBreadcrumbLike {
  category?: string;
  data?: Record<string, unknown>;
}

/**
 * Scrub the URLs in one Sentry breadcrumb. Page navigations keep their shape
 * (scrubPath). Any other URL — an outgoing fetch — keeps only its origin: for
 * a Slack or other webhook the path itself is the secret. Never throws.
 */
export function scrubBreadcrumb<B extends SentryBreadcrumbLike>(b: B): B {
  try {
    if (!b.data) return b;
    const data = { ...b.data };
    const nav = b.category === "navigation";
    for (const key of ["url", "from", "to"]) {
      if (typeof data[key] === "string") {
        data[key] = nav
          ? scrubPath(new URL(data[key] as string, "http://x").href)
          : originOf(data[key]);
      }
    }
    return { ...b, data };
  } catch {
    return { ...b, data: undefined };
  }
}

interface SentryEventLike {
  request?: { url?: string; query_string?: unknown; data?: unknown };
  breadcrumbs?: SentryBreadcrumbLike[];
}

/**
 * Scrub a Sentry event's URLs before it leaves for a third party: the request
 * URL becomes its shape (no ids, no query values: `/approvals/:id?t`), the raw
 * query string and body go, and every breadcrumb is scrubbed. Never throws.
 */
export function scrubEventUrls<E extends SentryEventLike>(event: E): E {
  try {
    if (event.request) {
      if (event.request.url) event.request.url = scrubPath(event.request.url);
      delete event.request.query_string;
      delete event.request.data;
    }
    if (Array.isArray(event.breadcrumbs))
      event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb);
  } catch {
    // never throw from a scrubbing hook
  }
  return event;
}

/**
 * Coarse-bucket a count so exact figures never leak into analytics. Reporting
 * "this user has 1..9 items" is enough for segmentation; the precise number can
 * itself be identifying in a small population.
 */
export function countBucket(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "unknown";
  if (n === 0) return "0";
  if (n < 10) return "1-9";
  if (n < 100) return "10-99";
  if (n < 1000) return "100-999";
  if (n < 10_000) return "1000-9999";
  return "10000+";
}
