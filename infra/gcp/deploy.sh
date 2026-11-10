#!/usr/bin/env bash
# Deploy BeforeYouGo (Kettle & Crumb demo) to Google Cloud Run + Cloud SQL.
#
# Idempotent: every step checks before it creates. Run it again after a code
# change and only the build + deploy steps do work.
#
#   GCP_PROJECT=my-project GCP_REGION=us-central1 ./infra/gcp/deploy.sh
#
# Required once, before the first run:
#   - a service account key at $GOOGLE_APPLICATION_CREDENTIALS (roles: Cloud Run
#     Admin, Cloud SQL Admin, Artifact Registry Administrator, Cloud Build Editor,
#     Secret Manager Admin, Service Usage Admin, Service Account User)
#   - two secrets whose values this script never sees — add them yourself:
#       gcloud secrets create paypal-client-secret --replication-policy=automatic
#       printf '%s' "$PAYPAL_SECRET" | gcloud secrets versions add paypal-client-secret --data-file=-
#       gcloud secrets create app-anthropic-api-key --replication-policy=automatic
#       printf '%s' "$ANTHROPIC_KEY" | gcloud secrets versions add app-anthropic-api-key --data-file=-
#     (or paste them in the Secret Manager console under those names)
#
# What it creates: Artifact Registry repo `apps`, Cloud SQL Postgres instance
# `beforeyougo-pg` (smallest tier) with the two-role setup from
# docker/initdb/01-roles.sql, generated secrets (auth, altcha, both DB URLs) in
# Secret Manager, a Cloud Run service `beforeyougo` with min 1 instance, and the
# PayPal webhook pointing at the service URL.
set -euo pipefail

: "${GCP_PROJECT:?set GCP_PROJECT}"
GCP_REGION="${GCP_REGION:-us-central1}"
SERVICE="${SERVICE:-beforeyougo}"
SQL_INSTANCE="${SQL_INSTANCE:-beforeyougo-pg}"
DB_NAME="beforeyougo"
REPO="apps"
PAYPAL_CLIENT_ID="${PAYPAL_CLIENT_ID:?set PAYPAL_CLIENT_ID (public id; the secret lives in Secret Manager)}"
PAYPAL_ENV="${PAYPAL_ENV:-sandbox}"
IMAGE="${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT}/${REPO}/${SERVICE}"
SHA="$(git rev-parse --short HEAD 2>/dev/null || date +%s)"

log() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
have_secret() { gcloud secrets describe "$1" --project "$GCP_PROJECT" >/dev/null 2>&1; }
put_secret() { # name, value (value via stdin to keep it out of argv)
  if ! have_secret "$1"; then gcloud secrets create "$1" --replication-policy=automatic --project "$GCP_PROJECT" >/dev/null; fi
  gcloud secrets versions add "$1" --data-file=- --project "$GCP_PROJECT" >/dev/null
}

log "Auth + project"
if [ -n "${GOOGLE_APPLICATION_CREDENTIALS:-}" ]; then
  gcloud auth activate-service-account --key-file "$GOOGLE_APPLICATION_CREDENTIALS" --quiet
fi
gcloud config set project "$GCP_PROJECT" --quiet
PROJECT_NUMBER="$(gcloud projects describe "$GCP_PROJECT" --format='value(projectNumber)')"
# Cloud Run's deterministic URL: known before the first deploy, so BETTER_AUTH_URL
# and the PayPal return URLs are right from the start.
SERVICE_URL="https://${SERVICE}-${PROJECT_NUMBER}.${GCP_REGION}.run.app"

log "APIs"
gcloud services enable run.googleapis.com sqladmin.googleapis.com artifactregistry.googleapis.com \
  cloudbuild.googleapis.com secretmanager.googleapis.com iam.googleapis.com --quiet

log "Artifact Registry"
gcloud artifacts repositories describe "$REPO" --location "$GCP_REGION" >/dev/null 2>&1 ||
  gcloud artifacts repositories create "$REPO" --repository-format=docker --location "$GCP_REGION" --quiet

log "Cloud SQL instance ($SQL_INSTANCE)"
if ! gcloud sql instances describe "$SQL_INSTANCE" >/dev/null 2>&1; then
  gcloud sql instances create "$SQL_INSTANCE" --database-version=POSTGRES_17 --tier=db-f1-micro \
    --region "$GCP_REGION" --storage-size=10 --availability-type=zonal --quiet
fi
CONN="$(gcloud sql instances describe "$SQL_INSTANCE" --format='value(connectionName)')"

# Passwords for the three Postgres logins live only in Secret Manager.
if ! have_secret db-admin-password; then openssl rand -hex 24 | tr -d '\n' | put_secret db-admin-password; fi
if ! have_secret db-migrate-password; then openssl rand -hex 24 | tr -d '\n' | put_secret db-migrate-password; fi
if ! have_secret db-runtime-password; then openssl rand -hex 24 | tr -d '\n' | put_secret db-runtime-password; fi
ADMIN_PW="$(gcloud secrets versions access latest --secret db-admin-password)"
MIGRATE_PW="$(gcloud secrets versions access latest --secret db-migrate-password)"
RUNTIME_PW="$(gcloud secrets versions access latest --secret db-runtime-password)"
gcloud sql users set-password postgres --instance "$SQL_INSTANCE" --password "$ADMIN_PW" --quiet

log "Database roles (docker/initdb/01-roles.sql via Cloud SQL Auth Proxy)"
PROXY="${CLOUD_SQL_PROXY:-./infra/gcp/.cloud-sql-proxy}"
if [ ! -x "$PROXY" ]; then
  ARCH="$(uname -m)"; case "$ARCH" in x86_64) ARCH=amd64;; aarch64|arm64) ARCH=arm64;; esac
  OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
  curl -fsSL -o "$PROXY" "https://storage.googleapis.com/cloud-sql-connectors/cloud-sql-proxy/v2.14.3/cloud-sql-proxy.${OS}.${ARCH}"
  chmod +x "$PROXY"
fi
"$PROXY" --port 54329 "$CONN" >/tmp/cloud-sql-proxy.log 2>&1 &
PROXY_PID=$!
trap 'kill $PROXY_PID 2>/dev/null || true' EXIT
for _ in $(seq 1 30); do grep -q "ready for new connections" /tmp/cloud-sql-proxy.log && break; sleep 1; done
if ! PGPASSWORD="$ADMIN_PW" psql -h 127.0.0.1 -p 54329 -U postgres -d postgres -Atc "SELECT 1 FROM pg_roles WHERE rolname = '${DB_NAME}_migrate'" | grep -q 1; then
  PG_MIGRATE_PASSWORD="$MIGRATE_PW" PG_RUNTIME_PASSWORD="$RUNTIME_PW" PGPASSWORD="$ADMIN_PW" \
    psql -v ON_ERROR_STOP=1 -h 127.0.0.1 -p 54329 -U postgres -d postgres -f docker/initdb/01-roles.sql
else
  echo "roles already exist"
fi
kill $PROXY_PID 2>/dev/null || true; trap - EXIT

log "App secrets"
# Cloud Run reaches Cloud SQL over a unix socket; pg and sqitch both accept host= in the query.
printf '%s' "postgres://${DB_NAME}_runtime:${RUNTIME_PW}@/${DB_NAME}?host=/cloudsql/${CONN}" | put_secret database-url
printf '%s' "postgres://${DB_NAME}_migrate:${MIGRATE_PW}@/${DB_NAME}?host=/cloudsql/${CONN}" | put_secret db-migrate-url
have_secret better-auth-secret || openssl rand -base64 32 | tr -d '\n' | put_secret better-auth-secret
have_secret altcha-hmac-secret || openssl rand -hex 32 | tr -d '\n' | put_secret altcha-hmac-secret
for s in paypal-client-secret app-anthropic-api-key; do
  have_secret "$s" || { echo "MISSING secret '$s' — create it (see header) and re-run."; exit 1; }
done
RUNTIME_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
for s in database-url db-migrate-url better-auth-secret altcha-hmac-secret paypal-client-secret app-anthropic-api-key; do
  gcloud secrets add-iam-policy-binding "$s" --member "serviceAccount:${RUNTIME_SA}" --role roles/secretmanager.secretAccessor --quiet >/dev/null
done
gcloud projects add-iam-policy-binding "$GCP_PROJECT" --member "serviceAccount:${RUNTIME_SA}" --role roles/cloudsql.client --quiet >/dev/null

log "Build image ${IMAGE}:${SHA} (Cloud Build)"
gcloud builds submit --tag "${IMAGE}:${SHA}" --quiet .

log "Deploy Cloud Run service ${SERVICE}"
ENV_VARS="NODE_ENV=production,BETTER_AUTH_URL=${SERVICE_URL},PAYPAL_ENV=${PAYPAL_ENV},PAYPAL_CLIENT_ID=${PAYPAL_CLIENT_ID}"
ENV_VARS="${ENV_VARS},PAYPAL_PLAN_BASIC_ID=${PAYPAL_PLAN_BASIC_ID:?set PAYPAL_PLAN_BASIC_ID},PAYPAL_PLAN_PREMIUM_ID=${PAYPAL_PLAN_PREMIUM_ID:?set PAYPAL_PLAN_PREMIUM_ID}"
ENV_VARS="${ENV_VARS},NOTIFY_EMAIL_TRANSPORT=${NOTIFY_EMAIL_TRANSPORT:-demo},DEMO_MODE=1,TRUSTED_PROXY_HOPS=1,COMMIT_SHA=${SHA}"
[ -n "${PAYPAL_WEBHOOK_ID:-}" ] && ENV_VARS="${ENV_VARS},PAYPAL_WEBHOOK_ID=${PAYPAL_WEBHOOK_ID}"
[ -n "${EMAIL_FROM:-}" ] && ENV_VARS="${ENV_VARS},EMAIL_FROM=${EMAIL_FROM}"
SECRETS="DATABASE_URL=database-url:latest,DB_MIGRATE_URL=db-migrate-url:latest,BETTER_AUTH_SECRET=better-auth-secret:latest"
SECRETS="${SECRETS},ALTCHA_HMAC_SECRET=altcha-hmac-secret:latest,PAYPAL_CLIENT_SECRET=paypal-client-secret:latest,APP_ANTHROPIC_API_KEY=app-anthropic-api-key:latest"
have_secret maileroo-api-key && SECRETS="${SECRETS},MAILEROO_API_KEY=maileroo-api-key:latest"
gcloud run deploy "$SERVICE" --image "${IMAGE}:${SHA}" --region "$GCP_REGION" --platform managed \
  --allow-unauthenticated --port 3000 --min-instances 1 --max-instances 3 --cpu-boost \
  --add-cloudsql-instances "$CONN" --set-env-vars "$ENV_VARS" --set-secrets "$SECRETS" --quiet

echo
echo "Deployed: ${SERVICE_URL}"
echo "Next: ./infra/gcp/paypal-webhook.sh ${SERVICE_URL}   # registers the webhook and sets PAYPAL_WEBHOOK_ID"
