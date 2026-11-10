-- Deploy winback
-- requires: demo_outbox

BEGIN;

-- An opt-in follow-up scheduled when a subscriber leaves. The policy engine
-- (decideWinback) fixes kind, due date and offer from the cancel reason; the
-- subscriber must consent before a row exists. `offer` is the rejoin terms
-- applied to a new subscription when the emailed link is redeemed.
CREATE TABLE winback_reminder (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  subscription_id uuid REFERENCES subscription(id) ON DELETE SET NULL,
  session_id uuid REFERENCES retention_session(id) ON DELETE SET NULL,
  reason text,
  kind text NOT NULL CHECK (kind IN ('price_check_in', 'feature_update', 'annual_check_in')),
  offer jsonb,
  due_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'sent', 'redeemed', 'cancelled')),
  sent_at timestamptz,
  redeemed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX winback_due_idx ON winback_reminder (status, due_at);
CREATE INDEX winback_user_idx ON winback_reminder (user_id);

COMMIT;
