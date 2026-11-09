-- Revert appschema

BEGIN;

DROP TABLE IF EXISTS profile;

COMMIT;
