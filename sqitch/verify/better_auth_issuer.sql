-- Verify better_auth_issuer

-- Column exists...
SELECT issuer FROM account WHERE false;

-- ...and no credential row was left without the synthetic local issuer.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM account
     WHERE "providerId" = 'credential' AND issuer <> 'local:credential'
  ) THEN
    RAISE EXCEPTION 'credential account rows with a non-local issuer';
  END IF;
END
$$;
