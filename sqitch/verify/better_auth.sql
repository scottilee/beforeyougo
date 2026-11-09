-- Verify better_auth

BEGIN;

-- Fails the verify step if any core table is missing.
SELECT "id", "email" FROM "user" WHERE FALSE;
SELECT "id", "token" FROM "session" WHERE FALSE;
SELECT "id", "userId" FROM "account" WHERE FALSE;
SELECT "id", "identifier" FROM "verification" WHERE FALSE;

ROLLBACK;
