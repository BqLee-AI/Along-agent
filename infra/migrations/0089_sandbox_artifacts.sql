-- Code sandbox artifact receipts, storage category expansion, and historical Bot cleanup (#399 Phase 2).
-- Reuses agent_runs_inbox_scope_key (0053) without duplicating its index, adds composite uniqueness
-- on tool_invocations (owner_id, conversation_id, run_id, invocation_id), expands stored_objects.category
-- to accept 'sandbox_artifact', creates immutable run_artifacts with forced per-owner RLS, and strips
-- any pre-existing inert 'sandbox_run' entries from historical personal_bots.config.tool_ids without
-- modifying personal_bot_config_shape (works cleanly under non-BYPASSRLS table owners).

BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0089') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0088') THEN
    RAISE EXCEPTION '0088 must be applied before 0089';
  END IF;

  -- Strip any pre-existing inert 'sandbox_run' string from historical Bot tool_ids so upgrading
  -- never silently activates code execution on legacy Bots without explicit re-authorization.
  -- Temporarily lift FORCE RLS inside this atomic migration transaction (matching 0085) so a
  -- non-BYPASSRLS table owner can clean cross-owner historical rows, then restore FORCE RLS immediately.
  ALTER TABLE personal_bots NO FORCE ROW LEVEL SECURITY;

  UPDATE personal_bots
  SET
    revision = revision + 1,
    config = jsonb_set(
      config,
      '{tool_ids}',
      COALESCE(
        (
          SELECT jsonb_agg(elem.value ORDER BY elem.ord)
          FROM jsonb_array_elements_text(config->'tool_ids') WITH ORDINALITY AS elem(value, ord)
          WHERE elem.value <> 'sandbox_run'
        ),
        '[]'::jsonb
      ),
      false
    )
  WHERE EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(config->'tool_ids') AS tool(name)
    WHERE tool.name = 'sandbox_run'
  );

  ALTER TABLE personal_bots FORCE ROW LEVEL SECURITY;

  -- Expand stored_objects.category CHECK to allow internal-only 'sandbox_artifact' objects.
  ALTER TABLE stored_objects
    DROP CONSTRAINT stored_objects_category_check,
    ADD CONSTRAINT stored_objects_category_check CHECK (
      category IN (
        'avatar',
        'attachment',
        'workspace_file',
        'browser_artifact',
        'proactive_draft',
        'standing_draft',
        'sandbox_artifact'
      )
    );

  -- 0087 added UNIQUE (owner_id, invocation_id); run_artifacts additionally binds conversation_id
  -- and run_id to prevent cross-Run/cross-conversation artifact attachment.
  ALTER TABLE tool_invocations
    ADD CONSTRAINT tool_invocations_owner_conv_run_inv_uniq
      UNIQUE (owner_id, conversation_id, run_id, invocation_id);

  -- Reuses agent_runs_inbox_scope_key UNIQUE (id, owner_id, conversation_id) from 0053 directly.
  CREATE TABLE run_artifacts (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    run_id uuid NOT NULL,
    invocation_id uuid NOT NULL,
    object_id uuid NOT NULL,
    filename text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 255),
    content_type text NOT NULL CHECK (char_length(content_type) BETWEEN 1 AND 200),
    byte_size bigint NOT NULL CHECK (byte_size >= 0),
    sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    kind text NOT NULL CHECK (kind IN ('image', 'spreadsheet', 'document', 'data', 'text')),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (owner_id, object_id),
    UNIQUE (owner_id, run_id, invocation_id, id),
    FOREIGN KEY (run_id, owner_id, conversation_id)
      REFERENCES agent_runs (id, owner_id, conversation_id) ON DELETE RESTRICT,
    FOREIGN KEY (owner_id, conversation_id, run_id, invocation_id)
      REFERENCES tool_invocations (owner_id, conversation_id, run_id, invocation_id) ON DELETE RESTRICT,
    FOREIGN KEY (owner_id, object_id)
      REFERENCES stored_objects (owner_id, id) ON DELETE RESTRICT
  );
  CREATE INDEX run_artifacts_owner_run_created_idx
    ON run_artifacts (owner_id, run_id, created_at, id);

  ALTER TABLE run_artifacts ENABLE ROW LEVEL SECURITY;
  ALTER TABLE run_artifacts FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON run_artifacts
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  -- Track single-use temporary chart visual inspections across pause/resume without persisting
  -- any image bytes or base64 in Postgres or snapshots.
  CREATE TABLE run_chart_inspections (
    owner_id uuid NOT NULL,
    run_id uuid NOT NULL,
    artifact_id uuid NOT NULL,
    invocation_id uuid NOT NULL,
    inspected_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, run_id, artifact_id),
    FOREIGN KEY (owner_id, run_id, invocation_id, artifact_id)
      REFERENCES run_artifacts (owner_id, run_id, invocation_id, id) ON DELETE RESTRICT
  );
  ALTER TABLE run_chart_inspections ENABLE ROW LEVEL SECURITY;
  ALTER TABLE run_chart_inspections FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON run_chart_inspections
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  -- Revoke broad default privileges from init-roles.sql first so immutable receipt tables stay minimal.
  -- Artifact acceptance and chart inspection run strictly under along_app; along_worker only reads.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON TABLE run_artifacts, run_chart_inspections FROM along_app;
    GRANT SELECT, INSERT ON TABLE run_artifacts, run_chart_inspections TO along_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON TABLE run_artifacts, run_chart_inspections FROM along_worker;
    GRANT SELECT ON TABLE run_artifacts, run_chart_inspections TO along_worker;
  END IF;

  INSERT INTO schema_migrations (version) VALUES ('0089');
END;
$migration$;
COMMIT;
