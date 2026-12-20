BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0076') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0075') THEN
    RAISE EXCEPTION '0075 must be applied before 0076';
  END IF;

  ALTER TABLE news_subscriptions
    ADD COLUMN IF NOT EXISTS lease_until timestamptz,
    ADD COLUMN IF NOT EXISTS last_checked_at timestamptz;
  CREATE INDEX IF NOT EXISTS news_subscriptions_fair_due
    ON news_subscriptions (last_checked_at NULLS FIRST, owner_id) WHERE enabled = true;

  CREATE TABLE worker_owner_backoffs (
    owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    worker_kind text NOT NULL,
    consecutive_failures integer NOT NULL DEFAULT 0,
    backoff_until timestamptz NOT NULL,
    last_error_code text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, worker_kind)
  );
  ALTER TABLE worker_owner_backoffs ENABLE ROW LEVEL SECURITY;
  ALTER TABLE worker_owner_backoffs FORCE ROW LEVEL SECURITY;
  -- Worker discovery uses BYPASSRLS; an application connection always needs an owner.
  CREATE POLICY owner_isolation ON worker_owner_backoffs
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  IF to_regrole('along_app') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON worker_owner_backoffs TO along_app;
  END IF;
  IF to_regrole('along_worker') IS NOT NULL THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON worker_owner_backoffs TO along_worker;
  END IF;

  CREATE INDEX IF NOT EXISTS account_memory_learning_owner_due
    ON account_memory_learning_jobs (owner_id, available_at, id) WHERE state='pending';
  CREATE INDEX IF NOT EXISTS office_learning_roots_owner_due ON office_learning_roots (owner_id, due_at, id);
  CREATE INDEX IF NOT EXISTS standing_task_runs_owner_due ON standing_task_runs (owner_id, created_at, id);
  CREATE INDEX IF NOT EXISTS agent_runs_active_owner_status ON agent_runs (owner_id, status)
    WHERE status IN ('queued', 'running');

  INSERT INTO schema_migrations(version) VALUES ('0076');
END;
$migration$;
COMMIT;
