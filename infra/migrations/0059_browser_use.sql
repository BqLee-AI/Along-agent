BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0059') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0058') THEN
    RAISE EXCEPTION '0058 must be applied before 0059';
  END IF;

  CREATE TABLE browser_use_actions (
    invocation_id uuid PRIMARY KEY REFERENCES tool_invocations (invocation_id) ON DELETE RESTRICT,
    run_id uuid NOT NULL REFERENCES agent_runs (id) ON DELETE RESTRICT,
    starts_session boolean NOT NULL
  );
  CREATE UNIQUE INDEX browser_use_one_start ON browser_use_actions (run_id) WHERE starts_session;

  -- The exact presentation exists only in the running browser. The digest and
  -- waiting checkpoint bind the decision without storing headers or form data.
  CREATE TABLE browser_use_approvals (
    approval_id uuid PRIMARY KEY,
    invocation_id uuid NOT NULL UNIQUE REFERENCES tool_invocations (invocation_id) ON DELETE RESTRICT,
    presentation_hash text NOT NULL,
    status text NOT NULL DEFAULT 'pending',
    checkpoint_id uuid REFERENCES run_checkpoints (id) ON DELETE RESTRICT,
    release_invocation_id uuid UNIQUE REFERENCES tool_invocations (invocation_id) ON DELETE RESTRICT,
    CONSTRAINT browser_use_approvals_hash_check CHECK (presentation_hash ~ '^[0-9a-f]{64}$'),
    CONSTRAINT browser_use_approvals_decision_check CHECK (
      (status = 'pending' AND checkpoint_id IS NULL) OR
      (status IN ('approved', 'rejected') AND checkpoint_id IS NOT NULL)
    ),
    CONSTRAINT browser_use_approvals_release_check CHECK (
      status = 'approved' OR release_invocation_id IS NULL
    )
  );

  -- Bytes are created in the same transaction that accepts the tool receipt.
  CREATE TABLE browser_use_artifacts (
    file_id uuid PRIMARY KEY,
    invocation_id uuid NOT NULL UNIQUE REFERENCES tool_invocations (invocation_id) ON DELETE RESTRICT,
    name text NOT NULL,
    content bytea NOT NULL,
    CONSTRAINT browser_use_artifacts_name_check CHECK (length(name) BETWEEN 1 AND 255),
    CONSTRAINT browser_use_artifacts_size_check CHECK (octet_length(content) <= 1048576)
  );

  INSERT INTO schema_migrations (version) VALUES ('0059');
END;
$migration$;
COMMIT;
