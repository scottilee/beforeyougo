-- Local Postgres bootstrap — the same migrate/runtime role split the VPS uses
-- (SECURITY.md §8). Runs ONCE, on first container init: the postgres image only
-- executes /docker-entrypoint-initdb.d on an EMPTY data directory. To re-run it
-- (e.g. when adopting this split on an existing volume):
--   docker compose down -v && npm run db:local:up
--
-- Why two roles even locally, where there are no neighbouring apps to isolate
-- from: the app connects as `_runtime`, which has DML only, while Sqitch
-- connects as `_migrate`, which owns the objects. An app that can DROP TABLE at
-- runtime has no migration story worth the name — and running local dev with
-- the same split catches a migration that forgot its grants BEFORE it ships.
-- Retrofitting this once a role already owns objects in `public` is awkward, so
-- it belongs at database-creation time.
--
-- `beforeyougo` is the app id (hyphens are not valid in unquoted identifiers, so a
-- slug's `-` would become `_`). It is also spelled in scripts/db-local-lib.mjs,
-- scripts/dev-guard.mjs, .env.example, .gitlab-ci.yml and app/db/db.server.ts.
--
-- Passwords are LOCAL-ONLY fixtures. They can be overridden through the
-- environment (PG_MIGRATE_PASSWORD / PG_RUNTIME_PASSWORD) so CI can run this very
-- file against its throwaway Postgres service; the defaults apply when unset.
-- Production gets real secrets from the infra (infra/generate-secrets), and the
-- migrate password lives only in Sqitch's environment — never in DATABASE_URL.
\set migrate_pw `echo "${PG_MIGRATE_PASSWORD:-migrate}"`
\set runtime_pw `echo "${PG_RUNTIME_PASSWORD:-runtime}"`

CREATE ROLE beforeyougo_migrate LOGIN PASSWORD :'migrate_pw';
CREATE ROLE beforeyougo_runtime LOGIN PASSWORD :'runtime_pw';

CREATE DATABASE beforeyougo OWNER beforeyougo_migrate CONNECTION LIMIT 40;

-- Nobody connects to it but this app. This is the isolation boundary.
REVOKE CONNECT ON DATABASE beforeyougo FROM PUBLIC;
GRANT CONNECT ON DATABASE beforeyougo TO beforeyougo_migrate, beforeyougo_runtime;

\connect beforeyougo

-- Never share `public`. App objects live in their own schema, and both roles
-- resolve to it by search_path, so migrations and app queries need no schema
-- qualification (and must not hardcode `public.`).
REVOKE ALL ON SCHEMA public FROM PUBLIC;
CREATE SCHEMA beforeyougo AUTHORIZATION beforeyougo_migrate;
GRANT USAGE ON SCHEMA beforeyougo TO beforeyougo_runtime;
ALTER ROLE beforeyougo_migrate IN DATABASE beforeyougo SET search_path = beforeyougo;
ALTER ROLE beforeyougo_runtime IN DATABASE beforeyougo SET search_path = beforeyougo;

-- Runtime gets DML only, never DDL. DEFAULT PRIVILEGES rather than
-- `GRANT ON ALL TABLES` so that tables created by FUTURE migrations are covered
-- without anyone remembering to re-grant.
ALTER DEFAULT PRIVILEGES FOR ROLE beforeyougo_migrate IN SCHEMA beforeyougo
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO beforeyougo_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE beforeyougo_migrate IN SCHEMA beforeyougo
  GRANT USAGE, SELECT ON SEQUENCES TO beforeyougo_runtime;

-- Resource caps. Role-level settings beat any ALTER DATABASE default.
-- A hung loader must not hold a connection (and a browser request) for 30s.
ALTER ROLE beforeyougo_runtime SET statement_timeout = '5s';
ALTER ROLE beforeyougo_runtime SET idle_in_transaction_session_timeout = '10s';
ALTER ROLE beforeyougo_runtime SET work_mem = '8MB';
ALTER ROLE beforeyougo_runtime SET hash_mem_multiplier = 2.0;
-- The app's pg Pool max (default 10) must stay below this.
ALTER ROLE beforeyougo_runtime CONNECTION LIMIT 20;

-- Migrations legitimately take minutes: longer timeout, more memory, no cap.
ALTER ROLE beforeyougo_migrate SET statement_timeout = '30s';
ALTER ROLE beforeyougo_migrate SET work_mem = '64MB';
