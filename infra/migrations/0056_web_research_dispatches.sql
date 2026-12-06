BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0056') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0055') THEN
    RAISE EXCEPTION '0055 must be applied before 0056';
  END IF;

  -- Persist permits before outbound I/O. The Run lock serializes cap checks and inserts.
  CREATE TABLE web_research_dispatches (
    run_id uuid NOT NULL,
    invocation_id uuid NOT NULL REFERENCES tool_invocations (invocation_id) ON DELETE RESTRICT,
    action text NOT NULL CHECK (action IN ('search', 'read')),
    target_hash text NOT NULL CHECK (target_hash ~ '^[0-9a-f]{64}$'),
    PRIMARY KEY (run_id, action, target_hash)
  );
  CREATE INDEX web_research_dispatches_invocation_idx ON web_research_dispatches (invocation_id);

  INSERT INTO schema_migrations (version) VALUES ('0056');
END;
$migration$;
COMMIT;
