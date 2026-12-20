BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
DECLARE
  runtime_role text;
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0080') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0079') THEN
    RAISE EXCEPTION '0079 must be applied before 0080';
  END IF;

  CREATE TABLE account_subscriptions (
    owner_id uuid PRIMARY KEY REFERENCES users(id),
    plan_code text NOT NULL CHECK (plan_code IN ('free', 'pro')),
    billing_status text NOT NULL CHECK (billing_status IN ('active','trialing','past_due','canceled','expired')),
    current_period_start timestamptz,
    current_period_end timestamptz,
    cancel_at_period_end boolean NOT NULL DEFAULT false,
    grace_until timestamptz,
    provider text,
    provider_customer_id text,
    provider_subscription_id text UNIQUE,
    last_provider_event_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE account_entitlement_overrides (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users(id),
    overrides jsonb NOT NULL DEFAULT '{}'::jsonb,
    reason text NOT NULL,
    created_by uuid REFERENCES users(id),
    expires_at timestamptz,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX entitlement_overrides_owner_time ON account_entitlement_overrides (owner_id, created_at, id)
    WHERE revoked_at IS NULL;
  CREATE TABLE account_quota_usage (
    owner_id uuid NOT NULL REFERENCES users(id),
    quota_key text NOT NULL CHECK (quota_key IN ('browser_sessions_monthly', 'web_search_daily')),
    period_key text NOT NULL,
    used_count integer NOT NULL DEFAULT 0 CHECK (used_count >= 0),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, quota_key, period_key)
  );

  -- Provider replay keys are global, including events that do not identify an account.
  CREATE TABLE billing_webhook_events (
    provider text NOT NULL,
    provider_event_id text NOT NULL,
    event_type text NOT NULL,
    provider_created_at timestamptz,
    payload_sha256 text NOT NULL,
    status text NOT NULL CHECK (status IN ('processing','processed','ignored','failed')),
    received_at timestamptz NOT NULL DEFAULT now(),
    processed_at timestamptz,
    error_code text,
    PRIMARY KEY (provider, provider_event_id)
  );
  CREATE TABLE billing_subscription_events (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users(id),
    provider text,
    provider_event_id text,
    previous_plan_code text,
    new_plan_code text NOT NULL,
    previous_status text,
    new_status text NOT NULL,
    reason text NOT NULL,
    recorded_at_utc timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX billing_subscription_owner_time ON billing_subscription_events (owner_id, recorded_at_utc DESC);
  CREATE FUNCTION billing_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    RAISE EXCEPTION 'billing_subscription_events is append-only' USING ERRCODE = 'P0001';
  END;
  $$;
  CREATE TRIGGER billing_subscription_no_update_delete BEFORE UPDATE OR DELETE ON billing_subscription_events
    FOR EACH ROW EXECUTE FUNCTION billing_reject_mutation();

  ALTER TABLE account_inference_calls
    ADD COLUMN model_id text,
    ADD COLUMN prompt_tokens integer CHECK (prompt_tokens >= 0),
    ADD COLUMN completion_tokens integer CHECK (completion_tokens >= 0),
    ADD COLUMN feature_source text;
  ALTER TABLE security_audit_events DROP CONSTRAINT security_audit_events_event_type_check,
    ADD CONSTRAINT security_audit_events_event_type_check CHECK (event_type IN (
      'auth.sign_in', 'auth.sign_out', 'auth.sign_up', 'auth.password_change',
      'auth.password_reset', 'auth.session_revoke', 'auth.invitation', 'auth.extension_token',
      'account.status_change', 'credential.model_provider',
      'credential.feishu', 'credential.tencent_docs', 'credential.email', 'credential.wechat',
      'credential.key_rotation', 'billing.subscription_change', 'entitlement.override_change'
    ));

  -- Ordinary owner transactions only read billing facts. Trusted write paths set
  -- a transaction-local purpose in addition to the target account context.
  ALTER TABLE account_subscriptions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE account_subscriptions FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_read ON account_subscriptions FOR SELECT
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  CREATE POLICY billing_write ON account_subscriptions
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid AND current_setting('app.billing_write', true) = 'on')
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid AND current_setting('app.billing_write', true) = 'on');
  ALTER TABLE account_entitlement_overrides ENABLE ROW LEVEL SECURITY;
  ALTER TABLE account_entitlement_overrides FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_read ON account_entitlement_overrides FOR SELECT
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  CREATE POLICY admin_write ON account_entitlement_overrides
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid AND current_setting('app.override_write', true) = 'on')
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid AND current_setting('app.override_write', true) = 'on');
  ALTER TABLE account_quota_usage ENABLE ROW LEVEL SECURITY;
  ALTER TABLE account_quota_usage FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON account_quota_usage
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  ALTER TABLE billing_subscription_events ENABLE ROW LEVEL SECURITY;
  ALTER TABLE billing_subscription_events FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_read ON billing_subscription_events FOR SELECT
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  CREATE POLICY billing_write ON billing_subscription_events
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid AND current_setting('app.billing_write', true) = 'on')
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid AND current_setting('app.billing_write', true) = 'on');

  FOREACH runtime_role IN ARRAY ARRAY['along_app', 'along_worker'] LOOP
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = runtime_role) THEN
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON account_subscriptions, account_quota_usage, billing_webhook_events TO %I', runtime_role);
      EXECUTE format('GRANT SELECT, INSERT ON account_entitlement_overrides, billing_subscription_events TO %I', runtime_role);
    END IF;
  END LOOP;

  -- A revoke request carries only the override ID. Resolve its owner only for
  -- the installation admin, then use the ordinary owner-scoped write policy.
  -- As in 0074, bind relations at definition time and fail closed without BYPASSRLS.
  CREATE FUNCTION resolve_entitlement_override_owner(uuid) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    RETURN (SELECT owner_id FROM account_entitlement_overrides
      WHERE id=$1 AND EXISTS (SELECT 1 FROM installation_admin
        WHERE user_id=NULLIF(current_setting('app.current_owner_id', true), '')::uuid));
  ALTER FUNCTION resolve_entitlement_override_owner(uuid) SET row_security = off;
  REVOKE ALL ON FUNCTION resolve_entitlement_override_owner(uuid) FROM PUBLIC;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='along_app') THEN
    GRANT EXECUTE ON FUNCTION resolve_entitlement_override_owner(uuid) TO along_app;
    GRANT UPDATE (revoked_at) ON account_entitlement_overrides TO along_app;
  END IF;
  INSERT INTO schema_migrations(version) VALUES ('0080');
END;
$migration$;
COMMIT;
