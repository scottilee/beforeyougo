-- Revert better_auth_issuer

BEGIN;

ALTER TABLE account DROP COLUMN issuer;

COMMIT;
