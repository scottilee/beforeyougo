-- Revert demo_outbox

BEGIN;

DROP TABLE IF EXISTS sent_email;

COMMIT;
