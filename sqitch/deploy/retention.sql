-- Deploy retention
-- requires: appschema

BEGIN;

-- Who may see the merchant dashboard. Subscribers are the default.
ALTER TABLE profile
  ADD COLUMN role text NOT NULL DEFAULT 'subscriber'
  CHECK (role IN ('subscriber', 'merchant'));

-- One row per PayPal subscription we know about, owned by an app user. The
-- PayPal side is the source of truth for status/price; `status` here is the
-- last state we observed (loaders refresh it, webhooks update it).
CREATE TABLE subscription (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  paypal_subscription_id text NOT NULL UNIQUE,
  plan_key text NOT NULL CHECK (plan_key IN ('basic', 'premium')),
  status text NOT NULL,
  -- Set by the "pause" remedy: when to call PayPal activate again. PayPal's
  -- suspend has no auto-resume, so the app owns the timer (resumeDuePauses()).
  pause_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX subscription_user_idx ON subscription (user_id);

-- A retention session = one cancel attempt (or one failed-payment recovery).
-- `policy` is the deterministic engine's snapshot (inputs + allowed remedies)
-- taken when the session opened; the model may only pick from that list.
CREATE TABLE retention_session (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  subscription_id uuid NOT NULL REFERENCES subscription(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('cancel', 'recovery')),
  status text NOT NULL CHECK (status IN ('open', 'abandoned', 'completed')),
  reason text,
  remedy text,
  remedy_params jsonb,
  policy jsonb NOT NULL,
  transcript jsonb NOT NULL DEFAULT '[]'::jsonb,
  paypal_before jsonb,
  paypal_after jsonb,
  -- Revenue model (see app/lib/retention/policy.ts): kept over the horizon,
  -- what the offer cost, and the difference.
  revenue_kept numeric(10,2),
  offer_cost numeric(10,2),
  net_saved numeric(10,2),
  simulated boolean NOT NULL DEFAULT false,
  started_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz
);
CREATE INDEX retention_session_user_idx ON retention_session (user_id, started_at DESC);
CREATE INDEX retention_session_started_idx ON retention_session (started_at DESC);

-- Every retention offer actually PRESENTED to a subscriber. The policy engine
-- reads this for the one-offer-per-year cool-down.
CREATE TABLE offer_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  subscription_id uuid NOT NULL REFERENCES subscription(id) ON DELETE CASCADE,
  session_id uuid REFERENCES retention_session(id) ON DELETE SET NULL,
  remedy text NOT NULL,
  cost numeric(10,2) NOT NULL,
  accepted boolean NOT NULL DEFAULT false,
  offered_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX offer_ledger_user_idx ON offer_ledger (user_id, offered_at DESC);

-- Raw PayPal webhook deliveries, keyed by PayPal's event id so retries are
-- idempotent. `verified` is the verify-webhook-signature verdict; `simulated`
-- marks events whose subscription is not ours (the sandbox simulator sends
-- canned payloads) so the dashboard never presents them as real.
CREATE TABLE webhook_event (
  id text PRIMARY KEY,
  event_type text NOT NULL,
  verified boolean NOT NULL,
  simulated boolean NOT NULL DEFAULT false,
  resource_id text,
  payload jsonb NOT NULL,
  note text,
  received_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX webhook_event_received_idx ON webhook_event (received_at DESC);

COMMIT;
