-- Verify better_auth_issuer_optional

-- The column must still exist and must now be nullable.
SELECT issuer FROM account WHERE false;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_name = 'account' AND column_name = 'issuer' AND is_nullable = 'NO'
  ) THEN
    RAISE EXCEPTION 'account.issuer is still NOT NULL';
  END IF;
END $$;
