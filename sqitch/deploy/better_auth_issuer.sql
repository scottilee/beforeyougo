-- Deploy better_auth_issuer
-- requires: better_auth

-- Better Auth 1.7.x added a required `issuer` column to `account` and made
-- credential sign-in match on it: sign-in looks for an account with
-- providerId = 'credential' AND issuer = 'local:credential' AND accountId =
-- user.id (better-auth/dist/api/routes/sign-in.mjs). Rows created under 1.6.x
-- have no issuer, so after the upgrade EVERY existing password login fails with
-- a "User not found" warning and an "Invalid email or password" response — and
-- sign-up fails too, since it INSERTs the column (sign-up.mjs).
--
-- The issuer namespaces an identity. Providers without one of their own get a
-- synthetic value: `local:<providerId>` for local methods and
-- `local:oauth:<providerId>` for OAuth (createLocalAccountIssuer /
-- createOAuthAccountIssuer in @better-auth/core/db). None of the built-in
-- social providers declare their own `accountIssuer`, so the OAuth branch below
-- matches what the library now writes for them.
--
-- Derived from getAuthTables() in @better-auth/core/db, NOT from
-- `npm run auth:generate`: @better-auth/cli is still on the 1.4.x line and
-- crashes against core 1.7 (it imports @better-auth/core/utils, no longer
-- exported). Re-check the CLI before trusting auth:generate on the next bump.

BEGIN;

ALTER TABLE account ADD COLUMN issuer text;

UPDATE account
   SET issuer = CASE
                  WHEN "providerId" = 'credential' THEN 'local:credential'
                  ELSE 'local:oauth:' || "providerId"
                END
 WHERE issuer IS NULL;

ALTER TABLE account ALTER COLUMN issuer SET NOT NULL;

COMMIT;
