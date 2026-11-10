-- Verify retention

SELECT role FROM profile WHERE false;
SELECT id, user_id, paypal_subscription_id, plan_key, status, pause_until FROM subscription WHERE false;
SELECT id, kind, status, reason, remedy, policy, transcript, net_saved, simulated FROM retention_session WHERE false;
SELECT id, remedy, cost, accepted, offered_at FROM offer_ledger WHERE false;
SELECT id, event_type, verified, simulated, payload FROM webhook_event WHERE false;
