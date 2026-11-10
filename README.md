# BeforeYouGo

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

## Accounts

- priya@example.com, active One Bag subscription, next charge today
- ava@example.com, Roaster's Pair at $23.20 after her discount
- noah@example.com, paused until December 10, with Resume on his account page
- maya@example.com and leo@example.com, the two "cancel only" cases, untouched
- admin@example.com, the merchant dashboard with Ava's and Noah's sessions and all the webhook deliveries
- sam@example.com, norah@example.com, untouched
