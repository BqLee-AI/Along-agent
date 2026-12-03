BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0053') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0052') THEN
    RAISE EXCEPTION '0052 must be applied before 0053';
  END IF;

  ALTER TABLE conversations ADD CONSTRAINT conversations_inbox_owner_key UNIQUE (id, owner_id);
  ALTER TABLE agent_runs ADD CONSTRAINT agent_runs_inbox_scope_key UNIQUE (id, owner_id, conversation_id);

  CREATE TABLE agent_event_inbox (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    source text NOT NULL CHECK (source IN ('chat', 'followup')),
    source_key text NOT NULL,
    payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
    run_id uuid UNIQUE,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    handed_off_at timestamptz,
    rejected_at timestamptz,
    rejection_reason text,
    UNIQUE (owner_id, source, source_key),
    FOREIGN KEY (conversation_id, owner_id) REFERENCES conversations(id, owner_id),
    FOREIGN KEY (run_id, owner_id, conversation_id) REFERENCES agent_runs(id, owner_id, conversation_id),
    CHECK ((run_id IS NULL) = (handed_off_at IS NULL)),
    CHECK ((rejected_at IS NULL) = (rejection_reason IS NULL)),
    CHECK (run_id IS NULL OR rejected_at IS NULL)
  );
  CREATE INDEX agent_event_inbox_pending ON agent_event_inbox (source, created_at, id)
    WHERE run_id IS NULL AND rejected_at IS NULL;

  INSERT INTO schema_migrations(version) VALUES ('0053');
END;
$migration$;
COMMIT;
