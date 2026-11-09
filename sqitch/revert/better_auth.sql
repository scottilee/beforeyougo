-- Revert better_auth

BEGIN;

-- Indexes are dropped automatically with their tables. Order respects FKs.
DROP TABLE IF EXISTS "verification";
DROP TABLE IF EXISTS "account";
DROP TABLE IF EXISTS "session";
DROP TABLE IF EXISTS "user";

COMMIT;
