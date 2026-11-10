# Deploying the demo to Google Cloud

Two scripts, both idempotent:

1. `GCP_PROJECT=<id> ./infra/neon/setup.sh`: one time. Prepares a free Neon Postgres
   (owner connection string in `.secrets/neon-owner-url`, git-ignored), creating the
   same migrate/runtime role split as local dev (`docker/initdb/01-roles.sql`). It then
   copies the local dev database there, so the seeded personas and their
   already-approved PayPal subscriptions carry over without new approvals. Finally it
   stores both connection strings in Secret Manager.
2. `GCP_PROJECT=<id> PAYPAL_CLIENT_ID=<id> PAYPAL_PLAN_BASIC_ID=<id> PAYPAL_PLAN_PREMIUM_ID=<id> ./infra/gcp/deploy.sh`:
   builds the image with Cloud Build and deploys a Cloud Run service that scales to
   zero when nobody is using it. The container applies Sqitch migrations on boot
   (fail-closed), exactly as in dev. `DB_PROVIDER=cloudsql` swaps Neon for a Cloud SQL
   instance that the script creates itself.

Cost: about $0/month with Neon. Cloud Run, Cloud Build, Secret Manager and Artifact
Registry (pruned to the two newest images) stay within their free tiers at demo
traffic, and Neon's free plan sleeps after 5 idle minutes. With Cloud SQL the
db-f1-micro instance adds about $9-10/month. Stopping it barely saves anything,
because a stopped instance still pays for its IP address and storage.

The trade-off is a cold start of a few seconds for the first visit after ~15 idle
minutes. For a live demo, pin one warm instance with
`gcloud run services update beforeyougo --region us-west1 --min-instances 1` (about
$0.30/day), then set it back to 0 afterwards.

Two secrets are yours to add before the first run, so their values never pass through
tooling: `paypal-client-secret` and `app-anthropic-api-key` (header of `deploy.sh`).

After the first deploy, `./infra/gcp/paypal-webhook.sh <service url>` registers a
webhook for the hosted URL with PayPal and stores its id on the service. A local dev
webhook can stay registered alongside it.

Inside the Docker Sandbox there is no direct outbound TCP. `scripts/dev/pg-proxy-tunnel.mjs`
carries psql/pg_dump to Neon through the sandbox's HTTP proxy, and `setup.sh` starts
it automatically.

Email: `NOTIFY_EMAIL_TRANSPORT=demo` keeps sent mail in the database and shows it on the
merchant dashboard instead of delivering it — right for a sandbox demo with example.com
addresses. Set `maileroo` plus the `maileroo-api-key` secret and `EMAIL_FROM` for real
delivery.
