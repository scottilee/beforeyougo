# Deploying the demo to Google Cloud

One script, idempotent: `GCP_PROJECT=<id> PAYPAL_CLIENT_ID=<id> PAYPAL_PLAN_BASIC_ID=<id> PAYPAL_PLAN_PREMIUM_ID=<id> ./infra/gcp/deploy.sh`.

It builds the image with Cloud Build, runs Cloud SQL Postgres (smallest tier) with the
same two-role setup as local dev (`docker/initdb/01-roles.sql`), keeps every secret in
Secret Manager, and deploys a Cloud Run service with one always-on instance. The
container applies Sqitch migrations on boot (fail-closed), exactly as in dev.

Two secrets are yours to add before the first run, so their values never pass through
tooling: `paypal-client-secret` and `app-anthropic-api-key` (header of `deploy.sh`).

After the first deploy: `./infra/gcp/paypal-webhook.sh <service url>` registers the
webhook with PayPal and stores its id on the service. Then `npm run seed:demo` against
the production database (through the Cloud SQL Auth Proxy, `DATABASE_URL` pointing at
`127.0.0.1:54329`) creates the merchant and personas there.

Email: `NOTIFY_EMAIL_TRANSPORT=demo` keeps sent mail in the database and shows it on the
merchant dashboard instead of delivering it — right for a sandbox demo with example.com
addresses. Set `maileroo` plus the `maileroo-api-key` secret and `EMAIL_FROM` for real
delivery.
