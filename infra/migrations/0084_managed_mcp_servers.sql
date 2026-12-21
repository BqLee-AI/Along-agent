-- Managed personal remote MCP servers and append-only tool catalog snapshots (#398).
-- Enforces per-owner RLS (ENABLE + FORCE), composite FK tenant binding without
-- cascade deletion, append-only snapshot immutability trigger, narrow runtime
-- role privileges, and the credential.mcp_server security audit event type.

BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0084') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0083') THEN
    RAISE EXCEPTION '0083 must be applied before 0084';
  END IF;

  CREATE TABLE mcp_servers (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users (id),
    slug text NOT NULL CHECK (
      slug ~ '^[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?$'
      AND position('__' in slug) = 0
    ),
    display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
    endpoint_url text NOT NULL CHECK (char_length(endpoint_url) BETWEEN 8 AND 2048),
    auth_kind text NOT NULL CHECK (auth_kind IN ('none', 'bearer', 'header')),
    auth_header_name text CHECK (
      (auth_kind = 'none' AND auth_header_name IS NULL)
      OR (auth_kind = 'bearer' AND auth_header_name = 'authorization')
      OR (auth_kind = 'header' AND auth_header_name IS NOT NULL AND char_length(auth_header_name) BETWEEN 1 AND 128)
    ),
    credential_ciphertext text CHECK (
      (auth_kind = 'none' AND credential_ciphertext IS NULL)
      OR (
        auth_kind <> 'none'
        AND (
          status = 'deleted'
          OR (credential_ciphertext IS NOT NULL AND octet_length(credential_ciphertext) > 0)
        )
      )
    ),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'deleted')),
    revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
    grant_revision integer NOT NULL DEFAULT 1 CHECK (grant_revision >= 1),
    latest_catalog_revision integer NOT NULL DEFAULT 0 CHECK (latest_catalog_revision >= 0),
    last_synced_at timestamptz,
    last_sync_error_code text CHECK (
      last_sync_error_code IS NULL OR char_length(last_sync_error_code) BETWEEN 1 AND 64
    ),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    deleted_at timestamptz,
    UNIQUE (owner_id, id),
    UNIQUE (owner_id, slug),
    CHECK (
      (status = 'deleted' AND deleted_at IS NOT NULL AND credential_ciphertext IS NULL)
      OR (status <> 'deleted' AND deleted_at IS NULL)
    )
  );
  CREATE INDEX mcp_servers_owner_status_idx ON mcp_servers (owner_id, status, created_at, id);

  -- Snapshots are append-only historical evidence referenced by catalog_revision.
  -- Composite FK (owner_id, server_id) prevents cross-tenant attachment and omits
  -- ON DELETE CASCADE so soft-deleting a server never destroys historical snapshots.
  CREATE TABLE mcp_server_tool_snapshots (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    server_id uuid NOT NULL,
    catalog_revision integer NOT NULL CHECK (catalog_revision >= 1),
    grant_revision integer NOT NULL CHECK (grant_revision >= 1),
    tools_json jsonb NOT NULL CHECK (jsonb_typeof(tools_json) = 'array'),
    catalog_sha256 text NOT NULL CHECK (catalog_sha256 ~ '^[a-f0-9]{64}$'),
    synced_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (owner_id, server_id, catalog_revision),
    FOREIGN KEY (owner_id, server_id) REFERENCES mcp_servers (owner_id, id)
  );
  CREATE INDEX mcp_server_tool_snapshots_owner_server_rev_idx
    ON mcp_server_tool_snapshots (owner_id, server_id, catalog_revision DESC);

  CREATE FUNCTION mcp_server_tool_snapshots_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    RAISE EXCEPTION 'mcp_server_tool_snapshots is append-only' USING ERRCODE = 'P0001';
  END;
  $$;
  CREATE TRIGGER mcp_server_tool_snapshots_no_update_delete
    BEFORE UPDATE OR DELETE ON mcp_server_tool_snapshots
    FOR EACH ROW EXECUTE FUNCTION mcp_server_tool_snapshots_reject_mutation();

  ALTER TABLE mcp_servers ENABLE ROW LEVEL SECURITY;
  ALTER TABLE mcp_servers FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON mcp_servers
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  ALTER TABLE mcp_server_tool_snapshots ENABLE ROW LEVEL SECURITY;
  ALTER TABLE mcp_server_tool_snapshots FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON mcp_server_tool_snapshots
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  -- Default privileges from init-roles.sql may grant broad CRUD on new tables.
  -- Explicitly revoke first so only minimal per-role privileges remain.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON TABLE mcp_servers, mcp_server_tool_snapshots FROM along_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE mcp_servers TO along_app;
    GRANT SELECT, INSERT ON TABLE mcp_server_tool_snapshots TO along_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON TABLE mcp_servers, mcp_server_tool_snapshots FROM along_worker;
    GRANT SELECT ON TABLE mcp_servers TO along_worker;
    GRANT UPDATE (credential_ciphertext) ON TABLE mcp_servers TO along_worker;
    GRANT SELECT, INSERT ON TABLE mcp_server_tool_snapshots TO along_worker;
  END IF;

  -- Preserve the full 0080 event set and add credential.mcp_server.
  ALTER TABLE security_audit_events DROP CONSTRAINT security_audit_events_event_type_check,
    ADD CONSTRAINT security_audit_events_event_type_check CHECK (event_type IN (
      'auth.sign_in', 'auth.sign_out', 'auth.sign_up', 'auth.password_change',
      'auth.password_reset', 'auth.session_revoke', 'auth.invitation', 'auth.extension_token',
      'account.status_change', 'credential.model_provider',
      'credential.feishu', 'credential.tencent_docs', 'credential.email', 'credential.wechat',
      'credential.mcp_server',
      'credential.key_rotation', 'billing.subscription_change', 'entitlement.override_change'
    ));

  INSERT INTO schema_migrations (version) VALUES ('0084');
END;
$migration$;
COMMIT;
