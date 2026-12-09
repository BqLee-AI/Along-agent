BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0060') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0059') THEN
    RAISE EXCEPTION '0059 must be applied before 0060';
  END IF;

  -- Private releases have no model invocation. Commit their one-use claim
  -- before dispatch so a lost connection cannot erase evidence of an effect.
  CREATE TABLE browser_private_releases (
    run_id uuid NOT NULL REFERENCES agent_runs (id) ON DELETE RESTRICT,
    request_id uuid NOT NULL,
    PRIMARY KEY (run_id, request_id)
  );

  INSERT INTO schema_migrations (version) VALUES ('0060');
END;
$migration$;
COMMIT;
