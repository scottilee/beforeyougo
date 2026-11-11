// Prometheus metrics seam — the metrics analog of logger.server.ts.
//
// Centralizes every counter/gauge/histogram so call sites stay one-liners and
// can't typo a label. Collection is ALWAYS ON (prom-client is cheap); what's
// gated is the /metrics ROUTE (app/routes/metrics.ts), which only serves when
// PROMETHEUS_METRICS_TOKEN is set. So a dormant deploy still accumulates counts cheaply.
//
// Scrape it with Prometheus (see the observability stack's `apps` job):
//   rate(http_request_duration_seconds_count[1m])
//   sum by (action) (rate(domain_actions_total[5m]))
//
// CARDINALITY RULE: never label by user id, email, IP, full URL path, SQL text,
// or error message — only fixed enums (matched route id, action name, outcome).

import { Counter, Gauge, Histogram, collectDefaultMetrics, register } from "prom-client";
import type { Pool } from "pg";

// Metric names are UNPREFIXED (canonical, e.g. http_request_duration_seconds) — do
// NOT add an app-name prefix. The shared observability stack distinguishes apps by
// the `app`/`env` labels Prometheus attaches at scrape time, and the shared recording
// rules + "App Overview" dashboard query these canonical names; a prefix silently
// breaks every custom-metric panel.

if (!register.getSingleMetric("process_cpu_seconds_total")) {
  collectDefaultMetrics({ register });
}

function getOrCreate<T>(name: string, make: () => T): T {
  return (register.getSingleMetric(name) as T) ?? make();
}

export const httpRequestDuration = getOrCreate(
  "http_request_duration_seconds",
  () =>
    new Histogram({
      name: "http_request_duration_seconds",
      help: "SSR request duration (time to first byte) by matched route",
      labelNames: ["method", "route", "status"] as const,
      buckets: [0.01, 0.05, 0.1, 0.3, 0.5, 1, 2, 5],
      registers: [register],
    }),
);

export const httpRequestsInFlight = getOrCreate(
  "http_requests_in_flight",
  () =>
    new Gauge({
      name: "http_requests_in_flight",
      help: "SSR requests currently being rendered",
      registers: [register],
    }),
);

// Request counter feeding the "App Overview" request-rate and 5xx-error-ratio panels
// (and the app:http_request_error_ratio:rate5m recording rule). Incremented per SSR
// request in entry.server.tsx with the same low-cardinality labels as the histogram.
export const httpRequestsTotal = getOrCreate(
  "http_requests_total",
  () =>
    new Counter({
      name: "http_requests_total",
      help: "SSR requests handled, by matched route, method, and status",
      labelNames: ["method", "route", "status"] as const,
      registers: [register],
    }),
);

const appErrors = getOrCreate(
  "app_errors_total",
  () =>
    new Counter({
      name: "app_errors_total",
      help: "Server-side errors reported to the error tracker",
      labelNames: ["route", "status"] as const,
      registers: [register],
    }),
);

export const dbQueryDuration = getOrCreate(
  "db_query_duration_seconds",
  () =>
    new Histogram({
      name: "db_query_duration_seconds",
      help: "Postgres query duration by coarse operation",
      labelNames: ["op"] as const,
      buckets: [0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 2],
      registers: [register],
    }),
);

const dbQueryErrors = getOrCreate(
  "db_query_errors_total",
  () =>
    new Counter({
      name: "db_query_errors_total",
      help: "Postgres queries that threw",
      labelNames: ["op"] as const,
      registers: [register],
    }),
);

const dbPoolErrors = getOrCreate(
  "db_pool_errors_total",
  () =>
    new Counter({
      name: "db_pool_errors_total",
      help: "Idle-client errors emitted by the pg pool",
      registers: [register],
    }),
);

// Bounded outbound-notification category (the `type` label). Distinguishes WHICH
// message was sent — OTP vs magic-link vs a password-reset — without ever labeling
// by subject/recipient (that would blow up cardinality and leak PII). Keep this a
// closed enum: add a case here before using a new value at a call site.
export const OUTBOUND_TYPES = [
  "otp",
  "magic_link",
  "email_verification",
  "password_reset",
  "email_change",
  "welcome",
  "other",
] as const;

export type OutboundType = (typeof OUTBOUND_TYPES)[number];

export const outboundDuration = getOrCreate(
  "outbound_duration_seconds",
  () =>
    new Histogram({
      name: "outbound_duration_seconds",
      help: "Outbound notification send duration",
      labelNames: ["channel", "provider", "outcome", "type"] as const,
      buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
      registers: [register],
    }),
);

const rateLimitEvents = getOrCreate(
  "rate_limit_events_total",
  () =>
    new Counter({
      name: "rate_limit_events_total",
      help: "Rate-limit checks by limiter name and outcome",
      labelNames: ["name", "outcome"] as const,
      registers: [register],
    }),
);

const domainActions = getOrCreate(
  "domain_actions_total",
  () =>
    new Counter({
      name: "domain_actions_total",
      help: "Mutating user actions by action and outcome",
      labelNames: ["action", "outcome"] as const,
      registers: [register],
    }),
);

// Authentication events feeding the "App Overview" auth panels and the
// app:auth_login_failure_ratio:rate5m recording rule. Emitted from recordDomainAction
// below (the auth actions already have a single seam) so there's one place to update.
// `method` is the provider — "password" here (email + password); other apps set
// email_otp / magic_link / social_* when they add those plugins.
const authEvents = getOrCreate(
  "auth_events_total",
  () =>
    new Counter({
      name: "auth_events_total",
      help: "Authentication events by type, method, and result",
      labelNames: ["event", "method", "result"] as const,
      registers: [register],
    }),
);

getOrCreate("build_info", () => {
  const g = new Gauge({
    name: "build_info",
    help: "Build/version info (value is always 1)",
    labelNames: ["version", "commit"] as const,
    registers: [register],
  });
  g.set(
    {
      version: process.env.npm_package_version ?? process.env.APP_VERSION ?? "unknown",
      commit: process.env.COMMIT_SHA ?? "unknown",
    },
    1,
  );
  return g;
});

// External dependency (I/O) latency + errors — object storage (Garage/S3),
// third-party HTTP APIs (Anthropic, Maileroo…), etc. Wrap each external call with
// instrumentDependency() so every hop BEYOND Postgres (which has its own db_*
// metrics) is visible with latency + error rate.
export const dependencyDuration = getOrCreate(
  "dependency_request_duration_seconds",
  () =>
    new Histogram({
      name: "dependency_request_duration_seconds",
      help: "External dependency call duration by dependency, operation, and outcome",
      labelNames: ["dependency", "op", "outcome"] as const,
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5],
      registers: [register],
    }),
);

// Cache hit/miss/error — for READ-THROUGH caches (e.g. cached upstream API
// responses). Apps with no such cache never call recordCacheOp, so it stays inert
// there (a labeled counter emits no series until first incremented).
const cacheOps = getOrCreate(
  "cache_operations_total",
  () =>
    new Counter({
      name: "cache_operations_total",
      help: "Cache operations by op and result (hit/miss/ok/error)",
      labelNames: ["op", "result"] as const,
      registers: [register],
    }),
);

// Mutating user actions worth counting. The members below are the ones every app
// in the fleet has by virtue of shipping auth + a profile; EXTEND this union with
// your own domain verbs (e.g. "board_create", "review_publish") rather than
// passing free-form strings — the union is what keeps the `action` label a closed,
// low-cardinality enum.
export type DomainAction =
  | "signin"
  | "signup"
  | "logout"
  | "password_reset_request"
  | "password_reset_complete"
  | "profile_update"
  | "admin_action"
  // Retention (BeforeYouGo): a cancel flow opened, a remedy executed, a cancel executed,
  // a PayPal webhook handled.
  | "retention_start"
  | "retention_remedy"
  | "retention_cancel"
  | "webhook_receive"
  // A discount's cycles ran out and the regular price was restored on PayPal.
  | "discount_restore"
  // Win-back reminders: scheduled (opt-in), sent, redeemed on a new subscription.
  | "winback_schedule"
  | "winback_send"
  | "winback_redeem";

export type DomainOutcome = "success" | "validation_error" | "error" | "blocked";

// Canonical auth-funnel events emitted to auth_events_total (drives the auth panels
// + app:auth_login_failure_ratio:rate5m, which keys on event="login"). Covers the
// full funnel: login/signup/logout, password reset, and email verification.
export type AuthEvent =
  | "login"
  | "signup"
  | "logout"
  | "password_reset_request"
  | "password_reset_complete"
  | "email_verification";

// Emit an auth event directly — used for events with no domain-action seam (e.g.
// email verification, recorded from the Better Auth callbacks). `method` is the
// provider ("password", "email_otp", …); `result` is success/failure (or "sent" for
// the email-verification send stage).
export function recordAuthEvent(event: AuthEvent, method: string, result: string): void {
  authEvents.inc({ event, method, result });
}

// Auth-related domain actions also emit auth_events_total. Any non-success outcome
// (blocked / validation_error / error) is a `failure`.
const AUTH_EVENT: Partial<Record<DomainAction, AuthEvent>> = {
  signin: "login",
  signup: "signup",
  logout: "logout",
  password_reset_request: "password_reset_request",
  password_reset_complete: "password_reset_complete",
};

export function recordDomainAction(action: DomainAction, outcome: DomainOutcome): void {
  domainActions.inc({ action, outcome });
  const event = AUTH_EVENT[action];
  if (event) {
    recordAuthEvent(event, "password", outcome === "success" ? "success" : "failure");
  }
}

export function recordRateLimit(name: string, allowed: boolean): void {
  rateLimitEvents.inc({ name, outcome: allowed ? "allowed" : "blocked" });
}

export function recordOutbound(
  channel: "email" | "sms",
  provider: string,
  outcome: "success" | "error",
  seconds: number,
  type: OutboundType = "other",
): void {
  outboundDuration.observe({ channel, provider, outcome, type }, seconds);
}

// prom-client creates a labeled histogram child LAZILY, on the first observe() for
// that label set. So the series springs into existence already at 1 and Prometheus
// never sees the 0 -> 1 step, which is the step rate()/increase() measure. On a
// high-volume metric that's an off-by-one on the first sample; on transactional
// email — where a send is typically the first of its (provider, outcome, type) — it
// hides the send entirely, so the Email Overview dashboard reads 0 forever.
//
// Pre-creating the children at zero fixes both that and process restarts: the series
// is present from boot, so a restart reads as a counter reset (which increase()
// handles) rather than a series that vanishes and reappears at 1.
//
// Safe on cardinality: outcome has 2 values and OUTBOUND_TYPES is a closed enum, so
// this is at most 2 * types.length series per (channel, provider).
export function zeroOutbound(
  channel: "email" | "sms",
  provider: string,
  types: readonly OutboundType[] = OUTBOUND_TYPES,
): void {
  for (const outcome of ["success", "error"] as const) {
    for (const type of types) {
      outboundDuration.zero({ channel, provider, outcome, type });
    }
  }
}

export function recordAppError(route: string, status: number): void {
  appErrors.inc({ route: route || "unknown", status: String(status) });
}

// Time an external dependency call and record its outcome. Mirrors instrumentQuery
// (which is Postgres-specific) for every OTHER external hop: object storage, HTTP
// APIs. `dependency` + `op` must be bounded enums (e.g. "s3"/"put"), never a
// key, URL, or id.
export async function instrumentDependency<T>(
  dependency: string,
  op: string,
  run: () => Promise<T>,
): Promise<T> {
  const end = dependencyDuration.startTimer({ dependency, op });
  try {
    const result = await run();
    end({ outcome: "success" });
    return result;
  } catch (e) {
    end({ outcome: "error" });
    throw e;
  }
}

// Record a cache operation. For reads use result "hit"/"miss" (and "error" on a
// backend failure); for writes/deletes use "ok"/"error".
export function recordCacheOp(op: string, result: "hit" | "miss" | "ok" | "error"): void {
  cacheOps.inc({ op, result });
}

function queryOp(sql: string): string {
  const word = sql.trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";
  return ["select", "insert", "update", "delete", "with", "begin", "commit"].includes(word)
    ? word
    : "other";
}

export async function instrumentQuery<T>(sql: string, run: () => Promise<T>): Promise<T> {
  const op = queryOp(sql);
  const end = dbQueryDuration.startTimer({ op });
  try {
    const result = await run();
    end();
    return result;
  } catch (e) {
    end();
    dbQueryErrors.inc({ op });
    throw e;
  }
}

let poolRef: Pool | null = null;

export function registerPoolMetrics(pool: Pool): void {
  poolRef = pool;
  pool.on("error", () => dbPoolErrors.inc());

  getOrCreate("db_pool_total", () => {
    const g = new Gauge({
      name: "db_pool_total",
      help: "Total clients in the pg pool",
      registers: [register],
      collect() {
        if (poolRef) this.set(poolRef.totalCount);
      },
    });
    return g;
  });
  getOrCreate("db_pool_idle", () => {
    const g = new Gauge({
      name: "db_pool_idle",
      help: "Idle clients in the pg pool",
      registers: [register],
      collect() {
        if (poolRef) this.set(poolRef.idleCount);
      },
    });
    return g;
  });
  getOrCreate("db_pool_waiting", () => {
    const g = new Gauge({
      name: "db_pool_waiting",
      help: "Requests waiting for a pg client",
      registers: [register],
      collect() {
        if (poolRef) this.set(poolRef.waitingCount);
      },
    });
    return g;
  });

  getOrCreate("users_total", () => {
    const g = new Gauge({
      name: "users_total",
      help: "Registered users",
      registers: [register],
      async collect() {
        try {
          const { rows } = await poolRef!.query<{ n: string }>(`SELECT count(*) AS n FROM "user"`);
          this.set(Number(rows[0]?.n ?? 0));
        } catch {
          // best-effort — never let a scrape error the app
        }
      },
    });
    return g;
  });
  getOrCreate("active_sessions", () => {
    const g = new Gauge({
      name: "active_sessions",
      help: "Sessions not yet expired",
      registers: [register],
      async collect() {
        try {
          const { rows } = await poolRef!.query<{ n: string }>(
            `SELECT count(*) AS n FROM "session" WHERE "expiresAt" > now()`,
          );
          this.set(Number(rows[0]?.n ?? 0));
        } catch {
          // best-effort — never let a scrape error the app
        }
      },
    });
    return g;
  });
}

export const metricsRegistry = register;

export function renderMetrics(): Promise<string> {
  return register.metrics();
}
