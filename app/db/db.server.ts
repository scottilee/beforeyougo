// Single shared Postgres connection pool for the app.
//
// The app connects to its own Postgres as one application role (no per-user
// JWT). Authorization is enforced in the app layer (loaders/actions scope every
// query by the session user id) rather than via Postgres RLS — see
// app/auth/auth.ts and the route `queries.ts` files.
//
// Both Better Auth (app/auth/auth.server.ts) and app queries share this pool.

import { Pool, type PoolClient } from "pg";

import { logger } from "~/lib/logger.server";
import { instrumentQuery, registerPoolMetrics } from "~/lib/metrics.server";

// Default to the local Docker Postgres in dev/test so importing this module
// never throws just because .env is absent (the pool connects lazily, on the
// first query). Production MUST set DATABASE_URL explicitly — fail fast there.
// The RUNTIME role (DML only) provisioned by docker/initdb/01-roles.sql; Sqitch
// uses the migrate role via DB_MIGRATE_URL, never this one.
const DEFAULT_LOCAL_URL = "postgres://beforeyougo_runtime:runtime@127.0.0.1:5432/beforeyougo";

const url =
  process.env.DATABASE_URL ?? (process.env.NODE_ENV === "production" ? "" : DEFAULT_LOCAL_URL);

if (!url) {
  throw new Error(
    "Missing DATABASE_URL.\n" +
      "Set it to your Postgres connection string, e.g.\n\n" +
      "  DATABASE_URL=postgres://beforeyougo_runtime:runtime@127.0.0.1:5432/beforeyougo\n",
  );
}

// Size per process (DB_POOL_MAX, default 10) and how long a query waits for a
// free connection before failing (DB_CONNECT_TIMEOUT_MS, default 10 s) instead
// of queueing forever when the database is saturated. Keep
// (DB_POOL_MAX + dedicated clients) × processes under the runtime role's
// CONNECTION LIMIT (docker/initdb/01-roles.sql); blank values mean the default.
function poolInt(name: string, fallback: number): number {
  const v = Number(process.env[name]?.trim() || Number.NaN);
  return Number.isInteger(v) && v > 0 ? v : fallback;
}

export const pool = new Pool({
  connectionString: url,
  max: poolInt("DB_POOL_MAX", 10),
  connectionTimeoutMillis: poolInt("DB_CONNECT_TIMEOUT_MS", 10_000),
  // Idle connections don't keep a process that is shutting down alive.
  allowExitOnIdle: true,
});

// Second 'error' listener (registerPoolMetrics already attaches a counting one).
// A pooled connection can emit 'error' while idle — Postgres restarts, the network
// drops, or the DB host's DNS resolves transiently (`getaddrinfo EAI_AGAIN <host>`).
// These are transient and pg self-heals (discards the bad client; the next query
// dials fresh), so log at warn — visibility without Sentry noise.
pool.on("error", (err) => {
  logger.warn("pg pool: idle client error (connection dropped/unreachable)", { error: err });
});

// Prometheus timing for EVERY query (db_query_duration_seconds / db_query_errors_total).
//
// Queries reach Postgres by two paths: `pool.query(...)` (route queries.ts files,
// the metrics gauges) and a checked-out client's `client.query(...)` (Kysely —
// which is what Better Auth runs on — does `pool.connect()` and then queries the
// client directly). Wrapping only `pool.query` would miss every auth query, so we
// patch `query` on each client as the pool creates it: the 'connect' event fires
// once per new physical connection, and pg's own `pool.query` is implemented as
// connect -> client.query -> release, so one wrapper covers both paths with no
// double counting. The label is the leading SQL keyword only (instrumentQuery's
// `op`), never the SQL text — see the cardinality rule in metrics.server.ts.
pool.on("connect", instrumentClient);

type QueryArgs = unknown[];
type QueryCallback = (err: Error | null, res?: unknown) => void;

// `unknown` casts bridge pg's heavily overloaded query signature without `any`;
// the client's public `query` contract is preserved via the final cast.
function instrumentClient(client: PoolClient): void {
  const rawQuery = client.query.bind(client) as (...args: QueryArgs) => unknown;
  client.query = ((...args: QueryArgs) => {
    const first = args[0];
    // Submittable queries (pg-cursor / pg-query-stream) manage their own lifecycle
    // and return the submittable itself — pass them through untimed.
    if (first && typeof first === "object" && "submit" in first) return rawQuery(...args);
    const sqlText =
      typeof first === "string" ? first : ((first as { text?: string } | undefined)?.text ?? "");

    // Callback form (pg's pool.query uses it internally): promisify around the
    // callback so instrumentQuery can time it, then hand the result back.
    const last = args[args.length - 1];
    if (typeof last === "function") {
      const cb = last as QueryCallback;
      const rest = args.slice(0, -1);
      instrumentQuery(
        sqlText,
        () =>
          new Promise((resolve, reject) =>
            rawQuery(...rest, (err: Error | null, res: unknown) =>
              err ? reject(err) : resolve(res),
            ),
          ),
      ).then(
        (res) => cb(null, res),
        (err: Error) => cb(err),
      );
      return undefined;
    }

    // Promise form (Kysely, app code using a checked-out client).
    return instrumentQuery(sqlText, () => rawQuery(...args) as Promise<unknown>);
  }) as typeof client.query;
}

// Pool gauges (total/idle/waiting), the counting 'error' listener referenced
// above, and the users_total / active_sessions gauges for the App Overview.
registerPoolMetrics(pool);
