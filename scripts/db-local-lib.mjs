// Shared helpers for the local Postgres tooling (db-local.mjs + db-sync-env.mjs).
//
// The host port our postgres container publishes is the SINGLE source of truth —
// `docker compose port` resolves it from the running container, scoped to this
// app's compose project, so sibling apps on other ports never interfere. These
// helpers read/pick that port and keep .env in agreement with it.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import net from "node:net";

import { parseEnvFile } from "./env-file.mjs";

export const HOST = "127.0.0.1";
export const BASE_PORT = 5432;
export const ENV_FILE = ".env";

export function compose(args, extraEnv = {}) {
  return spawnSync("docker", ["compose", ...args], {
    stdio: "inherit",
    env: { ...process.env, ...extraEnv },
  });
}

// True if the Docker CLI + Compose plugin are usable on this machine. Lets the
// caller tell "container is down" (local dev) apart from "no Docker at all"
// (prod / CI), where we must NOT try to manage containers.
export function dockerAvailable() {
  const r = spawnSync("docker", ["compose", "version"], { stdio: "ignore" });
  return r.status === 0;
}

// The host port our postgres container currently publishes, or null if it's down.
export function runningPort() {
  const r = spawnSync("docker", ["compose", "port", "postgres", "5432"], { encoding: "utf8" });
  if (r.status !== 0 || !r.stdout) return null;
  const m = r.stdout.trim().match(/:(\d+)\s*$/);
  return m ? Number(m[1]) : null;
}

// True if nothing is listening on the port (connection refused => free).
export function portFree(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: HOST, port });
    const done = (free) => {
      socket.destroy();
      resolve(free);
    };
    socket.setTimeout(600);
    socket.once("connect", () => done(false));
    socket.once("timeout", () => done(true));
    socket.once("error", () => resolve(true));
  });
}

export function readEnv() {
  if (!existsSync(ENV_FILE)) return {};
  return parseEnvFile(readFileSync(ENV_FILE, "utf8"));
}

// Set/replace a key in .env in place (creating .env from .env.example if needed).
export function writeEnvVars(vars) {
  if (!existsSync(ENV_FILE) && existsSync(".env.example")) copyFileSync(".env.example", ENV_FILE);
  let text = existsSync(ENV_FILE) ? readFileSync(ENV_FILE, "utf8") : "";
  for (const [key, value] of Object.entries(vars)) {
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, "m");
    text = re.test(text)
      ? text.replace(re, line)
      : `${text}${text.endsWith("\n") || !text ? "" : "\n"}${line}\n`;
  }
  writeFileSync(ENV_FILE, text);
}

// Two URLs, two roles — see docker/initdb/01-roles.sql. The app connects as the
// runtime role (DML only, never DDL); Sqitch connects as the migrate role, which
// owns the schema and its objects. Passwords are the local-only fixtures from
// that file.
export const DB_NAME = "beforeyougo";
export const RUNTIME_ROLE = `${DB_NAME}_runtime`;
export const MIGRATE_ROLE = `${DB_NAME}_migrate`;

export function urlFor(port) {
  return `postgres://${RUNTIME_ROLE}:runtime@${HOST}:${port}/${DB_NAME}`;
}

export function migrateUrlFor(port) {
  return `postgres://${MIGRATE_ROLE}:migrate@${HOST}:${port}/${DB_NAME}`;
}

// True once the running container has the app roles from docker/initdb/01-roles.sql.
// initdb scripts only run on an EMPTY data directory, so a volume created before
// the role split (single `app` superuser) silently lacks them — every connection
// then fails with "role … does not exist". Returns null if the check itself
// could not run (container not ready), so callers can tell "no" from "unknown".
export function rolesProvisioned() {
  const r = spawnSync(
    "docker",
    [
      "compose",
      "exec",
      "-T",
      "postgres",
      "psql",
      "-U",
      "postgres",
      "-tAc",
      `SELECT count(*) FROM pg_roles WHERE rolname IN ('${RUNTIME_ROLE}', '${MIGRATE_ROLE}')`,
    ],
    { encoding: "utf8" },
  );
  if (r.status !== 0) return null;
  return r.stdout.trim() === "2";
}

export async function pickPort() {
  const existing = runningPort();
  if (existing) return existing; // container already up — reuse its port

  const preferred = Number(readEnv().PG_PORT) || BASE_PORT;
  if (await portFree(preferred)) return preferred;

  for (let port = BASE_PORT; port < BASE_PORT + 200; port++) {
    if (await portFree(port)) return port;
  }
  throw new Error("No free port found in range");
}
