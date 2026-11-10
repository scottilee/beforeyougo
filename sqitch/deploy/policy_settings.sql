-- Deploy policy_settings
-- requires: winback

BEGIN;

-- One row: the merchant's overrides of the policy engine's defaults, as a flat
-- map of rule path -> number (see RULE_FIELDS in app/lib/retention/policy.ts).
-- Absent keys fall back to the defaults, so an empty object means "defaults".
CREATE TABLE policy_settings (
  id smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO policy_settings (id) VALUES (1);

COMMIT;
