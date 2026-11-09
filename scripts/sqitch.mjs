// Shared sqitch wrapper — standardizes DB migration commands across apps.
//
// Resolves the DB target from the environment (DB_MIGRATE_URL, else DATABASE_URL,
// else DB_LOCAL_URL from the app's .env, else a local Postgres default), finds the sqitch project
// (./sqitch or repo root), and prepends libpq to PATH on macOS so the pg engine
// can find psql. Run it through Node's --env-file so secrets and the local URL
// come from .env:
//
//   node --env-file-if-exists=.env scripts/sqitch.mjs deploy --verify
//   node --env-file-if-exists=.env scripts/sqitch.mjs revert -y
//   node --env-file-if-exists=.env scripts/sqitch.mjs status
//   node --env-file-if-exists=.env scripts/sqitch.mjs verify
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { platform } from "node:os";

const [, , command, ...rest] = process.argv;

const COMMANDS = new Set(["deploy", "revert", "status", "verify", "log", "rework"]);
if (!command || !COMMANDS.has(command)) {
  console.error(`Usage: sqitch.mjs <${[...COMMANDS].join("|")}> [args]`);
  process.exit(1);
}

// Precedence: migrate URL -> runtime URL -> per-app local URL -> local Postgres default.
// DB_MIGRATE_URL comes first: migrations need the role that OWNS the objects,
// while DATABASE_URL deliberately carries the runtime role, which has DML only
// (docker/initdb/01-roles.sql). An app that can DROP TABLE at runtime has no
// migration story worth the name (SECURITY.md §8). The DATABASE_URL fallback
// keeps single-role setups (e.g. a remote DB reached via `DATABASE_URL=… npm run
// db:deploy`) working.
const raw =
  process.env.DB_MIGRATE_URL ||
  process.env.DATABASE_URL ||
  process.env.DB_LOCAL_URL ||
  "postgres://postgres:postgres@127.0.0.1:5432/postgres";
// Normalize any postgres URI into a sqitch pg target: db:pg://...
const target = `db:pg:${raw.replace(/^postgres(ql)?:/, "")}`;

// The sqitch project lives in ./sqitch for some apps, repo root for others.
const cwd = existsSync("sqitch/sqitch.conf") ? "sqitch" : ".";

const env = { ...process.env };
if (platform() === "darwin") {
  const libpq = "/opt/homebrew/opt/libpq/bin";
  if (existsSync(libpq)) env.PATH = `${libpq}:${env.PATH ?? ""}`;
}

const res = spawnSync("sqitch", [command, ...rest, target], { cwd, env, stdio: "inherit" });
if (res.error) {
  // Without this, a missing binary exits silently — and a silent `db:deploy`
  // reads as "nothing to deploy" while the migrations sit unapplied.
  console.error(`✖ Could not run sqitch: ${res.error.message}`);
  console.error(
    "  Install it first — Debian/Ubuntu: sudo apt-get install -y sqitch libdbd-pg-perl",
  );
  console.error("  macOS: brew install sqitch");
  process.exit(1);
}
process.exit(res.status ?? 1);
