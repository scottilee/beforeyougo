-- Revert policy_settings

BEGIN;

DROP TABLE IF EXISTS policy_settings;

COMMIT;
