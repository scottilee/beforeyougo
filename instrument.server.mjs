// Sentry server bootstrap — DORMANT BY DEFAULT.
//
// Preloaded before the server via `node --import ./instrument.server.mjs ...` in
// the `dev` and `start` scripts. Does nothing unless SENTRY_DSN is set, so it
// costs nothing until you point it at a backend (sentry.io or local GlitchTip).
// The SDK is dynamically imported only when active, so a dormant deploy never
// even loads the Sentry packages.
//
// Turn it on by setting (in .env or the environment):
//   SENTRY_DSN=https://key@sentry.io/project-id    # from your Sentry/GlitchTip project
//
// Coexists with instrument.mjs (OpenTelemetry): since Sentry 11 the SDK no longer
// installs its own OpenTelemetry tracer provider, so the two pipelines stay
// separate — Sentry owns errors, the OTel NodeSDK owns spans when enabled.
//
// For local development, run the shared GlitchTip stack:
//   docker compose -f observability/docker-compose.yml up -d
// then create a project at http://localhost:8000 and copy the DSN.
//
// Keys whose values may carry secrets or PII. Matched case-insensitively against
// object keys; matching values are redacted before the event leaves the process.
// logger.error forwards arbitrary `extra` fields, so scrub aggressively here too.
const SENSITIVE = /pass(word)?|token|secret|cookie|authorization|api[-_]?key|email|phone/i;

function redact(obj) {
  if (!obj || typeof obj !== "object") return obj;
  const out = Array.isArray(obj) ? [] : {};
  for (const [k, v] of Object.entries(obj)) {
    if (SENSITIVE.test(k)) out[k] = "[redacted]";
    else if (v && typeof v === "object") out[k] = redact(v);
    else out[k] = v;
  }
  return out;
}

// URLs leave as shapes (mirrors app/lib/privacy.ts, which this preload can't
// import): ids become :id and query VALUES go (`/approvals/:id?t`), because
// one-tap links carry their token in the query. An outgoing request keeps only
// its origin: a Slack or other webhook URL's path is itself the secret.
const ID_SEGMENT = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\d+)$/i;

export function urlShape(url) {
  try {
    const u = new URL(url, "http://x");
    const path = u.pathname
      .split("/")
      .map((s) => (ID_SEGMENT.test(s) ? ":id" : s))
      .join("/");
    const keys = [...new Set(u.searchParams.keys())].sort();
    return path + (keys.length ? `?${keys.join("&")}` : "");
  } catch {
    return "unknown";
  }
}

export function urlOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "unknown";
  }
}

export function scrubBreadcrumb(b) {
  if (!b?.data) return b;
  const data = { ...b.data };
  for (const key of ["url", "from", "to"]) {
    if (typeof data[key] === "string")
      data[key] = b.category === "navigation" ? urlShape(data[key]) : urlOrigin(data[key]);
  }
  return { ...b, data };
}

export function scrubPii(event) {
  if (event.extra) event.extra = redact(event.extra);
  if (event.contexts) event.contexts = redact(event.contexts);
  // Drop request headers/cookies entirely — never needed for debugging here.
  if (event.request) {
    delete event.request.cookies;
    delete event.request.headers;
    delete event.request.query_string;
    delete event.request.data;
    if (event.request.url) event.request.url = urlShape(event.request.url);
  }
  if (Array.isArray(event.breadcrumbs)) event.breadcrumbs = event.breadcrumbs.map(scrubBreadcrumb);
  return event;
}

// Drop client-error (4xx) events before they leave the process. React Router
// surfaces unmatched routes (bot probes like /wp-login.php), thrown redirects,
// and other control-flow Responses as "errors" that @sentry/react-router's
// server instrumentation captures automatically (it bypasses handleError). They
// aren't actionable app faults and would otherwise burn Sentry quota. Both the
// global Response and React Router's ErrorResponseImpl carry a numeric `status`,
// so match on that.
function isClientError(hint) {
  const err = hint?.originalException;
  return (
    !!err &&
    typeof err === "object" &&
    typeof err.status === "number" &&
    err.status >= 400 &&
    err.status < 500
  );
}

const dsn = process.env.SENTRY_DSN;

if (dsn) {
  const { init } = await import("@sentry/react-router");
  init({
    dsn,
    environment: process.env.NODE_ENV ?? "development",
    // Sentry 11 collects cookies, request/response headers and bodies, DB query
    // text and the client IP by default; v10 collected none of those unless
    // sendDefaultPii was set. Pin the old restrictive baseline: beforeSend below
    // only scrubs events, not the span attributes these categories feed.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: {
        request: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
        response: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
      },
      httpBodies: [],
      urlQueryParams: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
    },
    // Sample traces, but never the healthcheck — the Docker HEALTHCHECK hits
    // /healthz every 30s and would otherwise flood performance with noise.
    // (Sentry 11 names the path attribute `url.path`; `http.target` is the v10
    // name, kept so the sampler keeps working on either.)
    tracesSampler: (ctx) => {
      const target = ctx?.attributes?.["http.target"] ?? ctx?.attributes?.["url.path"] ?? "";
      if (ctx?.name?.includes("healthz") || String(target).includes("healthz")) return 0;
      return process.env.NODE_ENV === "production" ? 0.2 : 1.0;
    },
    beforeSend: (event, hint) => (isClientError(hint) ? null : scrubPii(event)),
    beforeBreadcrumb: (breadcrumb) => scrubBreadcrumb(breadcrumb),
  });
}
