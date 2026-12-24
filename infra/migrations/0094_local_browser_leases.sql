-- Local Chrome/Edge single-tab lease and one-shot command ledger (Issue #426 Phase 2).
-- Keeps PostgreSQL as the single source of truth across api|worker|all roles with strict
-- per-owner RLS and narrow runtime privileges (no DELETE on leases or command ledger rows).
BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0094') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0093') THEN
    RAISE EXCEPTION '0093 must be applied before 0094';
  END IF;

  CREATE TABLE local_browser_leases (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    extension_token_id uuid NOT NULL REFERENCES browser_extension_tokens(id) ON DELETE CASCADE,
    run_id uuid NULL REFERENCES agent_runs(id) ON DELETE SET NULL,
    initial_origin text NOT NULL CHECK (char_length(initial_origin) BETWEEN 8 AND 512),
    allowed_origins jsonb NOT NULL CHECK (jsonb_typeof(allowed_origins) = 'array'),
    current_url text NOT NULL CHECK (char_length(current_url) BETWEEN 8 AND 4096),
    tab_title text NOT NULL DEFAULT '' CHECK (char_length(tab_title) <= 512),
    approval_mode text NOT NULL DEFAULT 'high_impact' CHECK (approval_mode IN ('high_impact', 'every_action')),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'bound', 'revoked', 'expired')),
    heartbeat_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz NULL,
    revoke_reason text NULL CHECK (revoke_reason IS NULL OR char_length(revoke_reason) <= 128),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
    CHECK (status <> 'bound' OR run_id IS NOT NULL)
  );

  CREATE UNIQUE INDEX local_browser_leases_run_id_uniq
    ON local_browser_leases (run_id)
    WHERE run_id IS NOT NULL;
  CREATE INDEX local_browser_leases_owner_status_expires_idx
    ON local_browser_leases (owner_id, status, expires_at DESC, id);
  CREATE INDEX local_browser_leases_owner_token_status_idx
    ON local_browser_leases (owner_id, extension_token_id, status);

  CREATE TABLE local_browser_commands (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    lease_id uuid NOT NULL REFERENCES local_browser_leases(id) ON DELETE CASCADE,
    owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    run_id uuid NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
    invocation_id uuid NOT NULL UNIQUE,
    action jsonb NOT NULL CHECK (jsonb_typeof(action) = 'object'),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'claimed', 'completed', 'failed', 'cancelled')),
    result jsonb NULL CHECK (result IS NULL OR jsonb_typeof(result) = 'object'),
    error_code text NULL CHECK (error_code IS NULL OR char_length(error_code) <= 64),
    pending_approval_id uuid NULL UNIQUE,
    pending_action jsonb NULL CHECK (pending_action IS NULL OR jsonb_typeof(pending_action) = 'object'),
    approval_status text NULL CHECK (approval_status IS NULL OR approval_status IN ('pending', 'approved', 'rejected')),
    approval_decided_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    claimed_at timestamptz NULL,
    completed_at timestamptz NULL,
    -- Guard against SQL three-valued logic where NULL IN (...) = TRUE would evaluate to NULL and pass CHECK.
    CHECK ((approval_status IS NOT NULL AND approval_status IN ('approved', 'rejected')) = (approval_decided_at IS NOT NULL)),
    CHECK ((pending_approval_id IS NULL) = (pending_action IS NULL) AND (pending_approval_id IS NULL) = (approval_status IS NULL))
  );

  CREATE INDEX local_browser_commands_lease_status_created_idx
    ON local_browser_commands (lease_id, status, created_at ASC, id);
  CREATE INDEX local_browser_commands_owner_run_created_idx
    ON local_browser_commands (owner_id, run_id, created_at DESC);

  ALTER TABLE local_browser_leases ENABLE ROW LEVEL SECURITY;
  ALTER TABLE local_browser_leases FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON local_browser_leases
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  ALTER TABLE local_browser_commands ENABLE ROW LEVEL SECURITY;
  ALTER TABLE local_browser_commands FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON local_browser_commands
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON local_browser_leases, local_browser_commands FROM along_app;
    GRANT SELECT, INSERT, UPDATE ON local_browser_leases, local_browser_commands TO along_app;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON local_browser_leases, local_browser_commands FROM along_worker;
    GRANT SELECT, INSERT, UPDATE ON local_browser_leases, local_browser_commands TO along_worker;
  END IF;

  INSERT INTO schema_migrations (version) VALUES ('0094');
END;
$migration$;
COMMIT;
