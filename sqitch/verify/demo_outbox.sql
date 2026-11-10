-- Verify demo_outbox

SELECT id, to_email, subject, text, html, type, created_at FROM sent_email WHERE false;
