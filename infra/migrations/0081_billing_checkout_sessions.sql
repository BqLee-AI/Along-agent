BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
DECLARE
  runtime_role text;
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0081') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0080') THEN
    RAISE EXCEPTION '0080 must be applied before 0081';
  END IF;

  CREATE TABLE billing_checkout_sessions (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users(id),
    provider text NOT NULL,
    interval text NOT NULL CHECK (interval IN ('monthly', 'yearly')),
    idempotency_key text NOT NULL,
    provider_session_id text,
    checkout_url text,
    status text NOT NULL CHECK (status IN ('pending', 'completed', 'expired', 'canceled')),
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  -- A pending reservation owns the provider checkout slot until explicitly closed.
  CREATE UNIQUE INDEX billing_checkout_sessions_pending_owner_provider
    ON billing_checkout_sessions (owner_id, provider) WHERE status = 'pending';

  -- Checkout facts follow the trusted billing write boundary from 0080.
  ALTER TABLE billing_checkout_sessions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE billing_checkout_sessions FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_read ON billing_checkout_sessions FOR SELECT
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  CREATE POLICY billing_write ON billing_checkout_sessions
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid AND current_setting('app.billing_write', true) = 'on')
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid AND current_setting('app.billing_write', true) = 'on');

  FOREACH runtime_role IN ARRAY ARRAY['along_app', 'along_worker'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = runtime_role) THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON billing_checkout_sessions TO %I', runtime_role);
    END IF;
  END LOOP;
  INSERT INTO schema_migrations(version) VALUES ('0081');
END;
$migration$;
COMMIT;
