#!/bin/sh
# Container entrypoint: apply DB migrations fail-closed, then exec the server.
#
# Fail-closed: `set -e` aborts startup on a failed migration, so a container
# never serves new code against an out-of-date schema. Sqitch is idempotent —
# already-deployed changes are skipped — so this is safe to run on every start
# (restarts and scale-ups; sqitch takes a registry lock so concurrent deploys
# serialize rather than collide).
#
# Invokes sqitch.mjs DIRECTLY rather than `npm run db:deploy` so the
# predb:deploy hook (scripts/db-sync-env.mjs, a local-dev convenience that
# rewrites .env from the running Docker Postgres) is skipped — it isn't wanted
# in a prod container and would otherwise need Docker available inside it.
set -e

# Fail fast instead of hanging forever when a migration can't take its lock.
# DDL (ALTER TABLE ...) needs ACCESS EXCLUSIVE, and ANY long-running session on
# that table blocks it indefinitely — including a query that outlived the
# container which issued it (Postgres keeps executing for an orphaned client).
# Without lock_timeout the entrypoint simply hangs: the container is "running"
# but never listens, and the deploy only notices when its healthcheck gives up
# with a bare "connection refused" that says nothing about the real cause.
#
# PGOPTIONS is read by libpq, so this reaches sqitch's psql session without
# editing a single migration. It bounds only the WAIT for a lock, never the work
# itself — a legitimately slow change is unaffected.
export PGOPTIONS="${PGOPTIONS:-} -c lock_timeout=${SQITCH_LOCK_TIMEOUT:-15s}"

echo "[entrypoint] Applying database migrations (sqitch deploy --verify)..."
# sqitch.mjs connects as the MIGRATE role via DB_MIGRATE_URL (falling back to
# DATABASE_URL for single-role setups). Both come from the container environment
# (injected by the deploy compose/orchestrator); --env-file-if-exists makes a
# missing .env a no-op. The app itself only ever sees the runtime DATABASE_URL.
#
# Bounded retry: a lock conflict is usually transient — the blocking session
# finishes, or a concurrent deploy releases sqitch's registry lock. Sqitch is
# idempotent, so re-running only re-attempts what didn't land. On the final
# failure this exits non-zero and startup aborts (same fail-closed behaviour),
# but with an error that names the cause instead of hanging.
attempt=1
while :; do
  if node --env-file-if-exists=.env scripts/sqitch.mjs deploy --verify; then
    break
  fi
  if [ "$attempt" -ge "${SQITCH_MAX_ATTEMPTS:-3}" ]; then
    echo "[entrypoint] Migrations FAILED after ${attempt} attempt(s); refusing to start." >&2
    echo "[entrypoint] If this was a lock timeout, another session holds a lock on the table being altered — check pg_stat_activity / pg_blocking_pids()." >&2
    exit 1
  fi
  echo "[entrypoint] Migration attempt ${attempt} failed; retrying in ${SQITCH_RETRY_DELAY:-10}s..." >&2
  attempt=$((attempt + 1))
  sleep "${SQITCH_RETRY_DELAY:-10}"
done
echo "[entrypoint] Migrations up to date."

# The server runs as the runtime role (DATABASE_URL) only: drop the migrate
# login before handing off, so the app process never holds the owner's password.
unset DB_MIGRATE_URL
# exec replaces this shell so SIGTERM reaches node directly for graceful shutdown.
exec "$@"
