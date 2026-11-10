#!/usr/bin/env bash
# One-time: prepare a Neon Postgres for the hosted demo (run before infra/gcp/deploy.sh).
#
#   GCP_PROJECT=my-project ./infra/neon/setup.sh
#
# Reads the Neon OWNER connection string (Neon console → Connect, pooling off) from
# $NEON_OWNER_URL_FILE (default .secrets/neon-owner-url, git-ignored). It is never
# printed; delete the file or reset that password in Neon afterwards.
#
# 1. Creates the same migrate/runtime role split as local dev, by running
#    docker/initdb/01-roles.sql as the Neon owner. The two role passwords are
#    generated here and live only in Secret Manager.
# 2. Copies the local dev database (app schema + sqitch registry) into Neon, so the
#    seeded personas and their already-approved PayPal subscriptions carry over.
#    Skipped when Neon already has the app's tables: a re-run never overwrites.
# 3. Stores DATABASE_URL (runtime role) and DB_MIGRATE_URL (migrate role) for Cloud
#    Run in Secret Manager as database-url / db-migrate-url.
set -euo pipefail

: "${GCP_PROJECT:?set GCP_PROJECT}"
OWNER_URL_FILE="${NEON_OWNER_URL_FILE:-.secrets/neon-owner-url}"
DB_NAME="beforeyougo"
OWNER_URL="$(tr -d '\r\n' <"$OWNER_URL_FILE")"
NEON_HOST="$(node -e 'console.log(new URL(process.argv[1]).hostname)' "$OWNER_URL")"

log() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
have_secret() { gcloud secrets describe "$1" --project "$GCP_PROJECT" >/dev/null 2>&1; }
put_secret() { # name; value on stdin (keeps it out of argv)
  if ! have_secret "$1"; then gcloud secrets create "$1" --replication-policy=automatic --project "$GCP_PROJECT" >/dev/null; fi
  gcloud secrets versions add "$1" --data-file=- --project "$GCP_PROJECT" >/dev/null
}
put_secret_if_changed() { # name, value: re-runs don't pile up billed versions
  if have_secret "$1" && [ "$(gcloud secrets versions access latest --secret "$1" --project "$GCP_PROJECT" 2>/dev/null)" = "$2" ]; then return; fi
  printf '%s' "$2" | put_secret "$1"
}

# Inside a Docker Sandbox there is no direct DNS/TCP to the internet: reach Neon
# through the HTTP proxy with a local CONNECT tunnel (TLS stays end to end).
NEON=(env)
if [ -n "${HTTPS_PROXY:-}" ] && ! getent hosts "$NEON_HOST" >/dev/null 2>&1; then
  TUNNEL_LOG="$(mktemp)"
  node scripts/dev/pg-proxy-tunnel.mjs "$NEON_HOST" 54331 >"$TUNNEL_LOG" 2>&1 &
  TUNNEL_PID=$!
  trap 'kill $TUNNEL_PID 2>/dev/null || true' EXIT
  for _ in $(seq 1 20); do grep -q ready "$TUNNEL_LOG" && break; sleep 0.5; done
  NEON=(env PGHOSTADDR=127.0.0.1 PGPORT=54331)
fi
export PGCONNECT_TIMEOUT=20

log "Role passwords (Secret Manager)"
have_secret db-migrate-password || openssl rand -hex 24 | tr -d '\n' | put_secret db-migrate-password
have_secret db-runtime-password || openssl rand -hex 24 | tr -d '\n' | put_secret db-runtime-password
MIGRATE_PW="$(gcloud secrets versions access latest --secret db-migrate-password --project "$GCP_PROJECT")"
RUNTIME_PW="$(gcloud secrets versions access latest --secret db-runtime-password --project "$GCP_PROJECT")"
MIGRATE_URL="postgresql://${DB_NAME}_migrate:${MIGRATE_PW}@${NEON_HOST}/${DB_NAME}?sslmode=require"
RUNTIME_URL="postgresql://${DB_NAME}_runtime:${RUNTIME_PW}@${NEON_HOST}/${DB_NAME}?sslmode=require"

log "Roles + database (docker/initdb/01-roles.sql as the Neon owner)"
if "${NEON[@]}" psql "$OWNER_URL" -Atc "SELECT 1 FROM pg_roles WHERE rolname = '${DB_NAME}_migrate'" | grep -q 1; then
  echo "roles already exist"
else
  # Neon's owner has CREATEROLE but is not a superuser, and since Postgres 16 that
  # only earns ADMIN on the roles it creates. SET + INHERIT (for this session's
  # CREATE ROLEs) lets it create the database and schema owned by the migrate role.
  PG_MIGRATE_PASSWORD="$MIGRATE_PW" PG_RUNTIME_PASSWORD="$RUNTIME_PW" "${NEON[@]}" \
    psql "$OWNER_URL" -v ON_ERROR_STOP=1 -q \
    -c "SET createrole_self_grant = 'set, inherit'" -f docker/initdb/01-roles.sql
fi

log "Copy the local dev database"
TABLES="$("${NEON[@]}" psql "$MIGRATE_URL" -Atc "SELECT count(*) FROM pg_tables WHERE schemaname = '${DB_NAME}'")"
if [ "$TABLES" != "0" ]; then
  echo "Neon already has ${TABLES} app tables: not copying (re-runs never overwrite)"
else
  LOCAL_PORT="$(grep -oE '^PG_PORT=.*' .env | cut -d= -f2)"
  WORK="$(mktemp -d)"
  PGPASSWORD="${LOCAL_MIGRATE_PASSWORD:-migrate}" pg_dump -h 127.0.0.1 -p "$LOCAL_PORT" \
    -U "${DB_NAME}_migrate" -d "$DB_NAME" -n "$DB_NAME" -n sqitch --no-owner --no-privileges -Fc -f "$WORK/local.dump"
  # 01-roles.sql already made the app schema (with the runtime role's DEFAULT
  # PRIVILEGES), so restore everything except its CREATE SCHEMA. Restoring as the
  # migrate role means those default grants cover every restored table.
  pg_restore -l "$WORK/local.dump" | grep -vE "^[0-9]+; [0-9]+ [0-9]+ SCHEMA - ${DB_NAME}( |$)" >"$WORK/toc.list"
  "${NEON[@]}" pg_restore --no-owner --no-privileges --single-transaction --exit-on-error \
    -L "$WORK/toc.list" -d "$MIGRATE_URL" "$WORK/local.dump"
  rm -rf "$WORK"
  echo "copied"
fi

log "Check the runtime role"
"${NEON[@]}" psql "$RUNTIME_URL" -At -F ' ' -c \
  "SELECT 'users', count(*) FROM \"user\" UNION ALL SELECT 'subscriptions', count(*) FROM subscription UNION ALL SELECT 'sessions', count(*) FROM retention_session"
if "${NEON[@]}" psql "$RUNTIME_URL" -Atc "CREATE TABLE ddl_probe (x int)" >/dev/null 2>&1; then
  "${NEON[@]}" psql "$RUNTIME_URL" -Atc "DROP TABLE ddl_probe" >/dev/null 2>&1 || true
  echo "FAIL: the runtime role can create tables; the role split did not apply" >&2
  exit 1
fi
echo "runtime role: DML only (CREATE TABLE refused) ✓"

log "Connection strings for Cloud Run (Secret Manager)"
# The app (node-postgres) verifies Neon's certificate; sqitch runs on the image's
# Debian libpq, which can't use the system CA store, so it encrypts without verifying.
put_secret_if_changed database-url "postgresql://${DB_NAME}_runtime:${RUNTIME_PW}@${NEON_HOST}/${DB_NAME}?sslmode=verify-full"
put_secret_if_changed db-migrate-url "$MIGRATE_URL"
echo "database-url and db-migrate-url are set. Next: DB_PROVIDER=neon ./infra/gcp/deploy.sh"
