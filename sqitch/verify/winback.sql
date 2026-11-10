-- Verify winback

SELECT id, user_id, kind, offer, due_at, status, sent_at, redeemed_at FROM winback_reminder WHERE false;
