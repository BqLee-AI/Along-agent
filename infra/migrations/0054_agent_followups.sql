BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0054') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0053') THEN
    RAISE EXCEPTION '0053 must be applied before 0054';
  END IF;

  CREATE TABLE agent_followups (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    bot_id uuid NOT NULL REFERENCES personal_bots(id),
    source_run_id uuid NOT NULL UNIQUE,
    input_message_id uuid NOT NULL REFERENCES messages(id),
    workspace_id text NOT NULL CHECK (workspace_id <> ''),
    document_path text NOT NULL CHECK (document_path <> ''),
    condition text NOT NULL CHECK (condition <> ''),
    workspace_grant jsonb NOT NULL CHECK (jsonb_typeof(workspace_grant) = 'object'),
    notification_scope text NOT NULL DEFAULT 'owner_in_app' CHECK (notification_scope = 'owner_in_app'),
    due_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL CHECK (expires_at > due_at),
    payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
    status text NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled','queued','cancelled','expired')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (source_run_id, owner_id, conversation_id) REFERENCES agent_runs(id, owner_id, conversation_id)
  );

  CREATE INDEX agent_followups_due ON agent_followups (due_at, id) WHERE status='scheduled';
  CREATE INDEX agent_followups_history ON agent_followups (owner_id, conversation_id, created_at DESC, id);

  INSERT INTO schema_migrations(version) VALUES ('0054');
END;
$migration$;
COMMIT;
