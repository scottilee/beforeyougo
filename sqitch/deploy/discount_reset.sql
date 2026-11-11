-- Deploy discount_reset
-- requires: policy_settings

BEGIN;

-- A discount is a price override on the PayPal subscription, and PayPal keeps an
-- override forever. These columns are the app's timer for ending it: once
-- PayPal's completed billing cycles reach discount_until_cycle, the price goes
-- back to discount_restore_price (restoreDueDiscounts() in subscriber.server.ts).
-- All three are set together by a discount and cleared together when it ends,
-- is replaced (a downgrade) or the subscription is cancelled.
ALTER TABLE subscription
  ADD COLUMN discount_restore_price numeric(10, 2),
  ADD COLUMN discount_currency text,
  ADD COLUMN discount_until_cycle integer,
  -- When the app last asked PayPal whether the discount is over (throttles checks).
  ADD COLUMN discount_checked_at timestamptz,
  ADD CONSTRAINT subscription_discount_all_or_none CHECK (
    (discount_restore_price IS NULL) = (discount_until_cycle IS NULL)
    AND (discount_restore_price IS NULL) = (discount_currency IS NULL)
  );

COMMIT;
