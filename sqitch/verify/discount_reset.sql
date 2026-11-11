-- Verify discount_reset

SELECT discount_restore_price, discount_currency, discount_until_cycle, discount_checked_at
FROM subscription WHERE false;
