-- Revert discount_reset

BEGIN;

ALTER TABLE subscription
  DROP CONSTRAINT IF EXISTS subscription_discount_all_or_none,
  DROP COLUMN IF EXISTS discount_restore_price,
  DROP COLUMN IF EXISTS discount_currency,
  DROP COLUMN IF EXISTS discount_until_cycle,
  DROP COLUMN IF EXISTS discount_checked_at;

COMMIT;
