-- Per-action blocked records for standing task runs so a single run can atomically persist
-- a private draft (`standing_task_results.status='draft' + basis`) alongside partial blocked
-- proposals or missing/ambiguous correlation identities without violating 0069's CHECK constraints.
BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0096') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0095') THEN
    RAISE EXCEPTION '0095 must be applied before 0096';
  END IF;

  CREATE TABLE standing_task_action_blocks (
    owner_id uuid NOT NULL,
    run_id uuid NOT NULL,
    source_action_ordinal integer NOT NULL CHECK (source_action_ordinal >= 0),
    action_kind text NOT NULL CHECK (
      action_kind IN ('email_send', 'feishu_calendar_upsert', 'feishu_doc_write')
    ),
    -- Nullable ONLY when reason is missing/ambiguous identity; never fabricate a key or approval ID.
    action_correlation_key text CHECK (
      action_correlation_key IS NULL OR action_correlation_key ~ '^[0-9a-f]{64}$'
    ),
    blocked_by_approval_id uuid,
    reason text NOT NULL CHECK (
      reason IN (
        'related_dispatch_permitted',
        'related_effect_unknown',
        'contradictory_upstream_receipt',
        'delegation_rejected',
        'duplicate_in_batch',
        'missing_correlation_identity',
        'ambiguous_correlation_identity'
      )
    ),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (owner_id, run_id, source_action_ordinal),
    FOREIGN KEY (owner_id, run_id) REFERENCES standing_task_runs (owner_id, id) ON DELETE CASCADE,
    FOREIGN KEY (owner_id, blocked_by_approval_id) REFERENCES external_action_approvals (owner_id, id),
    CONSTRAINT standing_task_action_blocks_reason_fields_check CHECK (
      (
        reason IN (
          'related_dispatch_permitted',
          'related_effect_unknown',
          'contradictory_upstream_receipt',
          'delegation_rejected',
          'duplicate_in_batch'
        )
        AND action_correlation_key IS NOT NULL
        AND blocked_by_approval_id IS NOT NULL
      )
      OR (
        reason IN ('missing_correlation_identity', 'ambiguous_correlation_identity')
        AND action_correlation_key IS NULL
        AND blocked_by_approval_id IS NULL
      )
    )
  );
  CREATE INDEX standing_task_action_blocks_approval_idx
    ON standing_task_action_blocks (owner_id, blocked_by_approval_id)
    WHERE blocked_by_approval_id IS NOT NULL;

  CREATE TRIGGER standing_task_action_blocks_append_only
    BEFORE UPDATE OR DELETE ON standing_task_action_blocks
    FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();

  ALTER TABLE standing_task_action_blocks ENABLE ROW LEVEL SECURITY;
  ALTER TABLE standing_task_action_blocks FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON standing_task_action_blocks
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON standing_task_action_blocks FROM along_app;
    GRANT SELECT ON standing_task_action_blocks TO along_app;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON standing_task_action_blocks FROM along_worker;
    GRANT SELECT, INSERT ON standing_task_action_blocks TO along_worker;
  END IF;

  INSERT INTO schema_migrations (version) VALUES ('0096');
END;
$migration$;
COMMIT;
