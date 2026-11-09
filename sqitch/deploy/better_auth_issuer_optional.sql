-- Deploy better_auth_issuer_optional
-- requires: better_auth_issuer

-- Better Auth 1.7.3+ stopped writing `account.issuer` (sign-up.mjs and
-- sign-in.mjs no longer reference it) and its schema check now refuses to start
-- when a NOT NULL column exists that the library never fills:
--   "Required columns Better Auth never writes: account.issuer".
-- The column added by `better_auth_issuer` for 1.7.1 therefore becomes nullable.
-- It is kept (not dropped) so existing rows and a downgrade lose nothing.

BEGIN;

ALTER TABLE account ALTER COLUMN issuer DROP NOT NULL;

COMMIT;
