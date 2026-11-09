// Shared guard for dev-only scripts (seed-admin / seed-data / unseed-data).
//
// Seeding and unseeding write fake data and must NEVER touch a real database.
// We refuse on two independent signals so a single misconfiguration can't slip
// through:
//   1. NODE_ENV=production — the standard "this is the real deployment" flag.
//   2. A non-local DATABASE_URL host — even with NODE_ENV unset, we only ever
//      operate on a database running on this machine.

// The app connects as the RUNTIME role, which has DML only (docker/initdb/
// 01-roles.sql). Seeds that touch reference data or need DDL use the MIGRATE
// role instead — see assertDevMigrateUrl below.
export const DEFAULT_LOCAL_URL =
  "postgres://beforeyougo_runtime:runtime@127.0.0.1:5432/beforeyougo";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", ""]);

/**
 * Exit the process unless `url` is a well-formed URL pointing at this machine.
 * @param {string} label - script name, used in the refusal message.
 * @param {string} name - env var name, used in the refusal message.
 * @param {string} url - the connection URL to check.
 */
function assertLocalUrl(label, name, url) {
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    console.error(`${label}: refusing — ${name} is not a valid URL.`);
    process.exit(1);
  }
  if (!LOCAL_HOSTS.has(host)) {
    console.error(
      `${label}: refusing — ${name} host "${host}" is not local. ` +
        "Seeding is dev-only and only runs against a database on this machine.",
    );
    process.exit(1);
  }
}

/**
 * Exit the process unless we're clearly in a local dev environment.
 * @param {string} label - script name, used in the refusal message.
 * @returns {string} the resolved DATABASE_URL (runtime role) to connect with.
 */
export function assertDevEnvironment(label) {
  if (process.env.NODE_ENV === "production") {
    console.error(`${label}: refusing to run with NODE_ENV=production (dev-only).`);
    process.exit(1);
  }

  // `||` not `??`: a blank `DATABASE_URL=` line in .env must fall back too.
  const url = process.env.DATABASE_URL || DEFAULT_LOCAL_URL;
  assertLocalUrl(label, "DATABASE_URL", url);
  return url;
}

/**
 * Same guards, but resolves the MIGRATE connection (DB_MIGRATE_URL).
 *
 * Reference data that is deliberately read-only to the application role, or a
 * seed that needs DDL, must connect as the owner. Refusing outright when the
 * migrate URL is unset beats falling back to the runtime role and dying on a
 * permissions error halfway through a partial load — a half-seeded database is
 * harder to reason about than an unseeded one.
 *
 * @param {string} label - script name, used in the refusal message.
 * @returns {string} the resolved DB_MIGRATE_URL.
 */
export function assertDevMigrateUrl(label) {
  // Run the standard guards first, so the NODE_ENV and host checks apply here too.
  assertDevEnvironment(label);

  const url = process.env.DB_MIGRATE_URL;
  if (!url) {
    console.error(
      `${label}: DB_MIGRATE_URL is not set. This script writes what only the migrate\n` +
        "role may write. Start the database first: npm run db:local:up",
    );
    process.exit(1);
  }
  assertLocalUrl(label, "DB_MIGRATE_URL", url);
  return url;
}
