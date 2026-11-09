-- Deploy appschema
-- requires: better_auth

BEGIN;

-- App-specific profile extension table, keyed 1:1 to the Better Auth `user`.
-- Holds columns that don't belong on the auth user row (add them here in a
-- follow-up migration). The row is created lazily on first access (get-or-create
-- in app/routes/profile/queries.ts) — not by a Postgres trigger.
--
-- No RLS: the app connects to Postgres as the runtime role (DML only) and enforces
-- authorization in loaders/actions (every query scoped by the session user id).
CREATE TABLE profile (
  id uuid PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
