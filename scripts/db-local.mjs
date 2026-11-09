// Local Postgres helper — brings up this app's Postgres container on a host port
// that is GUARANTEED not to collide with other apps' databases, and persists the
// choice so the app and Docker Compose always agree.
//
//   node scripts/db-local.mjs up     # pick a free port, write .env, start PG
//   node scripts/db-local.mjs down   # stop the container (keeps the volume)
//
// How the port is chosen (not random — deterministic and collision-free):
//   1. If our postgres container is already running, reuse its published port.
//   2. Else prefer the PG_PORT already in .env if it's free.
//   3. Else probe upward from 5432 for the first free port — naturally skipping
//      other local Postgres stacks (543xx), other apps, anything already bound.
// The chosen port is written to .env as PG_PORT plus a matching DATABASE_URL
// (runtime role, what the app connects as) and DB_MIGRATE_URL (migrate role,
// what Sqitch connects as) — the single source both this script's
// `docker compose` and the app (`--env-file`) read.

import {
  compose,
  pickPort,
  writeEnvVars,
  urlFor,
  migrateUrlFor,
  rolesProvisioned,
  ENV_FILE,
} from "./db-local-lib.mjs";

const cmd = process.argv[2] ?? "up";

if (cmd === "down") {
  process.exit(compose(["down"]).status ?? 1);
}

if (cmd !== "up") {
  console.error(`Usage: db-local.mjs <up|down>`);
  process.exit(1);
}

const port = await pickPort();
writeEnvVars({
  PG_PORT: String(port),
  DATABASE_URL: urlFor(port),
  DB_MIGRATE_URL: migrateUrlFor(port),
});
console.log(`Postgres host port: ${port}`);
console.log(`Runtime + migrate URLs written to ${ENV_FILE}`);
// --wait blocks until the healthcheck passes, so a `db:deploy` right after this
// never races the server's startup.
const res = compose(["up", "-d", "--wait", "postgres"], { PG_PORT: String(port) });
if (res.status !== 0) process.exit(res.status ?? 1);

// The roles come from docker/initdb/01-roles.sql, which only runs on an empty
// data directory. A volume created before the role split keeps its old single
// `app` superuser, and nothing else would explain the "role does not exist"
// errors that follow — so say so here, where the fix is obvious.
if (rolesProvisioned() === false) {
  console.error(
    [
      "",
      "✖ This Postgres volume predates the migrate/runtime role split: the",
      "  beforeyougo_migrate / beforeyougo_runtime roles are missing.",
      "  Recreate it (local dev data is lost):  docker compose down -v && npm run db:local:up",
      "",
    ].join("\n"),
  );
  process.exit(1);
}
