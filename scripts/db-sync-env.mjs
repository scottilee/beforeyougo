// Pre-step for the dev/db scripts: keep .env's PG_PORT + DATABASE_URL +
// DB_MIGRATE_URL in agreement with the postgres container Docker is ACTUALLY
// running, so a stale literal in .env (e.g. reset back to 5432, now owned by
// another app) can't point the app at the wrong database. Runs as a `pre*` hook
// before `dev`, `db:deploy`, etc.
//
// States, warn-only (it never starts containers):
//   0. DATABASE_URL set to a REMOTE host (e.g. `DATABASE_URL=…@vps npm run
//      db:deploy`) → not our local container; do nothing, exit 0.
//   1. Container running     → rewrite .env from the live published port, exit 0.
//   2. No Docker / no compose → prod or non-Docker host: trust the existing
//      DATABASE_URL literal, say nothing, exit 0.
//   3. Docker present, container down → print how to start it and exit non-zero
//      so the calling script (e.g. `npm run dev`) aborts loudly.
//
// `--optional` downgrades state 3 to a warning (exit 0). Use it only for a caller
// that genuinely tolerates a missing database — e.g. a UI-first phase where every
// screen renders from fixtures. A dev server that reads Postgres on every request
// is NOT such a caller: it would serve 500s, which is far more confusing than
// refusing to start.

import { existsSync } from "node:fs";
import {
  runningPort,
  dockerAvailable,
  writeEnvVars,
  urlFor,
  migrateUrlFor,
} from "./db-local-lib.mjs";

// An explicit DATABASE_URL in the environment targets a specific database. If it
// points anywhere other than localhost, the caller is operating on a remote/prod
// DB (e.g. deploying schema to a VPS) — never gate that on the local Docker
// container. This script runs WITHOUT --env-file, so process.env.DATABASE_URL is
// only set when the caller exported it explicitly, not from .env.
const override = process.env.DATABASE_URL;
if (override) {
  let host;
  try {
    host = new URL(override).hostname;
  } catch {
    host = null;
  }
  if (host && !["127.0.0.1", "localhost", "::1"].includes(host)) process.exit(0);
}

const port = runningPort();
if (port) {
  // Both URLs track the live port — a stale migrate URL would send `db:deploy`
  // at whatever else is bound to the old one.
  writeEnvVars({
    PG_PORT: String(port),
    DATABASE_URL: urlFor(port),
    DB_MIGRATE_URL: migrateUrlFor(port),
  });
  process.exit(0);
}

// Container is not running. If this isn't a local Docker setup at all, leave the
// existing env alone — DATABASE_URL points at a real DB we don't manage. Accept
// any of Compose's standard file names (apps use compose.yaml or docker-compose.yml).
const hasCompose = [
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
].some((f) => existsSync(f));
if (!dockerAvailable() || !hasCompose) {
  process.exit(0);
}

const optional = process.argv.includes("--optional");

console.error(
  [
    "",
    optional
      ? "› Postgres container is not running — continuing without a database."
      : "✖ Postgres container is not running.",
    "  Start it first:  npm run db:local:up",
    "  Then apply migrations (first time only):  npm run db:deploy",
    "",
  ].join("\n"),
);
process.exit(optional ? 0 : 1);
