ALTER TABLE "agent_runs"
  ADD COLUMN IF NOT EXISTS "external_tool_exposed_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "memory_context" jsonb;
--> statement-breakpoint
ALTER TABLE "run_artifacts"
  ADD COLUMN IF NOT EXISTS "inspected_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "account_subscriptions"
  ADD COLUMN IF NOT EXISTS "pending_checkout" jsonb;
--> statement-breakpoint
ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "background_paused_since" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "background_paused_until" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "background_resumed_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "background_pause_updated_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "idempotency_keys" DROP CONSTRAINT IF EXISTS "idempotency_keys_scope_check";
--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_scope_check" CHECK (scope = ANY (ARRAY[
  'conversation_run', 'bot_conversation', 'memory_manual', 'personal_skill',
  'recurring_reminder', 'standing_task', 'identity_invite_create', 'identity_invite_resend',
  'approval_revision', 'harness_cancel', 'harness_resume', 'harness_pause_resume',
  'browser_private_release'
]));
--> statement-breakpoint
ALTER TABLE "security_audit_events" DROP CONSTRAINT IF EXISTS "security_audit_events_event_type_check";
--> statement-breakpoint
ALTER TABLE "security_audit_events" ADD CONSTRAINT "security_audit_events_event_type_check" CHECK (event_type = ANY (ARRAY[
  'auth.sign_in', 'auth.sign_out', 'auth.sign_up', 'auth.password_change', 'auth.password_reset',
  'auth.session_revoke', 'auth.invitation', 'auth.extension_token', 'auth.desktop_device',
  'account.status_change', 'credential.model_provider', 'credential.feishu',
  'credential.tencent_docs', 'credential.email', 'credential.wechat', 'credential.mcp_server',
  'credential.key_rotation', 'billing.subscription_change', 'entitlement.override_change',
  'external_action.approval', 'task.cancel_breach'
]));
--> statement-breakpoint
DO $grants$
DECLARE target_schema name := current_schema();
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    EXECUTE format('GRANT UPDATE (inspected_at) ON TABLE %I."run_artifacts" TO along_app', target_schema);
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    EXECUTE format('GRANT UPDATE (inspected_at) ON TABLE %I."run_artifacts" TO along_worker', target_schema);
  END IF;
END $grants$;
--> statement-breakpoint
DO $fn$
BEGIN
  EXECUTE format($body$CREATE OR REPLACE FUNCTION has_orphan_history()
 RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp' SET row_security TO 'off'
AS $function$
    SELECT EXISTS (
        SELECT FROM (
            SELECT owner_id FROM %1$I.conversations
            UNION ALL SELECT owner_id FROM %1$I.messages
            UNION ALL SELECT owner_id FROM %1$I.agent_runs
            UNION ALL SELECT owner_id FROM %1$I.run_attempts
            UNION ALL SELECT owner_id FROM %1$I.run_checkpoints
            UNION ALL SELECT owner_id FROM %1$I.idempotency_keys
            UNION ALL SELECT owner_id FROM %1$I.approvals
            UNION ALL SELECT owner_id FROM %1$I.document_approvals
            UNION ALL SELECT owner_id FROM %1$I.document_approval_decisions
            UNION ALL SELECT owner_id FROM %1$I.tasks
            UNION ALL SELECT owner_id FROM %1$I.task_events
            UNION ALL SELECT owner_id FROM %1$I.outbox
            UNION ALL SELECT owner_id FROM %1$I.task_leases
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
DROP TABLE IF EXISTS "tool_calls";
--> statement-breakpoint
DROP TABLE IF EXISTS "security_events";
--> statement-breakpoint
DROP TABLE IF EXISTS "billing_subscription_events";
--> statement-breakpoint
DROP TABLE IF EXISTS "billing_checkout_sessions";
--> statement-breakpoint
DROP TABLE IF EXISTS "owner_storage_usage";
--> statement-breakpoint
DROP TABLE IF EXISTS "run_external_tool_exposures";
--> statement-breakpoint
DROP TABLE IF EXISTS "run_chart_inspections";
--> statement-breakpoint
DROP TABLE IF EXISTS "browser_private_releases";
--> statement-breakpoint
DROP TABLE IF EXISTS "account_memory_run_context";
--> statement-breakpoint
DROP TABLE IF EXISTS "account_background_pauses";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "billing_reject_mutation"();
--> statement-breakpoint
DROP FUNCTION IF EXISTS "run_external_tool_exposures_reject_mutation"();
