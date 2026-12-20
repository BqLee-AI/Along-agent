BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0077') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0076') THEN
    RAISE EXCEPTION '0076 must be applied before 0077';
  END IF;

  -- No user FK: failed anonymous attempts have no owner, and account removal
  -- must not delete or rewrite historical evidence.
  CREATE TABLE security_audit_events (
    id uuid PRIMARY KEY,
    owner_id uuid,
    actor_id uuid,
    event_type text NOT NULL CHECK (event_type IN (
      'auth.sign_in', 'auth.sign_out', 'auth.sign_up', 'auth.password_change',
      'auth.password_reset', 'auth.session_revoke', 'auth.invitation', 'auth.extension_token',
      'account.status_change', 'credential.model_provider',
      'credential.feishu', 'credential.tencent_docs', 'credential.email', 'credential.wechat',
      'credential.key_rotation'
    )),
    outcome text NOT NULL CHECK (outcome IN ('succeeded', 'failed', 'denied', 'rate_limited')),
    resource_type text,
    resource_id text,
    ip_address text,
    user_agent_hash text,
    request_id text,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    recorded_at_utc timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX security_audit_owner_time ON security_audit_events (owner_id, recorded_at_utc DESC);
  CREATE INDEX security_audit_type_time ON security_audit_events (event_type, recorded_at_utc DESC);
  CREATE INDEX security_audit_request ON security_audit_events (request_id) WHERE request_id IS NOT NULL;

  CREATE FUNCTION security_audit_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    RAISE EXCEPTION 'security_audit_events is append-only' USING ERRCODE = 'P0001';
  END;
  $$;
  CREATE TRIGGER security_audit_no_update_delete BEFORE UPDATE OR DELETE ON security_audit_events
    FOR EACH ROW EXECUTE FUNCTION security_audit_reject_mutation();

  ALTER TABLE security_audit_events ENABLE ROW LEVEL SECURITY;
  ALTER TABLE security_audit_events FORCE ROW LEVEL SECURITY;
  CREATE POLICY security_audit_owner_read ON security_audit_events FOR SELECT
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  CREATE POLICY security_audit_owner_insert ON security_audit_events FOR INSERT
    WITH CHECK (owner_id IS NULL OR owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_app') THEN
    GRANT SELECT, INSERT ON security_audit_events TO along_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_worker') THEN
    GRANT SELECT, INSERT ON security_audit_events TO along_worker;
  END IF;

  -- The logical 1 MiB cap stays unchanged. Account only for the v1:kid:
  -- prefix in private compact storage (0041); provider-only installs omit it.
  IF to_regclass('compact_continuations') IS NOT NULL THEN
    ALTER TABLE compact_continuations
      DROP CONSTRAINT compact_continuations_snapshot_check,
      DROP CONSTRAINT compact_continuations_context_check,
      ADD CONSTRAINT compact_continuations_snapshot_check CHECK (
        CASE WHEN snapshot ? 'encoding' THEN (
          snapshot->>'encoding' = 'feishu-snapshot-aead/1'
          AND jsonb_typeof(snapshot->'ciphertext') = 'string'
          AND snapshot - 'encoding' - 'ciphertext' = '{}'::jsonb
          AND length(regexp_replace(snapshot->>'ciphertext', '^v1:[A-Za-z0-9_-]{1,64}:', '')) BETWEEN 40 AND 1398140
        ) IS TRUE ELSE octet_length(snapshot::text) <= 1048576 END
      ),
      ADD CONSTRAINT compact_continuations_context_check CHECK (
        CASE WHEN context ? 'encoding' THEN (
          context->>'encoding' = 'feishu-snapshot-aead/1'
          AND jsonb_typeof(context->'ciphertext') = 'string'
          AND context - 'encoding' - 'ciphertext' = '{}'::jsonb
          AND length(regexp_replace(context->>'ciphertext', '^v1:[A-Za-z0-9_-]{1,64}:', '')) BETWEEN 40 AND 1398140
        ) IS TRUE ELSE octet_length(context::text) <= 1048576 END
      );
  END IF;
  INSERT INTO schema_migrations(version) VALUES ('0077');
END;
$migration$;
COMMIT;
