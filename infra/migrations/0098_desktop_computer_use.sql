BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0098') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0097') THEN
    RAISE EXCEPTION '0097 must be applied before 0098';
  END IF;

  -- Paired local desktop companion devices (physically isolated from browser_extension_tokens).
  -- Only SHA-256 token hashes persist; plaintext `along_dsk_` tokens are shown once at issuance.
  CREATE TABLE desktop_devices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
    token_hash text NOT NULL UNIQUE CHECK (char_length(token_hash) = 64),
    token_prefix text NOT NULL CHECK (char_length(token_prefix) BETWEEN 4 AND 24),
    platform text NOT NULL DEFAULT 'windows' CHECK (platform = 'windows'),
    app_version text CHECK (app_version IS NULL OR char_length(app_version) <= 64),
    capabilities_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    last_seen_at timestamptz,
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX desktop_devices_owner_created_idx
    ON desktop_devices (owner_id, created_at DESC, id DESC);

  -- Exclusive desktop control sessions bound to a paired device and owner.
  -- Partial unique index guarantees at most one active or human-paused control lease per device.
  CREATE TABLE desktop_sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    device_id uuid NOT NULL REFERENCES desktop_devices (id) ON DELETE CASCADE,
    run_id uuid REFERENCES agent_runs (id) ON DELETE SET NULL,
    mode text NOT NULL CHECK (mode IN ('turn_based', 'skydive_guide', 'skydive_act')),
    model_binding_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    app_scope_json jsonb NOT NULL DEFAULT '[]'::jsonb,
    control_generation integer NOT NULL DEFAULT 1 CHECK (control_generation >= 1),
    max_duration_sec integer NOT NULL DEFAULT 600 CHECK (max_duration_sec BETWEEN 30 AND 7200),
    active_sec integer NOT NULL DEFAULT 0 CHECK (active_sec >= 0),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused_by_human', 'ended', 'revoked')),
    started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    ended_at timestamptz
  );
  CREATE INDEX desktop_sessions_owner_started_idx
    ON desktop_sessions (owner_id, started_at DESC, id DESC);
  CREATE UNIQUE INDEX desktop_sessions_active_device_uniq
    ON desktop_sessions (device_id)
    WHERE status IN ('active', 'paused_by_human');

  -- Append-only sanitized audit ledger for desktop actions, approvals, and human takeovers.
  -- Raw screenshots, audio streams, and credential inputs are never persisted here.
  CREATE TABLE desktop_action_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id uuid NOT NULL REFERENCES desktop_sessions (id) ON DELETE CASCADE,
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    seq integer NOT NULL CHECK (seq >= 1),
    kind text NOT NULL CHECK (kind IN ('action', 'overlay', 'approval_wait', 'human_takeover', 'blocked', 'session_end')),
    foreground_app text CHECK (foreground_app IS NULL OR char_length(foreground_app) <= 256),
    summary_json jsonb NOT NULL DEFAULT '{}'::jsonb,
    outcome text NOT NULL CHECK (char_length(btrim(outcome)) BETWEEN 1 AND 64),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (session_id, seq)
  );
  CREATE INDEX desktop_action_events_owner_session_seq_idx
    ON desktop_action_events (owner_id, session_id, seq ASC);

  CREATE FUNCTION desktop_action_events_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    RAISE EXCEPTION 'desktop_action_events is append-only' USING ERRCODE = 'P0001';
  END;
  $$;
  CREATE TRIGGER desktop_action_events_no_update_delete
    BEFORE UPDATE OR DELETE ON desktop_action_events
    FOR EACH ROW EXECUTE FUNCTION desktop_action_events_reject_mutation();

  -- Enforce tenant isolation on all three tables.
  ALTER TABLE desktop_devices ENABLE ROW LEVEL SECURITY;
  ALTER TABLE desktop_devices FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON desktop_devices
    USING (owner_id = (NULLIF(current_setting('app.current_owner_id', true), ''))::uuid)
    WITH CHECK (owner_id = (NULLIF(current_setting('app.current_owner_id', true), ''))::uuid);

  ALTER TABLE desktop_sessions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE desktop_sessions FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON desktop_sessions
    USING (owner_id = (NULLIF(current_setting('app.current_owner_id', true), ''))::uuid)
    WITH CHECK (owner_id = (NULLIF(current_setting('app.current_owner_id', true), ''))::uuid);

  ALTER TABLE desktop_action_events ENABLE ROW LEVEL SECURITY;
  ALTER TABLE desktop_action_events FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON desktop_action_events
    USING (owner_id = (NULLIF(current_setting('app.current_owner_id', true), ''))::uuid)
    WITH CHECK (owner_id = (NULLIF(current_setting('app.current_owner_id', true), ''))::uuid);

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON desktop_action_events FROM along_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON desktop_devices, desktop_sessions TO along_app;
    GRANT SELECT, INSERT ON desktop_action_events TO along_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON desktop_action_events FROM along_worker;
    GRANT SELECT, INSERT, UPDATE, DELETE ON desktop_devices, desktop_sessions TO along_worker;
    GRANT SELECT, INSERT ON desktop_action_events TO along_worker;
  END IF;

  -- Record desktop companion device issuance/revocation in the shared security audit ledger.
  ALTER TABLE security_audit_events DROP CONSTRAINT security_audit_events_event_type_check,
    ADD CONSTRAINT security_audit_events_event_type_check CHECK (event_type IN (
      'auth.sign_in', 'auth.sign_out', 'auth.sign_up', 'auth.password_change',
      'auth.password_reset', 'auth.session_revoke', 'auth.invitation', 'auth.extension_token',
      'auth.desktop_device',
      'account.status_change', 'credential.model_provider', 'credential.feishu', 'credential.tencent_docs',
      'credential.email', 'credential.wechat', 'credential.mcp_server', 'credential.key_rotation',
      'billing.subscription_change', 'entitlement.override_change', 'external_action.approval'
    ));

  INSERT INTO schema_migrations (version) VALUES ('0098');
END;
$migration$;
COMMIT;
