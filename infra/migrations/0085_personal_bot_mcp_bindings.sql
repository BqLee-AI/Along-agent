-- Extend personal Bot config shape for managed remote MCP bindings and persist
-- per-Run external MCP tool definition exposure facts (#398 Impl-2).
-- Preserves avatar, skill_ids, and legacy Bot configs while rejecting reserved
-- tool_ids prefixes, malformed bindings, and post-exposure clearing.

BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0085') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0084') THEN
    RAISE EXCEPTION '0084 must be applied before 0085';
  END IF;

  CREATE FUNCTION personal_bot_mcp_bindings_valid(bindings jsonb) RETURNS boolean
  IMMUTABLE STRICT LANGUAGE plpgsql AS $$
  DECLARE
    entry jsonb;
    tool_entry jsonb;
    seen_servers text[] := ARRAY[]::text[];
    seen_tools text[];
    server_id_lower text;
    rev_num numeric;
    tool_name text;
    total_tools integer := 0;
  BEGIN
    IF jsonb_typeof(bindings) <> 'array' THEN RETURN false; END IF;
    IF jsonb_array_length(bindings) > 32 THEN RETURN false; END IF;

    FOR entry IN SELECT value FROM jsonb_array_elements(bindings) LOOP
      IF jsonb_typeof(entry) <> 'object' THEN RETURN false; END IF;
      IF NOT (entry ?& ARRAY['server_id', 'catalog_revision', 'allowed_tools'])
        OR (entry - ARRAY['server_id', 'catalog_revision', 'allowed_tools']) <> '{}'::jsonb
      THEN
        RETURN false;
      END IF;

      IF jsonb_typeof(entry->'server_id') <> 'string'
        OR (entry->>'server_id') !~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'
      THEN
        RETURN false;
      END IF;
      server_id_lower := lower(entry->>'server_id');
      IF server_id_lower = ANY(seen_servers) THEN RETURN false; END IF;
      seen_servers := array_append(seen_servers, server_id_lower);

      IF jsonb_typeof(entry->'catalog_revision') <> 'number' THEN RETURN false; END IF;
      rev_num := (entry->>'catalog_revision')::numeric;
      IF trunc(rev_num) <> rev_num OR rev_num < 1 OR rev_num > 2147483647 THEN RETURN false; END IF;

      IF jsonb_typeof(entry->'allowed_tools') <> 'array' THEN RETURN false; END IF;
      IF jsonb_array_length(entry->'allowed_tools') < 1 OR jsonb_array_length(entry->'allowed_tools') > 32 THEN
        RETURN false;
      END IF;

      seen_tools := ARRAY[]::text[];
      FOR tool_entry IN SELECT value FROM jsonb_array_elements(entry->'allowed_tools') LOOP
        IF jsonb_typeof(tool_entry) <> 'string' THEN RETURN false; END IF;
        tool_name := tool_entry #>> '{}';
        IF char_length(tool_name) < 1 OR char_length(tool_name) > 256 OR tool_name ~ E'[\\r\\n]' THEN
          RETURN false;
        END IF;
        IF tool_name = ANY(seen_tools) THEN RETURN false; END IF;
        seen_tools := array_append(seen_tools, tool_name);
        total_tools := total_tools + 1;
        IF total_tools > 32 THEN RETURN false; END IF;
      END LOOP;
    END LOOP;

    RETURN true;
  END;
  $$;

  CREATE FUNCTION personal_bot_mcp_config_valid(config jsonb) RETURNS boolean
  IMMUTABLE STRICT LANGUAGE plpgsql AS $$
  BEGIN
    IF jsonb_typeof(config) <> 'object' THEN RETURN false; END IF;
    IF NOT personal_bot_skill_config_valid((config - 'avatar') - 'mcp_bindings') THEN
      RETURN false;
    END IF;
    -- Ordinary tool_ids must never grant reserved MCP prefixes or the skill loader
    -- (finish_goal remains allowed in tool_ids for existing Bot configs & smoke contracts).
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(config->'tool_ids') AS tool(name)
      WHERE name LIKE 'mcp\_\_%' ESCAPE '\' OR name = 'load_skill'
    ) THEN
      RETURN false;
    END IF;
    IF (config ? 'avatar') AND NOT (
      jsonb_typeof(config->'avatar') = 'string'
      AND length(config->>'avatar') <= 65536
      AND config->>'avatar' ~ '^data:image/jpeg;base64,/9j/(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$'
    ) THEN
      RETURN false;
    END IF;
    IF (config ? 'mcp_bindings') AND NOT personal_bot_mcp_bindings_valid(config->'mcp_bindings') THEN
      RETURN false;
    END IF;
    RETURN true;
  END;
  $$;

  -- Strip reserved identifiers (`mcp__*`, `load_skill`) from historical
  -- Bot configs' `tool_ids` before installing the stricter CHECK constraint. Those strings
  -- never held runtime execution authority under pre-0085 rules; removing them preserves
  -- all other fields, remaining tool_ids order (including `finish_goal`), and historical Run
  -- frozen_context while bumping revision on modified rows so stale clients cannot silently
  -- overwrite them.
  -- Temporarily lift FORCE RLS inside this atomic migration transaction so a plain
  -- non-BYPASSRLS table owner can clean cross-owner historical rows without setting
  -- app.current_owner_id, then restore FORCE RLS immediately before adding the CHECK.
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
          WHERE elem.value NOT LIKE 'mcp\_\_%' ESCAPE '\'
            AND elem.value <> 'load_skill'
        ),
        '[]'::jsonb
      ),
      false
    )
  WHERE EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(config->'tool_ids') AS tool(name)
    WHERE tool.name LIKE 'mcp\_\_%' ESCAPE '\'
       OR tool.name = 'load_skill'
  );

  ALTER TABLE personal_bots FORCE ROW LEVEL SECURITY;

  ALTER TABLE personal_bots DROP CONSTRAINT personal_bot_config_shape;
  ALTER TABLE personal_bots ADD CONSTRAINT personal_bot_config_shape
    CHECK (personal_bot_mcp_config_valid(config));

  -- Monotonic append-only record proving that external MCP tool definitions were
  -- submitted to the model for this Run. Survives pause, compact, and attempt switches
  -- without impersonating tool_invocations or tool_calls receipts.
  CREATE TABLE run_external_tool_exposures (
    run_id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    exposed_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (run_id, owner_id) REFERENCES agent_runs (id, owner_id)
  );

  CREATE FUNCTION run_external_tool_exposures_reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    RAISE EXCEPTION 'run_external_tool_exposures is append-only' USING ERRCODE = 'P0001';
  END;
  $$;
  CREATE TRIGGER run_external_tool_exposures_no_update_delete
    BEFORE UPDATE OR DELETE ON run_external_tool_exposures
    FOR EACH ROW EXECUTE FUNCTION run_external_tool_exposures_reject_mutation();

  ALTER TABLE run_external_tool_exposures ENABLE ROW LEVEL SECURITY;
  ALTER TABLE run_external_tool_exposures FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON run_external_tool_exposures
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON TABLE run_external_tool_exposures FROM along_app;
    GRANT SELECT, INSERT ON TABLE run_external_tool_exposures TO along_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON TABLE run_external_tool_exposures FROM along_worker;
    GRANT SELECT, INSERT ON TABLE run_external_tool_exposures TO along_worker;
  END IF;

  INSERT INTO schema_migrations (version) VALUES ('0085');
END;
$migration$;
COMMIT;
