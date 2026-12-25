-- Controlled custom PostgreSQL objects not natively emitted by Drizzle generate:
--   1. Deferred / cross-domain foreign keys (if any)
--   2. Functions and triggers (append-only task_events, immutability & guard triggers)
--   3. Row Level Security (ENABLE / FORCE) and policies
--   4. Least-privilege table/column/function grants for along_app & along_worker
--
-- All objects resolve via current_schema() / search_path (no hardcoded public.).

-- =========================================================================
-- 1. Deferred & cross-domain foreign keys
-- =========================================================================
-- Drizzle 0.31.11 truncates CHECK constraint literals containing `;` during generate.
ALTER TABLE "users" ADD CONSTRAINT "users_avatar_check" CHECK (((avatar IS NULL) OR ((length(avatar) <= 65536) AND (avatar ~ '^data:image/jpeg;base64,/9j/(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$'::text))));
--> statement-breakpoint
-- Drizzle does not emit PG15+ column-list ON DELETE SET NULL (col).
ALTER TABLE "messages" ADD CONSTRAINT "messages_reply_run_fkey" FOREIGN KEY ("reply_run_id", "owner_id", "conversation_id") REFERENCES "agent_runs" ("id", "owner_id", "conversation_id") ON DELETE SET NULL ("reply_run_id");
--> statement-breakpoint
ALTER TABLE "desktop_sessions" ADD CONSTRAINT "desktop_sessions_run_id_fkey" FOREIGN KEY ("run_id") REFERENCES "agent_runs" ("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "model_provider_run_bindings" ADD CONSTRAINT "model_provider_run_bindings_run_id_owner_id_fkey" FOREIGN KEY ("run_id", "owner_id") REFERENCES "agent_runs" ("id", "owner_id");
--> statement-breakpoint
ALTER TABLE "model_providers" ADD CONSTRAINT "model_provider_current_version_fk" FOREIGN KEY ("current_version_id", "owner_id", "id") REFERENCES "model_provider_versions" ("id", "owner_id", "provider_id") DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE "bot_run_wechat_deliveries" ADD CONSTRAINT "bot_run_wechat_binding_fk" FOREIGN KEY ("owner_id", "binding_id") REFERENCES "channel_bindings" ("owner_id", "id");
--> statement-breakpoint
ALTER TABLE "tool_calls" ADD CONSTRAINT "tool_calls_approval_id_fkey" FOREIGN KEY ("approval_id") REFERENCES "approvals" ("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "personal_skills" ADD CONSTRAINT "personal_skills_current_revision_fk" FOREIGN KEY ("id", "current_revision") REFERENCES "personal_skill_revisions" ("skill_id", "revision") DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint
ALTER TABLE "r3_memories" ADD CONSTRAINT "r3_memories_current_revision_fk" FOREIGN KEY ("owner_id", "id", "current_revision") REFERENCES "r3_memory_revisions" ("owner_id", "memory_id", "revision") DEFERRABLE INITIALLY DEFERRED;
--> statement-breakpoint

-- =========================================================================
-- 2. Functions
-- =========================================================================
CREATE OR REPLACE FUNCTION agent_revisions_reject_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'agent_revisions is immutable; publish a new revision';
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION agent_runs_guard_frozen_runtime()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF (NEW.execution,NEW.owner_id,NEW.conversation_id,NEW.agent_revision,NEW.mode,
      NEW.budget_max_iterations,NEW.budget_max_tokens,NEW.tools_allowlist,NEW.frozen_context,NEW.input_message_id)
    IS DISTINCT FROM
     (OLD.execution,OLD.owner_id,OLD.conversation_id,OLD.agent_revision,OLD.mode,
      OLD.budget_max_iterations,OLD.budget_max_tokens,OLD.tools_allowlist,OLD.frozen_context,OLD.input_message_id) THEN
    RAISE EXCEPTION 'Run execution and accepted authority are immutable';
  END IF;
  IF OLD.status IN ('done','failed','cancelled') AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'terminal Run is immutable';
  END IF;
  RETURN NEW;
END; $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION approvals_guard_null_tzdb()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    IF NEW.tzdb_version IS NULL AND NOT EXISTS (
      SELECT 1 FROM tasks t
      WHERE t.id = NEW.target_task_id AND t.owner_id = NEW.owner_id
        AND t.time_basis IS NOT NULL AND t.tzdb_version IS NULL
        AND t.fire_at_utc = NEW.fire_at_utc AND t.wall_time = NEW.wall_time
        AND t.timezone_id = NEW.timezone_id AND t.fold = NEW.fold
        AND t.resolved_utc_offset_seconds = NEW.resolved_utc_offset_seconds
    ) THEN
      RAISE EXCEPTION 'null tzdb cancellation must match its UTC elapsed task'
        USING ERRCODE = '23514', CONSTRAINT = 'approvals_tzdb_version_check';
    END IF;
    RETURN NEW;
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION billing_reject_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    RAISE EXCEPTION 'billing_subscription_events is append-only' USING ERRCODE = 'P0001';
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION conversations_guard_personal_bot()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF (NEW.owner_id, NEW.bot_id) IS DISTINCT FROM (OLD.owner_id, OLD.bot_id) THEN
    RAISE EXCEPTION 'conversation Bot ownership is immutable';
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION desktop_action_events_reject_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    RAISE EXCEPTION 'desktop_action_events is append-only' USING ERRCODE = 'P0001';
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION document_approvals_guard_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'document approvals cannot be deleted'; END IF;
  IF (to_jsonb(NEW) - ARRAY['state','apply_invocation_id']) IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['state','apply_invocation_id']) THEN
    RAISE EXCEPTION 'document approval target and presentation are immutable';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state AND NOT
     (OLD.state = 'pending' AND NEW.state IN ('approved','rejected')) THEN
    RAISE EXCEPTION 'document approval decision cannot be reversed';
  END IF;
  IF OLD.apply_invocation_id IS NOT NULL AND NEW.apply_invocation_id IS DISTINCT FROM OLD.apply_invocation_id THEN
    RAISE EXCEPTION 'document approval apply binding is immutable';
  END IF;
  RETURN NEW;
END; $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION document_approvals_guard_predecessor()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE predecessor document_approvals;
BEGIN
  IF NEW.state <> 'pending' OR NEW.apply_invocation_id IS NOT NULL THEN
    RAISE EXCEPTION 'new document approvals must be pending and unbound';
  END IF;
  IF NEW.replaces_approval_id IS NOT NULL THEN
    SELECT * INTO predecessor FROM document_approvals WHERE id=NEW.replaces_approval_id;
    IF NOT FOUND OR predecessor.state <> 'approved' OR predecessor.apply_invocation_id IS NULL OR
       (predecessor.owner_id,predecessor.conversation_id,predecessor.run_id,predecessor.workspace_id,
        predecessor.workspace_grant,predecessor.relative_path) IS DISTINCT FROM
       (NEW.owner_id,NEW.conversation_id,NEW.run_id,NEW.workspace_id,NEW.workspace_grant,NEW.relative_path) THEN
      RAISE EXCEPTION 'document successor must reference an approved bound same-target predecessor';
    END IF;
  END IF;
  RETURN NEW;
END; $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION external_action_guard_approval()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'external action approval cannot be deleted' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF NEW.state <> 'pending' OR NEW.effect_state <> 'not_started' OR num_nonnulls(
        NEW.permit_id, NEW.permitted_at, NEW.executor_instance_id, NEW.executor_process_identity,
        NEW.dispatch_ended_at, NEW.dispatch_end_reason, NEW.dispatch_end_evidence, NEW.upstream_receipt_id,
        NEW.upstream_receipt, NEW.effect_updated_at, NEW.blocked_by_approval_id, NEW.blocked_reason) <> 0 THEN
        RAISE EXCEPTION 'external action approval must start pending, without effect or block' USING ERRCODE = '23514';
      END IF;
      -- Require an already-created predecessor; multi-row inserts cannot
      -- construct a ring of otherwise internally matching revisions.
      IF NEW.replaces_approval_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM external_action_approvals WHERE owner_id = NEW.owner_id AND id = NEW.replaces_approval_id
      ) THEN
        RAISE EXCEPTION 'external action predecessor must already exist' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    IF (NEW.id, NEW.owner_id, NEW.source_kind, NEW.source_invocation_id, NEW.standing_run_id, NEW.source_action_ordinal,
        NEW.delegation_id, NEW.source_evidence, NEW.correlation_basis, NEW.action_correlation_key, NEW.target_connection_id,
        NEW.target_purpose, NEW.target_grant_revision, NEW.action_kind, NEW.frozen_action, NEW.presentation_version,
        NEW.presentation_hash, NEW.seen_content, NEW.replaces_approval_id, NEW.created_at, NEW.expires_at)
       IS DISTINCT FROM
       (OLD.id, OLD.owner_id, OLD.source_kind, OLD.source_invocation_id, OLD.standing_run_id, OLD.source_action_ordinal,
        OLD.delegation_id, OLD.source_evidence, OLD.correlation_basis, OLD.action_correlation_key, OLD.target_connection_id,
        OLD.target_purpose, OLD.target_grant_revision, OLD.action_kind, OLD.frozen_action, OLD.presentation_version,
        OLD.presentation_hash, OLD.seen_content, OLD.replaces_approval_id, OLD.created_at, OLD.expires_at) THEN
      RAISE EXCEPTION 'external action frozen facts are immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.state <> 'pending' AND NEW.state <> OLD.state THEN
      RAISE EXCEPTION 'external action decision is final' USING ERRCODE = '23514';
    END IF;
    IF NEW.effect_state <> OLD.effect_state AND NOT (
      (OLD.effect_state = 'not_started' AND NEW.effect_state = 'dispatching' AND OLD.state = 'approved') OR
      (OLD.effect_state = 'dispatching' AND NEW.effect_state IN ('executed', 'failed', 'unknown')) OR
      (OLD.effect_state = 'unknown' AND NEW.effect_state = 'executed')
    ) THEN
      RAISE EXCEPTION 'illegal external action effect transition' USING ERRCODE = '23514';
    END IF;
    IF OLD.permit_id IS NOT NULL AND (NEW.permit_id, NEW.permitted_at, NEW.executor_instance_id, NEW.executor_process_identity)
      IS DISTINCT FROM (OLD.permit_id, OLD.permitted_at, OLD.executor_instance_id, OLD.executor_process_identity) THEN
      RAISE EXCEPTION 'external action permit is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.dispatch_ended_at IS NOT NULL AND (NEW.dispatch_ended_at, NEW.dispatch_end_reason, NEW.dispatch_end_evidence)
      IS DISTINCT FROM (OLD.dispatch_ended_at, OLD.dispatch_end_reason, OLD.dispatch_end_evidence) THEN
      RAISE EXCEPTION 'external action dispatch end is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.upstream_receipt_id IS NOT NULL AND (NEW.upstream_receipt_id, NEW.upstream_receipt)
      IS DISTINCT FROM (OLD.upstream_receipt_id, OLD.upstream_receipt) THEN
      RAISE EXCEPTION 'external action upstream receipt is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.effect_updated_at IS NOT NULL AND (NEW.effect_updated_at IS NULL OR NEW.effect_updated_at < OLD.effect_updated_at) THEN
      RAISE EXCEPTION 'external action effect time cannot go backwards' USING ERRCODE = '23514';
    END IF;
    IF OLD.blocked_by_approval_id IS NOT NULL AND (
      (NEW.blocked_by_approval_id, NEW.blocked_reason) IS DISTINCT FROM (OLD.blocked_by_approval_id, OLD.blocked_reason)
      OR (NEW.state <> OLD.state AND NEW.state IN ('approved', 'superseded'))
    ) THEN
      RAISE EXCEPTION 'external action block is permanent' USING ERRCODE = '23514';
    END IF;
    IF NEW.blocked_by_approval_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM external_action_approvals WHERE owner_id = NEW.owner_id AND id = NEW.blocked_by_approval_id
        AND action_correlation_key = NEW.action_correlation_key AND permit_id IS NOT NULL AND id <> NEW.id
    ) THEN
      RAISE EXCEPTION 'external action block requires matching permitted approval' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION external_action_guard_decision()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    RAISE EXCEPTION 'external action decisions are append-only' USING ERRCODE = '23514';
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION external_action_validate_pair()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  DECLARE
    a external_action_approvals%ROWTYPE;
    parent external_action_approvals%ROWTYPE;
    d external_action_decisions%ROWTYPE;
    child_id uuid;
    approval_id uuid;
  BEGIN
    IF TG_TABLE_NAME = 'external_action_decisions' THEN
      approval_id := NEW.target_approval_id;
    ELSE
      approval_id := NEW.id;
    END IF;
    SELECT * INTO STRICT a FROM external_action_approvals WHERE owner_id = NEW.owner_id AND id = approval_id;
    IF TG_TABLE_NAME = 'external_action_decisions' THEN
      IF NEW.action = 'resolve_not_effective' THEN
        IF a.effect_state <> 'unknown' OR a.dispatch_ended_at IS NULL OR a.permit_id IS NULL OR
          (NEW.reconciliation_basis->>'permit_id', NEW.reconciliation_basis->>'action_correlation_key')
            IS DISTINCT FROM (a.permit_id::text, a.action_correlation_key) THEN
          RAISE EXCEPTION 'external action resolution requires original ended unknown permit' USING ERRCODE = '23514';
        END IF;
      END IF;
    END IF;
    SELECT * INTO d FROM external_action_decisions WHERE owner_id = a.owner_id AND target_approval_id = a.id AND action IN ('confirm','reject','revise');
    SELECT id INTO child_id FROM external_action_approvals WHERE owner_id = a.owner_id AND replaces_approval_id = a.id;
    IF NOT ((a.state = 'approved' AND d.action IS NOT DISTINCT FROM 'confirm' AND child_id IS NULL) OR
      (a.state = 'rejected' AND d.action IS NOT DISTINCT FROM 'reject' AND child_id IS NULL) OR
      (a.state = 'superseded' AND d.action IS NOT DISTINCT FROM 'revise' AND child_id IS NOT NULL AND d.successor_approval_id IS NOT DISTINCT FROM child_id) OR
      (a.state IN ('pending','expired') AND d.action IS NULL AND child_id IS NULL)) THEN
      RAISE EXCEPTION 'external action approval and terminal decision must agree' USING ERRCODE = '23514';
    END IF;
    IF a.replaces_approval_id IS NOT NULL THEN
      SELECT * INTO STRICT parent FROM external_action_approvals WHERE owner_id = a.owner_id AND id = a.replaces_approval_id;
      IF parent.state <> 'superseded' OR NOT EXISTS (
        SELECT FROM external_action_decisions WHERE owner_id = a.owner_id AND target_approval_id = parent.id AND action = 'revise' AND successor_approval_id = a.id
      ) OR
      (a.source_kind, a.source_invocation_id, a.standing_run_id, a.source_action_ordinal, a.delegation_id, a.source_evidence,
       a.correlation_basis, a.action_correlation_key, a.target_connection_id, a.target_purpose, a.target_grant_revision, a.action_kind, a.expires_at)
      IS DISTINCT FROM
      (parent.source_kind, parent.source_invocation_id, parent.standing_run_id, parent.source_action_ordinal, parent.delegation_id, parent.source_evidence,
       parent.correlation_basis, parent.action_correlation_key, parent.target_connection_id, parent.target_purpose, parent.target_grant_revision, parent.action_kind, parent.expires_at) THEN
        RAISE EXCEPTION 'external action successor requires matching superseded parent and revise receipt' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NULL;
  END;
  $function$;
--> statement-breakpoint
DO $fn$
BEGIN
  EXECUTE format($body$CREATE OR REPLACE FUNCTION has_orphan_history()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET row_security TO 'off'
AS $function$
    SELECT EXISTS (
        SELECT FROM (
            SELECT owner_id FROM %1$I.conversations
            UNION ALL SELECT owner_id FROM %1$I.messages
            UNION ALL SELECT owner_id FROM %1$I.agent_runs
            UNION ALL SELECT owner_id FROM %1$I.run_attempts
            UNION ALL SELECT owner_id FROM %1$I.run_checkpoints
            UNION ALL SELECT owner_id FROM %1$I.agent_revisions
            UNION ALL SELECT owner_id FROM %1$I.conversation_idempotency
            UNION ALL SELECT owner_id FROM %1$I.tool_calls
            UNION ALL SELECT owner_id FROM %1$I.harness_resumes
            UNION ALL SELECT owner_id FROM %1$I.harness_cancellations
            UNION ALL SELECT owner_id FROM %1$I.approvals
            UNION ALL SELECT owner_id FROM %1$I.approval_revision_requests
            UNION ALL SELECT owner_id FROM %1$I.document_approvals
            UNION ALL SELECT owner_id FROM %1$I.document_approval_decisions
            UNION ALL SELECT owner_id FROM %1$I.tasks
            UNION ALL SELECT owner_id FROM %1$I.task_events
            UNION ALL SELECT owner_id FROM %1$I.outbox
            UNION ALL SELECT owner_id FROM %1$I.task_leases
            UNION ALL SELECT owner_id FROM %1$I.security_events
            UNION ALL SELECT owner_id FROM %1$I.notifications
            UNION ALL SELECT owner_id FROM %1$I.tool_invocations
        ) AS history
        WHERE history.owner_id IS NOT NULL
          AND NOT EXISTS (SELECT FROM %1$I.users WHERE users.id = history.owner_id)
    )
$function$$body$, current_schema());
END $fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "has_orphan_history"() FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION installation_search_usage(date)
 RETURNS integer
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET row_security TO 'off'
RETURN (SELECT (count(*))::integer AS count FROM search_budget_reservations WHERE ((search_budget_reservations.budget_day = $1) AND search_budget_reservations.baidu_reserved));
--> statement-breakpoint
REVOKE ALL ON FUNCTION "installation_search_usage"(date) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION mcp_server_tool_snapshots_reject_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    RAISE EXCEPTION 'mcp_server_tool_snapshots is append-only' USING ERRCODE = 'P0001';
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION model_provider_binding_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'model provider run binding is immutable';
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION office_write_grant_guard()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  DECLARE
    is_super boolean := false;
    is_worker_only boolean := false;
  BEGIN
    IF NEW.owner_id IS DISTINCT FROM OLD.owner_id
       OR NEW.purpose IS DISTINCT FROM OLD.purpose
       OR NEW.connection_id IS DISTINCT FROM OLD.connection_id THEN
      RAISE EXCEPTION 'office write grant identity cannot change' USING ERRCODE = '23514';
    END IF;
    IF NEW.status <> 'connected'
       AND (NEW.access_ciphertext IS NOT NULL OR NEW.refresh_ciphertext IS NOT NULL) THEN
      RAISE EXCEPTION 'non-connected office write grant must clear credentials' USING ERRCODE = '23514';
    END IF;
    SELECT COALESCE(rolsuper, false) INTO is_super FROM pg_roles WHERE rolname = current_user;
    IF NOT is_super AND EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
      IF pg_has_role(current_user, 'along_worker', 'MEMBER') THEN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app')
           OR NOT pg_has_role(current_user, 'along_app', 'MEMBER') THEN
          is_worker_only := true;
        END IF;
      END IF;
    END IF;
    IF is_worker_only THEN
      IF (NEW.grant_revision, NEW.authorization_revision, NEW.authorization_app_id,
          NEW.app_id, NEW.open_id, NEW.display_name, NEW.scopes)
         IS DISTINCT FROM
         (OLD.grant_revision, OLD.authorization_revision, OLD.authorization_app_id,
          OLD.app_id, OLD.open_id, OLD.display_name, OLD.scopes) THEN
        RAISE EXCEPTION 'worker cannot mutate office write grant authority' USING ERRCODE = '23514';
      END IF;
      IF OLD.status <> 'connected' AND NEW.status <> OLD.status THEN
        RAISE EXCEPTION 'worker cannot change non-connected office write grant status' USING ERRCODE = '23514';
      END IF;
      IF OLD.status = 'connected' AND NEW.status NOT IN ('connected', 'reconnect', 'permission_denied') THEN
        RAISE EXCEPTION 'worker cannot perform this office write grant status transition' USING ERRCODE = '23514';
      END IF;
    END IF;
    -- Even non-worker callers (app re-auth / disconnect) must rotate grant_revision when
    -- moving into/out of connected or altering bound identity or scopes.
    IF OLD.status <> 'connected' AND NEW.status = 'connected'
       AND NEW.grant_revision = OLD.grant_revision THEN
      RAISE EXCEPTION 'reconnecting office write grant requires a new grant_revision' USING ERRCODE = '23514';
    END IF;
    IF OLD.status = 'connected' AND NEW.status = 'connected'
       AND (NEW.app_id, NEW.open_id, NEW.scopes) IS DISTINCT FROM (OLD.app_id, OLD.open_id, OLD.scopes)
       AND NEW.grant_revision = OLD.grant_revision THEN
      RAISE EXCEPTION 'changing office write grant identity or scopes requires a new grant_revision' USING ERRCODE = '23514';
    END IF;
    IF OLD.status = 'connected' AND NEW.status = 'disconnected'
       AND NEW.grant_revision = OLD.grant_revision THEN
      RAISE EXCEPTION 'disconnecting office write grant requires a new grant_revision' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION personal_bot_config_valid(config jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE STRICT
AS $function$
BEGIN
  IF jsonb_typeof(config) <> 'object' THEN RETURN false; END IF;
  IF jsonb_typeof(config->'tool_ids') IS DISTINCT FROM 'array'
    OR jsonb_typeof(config->'workspace_ids') IS DISTINCT FROM 'array'
  THEN RETURN false; END IF;
  RETURN config ?& ARRAY['name','introduction','role','instructions','model_selection','tool_ids','workspace_ids']
    AND config - ARRAY['name','introduction','role','instructions','model_selection','tool_ids','workspace_ids'] = '{}'::jsonb
    AND jsonb_typeof(config->'name') = 'string'
    AND jsonb_typeof(config->'introduction') = 'string'
    AND jsonb_typeof(config->'role') = 'string'
    AND jsonb_typeof(config->'instructions') = 'string'
    AND (
      config->'model_selection' = 'null'::jsonb
      OR (
        jsonb_typeof(config->'model_selection') = 'object'
        AND (config->'model_selection') ?& ARRAY['provider_id','model_id']
        AND (config->'model_selection') - ARRAY['provider_id','model_id'] = '{}'::jsonb
        AND jsonb_typeof(config->'model_selection'->'provider_id') = 'string'
        AND jsonb_typeof(config->'model_selection'->'model_id') = 'string'
      )
    )
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(config->'tool_ids') AS tool(value)
      WHERE jsonb_typeof(value) <> 'string')
    AND NOT EXISTS (SELECT FROM jsonb_array_elements(config->'workspace_ids') AS workspace(value)
      WHERE jsonb_typeof(value) <> 'string'
        OR value = '""'::jsonb);
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION personal_bot_mcp_bindings_valid(bindings jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE STRICT
AS $function$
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
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION personal_bot_mcp_config_valid(config jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE STRICT
AS $function$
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
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION personal_bot_skill_config_valid(config jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE STRICT
AS $function$
  BEGIN
    IF jsonb_typeof(config) <> 'object' THEN RETURN false; END IF;
    IF NOT personal_bot_config_valid(config - 'skill_ids') THEN RETURN false; END IF;
    IF NOT (config ? 'skill_ids') THEN RETURN true; END IF;
    IF jsonb_typeof(config->'skill_ids') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
    RETURN NOT EXISTS (SELECT FROM jsonb_array_elements(config->'skill_ids') AS skill(value)
      WHERE jsonb_typeof(value) <> 'string'
        OR (value #>> '{}') !~* '^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$');
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION personal_skill_guard_state()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    IF NEW.id <> OLD.id OR NEW.owner_id <> OLD.owner_id OR OLD.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'invalid personal skill transition';
    END IF;
    IF NEW.deleted_at IS NOT NULL THEN
      IF NEW.disabled_at IS NULL OR NEW.current_revision <> OLD.current_revision THEN
        RAISE EXCEPTION 'invalid personal skill transition';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.disabled_at IS NULL AND NEW.disabled_at IS NULL THEN
      IF NEW.current_revision <> OLD.current_revision + 1 THEN
        RAISE EXCEPTION 'invalid personal skill transition';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.disabled_at IS NULL AND NEW.disabled_at IS NOT NULL THEN
      IF NEW.current_revision <> OLD.current_revision THEN
        RAISE EXCEPTION 'invalid personal skill transition';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.disabled_at IS NOT NULL AND NEW.disabled_at IS NULL THEN
      IF NEW.current_revision <> OLD.current_revision THEN
        RAISE EXCEPTION 'invalid personal skill transition';
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'invalid personal skill transition';
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION personal_skill_revision_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    RAISE EXCEPTION 'personal skill revisions are immutable';
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION prompt_versions_reject_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'prompt_versions is immutable; publish a new version';
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION r3_memory_recall_receipt_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    RAISE EXCEPTION 'memory recall receipt is immutable';
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION r3_memory_revision_immutable()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'memory revisions are immutable';
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION resolve_entitlement_override_owner(uuid)
 RETURNS uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET row_security TO 'off'
RETURN (SELECT account_entitlement_overrides.owner_id FROM account_entitlement_overrides WHERE ((account_entitlement_overrides.id = $1) AND (EXISTS (SELECT 1 FROM installation_admin WHERE (installation_admin.user_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))));
--> statement-breakpoint
REVOKE ALL ON FUNCTION "resolve_entitlement_override_owner"(uuid) FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION run_checkpoints_guard_routing()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  accepted record;
  policy_record record;
  decision_record record;
  candidate jsonb;
  source_value jsonb;
  message_text text;
BEGIN
  IF NEW.kind NOT IN ('harness_routing_policy','harness_routing_decision','harness_routing_render') THEN RETURN NEW; END IF;
  SELECT r.*,a.attempt_no,a.status AS attempt_status,a.owner_id AS attempt_owner,
    r.xmin::text AS run_xmin,a.xmin::text AS attempt_xmin INTO accepted
    FROM run_attempts a JOIN agent_runs r ON r.id=a.run_id WHERE a.id=NEW.attempt_id;
  IF NOT FOUND OR accepted.execution<>'harness' OR accepted.attempt_no<>1
    OR accepted.status<>'running' OR accepted.attempt_status<>'running'
    OR accepted.owner_id<>NEW.owner_id OR accepted.attempt_owner<>NEW.owner_id
    OR NEW.stream_protocol_version<>'harness/v5'
    OR jsonb_typeof(NEW.payload) IS DISTINCT FROM 'object'
    OR NEW.payload->>'owner_id' IS DISTINCT FROM NEW.owner_id::text
    OR NEW.payload->>'run_id' IS DISTINCT FROM accepted.id::text
    OR NEW.payload->>'attempt_id' IS DISTINCT FROM NEW.attempt_id::text
    OR NEW.payload->>'message_id' IS DISTINCT FROM accepted.input_message_id::text
    OR EXISTS (SELECT 1 FROM run_attempts WHERE run_id=accepted.id AND attempt_no>1)
    OR NOT EXISTS (SELECT 1 FROM conversations WHERE id=accepted.conversation_id AND owner_id=NEW.owner_id) THEN
    RAISE EXCEPTION 'routing source owner Run and first attempt must match';
  END IF;
  SELECT content INTO message_text FROM messages WHERE id=accepted.input_message_id
    AND owner_id=NEW.owner_id AND conversation_id=accepted.conversation_id AND role='user';
  IF NOT FOUND THEN RAISE EXCEPTION 'routing input message must match'; END IF;
  IF NEW.kind='harness_routing_policy' THEN
    IF accepted.run_xmin<>(txid_current()%4294967296)::text
      OR accepted.attempt_xmin<>(txid_current()%4294967296)::text
      OR NEW.payload->'policy'->>'revision' IS DISTINCT FROM 'r2b/1'
      OR NEW.payload->'policy'->>'mode' IS NULL
      OR NEW.payload->'policy'->>'mode' NOT IN ('off','shadow','enforce') THEN
      RAISE EXCEPTION 'routing policy must be frozen in original admission transaction';
    END IF;
    IF NEW.payload->'policy'->>'mode'='off' THEN
      IF NEW.payload->'policy' IS DISTINCT FROM '{"revision":"r2b/1","mode":"off"}'::jsonb THEN
        RAISE EXCEPTION 'off routing policy has no assets or execution grants';
      END IF;
    ELSIF jsonb_typeof(NEW.payload->'policy'->'candidate_intents') IS DISTINCT FROM 'array'
      OR jsonb_typeof(NEW.payload->'policy'->'direct_intents') IS DISTINCT FROM 'array'
      OR (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(NEW.payload->'policy') AS key)
        IS DISTINCT FROM ARRAY['bundle_sha256','candidate_intents','competition','deadline_ms','direct_intents',
          'encoding_sha256','guard_revision','handler_revision','max_inflight','mode','parser_revision',
          'renderer_revision','revision','scorer_revision','thresholds']
      OR jsonb_typeof(NEW.payload->'policy'->'thresholds') IS DISTINCT FROM 'object'
      OR jsonb_typeof(NEW.payload->'policy'->'competition') IS DISTINCT FROM 'array'
      OR EXISTS (SELECT 1 FROM unnest(ARRAY['guard_revision','parser_revision','handler_revision',
        'renderer_revision','scorer_revision']) AS field
        WHERE jsonb_typeof(NEW.payload->'policy'->field) IS DISTINCT FROM 'string'
          OR length(NEW.payload->'policy'->>field) NOT BETWEEN 1 AND 128)
      OR coalesce(NEW.payload->'policy'->>'bundle_sha256','') !~ '^[0-9a-f]{64}$'
      OR coalesce(NEW.payload->'policy'->>'encoding_sha256','') !~ '^[0-9a-f]{64}$'
      OR NEW.payload->'policy'->>'deadline_ms' IS DISTINCT FROM '1000'
      OR NEW.payload->'policy'->>'max_inflight' IS DISTINCT FROM '2'
      OR (NEW.payload->'policy'->>'mode'='shadow' AND NEW.payload->'policy'->'direct_intents'<>'[]'::jsonb) THEN
      RAISE EXCEPTION 'enabled routing policy must freeze assets grants and budgets';
    END IF;
    RETURN NEW;
  END IF;
  SELECT id,payload INTO policy_record FROM run_checkpoints
    WHERE attempt_id=NEW.attempt_id AND owner_id=NEW.owner_id AND kind='harness_routing_policy';
  IF NOT FOUND OR policy_record.payload->'policy'->>'mode'='off' THEN
    RAISE EXCEPTION 'routing requires enabled admitted policy';
  END IF;
  IF NEW.kind='harness_routing_decision' THEN
    IF NEW.payload->>'policy_ref' IS DISTINCT FROM policy_record.id::text
      OR NEW.payload->'facts'->>'input_sha256' IS DISTINCT FROM encode(sha256(convert_to(message_text,'UTF8')),'hex')
      OR NEW.payload->'facts'->>'bundle_sha256' IS DISTINCT FROM policy_record.payload->'policy'->>'bundle_sha256'
      OR NEW.payload->>'decision' IS NULL OR NEW.payload->>'decision' NOT IN ('direct','fallback')
      OR NEW.payload->>'encoding_count' IS NULL OR NEW.payload->>'encoding_count' NOT IN ('0','1')
      OR jsonb_typeof(NEW.payload->'facts'->'candidates') IS DISTINCT FROM 'array'
      OR jsonb_typeof(NEW.payload->'sources') IS DISTINCT FROM 'array' THEN
      RAISE EXCEPTION 'routing decision must bind admitted input policy and evidence';
    END IF;
    IF NEW.payload->'embedding'<>'null'::jsonb AND (
      NEW.payload->'embedding'->>'facts_ref' IS DISTINCT FROM NEW.payload->'facts'->>'facts_ref'
      OR NEW.payload->'embedding'->>'input_sha256' IS DISTINCT FROM NEW.payload->'facts'->>'input_sha256'
      OR NEW.payload->'embedding'->>'bundle_sha256' IS DISTINCT FROM NEW.payload->'facts'->>'bundle_sha256') THEN
      RAISE EXCEPTION 'routing embedding evidence binding mismatch';
    END IF;
    FOR candidate IN SELECT value FROM jsonb_array_elements(NEW.payload->'facts'->'candidates') LOOP
      IF jsonb_typeof(candidate->'sources') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'routing candidate sources required'; END IF;
      IF jsonb_typeof(candidate->'args') IS DISTINCT FROM 'object'
        OR jsonb_array_length(candidate->'sources')<>(SELECT count(*) FROM jsonb_object_keys(candidate->'args'))
        OR jsonb_array_length(candidate->'sources')<>(SELECT count(DISTINCT value->>'field') FROM jsonb_array_elements(candidate->'sources'))
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(candidate->'sources') s WHERE NOT (candidate->'args' ? (s->>'field'))) THEN
        RAISE EXCEPTION 'routing parameters require unique original sources';
      END IF;
      IF candidate->>'intent'='task_list_bounded' THEN
        IF candidate->>'tool_id' IS DISTINCT FROM 'list_tasks'
          OR jsonb_typeof(candidate->'args'->'limit') IS DISTINCT FROM 'number'
          OR (candidate->'args'->>'limit')::numeric NOT BETWEEN 1 AND 50
          OR (candidate->'args'->>'limit')::numeric<>trunc((candidate->'args'->>'limit')::numeric)
          OR EXISTS (SELECT 1 FROM jsonb_object_keys(candidate->'args') k WHERE k NOT IN ('limit','state'))
          OR (candidate->'args' ? 'state' AND candidate->'args'->'state'<>'null'::jsonb) THEN
          RAISE EXCEPTION 'routing task arguments exceed original bounded contract';
        END IF;
      ELSIF candidate->>'intent'='prefs_timezone_read' THEN
        IF candidate->>'tool_id' IS DISTINCT FROM 'get_user_prefs' OR candidate->'args'<>'{}'::jsonb THEN
          RAISE EXCEPTION 'routing prefs cannot accept owner arguments';
        END IF;
      ELSIF candidate->>'intent'='brief_cards_read' THEN
        IF candidate->>'tool_id' IS DISTINCT FROM 'read_brief_cards'
          OR (SELECT count(*) FROM jsonb_object_keys(candidate->'args'))<>1
          OR coalesce(candidate->'args'->>'date','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
          OR to_char((candidate->'args'->>'date')::date,'YYYY-MM-DD') IS DISTINCT FROM candidate->'args'->>'date' THEN
          RAISE EXCEPTION 'routing brief requires one real Gregorian date';
        END IF;
      ELSE RAISE EXCEPTION 'routing candidate intent invalid';
      END IF;
      FOR source_value IN SELECT value FROM jsonb_array_elements(candidate->'sources') LOOP
        IF source_value->>'parser_revision' IS DISTINCT FROM policy_record.payload->'policy'->>'parser_revision' THEN
          RAISE EXCEPTION 'routing parser binding mismatch';
        END IF;
        IF source_value->>'source'='message' THEN
          IF source_value->>'message_id' IS DISTINCT FROM accepted.input_message_id::text
            OR jsonb_typeof(source_value->'start') IS DISTINCT FROM 'number'
            OR jsonb_typeof(source_value->'end') IS DISTINCT FROM 'number'
            OR jsonb_typeof(source_value->'raw') IS DISTINCT FROM 'string'
            OR source_value->>'field' IS NULL
            OR source_value->>'field' NOT IN ('limit','date')
            OR (source_value->>'start')::int<0 OR (source_value->>'end')::int<(source_value->>'start')::int
            OR source_value->>'raw' IS DISTINCT FROM substring(message_text FROM (source_value->>'start')::int+1 FOR (source_value->>'end')::int-(source_value->>'start')::int)
            OR char_length(source_value->>'raw')<>(source_value->>'end')::int-(source_value->>'start')::int THEN
            RAISE EXCEPTION 'routing message source mismatch';
          END IF;
          IF (source_value->>'field'='date' AND candidate->'args'->>'date' IS DISTINCT FROM source_value->>'raw')
            OR (source_value->>'field'='limit' AND
              (source_value->>'raw' !~ '^[0-9]+$' OR (source_value->>'raw')::numeric IS DISTINCT FROM (candidate->'args'->>'limit')::numeric)) THEN
            RAISE EXCEPTION 'routing parameter value must equal message source';
          END IF;
        ELSIF source_value->>'source'='contract_default' THEN
          IF candidate->>'intent' IS DISTINCT FROM 'task_list_bounded' OR (
            (source_value->>'field'='limit' AND candidate->'args'->'limit'='20'::jsonb) OR
            (source_value->>'field'='state' AND candidate->'args'->'state'='null'::jsonb)) IS DISTINCT FROM true THEN
            RAISE EXCEPTION 'routing contract default source invalid';
          END IF;
        ELSE
          RAISE EXCEPTION 'routing source kind invalid';
        END IF;
      END LOOP;
    END LOOP;
    IF NEW.payload->>'decision'='direct' THEN
      IF policy_record.payload->'policy'->>'mode'<>'enforce'
        OR NOT (policy_record.payload->'policy'->'direct_intents' ? (NEW.payload->>'intent'))
        OR NOT (accepted.tools_allowlist ? (NEW.payload->>'tool_id'))
        OR NEW.payload->'facts'->>'eligible' IS DISTINCT FROM 'true'
        OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.payload->'facts'->'candidates') c
          WHERE c->>'intent'=NEW.payload->>'intent' AND c->>'tool_id'=NEW.payload->>'tool_id'
            AND c->'args'=NEW.payload->'args' AND c->'sources'=NEW.payload->'sources')
        OR NOT ((NEW.payload->>'intent'='task_list_bounded' AND NEW.payload->>'tool_id'='list_tasks')
          OR (NEW.payload->>'intent'='prefs_timezone_read' AND NEW.payload->>'tool_id'='get_user_prefs')
          OR (NEW.payload->>'intent'='brief_cards_read' AND NEW.payload->>'tool_id'='read_brief_cards')) THEN
        RAISE EXCEPTION 'routing direct requires original allowed candidate';
      END IF;
    ELSIF NEW.payload->'intent' IS DISTINCT FROM 'null'::jsonb OR NEW.payload->'tool_id' IS DISTINCT FROM 'null'::jsonb
      OR NEW.payload->'args' IS DISTINCT FROM 'null'::jsonb THEN RAISE EXCEPTION 'fallback cannot authorize a tool'; END IF;
    RETURN NEW;
  END IF;
  SELECT id,payload INTO decision_record FROM run_checkpoints
    WHERE attempt_id=NEW.attempt_id AND owner_id=NEW.owner_id AND kind='harness_routing_decision';
  IF NOT FOUND OR decision_record.payload->>'decision'<>'direct'
    OR NEW.payload->>'decision_ref' IS DISTINCT FROM decision_record.id::text
    OR NEW.payload->>'template_revision' IS DISTINCT FROM policy_record.payload->'policy'->>'renderer_revision'
    OR NEW.payload->>'body_sha256' !~ '^[0-9a-f]{64}$'
    OR (NEW.payload->>'chunk_count')::int NOT BETWEEN 1 AND 1024
    OR NOT EXISTS (SELECT 1 FROM tool_invocations i WHERE i.invocation_id::text=NEW.payload->>'invocation_ref'
      AND i.owner_id=NEW.owner_id AND i.run_id=accepted.id AND i.conversation_id=accepted.conversation_id
      AND i.first_attempt_id=NEW.attempt_id AND i.call_key='harness/1' AND i.execution_kind='read_only'
      AND i.tool_id=decision_record.payload->>'tool_id' AND i.args_hash=decision_record.payload->>'args_hash'
      AND i.state='completed' AND i.outcome_kind='success')
    OR (SELECT count(*) FROM tool_invocations WHERE run_id=accepted.id)<>1
    OR NOT EXISTS (SELECT 1 FROM run_checkpoints WHERE attempt_id=NEW.attempt_id AND kind='harness_snapshot'
      AND payload->'tool_refs'=jsonb_build_array(NEW.payload->>'invocation_ref')
      AND payload->'usage'=jsonb_build_object('iterations',0,'tokens',0)) THEN
    RAISE EXCEPTION 'routing render requires real accepted read-only result and zero-model snapshot';
  END IF;
  IF NEW.payload->>'body_sha256' IS DISTINCT FROM (
      SELECT encode(sha256(convert_to(string_agg(payload#>>'{payload,delta}','' ORDER BY seq),'UTF8')),'hex')
      FROM run_checkpoints WHERE attempt_id=NEW.attempt_id AND kind='message.delta')
    OR (NEW.payload->>'chunk_count')::int IS DISTINCT FROM (
      SELECT count(*)::int FROM run_checkpoints WHERE attempt_id=NEW.attempt_id AND kind='message.delta')
    OR EXISTS (SELECT 1 FROM run_checkpoints WHERE attempt_id=NEW.attempt_id AND kind='message.delta'
      AND xmin::text<>(txid_current()%4294967296)::text) THEN
    RAISE EXCEPTION 'routing render must atomically receipt exact accepted display chunks';
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION run_checkpoints_reject_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'run_checkpoints is append-only';
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION run_checkpoints_serialize_cursor()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  PERFORM 1 FROM conversations c JOIN agent_runs r ON r.conversation_id=c.id
    JOIN run_attempts a ON a.run_id=r.id WHERE a.id=NEW.attempt_id FOR NO KEY UPDATE OF c;
  NEW.event_seq := nextval('run_checkpoints_event_seq_seq');
  RETURN NEW;
END; $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION run_context_policies_guard_owner()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM agent_runs WHERE id=NEW.run_id AND owner_id=NEW.owner_id AND execution='harness') THEN
    RAISE EXCEPTION 'context policy owner and harness Run must match';
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION run_context_policy_valid(value jsonb)
 RETURNS boolean
 LANGUAGE plpgsql
 IMMUTABLE STRICT
AS $function$
DECLARE
  field text;
  number_value numeric;
BEGIN
  IF jsonb_typeof(value) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(value) AS key) IS DISTINCT FROM
     ARRAY['completion_cap','input_meter','meter_revision','model_binding','model_window_tokens','reserve_tokens','revision'] THEN RETURN false; END IF;
  IF value->>'revision' IS DISTINCT FROM 'r2a/1'
    OR jsonb_typeof(value->'revision') IS DISTINCT FROM 'string'
    OR jsonb_typeof(value->'input_meter') IS DISTINCT FROM 'string'
    OR value->>'input_meter' NOT IN ('verified','estimated','unavailable')
    OR jsonb_typeof(value->'meter_revision') IS DISTINCT FROM 'string'
    OR length(value->>'meter_revision') NOT BETWEEN 1 AND 128
    OR (value->>'input_meter'<>'unavailable' AND value->>'meter_revision'='unavailable/1')
    OR jsonb_typeof(value->'model_binding') IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  IF (SELECT array_agg(key ORDER BY key) FROM jsonb_object_keys(value->'model_binding') AS key)
    IS DISTINCT FROM ARRAY['adapter_revision','model'] THEN RETURN false; END IF;
  IF jsonb_typeof(value->'model_binding'->'model') IS DISTINCT FROM 'string'
    OR length(value->'model_binding'->>'model')<1
    OR jsonb_typeof(value->'model_binding'->'adapter_revision') IS DISTINCT FROM 'string'
    OR length(value->'model_binding'->>'adapter_revision') NOT BETWEEN 1 AND 128 THEN RETURN false; END IF;
  FOREACH field IN ARRAY ARRAY['completion_cap','model_window_tokens','reserve_tokens'] LOOP
    IF field='model_window_tokens' AND value->field='null'::jsonb THEN CONTINUE; END IF;
    IF jsonb_typeof(value->field) IS DISTINCT FROM 'number' THEN RETURN false; END IF;
    number_value := (value->>field)::numeric;
    IF number_value<>trunc(number_value) OR number_value>9007199254740991
      OR number_value < (CASE WHEN field='reserve_tokens' THEN 0 ELSE 1 END) THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION run_external_tool_exposures_reject_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    RAISE EXCEPTION 'run_external_tool_exposures is append-only' USING ERRCODE = 'P0001';
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION security_audit_reject_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    RAISE EXCEPTION 'security_audit_events is append-only' USING ERRCODE = 'P0001';
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION standing_task_history_append_only()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    -- Permit the declared account cascade, but not direct removal of a history row.
    IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'standing task history is append-only';
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION task_events_reject_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'task_events is append-only';
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION tasks_guard_elapsed_basis()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    IF TG_OP = 'UPDATE' AND OLD.time_basis IS NULL AND NEW.time_basis IS NOT NULL THEN
      RAISE EXCEPTION 'historical tasks cannot acquire elapsed provenance' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.time_basis IS NOT NULL AND
      (NEW.time_basis, NEW.display_version, NEW.fire_at_utc, NEW.wall_time, NEW.timezone_id,
       NEW.fold, NEW.resolved_utc_offset_seconds, NEW.tzdb_version, NEW.source_invocation_id, NEW.owner_id)
      IS DISTINCT FROM
      (OLD.time_basis, OLD.display_version, OLD.fire_at_utc, OLD.wall_time, OLD.timezone_id,
       OLD.fold, OLD.resolved_utc_offset_seconds, OLD.tzdb_version, OLD.source_invocation_id, OLD.owner_id) THEN
      RAISE EXCEPTION 'elapsed task frozen facts are immutable' USING ERRCODE = '23514';
    END IF;
    IF NEW.time_basis IS NOT NULL THEN
      IF (NEW.time_basis->>'anchor_utc')::timestamptz
           + (NEW.time_basis->>'duration_seconds')::bigint * interval '1 second' <> NEW.fire_at_utc THEN
        RAISE EXCEPTION 'elapsed task arithmetic mismatch' USING ERRCODE = '23514', CONSTRAINT = 'tasks_time_basis_check';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM tool_invocations i JOIN messages m
          ON m.id::text = NEW.time_basis->>'source_message_id'
          AND m.owner_id = i.owner_id AND m.conversation_id = i.conversation_id AND m.role = 'user'
        WHERE i.invocation_id = NEW.source_invocation_id AND i.owner_id = NEW.owner_id
          AND i.tool_id = 'create_reminder'
      ) THEN
        RAISE EXCEPTION 'elapsed task source mismatch' USING ERRCODE = '23514', CONSTRAINT = 'tasks_time_basis_check';
      END IF;
      IF NEW.tzdb_version IS NULL AND NEW.wall_time <> to_char(NEW.fire_at_utc AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') THEN
        RAISE EXCEPTION 'elapsed UTC display mismatch' USING ERRCODE = '23514', CONSTRAINT = 'tasks_tzdb_version_check';
      END IF;
    END IF;
    RETURN NEW;
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION tasks_guard_frozen_fields()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    IF (NEW.id, NEW.owner_id, NEW.kind, NEW.source_approval_id, NEW.source_invocation_id,
        NEW.series_id, NEW.series_revision, NEW.series_slot_key, NEW.recreated_from_task_id,
        NEW.fire_at_utc, NEW.wall_time, NEW.timezone_id, NEW.fold, NEW.resolved_utc_offset_seconds,
        NEW.tzdb_version, NEW.occurrence, NEW.original_note, NEW.time_basis, NEW.display_version, NEW.created_at)
      IS DISTINCT FROM
       (OLD.id, OLD.owner_id, OLD.kind, OLD.source_approval_id, OLD.source_invocation_id,
        OLD.series_id, OLD.series_revision, OLD.series_slot_key, OLD.recreated_from_task_id,
        OLD.fire_at_utc, OLD.wall_time, OLD.timezone_id, OLD.fold, OLD.resolved_utc_offset_seconds,
        OLD.tzdb_version, OLD.occurrence, OLD.original_note, OLD.time_basis, OLD.display_version, OLD.created_at) THEN
      RAISE EXCEPTION 'task frozen facts are immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION tasks_require_creation_source()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
  BEGIN
    IF num_nonnulls(NEW.source_approval_id, NEW.source_invocation_id, NEW.series_id) <> 1 THEN
      RAISE EXCEPTION 'task requires exactly one creation source'
        USING ERRCODE = '23514', CONSTRAINT = 'tasks_source_xor_check';
    END IF;
    RETURN NEW;
  END;
  $function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION tool_calls_reject_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'tool_calls is append-only';
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION tool_invocations_guard_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'tool_invocations cannot be deleted';
  END IF;
  IF OLD.state = 'completed' THEN
    RAISE EXCEPTION 'completed tool invocation is immutable';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['state','outcome_kind','result_version','accepted_result','approval_id',
      'accepted_attempt_id','accepted_request_id','accepted_at','evidence_ref']) IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['state','outcome_kind','result_version','accepted_result','approval_id',
      'accepted_attempt_id','accepted_request_id','accepted_at','evidence_ref']) THEN
    RAISE EXCEPTION 'tool invocation identity and context are immutable';
  END IF;
  IF NOT ((OLD.state = 'reserved' AND NEW.state = 'completed'
            AND (OLD.execution_kind <> 'non_transactional' OR NEW.outcome_kind = 'denied'))
       OR (OLD.state = 'reserved' AND NEW.state = 'unknown' AND OLD.execution_kind = 'non_transactional')
       OR (OLD.state = 'unknown' AND NEW.state = 'completed')) THEN
    RAISE EXCEPTION 'illegal tool invocation state transition';
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION users_reject_delete()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  RAISE EXCEPTION 'users is delete-protected; mark status instead';
END;
$function$;
--> statement-breakpoint

-- =========================================================================
-- 3. Triggers
-- =========================================================================
-- CHECK constraints that reference custom SQL functions defined above.
ALTER TABLE "personal_bots" ADD CONSTRAINT "personal_bot_config_shape" CHECK (personal_bot_mcp_config_valid(config));
--> statement-breakpoint
ALTER TABLE "run_context_policies" ADD CONSTRAINT "run_context_policies_policy_check" CHECK (run_context_policy_valid(policy));
--> statement-breakpoint
CREATE TRIGGER agent_revisions_no_update_delete BEFORE DELETE OR UPDATE ON agent_revisions FOR EACH ROW EXECUTE FUNCTION agent_revisions_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER agent_runs_frozen_runtime BEFORE UPDATE ON agent_runs FOR EACH ROW EXECUTE FUNCTION agent_runs_guard_frozen_runtime();
--> statement-breakpoint
CREATE TRIGGER approvals_null_tzdb_guard BEFORE INSERT OR UPDATE ON approvals FOR EACH ROW EXECUTE FUNCTION approvals_guard_null_tzdb();
--> statement-breakpoint
CREATE TRIGGER billing_subscription_no_update_delete BEFORE DELETE OR UPDATE ON billing_subscription_events FOR EACH ROW EXECUTE FUNCTION billing_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER compact_continuations_immutable BEFORE DELETE OR UPDATE ON compact_continuations FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER compact_freeze_sources_immutable BEFORE DELETE OR UPDATE ON compact_freeze_sources FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER compact_freezes_immutable BEFORE DELETE OR UPDATE ON compact_freezes FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER compact_summaries_immutable BEFORE DELETE OR UPDATE ON compact_summaries FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER compact_summary_sources_immutable BEFORE DELETE OR UPDATE ON compact_summary_sources FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER conversations_personal_bot_immutable BEFORE UPDATE OF owner_id, bot_id ON conversations FOR EACH ROW EXECUTE FUNCTION conversations_guard_personal_bot();
--> statement-breakpoint
CREATE TRIGGER desktop_action_events_no_update_delete BEFORE DELETE OR UPDATE ON desktop_action_events FOR EACH ROW EXECUTE FUNCTION desktop_action_events_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER document_approval_decisions_append_only BEFORE DELETE OR UPDATE ON document_approval_decisions FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER document_approvals_immutable BEFORE DELETE OR UPDATE ON document_approvals FOR EACH ROW EXECUTE FUNCTION document_approvals_guard_mutation();
--> statement-breakpoint
CREATE TRIGGER document_approvals_predecessor BEFORE INSERT ON document_approvals FOR EACH ROW EXECUTE FUNCTION document_approvals_guard_predecessor();
--> statement-breakpoint
CREATE TRIGGER external_action_approval_guard BEFORE INSERT OR DELETE OR UPDATE ON external_action_approvals FOR EACH ROW EXECUTE FUNCTION external_action_guard_approval();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER external_action_approval_pair AFTER INSERT OR UPDATE ON external_action_approvals DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION external_action_validate_pair();
--> statement-breakpoint
CREATE TRIGGER external_action_decision_append_only BEFORE DELETE OR UPDATE ON external_action_decisions FOR EACH ROW EXECUTE FUNCTION external_action_guard_decision();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER external_action_decision_pair AFTER INSERT ON external_action_decisions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION external_action_validate_pair();
--> statement-breakpoint
CREATE TRIGGER harness_cancellations_no_update_delete BEFORE DELETE OR UPDATE ON harness_cancellations FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER harness_pause_resumes_no_update_delete BEFORE DELETE OR UPDATE ON harness_pause_resumes FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER harness_resumes_no_update_delete BEFORE DELETE OR UPDATE ON harness_resumes FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER idle_compact_requests_immutable BEFORE DELETE OR UPDATE ON idle_compact_requests FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER mcp_server_tool_snapshots_no_update_delete BEFORE DELETE OR UPDATE ON mcp_server_tool_snapshots FOR EACH ROW EXECUTE FUNCTION mcp_server_tool_snapshots_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER model_provider_binding_no_mutation BEFORE DELETE OR UPDATE ON model_provider_run_bindings FOR EACH ROW EXECUTE FUNCTION model_provider_binding_immutable();
--> statement-breakpoint
CREATE TRIGGER office_write_grant_state_guard BEFORE UPDATE ON office_write_grants FOR EACH ROW EXECUTE FUNCTION office_write_grant_guard();
--> statement-breakpoint
CREATE TRIGGER personal_skill_revision_no_mutation BEFORE DELETE OR UPDATE ON personal_skill_revisions FOR EACH ROW EXECUTE FUNCTION personal_skill_revision_immutable();
--> statement-breakpoint
CREATE TRIGGER personal_skill_state_guard BEFORE UPDATE ON personal_skills FOR EACH ROW EXECUTE FUNCTION personal_skill_guard_state();
--> statement-breakpoint
CREATE TRIGGER prompt_versions_no_update_delete BEFORE DELETE OR UPDATE ON prompt_versions FOR EACH ROW EXECUTE FUNCTION prompt_versions_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER r3_context_freezes_immutable BEFORE DELETE OR UPDATE ON r3_context_freezes FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER r3_memory_recall_receipt_no_mutation BEFORE DELETE OR UPDATE ON r3_memory_recall_receipts FOR EACH ROW EXECUTE FUNCTION r3_memory_recall_receipt_immutable();
--> statement-breakpoint
CREATE TRIGGER r3_memory_revision_no_mutation BEFORE DELETE OR UPDATE ON r3_memory_revisions FOR EACH ROW EXECUTE FUNCTION r3_memory_revision_immutable();
--> statement-breakpoint
CREATE TRIGGER run_checkpoints_cursor BEFORE INSERT ON run_checkpoints FOR EACH ROW EXECUTE FUNCTION run_checkpoints_serialize_cursor();
--> statement-breakpoint
CREATE TRIGGER run_checkpoints_no_update_delete BEFORE DELETE OR UPDATE ON run_checkpoints FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER run_checkpoints_routing_source BEFORE INSERT ON run_checkpoints FOR EACH ROW EXECUTE FUNCTION run_checkpoints_guard_routing();
--> statement-breakpoint
CREATE TRIGGER run_context_policies_no_update_delete BEFORE DELETE OR UPDATE ON run_context_policies FOR EACH ROW EXECUTE FUNCTION run_checkpoints_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER run_context_policies_owner BEFORE INSERT ON run_context_policies FOR EACH ROW EXECUTE FUNCTION run_context_policies_guard_owner();
--> statement-breakpoint
CREATE TRIGGER run_external_tool_exposures_no_update_delete BEFORE DELETE OR UPDATE ON run_external_tool_exposures FOR EACH ROW EXECUTE FUNCTION run_external_tool_exposures_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER security_audit_no_update_delete BEFORE DELETE OR UPDATE ON security_audit_events FOR EACH ROW EXECUTE FUNCTION security_audit_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER standing_task_action_blocks_append_only BEFORE DELETE OR UPDATE ON standing_task_action_blocks FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();
--> statement-breakpoint
CREATE TRIGGER standing_task_drafts_append_only BEFORE DELETE OR UPDATE ON standing_task_drafts FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();
--> statement-breakpoint
CREATE TRIGGER standing_task_handoffs_append_only BEFORE DELETE OR UPDATE ON standing_task_handoffs FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();
--> statement-breakpoint
CREATE TRIGGER standing_task_receipts_append_only BEFORE DELETE OR UPDATE ON standing_task_receipts FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();
--> statement-breakpoint
CREATE TRIGGER standing_task_results_append_only BEFORE DELETE OR UPDATE ON standing_task_results FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();
--> statement-breakpoint
CREATE TRIGGER standing_task_runs_append_only BEFORE DELETE OR UPDATE ON standing_task_runs FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();
--> statement-breakpoint
CREATE TRIGGER standing_tasks_owner_cascade_only BEFORE DELETE ON standing_tasks FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();
--> statement-breakpoint
CREATE TRIGGER task_events_no_update_delete BEFORE DELETE OR UPDATE ON task_events FOR EACH ROW EXECUTE FUNCTION task_events_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER tasks_creation_source_required BEFORE INSERT OR UPDATE OF source_approval_id, source_invocation_id, series_id ON tasks FOR EACH ROW EXECUTE FUNCTION tasks_require_creation_source();
--> statement-breakpoint
CREATE TRIGGER tasks_elapsed_basis_guard BEFORE INSERT OR UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION tasks_guard_elapsed_basis();
--> statement-breakpoint
CREATE TRIGGER tasks_frozen_fields_guard BEFORE UPDATE ON tasks FOR EACH ROW EXECUTE FUNCTION tasks_guard_frozen_fields();
--> statement-breakpoint
CREATE TRIGGER tool_calls_no_update_delete BEFORE DELETE OR UPDATE ON tool_calls FOR EACH ROW EXECUTE FUNCTION tool_calls_reject_mutation();
--> statement-breakpoint
CREATE TRIGGER tool_invocations_no_illegal_mutation BEFORE DELETE OR UPDATE ON tool_invocations FOR EACH ROW EXECUTE FUNCTION tool_invocations_guard_mutation();
--> statement-breakpoint
CREATE TRIGGER users_no_delete BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION users_reject_delete();
--> statement-breakpoint

-- =========================================================================
-- 4. Row Level Security & Policies
-- =========================================================================
ALTER TABLE "account_background_pauses" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_background_pauses" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_entitlement_overrides" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_entitlement_overrides" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_inference_calls" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_inference_calls" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_items" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_items" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_learning_jobs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_learning_jobs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_manual_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_manual_requests" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_revisions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_revisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_run_context" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_run_context" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_settings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_suppressed_sources" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_memory_suppressed_sources" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_quota_usage" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_quota_usage" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_subscriptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "account_subscriptions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agent_event_inbox" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agent_event_inbox" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agent_followup_notices" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agent_followup_notices" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agent_followup_results" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agent_followup_results" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agent_followups" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agent_followups" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agent_revisions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agent_revisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agent_runs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "agent_runs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "approval_revision_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "approval_revision_requests" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "approvals" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "approvals" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "billing_checkout_sessions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "billing_checkout_sessions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "billing_subscription_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "billing_subscription_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "bot_conversation_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "bot_conversation_requests" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "bot_openings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "bot_openings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "bot_run_wechat_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "bot_run_wechat_deliveries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "browser_private_releases" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "browser_private_releases" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "browser_reports" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "browser_reports" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "browser_use_actions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "browser_use_actions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "browser_use_approvals" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "browser_use_approvals" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "browser_use_artifacts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "browser_use_artifacts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_bindings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_bindings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_deliveries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_inbound_authorizations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_inbound_authorizations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_inbound_cursors" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_inbound_cursors" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_inbound_messages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_inbound_messages" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_notification_preferences" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_notification_preferences" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_pairings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "channel_pairings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cloud_workspace_files" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cloud_workspace_files" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cloud_workspaces" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "cloud_workspaces" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_continuations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_continuations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_freeze_sources" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_freeze_sources" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_freezes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_freezes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_heads" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_heads" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_operations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_operations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_summaries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_summaries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_summary_sources" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "compact_summary_sources" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "conversation_idempotency" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "conversation_idempotency" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "conversations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "conversations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "desktop_action_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "desktop_action_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "desktop_devices" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "desktop_devices" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "desktop_sessions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "desktop_sessions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "document_approval_decisions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "document_approval_decisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "document_approvals" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "document_approvals" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "email_connection_folders" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "email_connection_folders" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "email_connections" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "email_connections" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "email_write_grants" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "email_write_grants" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "external_action_approvals" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "external_action_approvals" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "external_action_decisions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "external_action_decisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "feishu_bot_connections" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "feishu_bot_connections" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "feishu_docx_connections" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "feishu_docx_connections" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "feishu_pending_disclosures" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "feishu_pending_disclosures" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "harness_cancellations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "harness_cancellations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "harness_pause_resumes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "harness_pause_resumes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "harness_pauses" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "harness_pauses" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "harness_resumes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "harness_resumes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "idle_compact_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "idle_compact_requests" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "legacy_history_bots" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "legacy_history_bots" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "mcp_server_tool_snapshots" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "mcp_server_tool_snapshots" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "mcp_servers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "mcp_servers" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "message_attachments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "message_attachments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "messages" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "messages" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "model_provider_defaults" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "model_provider_defaults" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "model_provider_models" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "model_provider_models" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "model_provider_run_bindings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "model_provider_run_bindings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "model_provider_versions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "model_provider_versions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "model_providers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "model_providers" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "news_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "news_deliveries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "news_editions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "news_editions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "news_subscriptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "news_subscriptions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "news_wechat_bindings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "news_wechat_bindings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "news_wechat_pairings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "news_wechat_pairings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "notifications" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "notifications" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_learning_device_attempts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_learning_device_attempts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_learning_evidence" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_learning_evidence" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_learning_grants" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_learning_grants" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_learning_oauth" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_learning_oauth" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_learning_roots" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_learning_roots" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_write_device_attempts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_write_device_attempts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_write_grants" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_write_grants" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_write_oauth" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "office_write_oauth" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "outbox" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "outbox" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "owner_storage_usage" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "owner_storage_usage" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "personal_bots" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "personal_bots" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "personal_skill_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "personal_skill_requests" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "personal_skill_revisions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "personal_skill_revisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "personal_skills" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "personal_skills" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "proactive_assessments" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "proactive_assessments" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "proactive_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "proactive_deliveries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "proactive_drafts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "proactive_drafts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "proactive_feedback" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "proactive_feedback" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "proactive_matters" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "proactive_matters" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "proactive_service_settings" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "proactive_service_settings" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "r3_context_freezes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "r3_context_freezes" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "r3_memories" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "r3_memories" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "r3_memory_recall_receipts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "r3_memory_recall_receipts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "r3_memory_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "r3_memory_requests" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "r3_memory_revisions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "r3_memory_revisions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "r3_memory_vectors" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "r3_memory_vectors" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_exceptions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_exceptions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_requests" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_requests" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_series" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "recurring_reminder_series" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_artifacts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_artifacts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_attempts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_attempts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_chart_inspections" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_chart_inspections" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_checkpoints" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_checkpoints" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_context_policies" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_context_policies" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_external_tool_exposures" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "run_external_tool_exposures" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "search_budget_reservations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "search_budget_reservations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "security_audit_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "security_audit_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "security_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "security_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_action_blocks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_action_blocks" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_deliveries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_deliveries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_drafts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_drafts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_handoffs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_handoffs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_receipts" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_receipts" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_results" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_results" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_runs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_task_runs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_tasks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "standing_tasks" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "stored_objects" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "stored_objects" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "task_events" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "task_events" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "task_leases" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "task_leases" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tasks" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tasks" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tencent_docs_connections" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tencent_docs_connections" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tool_calls" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tool_calls" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tool_invocations" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "tool_invocations" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "web_research_dispatches" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "web_research_dispatches" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "worker_owner_backoffs" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "worker_owner_backoffs" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "account_background_pauses" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "admin_write" ON "account_entitlement_overrides" AS PERMISSIVE FOR ALL TO PUBLIC USING (((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid) AND (current_setting('app.override_write'::text, true) = 'on'::text))) WITH CHECK (((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid) AND (current_setting('app.override_write'::text, true) = 'on'::text)));
--> statement-breakpoint
CREATE POLICY "owner_read" ON "account_entitlement_overrides" AS PERMISSIVE FOR SELECT TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "account_inference_calls" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "account_memory_items" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "account_memory_learning_jobs" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "account_memory_manual_requests" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "account_memory_revisions" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "account_memory_run_context" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "account_memory_settings" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "account_memory_suppressed_sources" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "account_quota_usage" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "billing_write" ON "account_subscriptions" AS PERMISSIVE FOR ALL TO PUBLIC USING (((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid) AND (current_setting('app.billing_write'::text, true) = 'on'::text))) WITH CHECK (((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid) AND (current_setting('app.billing_write'::text, true) = 'on'::text)));
--> statement-breakpoint
CREATE POLICY "owner_read" ON "account_subscriptions" AS PERMISSIVE FOR SELECT TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "agent_event_inbox" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "agent_followup_notices" AS PERMISSIVE FOR ALL TO PUBLIC USING ((EXISTS ( SELECT 1
   FROM (agent_followup_results parent
     JOIN agent_followups followup ON ((followup.id = parent.followup_id)))
  WHERE ((parent.followup_id = agent_followup_notices.followup_id) AND (followup.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM (agent_followup_results parent
     JOIN agent_followups followup ON ((followup.id = parent.followup_id)))
  WHERE ((parent.followup_id = agent_followup_notices.followup_id) AND (followup.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "agent_followup_results" AS PERMISSIVE FOR ALL TO PUBLIC USING (((EXISTS ( SELECT 1
   FROM agent_followups parent
  WHERE ((parent.id = agent_followup_results.followup_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND (EXISTS ( SELECT 1
   FROM agent_event_inbox parent
  WHERE ((parent.run_id = agent_followup_results.run_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND ((read_invocation_id IS NULL) OR (EXISTS ( SELECT 1
   FROM tool_invocations parent
  WHERE ((parent.invocation_id = agent_followup_results.read_invocation_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))))) WITH CHECK (((EXISTS ( SELECT 1
   FROM agent_followups parent
  WHERE ((parent.id = agent_followup_results.followup_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND (EXISTS ( SELECT 1
   FROM agent_event_inbox parent
  WHERE ((parent.run_id = agent_followup_results.run_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND ((read_invocation_id IS NULL) OR (EXISTS ( SELECT 1
   FROM tool_invocations parent
  WHERE ((parent.invocation_id = agent_followup_results.read_invocation_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "agent_followups" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "agent_revisions" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "agent_runs" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "approval_revision_requests" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "approvals" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "billing_write" ON "billing_checkout_sessions" AS PERMISSIVE FOR ALL TO PUBLIC USING (((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid) AND (current_setting('app.billing_write'::text, true) = 'on'::text))) WITH CHECK (((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid) AND (current_setting('app.billing_write'::text, true) = 'on'::text)));
--> statement-breakpoint
CREATE POLICY "owner_read" ON "billing_checkout_sessions" AS PERMISSIVE FOR SELECT TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "billing_write" ON "billing_subscription_events" AS PERMISSIVE FOR ALL TO PUBLIC USING (((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid) AND (current_setting('app.billing_write'::text, true) = 'on'::text))) WITH CHECK (((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid) AND (current_setting('app.billing_write'::text, true) = 'on'::text)));
--> statement-breakpoint
CREATE POLICY "owner_read" ON "billing_subscription_events" AS PERMISSIVE FOR SELECT TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "bot_conversation_requests" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "bot_openings" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "bot_run_wechat_deliveries" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "browser_private_releases" AS PERMISSIVE FOR ALL TO PUBLIC USING ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = browser_private_releases.run_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = browser_private_releases.run_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "browser_reports" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "browser_use_actions" AS PERMISSIVE FOR ALL TO PUBLIC USING (((EXISTS ( SELECT 1
   FROM tool_invocations parent
  WHERE ((parent.invocation_id = browser_use_actions.invocation_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND (EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = browser_use_actions.run_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))))) WITH CHECK (((EXISTS ( SELECT 1
   FROM tool_invocations parent
  WHERE ((parent.invocation_id = browser_use_actions.invocation_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND (EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = browser_use_actions.run_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "browser_use_approvals" AS PERMISSIVE FOR ALL TO PUBLIC USING (((EXISTS ( SELECT 1
   FROM tool_invocations parent
  WHERE ((parent.invocation_id = browser_use_approvals.invocation_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND ((checkpoint_id IS NULL) OR (EXISTS ( SELECT 1
   FROM run_checkpoints parent
  WHERE ((parent.id = browser_use_approvals.checkpoint_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))) AND ((release_invocation_id IS NULL) OR (EXISTS ( SELECT 1
   FROM tool_invocations parent
  WHERE ((parent.invocation_id = browser_use_approvals.release_invocation_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))))) WITH CHECK (((EXISTS ( SELECT 1
   FROM tool_invocations parent
  WHERE ((parent.invocation_id = browser_use_approvals.invocation_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND ((checkpoint_id IS NULL) OR (EXISTS ( SELECT 1
   FROM run_checkpoints parent
  WHERE ((parent.id = browser_use_approvals.checkpoint_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))) AND ((release_invocation_id IS NULL) OR (EXISTS ( SELECT 1
   FROM tool_invocations parent
  WHERE ((parent.invocation_id = browser_use_approvals.release_invocation_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "browser_use_artifacts" AS PERMISSIVE FOR ALL TO PUBLIC USING ((EXISTS ( SELECT 1
   FROM tool_invocations parent
  WHERE ((parent.invocation_id = browser_use_artifacts.invocation_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM tool_invocations parent
  WHERE ((parent.invocation_id = browser_use_artifacts.invocation_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "channel_bindings" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "channel_deliveries" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "channel_inbound_authorizations" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "channel_inbound_cursors" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "channel_inbound_messages" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "channel_notification_preferences" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "channel_pairings" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "cloud_workspace_files" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "cloud_workspaces" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "compact_continuations" AS PERMISSIVE FOR ALL TO PUBLIC USING (((EXISTS ( SELECT 1
   FROM compact_operations parent
  WHERE ((parent.pause_id = compact_continuations.pause_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND (EXISTS ( SELECT 1
   FROM run_attempts parent
  WHERE ((parent.id = compact_continuations.attempt_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))))) WITH CHECK (((EXISTS ( SELECT 1
   FROM compact_operations parent
  WHERE ((parent.pause_id = compact_continuations.pause_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND (EXISTS ( SELECT 1
   FROM run_attempts parent
  WHERE ((parent.id = compact_continuations.attempt_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "compact_freeze_sources" AS PERMISSIVE FOR ALL TO PUBLIC USING (((EXISTS ( SELECT 1
   FROM compact_freezes parent
  WHERE ((parent.id = compact_freeze_sources.freeze_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND (EXISTS ( SELECT 1
   FROM messages parent
  WHERE ((parent.id = compact_freeze_sources.message_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))))) WITH CHECK (((EXISTS ( SELECT 1
   FROM compact_freezes parent
  WHERE ((parent.id = compact_freeze_sources.freeze_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND (EXISTS ( SELECT 1
   FROM messages parent
  WHERE ((parent.id = compact_freeze_sources.message_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "compact_freezes" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "compact_heads" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "compact_operations" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "compact_summaries" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "compact_summary_sources" AS PERMISSIVE FOR ALL TO PUBLIC USING (((EXISTS ( SELECT 1
   FROM compact_summaries parent
  WHERE ((parent.id = compact_summary_sources.summary_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND (EXISTS ( SELECT 1
   FROM messages parent
  WHERE ((parent.id = compact_summary_sources.message_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))))) WITH CHECK (((EXISTS ( SELECT 1
   FROM compact_summaries parent
  WHERE ((parent.id = compact_summary_sources.summary_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))) AND (EXISTS ( SELECT 1
   FROM messages parent
  WHERE ((parent.id = compact_summary_sources.message_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "conversation_idempotency" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "conversations" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "desktop_action_events" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "desktop_devices" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "desktop_sessions" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "document_approval_decisions" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "document_approvals" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "email_connection_folders" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "email_connections" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "email_write_grants" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "external_action_approvals" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "external_action_decisions" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "feishu_bot_connections" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "feishu_docx_connections" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "feishu_pending_disclosures" AS PERMISSIVE FOR ALL TO PUBLIC USING ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = feishu_pending_disclosures.run_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM agent_runs parent
  WHERE ((parent.id = feishu_pending_disclosures.run_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "harness_cancellations" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "harness_pause_resumes" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "harness_pauses" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "harness_resumes" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "idle_compact_requests" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "legacy_history_bots" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "mcp_server_tool_snapshots" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "mcp_servers" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "message_attachments" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "messages" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "model_provider_defaults" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "model_provider_models" AS PERMISSIVE FOR ALL TO PUBLIC USING ((EXISTS ( SELECT 1
   FROM model_providers parent
  WHERE ((parent.id = model_provider_models.provider_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM model_providers parent
  WHERE ((parent.id = model_provider_models.provider_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "model_provider_run_bindings" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "model_provider_versions" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "model_providers" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "news_deliveries" AS PERMISSIVE FOR ALL TO PUBLIC USING ((EXISTS ( SELECT 1
   FROM news_editions parent
  WHERE ((parent.id = news_deliveries.edition_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM news_editions parent
  WHERE ((parent.id = news_deliveries.edition_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "news_editions" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "news_subscriptions" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "news_wechat_bindings" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "news_wechat_pairings" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "notifications" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "office_learning_device_attempts" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "office_learning_evidence" AS PERMISSIVE FOR ALL TO PUBLIC USING ((EXISTS ( SELECT 1
   FROM office_learning_roots parent
  WHERE ((parent.id = office_learning_evidence.root_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM office_learning_roots parent
  WHERE ((parent.id = office_learning_evidence.root_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "office_learning_grants" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "office_learning_oauth" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "office_learning_roots" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "office_write_device_attempts" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "office_write_grants" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "office_write_oauth" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "outbox" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "owner_storage_usage" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "personal_bots" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "personal_skill_requests" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "personal_skill_revisions" AS PERMISSIVE FOR ALL TO PUBLIC USING ((EXISTS ( SELECT 1
   FROM personal_skills parent
  WHERE ((parent.id = personal_skill_revisions.skill_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM personal_skills parent
  WHERE ((parent.id = personal_skill_revisions.skill_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "personal_skills" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "proactive_assessments" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "proactive_deliveries" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "proactive_drafts" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "proactive_feedback" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "proactive_matters" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "proactive_service_settings" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "r3_context_freezes" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "r3_memories" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "r3_memory_recall_receipts" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "r3_memory_requests" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "r3_memory_revisions" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "r3_memory_vectors" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "recurring_reminder_exceptions" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "recurring_reminder_requests" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "recurring_reminder_series" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "run_artifacts" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "run_attempts" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "run_chart_inspections" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "run_checkpoints" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "run_context_policies" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "run_external_tool_exposures" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "search_budget_reservations" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "security_audit_owner_insert" ON "security_audit_events" AS PERMISSIVE FOR INSERT TO PUBLIC WITH CHECK (((owner_id IS NULL) OR (owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)));
--> statement-breakpoint
CREATE POLICY "security_audit_owner_read" ON "security_audit_events" AS PERMISSIVE FOR SELECT TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "security_events" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "standing_task_action_blocks" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "standing_task_deliveries" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "standing_task_drafts" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "standing_task_handoffs" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "standing_task_receipts" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "standing_task_results" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "standing_task_runs" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "standing_tasks" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "stored_objects" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "task_events" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "task_leases" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "tasks" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "tencent_docs_connections" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "tool_calls" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "tool_invocations" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "web_research_dispatches" AS PERMISSIVE FOR ALL TO PUBLIC USING ((EXISTS ( SELECT 1
   FROM tool_invocations parent
  WHERE ((parent.invocation_id = web_research_dispatches.invocation_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid) AND (parent.run_id = web_research_dispatches.run_id))))) WITH CHECK ((EXISTS ( SELECT 1
   FROM tool_invocations parent
  WHERE ((parent.invocation_id = web_research_dispatches.invocation_id) AND (parent.owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid) AND (parent.run_id = web_research_dispatches.run_id)))));
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "worker_owner_backoffs" AS PERMISSIVE FOR ALL TO PUBLIC USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid)) WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint

-- =========================================================================
-- 5. Least-privilege role grants (along_app, along_worker)
-- =========================================================================
DO $grants$
DECLARE
  target_schema name := current_schema();
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO along_app', target_schema);
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO along_app', target_schema);
    EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_background_pauses" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_entitlement_overrides" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_inference_calls" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_items" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_learning_jobs" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_manual_requests" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_revisions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_run_context" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_settings" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_suppressed_sources" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_quota_usage" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_subscriptions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."agent_event_inbox" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."agent_followup_notices" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."agent_followup_results" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."agent_followups" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."agent_revisions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."agent_runs" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."approval_revision_requests" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."approvals" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."auth_accounts" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."billing_checkout_sessions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."billing_subscription_events" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."billing_webhook_events" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."bot_conversation_requests" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."bot_openings" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."bot_run_wechat_deliveries" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."browser_private_releases" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."browser_reports" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."browser_use_actions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."browser_use_approvals" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."browser_use_artifacts" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_bindings" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT, UPDATE ON TABLE %I."channel_bindings" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_deliveries" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."channel_deliveries" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_inbound_authorizations" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT, UPDATE ON TABLE %I."channel_inbound_authorizations" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_inbound_cursors" FROM along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."channel_inbound_cursors" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_inbound_messages" FROM along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."channel_inbound_messages" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_notification_preferences" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT, UPDATE ON TABLE %I."channel_notification_preferences" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."channel_pairings" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."cloud_workspace_files" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."cloud_workspaces" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_continuations" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_freeze_sources" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_freezes" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_heads" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_operations" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_summaries" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_summary_sources" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."conversation_idempotency" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."conversations" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."desktop_action_events" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."desktop_action_events" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."desktop_devices" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."desktop_sessions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."document_approval_decisions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."document_approvals" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."email_connection_folders" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."email_connections" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."email_write_grants" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT, UPDATE ON TABLE %I."email_write_grants" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."external_action_approvals" FROM along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."external_action_approvals" TO along_app', target_schema);
    EXECUTE format('GRANT INSERT ("action_correlation_key", "action_kind", "correlation_basis", "created_at", "delegation_id", "expires_at", "frozen_action", "id", "owner_id", "presentation_hash", "presentation_version", "replaces_approval_id", "seen_content", "source_action_ordinal", "source_evidence", "source_invocation_id", "source_kind", "standing_run_id", "target_connection_id", "target_grant_revision", "target_purpose") ON TABLE %I."external_action_approvals" TO along_app', target_schema);
    EXECUTE format('GRANT UPDATE ("state") ON TABLE %I."external_action_approvals" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."external_action_decisions" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."external_action_decisions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."feishu_bot_connections" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."feishu_docx_connections" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."feishu_pending_disclosures" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."harness_cancellations" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."harness_pause_resumes" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."harness_pauses" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."harness_resumes" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_account_admissions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_action_keys" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_challenges" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_contacts" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_invitations" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_mail_deliveries" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_rate_limits" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."idle_compact_requests" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."installation_admin" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."legacy_history_bots" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."mcp_server_tool_snapshots" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."mcp_server_tool_snapshots" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."mcp_servers" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT, UPDATE ON TABLE %I."mcp_servers" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."message_attachments" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."message_attachments" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."messages" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."model_provider_defaults" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."model_provider_models" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."model_provider_run_bindings" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."model_provider_versions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."model_providers" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."news_deliveries" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."news_editions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."news_subscriptions" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."news_wechat_bindings" FROM along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."news_wechat_bindings" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."news_wechat_pairings" FROM along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."news_wechat_pairings" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."notifications" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."office_learning_device_attempts" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."office_learning_evidence" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."office_learning_grants" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."office_learning_oauth" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."office_learning_roots" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."office_write_device_attempts" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."office_write_grants" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT, UPDATE ON TABLE %I."office_write_grants" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."office_write_oauth" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."outbox" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."owner_storage_usage" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."personal_bots" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."personal_skill_requests" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."personal_skill_revisions" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."personal_skill_revisions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."personal_skills" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."proactive_assessments" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."proactive_deliveries" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."proactive_drafts" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."proactive_feedback" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."proactive_matters" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."proactive_service_settings" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."prompt_versions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."r3_context_freezes" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."r3_memories" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."r3_memory_recall_receipts" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."r3_memory_requests" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."r3_memory_revisions" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."r3_memory_vectors" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."recurring_reminder_exceptions" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."recurring_reminder_exceptions" TO along_app', target_schema);
    EXECUTE format('GRANT UPDATE ("fold", "kind", "next_generation", "predecessor_task_id", "status", "task_id", "wall_time") ON TABLE %I."recurring_reminder_exceptions" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."recurring_reminder_requests" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."recurring_reminder_requests" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."recurring_reminder_series" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."recurring_reminder_series" TO along_app', target_schema);
    EXECUTE format('GRANT UPDATE ("current_task_id", "cursor_wall_time", "error", "note", "revision", "rule", "state", "updated_at") ON TABLE %I."recurring_reminder_series" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."run_artifacts" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."run_artifacts" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."run_attempts" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."run_chart_inspections" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."run_chart_inspections" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."run_checkpoints" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."run_context_policies" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."run_external_tool_exposures" FROM along_app', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."run_external_tool_exposures" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."schema_migrations" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."search_budget_reservations" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."search_budget_settings" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."security_audit_events" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."security_events" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."sessions" TO along_app', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."standing_task_action_blocks" FROM along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."standing_task_action_blocks" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_task_deliveries" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_task_drafts" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_task_handoffs" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_task_receipts" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_task_results" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_task_runs" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_tasks" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."stored_objects" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."task_events" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."task_leases" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."tasks" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."tencent_docs_connections" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."tool_calls" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."tool_invocations" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."users" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."web_research_dispatches" TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."worker_owner_backoffs" TO along_app', target_schema);
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO along_worker', target_schema);
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO along_worker', target_schema);
    EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_background_pauses" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_entitlement_overrides" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_inference_calls" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_items" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_learning_jobs" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_manual_requests" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_revisions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_run_context" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_settings" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_memory_suppressed_sources" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_quota_usage" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."account_subscriptions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."agent_event_inbox" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."agent_followup_notices" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."agent_followup_results" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."agent_followups" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."agent_revisions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."agent_runs" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."approval_revision_requests" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."approvals" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."auth_accounts" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."billing_checkout_sessions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."billing_subscription_events" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."billing_webhook_events" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."bot_conversation_requests" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."bot_openings" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."bot_run_wechat_deliveries" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."browser_private_releases" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."browser_reports" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."browser_use_actions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."browser_use_approvals" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."browser_use_artifacts" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_bindings" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."channel_bindings" TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE ("credential_ciphertext", "status", "updated_at") ON TABLE %I."channel_bindings" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_deliveries" FROM along_worker', target_schema);
    EXECUTE format('GRANT INSERT, SELECT, UPDATE ON TABLE %I."channel_deliveries" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_inbound_authorizations" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."channel_inbound_authorizations" TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE ("active_conversation_id", "default_bot_id", "updated_at") ON TABLE %I."channel_inbound_authorizations" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_inbound_cursors" FROM along_worker', target_schema);
    EXECUTE format('GRANT INSERT, SELECT, UPDATE ON TABLE %I."channel_inbound_cursors" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_inbound_messages" FROM along_worker', target_schema);
    EXECUTE format('GRANT INSERT, SELECT, UPDATE ON TABLE %I."channel_inbound_messages" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_notification_preferences" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."channel_notification_preferences" TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE ("updated_at") ON TABLE %I."channel_notification_preferences" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."channel_pairings" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."channel_pairings" TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE ("secret_ciphertext") ON TABLE %I."channel_pairings" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."cloud_workspace_files" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."cloud_workspaces" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_continuations" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_freeze_sources" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_freezes" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_heads" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_operations" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_summaries" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."compact_summary_sources" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."conversation_idempotency" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."conversations" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."desktop_action_events" FROM along_worker', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."desktop_action_events" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."desktop_devices" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."desktop_sessions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."document_approval_decisions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."document_approvals" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."email_connection_folders" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."email_connections" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."email_write_grants" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."email_write_grants" TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE ("credential_ciphertext", "last_error_code", "last_verified_at", "updated_at") ON TABLE %I."email_write_grants" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."external_action_approvals" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."external_action_approvals" TO along_worker', target_schema);
    EXECUTE format('GRANT INSERT ("action_correlation_key", "action_kind", "correlation_basis", "created_at", "delegation_id", "expires_at", "frozen_action", "id", "owner_id", "presentation_hash", "presentation_version", "replaces_approval_id", "seen_content", "source_action_ordinal", "source_evidence", "source_invocation_id", "source_kind", "standing_run_id", "target_connection_id", "target_grant_revision", "target_purpose") ON TABLE %I."external_action_approvals" TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE ("blocked_by_approval_id", "blocked_reason", "dispatch_end_evidence", "dispatch_end_reason", "dispatch_ended_at", "effect_state", "effect_updated_at", "executor_instance_id", "executor_process_identity", "permit_id", "permitted_at", "upstream_receipt", "upstream_receipt_id") ON TABLE %I."external_action_approvals" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."external_action_decisions" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."external_action_decisions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."feishu_bot_connections" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."feishu_docx_connections" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."feishu_pending_disclosures" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."harness_cancellations" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."harness_pause_resumes" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."harness_pauses" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."harness_resumes" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_account_admissions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_action_keys" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_challenges" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_contacts" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_invitations" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_mail_deliveries" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."identity_rate_limits" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."idle_compact_requests" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."installation_admin" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."legacy_history_bots" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."mcp_server_tool_snapshots" FROM along_worker', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."mcp_server_tool_snapshots" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."mcp_servers" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."mcp_servers" TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE ("credential_ciphertext") ON TABLE %I."mcp_servers" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."message_attachments" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."message_attachments" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."messages" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."model_provider_defaults" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."model_provider_models" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."model_provider_run_bindings" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."model_provider_versions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."model_providers" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."news_deliveries" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."news_editions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."news_subscriptions" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."news_wechat_bindings" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."news_wechat_bindings" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."news_wechat_pairings" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."news_wechat_pairings" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."notifications" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."office_learning_device_attempts" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."office_learning_evidence" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."office_learning_grants" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."office_learning_oauth" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."office_learning_roots" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."office_write_device_attempts" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."office_write_device_attempts" TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE ("device_ciphertext") ON TABLE %I."office_write_device_attempts" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."office_write_grants" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."office_write_grants" TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE ("access_ciphertext", "access_expires_at", "refresh_ciphertext", "refresh_expires_at", "status", "updated_at") ON TABLE %I."office_write_grants" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."office_write_oauth" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."office_write_oauth" TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE ("verifier") ON TABLE %I."office_write_oauth" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."outbox" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."owner_storage_usage" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."personal_bots" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."personal_skill_requests" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."personal_skill_revisions" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."personal_skill_revisions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."personal_skills" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."proactive_assessments" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."proactive_deliveries" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."proactive_drafts" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."proactive_feedback" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."proactive_matters" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."proactive_service_settings" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."prompt_versions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."r3_context_freezes" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."r3_memories" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."r3_memory_recall_receipts" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."r3_memory_requests" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."r3_memory_revisions" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."r3_memory_vectors" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."recurring_reminder_exceptions" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."recurring_reminder_exceptions" TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE ("status", "task_id") ON TABLE %I."recurring_reminder_exceptions" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."recurring_reminder_requests" FROM along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."recurring_reminder_series" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."recurring_reminder_series" TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE ("current_task_id", "cursor_wall_time", "error", "state", "updated_at") ON TABLE %I."recurring_reminder_series" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."run_artifacts" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."run_artifacts" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."run_attempts" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."run_chart_inspections" FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I."run_chart_inspections" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."run_checkpoints" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."run_context_policies" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."run_external_tool_exposures" FROM along_worker', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."run_external_tool_exposures" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."schema_migrations" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."search_budget_reservations" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."search_budget_settings" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."security_audit_events" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."security_events" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."sessions" TO along_worker', target_schema);
    EXECUTE format('REVOKE ALL ON TABLE %I."standing_task_action_blocks" FROM along_worker', target_schema);
    EXECUTE format('GRANT INSERT, SELECT ON TABLE %I."standing_task_action_blocks" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_task_deliveries" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_task_drafts" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_task_handoffs" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_task_receipts" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_task_results" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_task_runs" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."standing_tasks" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."stored_objects" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."task_events" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."task_leases" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."tasks" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."tencent_docs_connections" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."tool_calls" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."tool_invocations" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."users" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."web_research_dispatches" TO along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."worker_owner_backoffs" TO along_worker', target_schema);
  END IF;
END $grants$;
--> statement-breakpoint

-- =========================================================================
-- 6. Baseline seed rows
-- =========================================================================
INSERT INTO "search_budget_settings" ("singleton") VALUES (true) ON CONFLICT ("singleton") DO NOTHING;
--> statement-breakpoint
