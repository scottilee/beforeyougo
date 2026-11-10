-- Revert retention

BEGIN;

DROP TABLE IF EXISTS webhook_event;
DROP TABLE IF EXISTS offer_ledger;
DROP TABLE IF EXISTS retention_session;
DROP TABLE IF EXISTS subscription;
ALTER TABLE profile DROP COLUMN IF EXISTS role;

COMMIT;
