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
#     Secret Manager Admin, Service Usage Admin, Service Account User, Storage
#     Admin [Cloud Build's upload bucket], Project IAM Admin [the grants below])
#   - billing linked to the project (APIs like Cloud SQL refuse to enable without it)
#   - two secrets whose values this script never sees — add them yourself:
#       gcloud secrets create paypal-client-secret --replication-policy=automatic
#       printf '%s' "$PAYPAL_SECRET" | gcloud secrets versions add paypal-client-secret --data-file=-
#       gcloud secrets create app-anthropic-api-key --replication-policy=automatic
#       printf '%s' "$ANTHROPIC_KEY" | gcloud secrets versions add app-anthropic-api-key --data-file=-
#     (or paste them in the Secret Manager console under those names)
#
# Database (DB_PROVIDER):
#   neon (default)  a Neon Postgres prepared once by infra/neon/setup.sh, which
#                   stores database-url / db-migrate-url in Secret Manager. Free
#                   plan, sleeps when idle.
#   cloudsql        a Cloud SQL instance `beforeyougo-pg` (db-f1-micro) created and
#                   bootstrapped here (~$9-10/month, the only fixed cost). Stopping it
#                   saves almost nothing (a stopped instance still pays for its IP
#                   and storage); delete the project to stop charges.
#
# What it creates: Artifact Registry repo `apps` (pruned to the two newest images),
# generated secrets (auth, altcha) in Secret Manager, and a Cloud Run service
# `beforeyougo` that scales to zero and bills only while serving, so at demo traffic
# it stays inside the free tier.
set -euo pipefail

: "${GCP_PROJECT:?set GCP_PROJECT}"
GCP_REGION="${GCP_REGION:-us-west1}"
SERVICE="${SERVICE:-beforeyougo}"
SQL_INSTANCE="${SQL_INSTANCE:-beforeyougo-pg}"
DB_PROVIDER="${DB_PROVIDER:-neon}"
case "$DB_PROVIDER" in neon | cloudsql) ;; *) echo "DB_PROVIDER must be neon or cloudsql" >&2; exit 2 ;; esac
DB_NAME="beforeyougo"
REPO="apps"
PAYPAL_CLIENT_ID="${PAYPAL_CLIENT_ID:?set PAYPAL_CLIENT_ID (public id; the secret lives in Secret Manager)}"
PAYPAL_ENV="${PAYPAL_ENV:-sandbox}"
IMAGE="${GCP_REGION}-docker.pkg.dev/${GCP_PROJECT}/${REPO}/${SERVICE}"
SHA="$(git rev-parse --short HEAD 2>/dev/null || date +%s)"
# Cloud Build uploads the working tree, not the commit: label uncommitted builds
# honestly (and uniquely, so they never overwrite the commit's own image tag).
if ! git diff --quiet HEAD -- . 2>/dev/null || [ -n "$(git ls-files --others --exclude-standard -- . 2>/dev/null)" ]; then
  SHA="${SHA}-dirty-$(date -u +%m%d%H%M)"
fi
# IMAGE_TAG=<tag> SKIP_BUILD=1 deploys an image built earlier under that exact tag
# (a dirty tag carries the minute it was built, so it can't be recomputed).
SHA="${IMAGE_TAG:-$SHA}"

log() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
have_secret() { gcloud secrets describe "$1" --project "$GCP_PROJECT" >/dev/null 2>&1; }
put_secret() { # name, value (value via stdin to keep it out of argv)
  if ! have_secret "$1"; then gcloud secrets create "$1" --replication-policy=automatic --project "$GCP_PROJECT" >/dev/null; fi
  gcloud secrets versions add "$1" --data-file=- --project "$GCP_PROJECT" >/dev/null
}
put_secret_if_changed() { # name, value: re-runs don't pile up versions (each active one past 6 is billed)
  if have_secret "$1" && [ "$(gcloud secrets versions access latest --secret "$1" 2>/dev/null)" = "$2" ]; then return; fi
  printf '%s' "$2" | put_secret "$1"
}

log "Auth + project"
if [ -n "${GOOGLE_APPLICATION_CREDENTIALS:-}" ]; then
  gcloud auth activate-service-account --key-file "$GOOGLE_APPLICATION_CREDENTIALS" --quiet
fi
gcloud config set project "$GCP_PROJECT" --quiet
# New projects ship with Resource Manager off; `projects describe` and the IAM
# grants below need it.
gcloud services enable cloudresourcemanager.googleapis.com --quiet
PROJECT_NUMBER="$(gcloud projects describe "$GCP_PROJECT" --format='value(projectNumber)')"
# Cloud Run's deterministic URL: known before the first deploy, so BETTER_AUTH_URL
# and the PayPal return URLs are right from the start.
SERVICE_URL="https://${SERVICE}-${PROJECT_NUMBER}.${GCP_REGION}.run.app"

log "APIs"
APIS=(run.googleapis.com artifactregistry.googleapis.com cloudbuild.googleapis.com secretmanager.googleapis.com iam.googleapis.com)
[ "$DB_PROVIDER" = cloudsql ] && APIS+=(sqladmin.googleapis.com)
gcloud services enable "${APIS[@]}" --quiet

log "Artifact Registry"
gcloud artifacts repositories describe "$REPO" --location "$GCP_REGION" >/dev/null 2>&1 ||
  gcloud artifacts repositories create "$REPO" --repository-format=docker --location "$GCP_REGION" --quiet
# Keep only the two newest images: storage past 0.5 GB is billed and every deploy adds one.
POLICY_FILE="$(mktemp)"
cat >"$POLICY_FILE" <<'JSON'
[
  {"name": "keep-newest-2", "action": {"type": "Keep"}, "mostRecentVersions": {"keepCount": 2}},
  {"name": "delete-older", "action": {"type": "Delete"}, "condition": {"tagState": "any", "olderThan": "1d"}}
]
JSON
gcloud artifacts repositories set-cleanup-policies "$REPO" --location "$GCP_REGION" \
  --policy "$POLICY_FILE" --no-dry-run --quiet >/dev/null
rm -f "$POLICY_FILE"

CLOUDSQL_FLAGS=()
if [ "$DB_PROVIDER" = neon ]; then
log "Database: Neon (prepared by infra/neon/setup.sh)"
for s in database-url db-migrate-url; do
  have_secret "$s" || { echo "MISSING secret '$s' — run infra/neon/setup.sh first."; exit 1; }
done
else
log "Cloud SQL instance ($SQL_INSTANCE)"
if ! gcloud sql instances describe "$SQL_INSTANCE" >/dev/null 2>&1; then
  # --edition=enterprise: newer Postgres versions default to Enterprise Plus, which
  # has no shared-core tiers, so db-f1-micro (the cheapest) needs it spelled out.
  gcloud sql instances create "$SQL_INSTANCE" --database-version=POSTGRES_17 --edition=enterprise \
    --tier=db-f1-micro --region "$GCP_REGION" --storage-size=10 --availability-type=zonal --quiet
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
# Cloud Run reaches Cloud SQL over a unix socket; pg and sqitch both accept host= in the query.
put_secret_if_changed database-url "postgres://${DB_NAME}_runtime:${RUNTIME_PW}@/${DB_NAME}?host=/cloudsql/${CONN}"
put_secret_if_changed db-migrate-url "postgres://${DB_NAME}_migrate:${MIGRATE_PW}@/${DB_NAME}?host=/cloudsql/${CONN}"
CLOUDSQL_FLAGS=(--add-cloudsql-instances "$CONN")
fi

log "App secrets"
have_secret better-auth-secret || openssl rand -base64 32 | tr -d '\n' | put_secret better-auth-secret
have_secret altcha-hmac-secret || openssl rand -hex 32 | tr -d '\n' | put_secret altcha-hmac-secret
for s in paypal-client-secret app-anthropic-api-key; do
  have_secret "$s" || { echo "MISSING secret '$s' — create it (see header) and re-run."; exit 1; }
done
RUNTIME_SA="${PROJECT_NUMBER}-compute@developer.gserviceaccount.com"
for s in database-url db-migrate-url better-auth-secret altcha-hmac-secret paypal-client-secret app-anthropic-api-key; do
  gcloud secrets add-iam-policy-binding "$s" --member "serviceAccount:${RUNTIME_SA}" --role roles/secretmanager.secretAccessor --quiet >/dev/null
done
if [ "$DB_PROVIDER" = cloudsql ]; then
  gcloud projects add-iam-policy-binding "$GCP_PROJECT" --member "serviceAccount:${RUNTIME_SA}" --role roles/cloudsql.client --quiet >/dev/null
fi
# New projects run Cloud Build as the same default compute account: let it read the
# uploaded source, push the image and write build logs.
for role in roles/artifactregistry.writer roles/storage.objectViewer roles/logging.logWriter; do
  gcloud projects add-iam-policy-binding "$GCP_PROJECT" --member "serviceAccount:${RUNTIME_SA}" --role "$role" --quiet >/dev/null
done

log "Build image ${IMAGE}:${SHA} (Cloud Build)"
if [ "${SKIP_BUILD:-}" = 1 ]; then
  echo "SKIP_BUILD=1: reusing the image already built for this commit"
else
  # --async + polling: waiting in `builds submit` needs to read the build logs, which
  # needs project Viewer, which the deploy key doesn't have (logs link printed instead).
  BUILD_ID="$(gcloud builds submit --tag "${IMAGE}:${SHA}" --async --quiet --format='value(id)' .)"
  echo "build ${BUILD_ID} (logs: https://console.cloud.google.com/cloud-build/builds/${BUILD_ID}?project=${PROJECT_NUMBER})"
  while :; do
    STATUS="$(gcloud builds describe "$BUILD_ID" --format='value(status)')"
    case "$STATUS" in
      SUCCESS) echo "build succeeded"; break ;;
      QUEUED | PENDING | WORKING) sleep 10 ;;
      *) echo "build ${BUILD_ID} ended with ${STATUS}" >&2; exit 1 ;;
    esac
  done
fi

log "Deploy Cloud Run service ${SERVICE}"
ENV_VARS="NODE_ENV=production,BETTER_AUTH_URL=${SERVICE_URL},PAYPAL_ENV=${PAYPAL_ENV},PAYPAL_CLIENT_ID=${PAYPAL_CLIENT_ID}"
ENV_VARS="${ENV_VARS},PAYPAL_PLAN_BASIC_ID=${PAYPAL_PLAN_BASIC_ID:?set PAYPAL_PLAN_BASIC_ID},PAYPAL_PLAN_PREMIUM_ID=${PAYPAL_PLAN_PREMIUM_ID:?set PAYPAL_PLAN_PREMIUM_ID}"
ENV_VARS="${ENV_VARS},NOTIFY_EMAIL_TRANSPORT=${NOTIFY_EMAIL_TRANSPORT:-demo},DEMO_MODE=1,TRUSTED_PROXY_HOPS=1,COMMIT_SHA=${SHA}"
# 2 instances x 5 connections stays well under the runtime role's CONNECTION LIMIT 20,
# even while a new revision overlaps the old one during a deploy.
ENV_VARS="${ENV_VARS},DB_POOL_MAX=5"
# The webhook id belongs to the deployed URL (paypal-webhook.sh sets it on the
# service). Keep the service's own value: --set-env-vars replaces every variable, and
# a shell's PAYPAL_WEBHOOK_ID is usually the local dev webhook, which would break
# signature verification here. HOSTED_PAYPAL_WEBHOOK_ID overrides on purpose.
WEBHOOK_ID="${HOSTED_PAYPAL_WEBHOOK_ID:-$(gcloud run services describe "$SERVICE" --region "$GCP_REGION" --format=json 2>/dev/null |
  node -e 'try { const s = JSON.parse(require("fs").readFileSync(0)); const env = s.spec.template.spec.containers[0].env || []; console.log((env.find((v) => v.name === "PAYPAL_WEBHOOK_ID") || {}).value || ""); } catch { console.log(""); }')}"
[ -n "$WEBHOOK_ID" ] && ENV_VARS="${ENV_VARS},PAYPAL_WEBHOOK_ID=${WEBHOOK_ID}"
[ -n "${EMAIL_FROM:-}" ] && ENV_VARS="${ENV_VARS},EMAIL_FROM=${EMAIL_FROM}"
SECRETS="DATABASE_URL=database-url:latest,DB_MIGRATE_URL=db-migrate-url:latest,BETTER_AUTH_SECRET=better-auth-secret:latest"
SECRETS="${SECRETS},ALTCHA_HMAC_SECRET=altcha-hmac-secret:latest,PAYPAL_CLIENT_SECRET=paypal-client-secret:latest,APP_ANTHROPIC_API_KEY=app-anthropic-api-key:latest"
have_secret maileroo-api-key && SECRETS="${SECRETS},MAILEROO_API_KEY=maileroo-api-key:latest"
gcloud run deploy "$SERVICE" --image "${IMAGE}:${SHA}" --region "$GCP_REGION" --platform managed \
  --allow-unauthenticated --port 3000 --cpu 1 --memory 512Mi --cpu-throttling --cpu-boost \
  --min-instances 0 --max-instances 2 \
  ${CLOUDSQL_FLAGS[@]+"${CLOUDSQL_FLAGS[@]}"} --set-env-vars "$ENV_VARS" --set-secrets "$SECRETS" --quiet

echo
echo "Deployed: ${SERVICE_URL}"
echo "Scales to zero: the first visit after ~15 idle minutes waits a few seconds for a cold start."
echo "Warm it for a live demo (about \$0.30/day while on):"
echo "  gcloud run services update ${SERVICE} --region ${GCP_REGION} --min-instances 1   # back to 0 after"
echo "Next: ./infra/gcp/paypal-webhook.sh ${SERVICE_URL}   # registers the webhook and sets PAYPAL_WEBHOOK_ID"
