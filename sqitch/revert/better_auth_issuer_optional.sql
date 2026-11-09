-- Revert better_auth_issuer_optional

BEGIN;

-- Rows created after the deploy have no issuer; backfill the way the 1.7.1
-- migration did so NOT NULL can be restored.
UPDATE account
   SET issuer = CASE
                  WHEN "providerId" = 'credential' THEN 'local:credential'
                  ELSE 'local:oauth:' || "providerId"
                END
 WHERE issuer IS NULL;

ALTER TABLE account ALTER COLUMN issuer SET NOT NULL;

COMMIT;
