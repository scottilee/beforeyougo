# BeforeYouGo

Scaffolded from [rr7-starter](../rr7-starter), an opinionated React Router 8 starter.

## Stack

- React 19 + React Router 8 (framework mode, fs-routes) with TypeScript
- Self-hosted PostgreSQL (one `pg` pool, `app/db/db.server.ts`), run locally via Docker
- Better Auth embedded in the app (`app/auth/auth.server.ts`): email + password,
  handler mounted at `/api/auth/*`
- Sqitch for migrations (all files under `sqitch/`)
- Tailwind CSS v4 + shadcn/ui (new-york, neutral)
- Vitest + happy-dom for tests
- ESLint + Prettier, enforced via `.githooks`
- OpenTelemetry, Prometheus `/metrics`, PostHog analytics and Garage (S3) object
  storage, all dormant until their env vars are set
- Dockerfile with a `/healthz` healthcheck; Docker Sandbox kit (`.sbx/`) for
  running coding agents in isolation

## What's included

- **Auth flow**: login, signup (with live password-strength checklist),
  logout, forgot/reset password, all backed by Better Auth.
- **Profile**: update name and email (`app/routes/profile/`).
- **Home**: an authenticated dashboard gated on a completed profile.
- **Site plumbing**: contact form with Altcha challenge, privacy/ToS pages,
  `robots.txt`, `sitemap.xml`, `llms.txt`, `security.txt`.
- **Seams**: `app/lib/logger.server.ts` (swap for pino/Sentry later),
  `app/lib/notify/` (email/SMS, console transport by default),
  `app/auth/auth.ts` (route guards), `app/lib/metrics.server.ts`,
  `app/lib/storage.server.ts`.

## Getting started

```bash
npm install
cp .env.example .env     # dev defaults; no real keys needed locally
npm run db:local:up      # Postgres in Docker; writes PG_PORT + DATABASE_URL into .env
npm run db:deploy        # apply sqitch migrations
npm run dev
```

`npm run seed:admin` creates or promotes a local admin user.

## Scripts

- `npm run dev` / `npm run build` / `npm run start`
- `npm run check` — typecheck + lint + format:check + test + build in one call
- `npm run typecheck` — `react-router typegen && tsc`
- `npm run lint` / `npm run lint:fix`
- `npm run format` / `npm run format:check`
- `npm run test` / `npm run test:watch`; `npm run test:db` for DB-backed flow tests
- `npm run db:local:up` / `db:local:down` — local Postgres in Docker
- `npm run db:deploy` / `db:revert` / `db:status` / `db:verify` — sqitch wrapper
- `npm run auth:generate` — regenerate the Better Auth schema SQL
- `npm run smoke:auth` — plain-Node email + password integration smoke

## Database

Migrations live under `sqitch/` (`deploy/`, `revert/`, `verify/`, `sqitch.plan`).
The wrapper at `scripts/sqitch.mjs` connects with `DB_MIGRATE_URL` (the role that
owns the schema) and runs sqitch from the `sqitch/` directory; the app itself uses
`DATABASE_URL`, a runtime role with data access only. The `better_auth` change
creates the Better Auth tables; `appschema` adds the app's own tables, which FK
to `"user"(id)`. There is no row-level security: every query is scoped to the
session user in loaders/actions. Add new migrations with
`cd sqitch && sqitch add <name> -n "..."`.

## Coding agents in a sandbox

`./.sbx/run.sh` starts Claude Code (or `codex`, `shell`) in a Docker Sandbox with
the app's toolchain, a dev-only `.env` and Postgres already migrated. Provider
keys stay on the host: add them with `./.sbx/secret.sh`, even to a running
sandbox. Details: `.sbx/README.md`.

## Relationship to rr7-starter

This app was created with `devcontainer-sync.mjs --init` from rr7-starter. The
Docker Sandbox kit under `.sbx/` is generated from `.sbx/project.json` by that
script; re-run it from the rr7-starter checkout after changing the template or
`project.json`, and don't edit the generated files by hand.
