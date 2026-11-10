#!/usr/bin/env bash
# Register (or re-point) the PayPal webhook at a deployed app URL and write the
# webhook id into the Cloud Run service's environment (signature verification
# needs it). Uses PAYPAL_BASIC_AUTH or PAYPAL_CLIENT_ID + PAYPAL_CLIENT_SECRET.
#
#   ./infra/gcp/paypal-webhook.sh https://beforeyougo-123.us-central1.run.app
set -euo pipefail
URL="${1:?usage: paypal-webhook.sh <service-url>}/webhooks/paypal"
HOST="https://api-m.sandbox.paypal.com"; [ "${PAYPAL_ENV:-sandbox}" = live ] && HOST="https://api-m.paypal.com"
AUTH="${PAYPAL_BASIC_AUTH:-$(printf '%s:%s' "${PAYPAL_CLIENT_ID:?}" "${PAYPAL_CLIENT_SECRET:?}" | base64 | tr -d '\n')}"
TOKEN="$(curl -fsS -X POST "$HOST/v1/oauth2/token" -H "Authorization: Basic $AUTH" -d grant_type=client_credentials | node -pe 'JSON.parse(require("fs").readFileSync(0)).access_token')"
EVENTS='[{"name":"BILLING.SUBSCRIPTION.ACTIVATED"},{"name":"BILLING.SUBSCRIPTION.UPDATED"},{"name":"BILLING.SUBSCRIPTION.SUSPENDED"},{"name":"BILLING.SUBSCRIPTION.CANCELLED"},{"name":"BILLING.SUBSCRIPTION.PAYMENT.FAILED"},{"name":"PAYMENT.SALE.COMPLETED"},{"name":"PAYMENT.CAPTURE.REFUNDED"}]'
EXISTING="$(curl -fsS "$HOST/v1/notifications/webhooks" -H "Authorization: Bearer $TOKEN" | node -pe "const j=JSON.parse(require('fs').readFileSync(0)); (j.webhooks||[]).find(w=>w.url==='$URL')?.id ?? ''")"
if [ -n "$EXISTING" ]; then
  ID="$EXISTING"; echo "webhook already registered: $ID"
else
  ID="$(curl -fsS -X POST "$HOST/v1/notifications/webhooks" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    -d "{\"url\":\"$URL\",\"event_types\":$EVENTS}" | node -pe 'JSON.parse(require("fs").readFileSync(0)).id')"
  echo "webhook created: $ID -> $URL"
fi
if [ -n "${GCP_PROJECT:-}" ]; then
  gcloud run services update "${SERVICE:-beforeyougo}" --region "${GCP_REGION:-us-central1}" --project "$GCP_PROJECT" \
    --update-env-vars "PAYPAL_WEBHOOK_ID=$ID" --quiet
  echo "PAYPAL_WEBHOOK_ID set on the Cloud Run service"
else
  echo "Set PAYPAL_WEBHOOK_ID=$ID in the app environment."
fi
