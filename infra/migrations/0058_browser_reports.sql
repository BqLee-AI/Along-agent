BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0058') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0057') THEN
    RAISE EXCEPTION '0057 must be applied before 0058';
  END IF;

  -- A row reserves the Run's sole outbound click. Content becomes visible only on acceptance.
  CREATE TABLE browser_reports (
    run_id uuid PRIMARY KEY REFERENCES agent_runs (id) ON DELETE RESTRICT,
    invocation_id uuid NOT NULL UNIQUE REFERENCES tool_invocations (invocation_id) ON DELETE RESTRICT,
    owner_id uuid NOT NULL,
    conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE RESTRICT,
    metadata jsonb,
    markdown text,
    CONSTRAINT browser_reports_acceptance_check CHECK ((metadata IS NULL) = (markdown IS NULL))
  );

  INSERT INTO schema_migrations (version) VALUES ('0058');
END;
$migration$;
COMMIT;
