-- Deploy demo_outbox
-- requires: retention

BEGIN;

-- Mail "sent" by the demo email transport (NOTIFY_EMAIL_TRANSPORT=demo). Nothing
-- is delivered; the merchant dashboard shows these so a sandbox demo can read
-- the subscriber's recovery email.
CREATE TABLE sent_email (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  to_email text NOT NULL,
  subject text NOT NULL,
  text text NOT NULL,
  html text,
  type text NOT NULL DEFAULT 'other',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sent_email_created_idx ON sent_email (created_at DESC);

COMMIT;
