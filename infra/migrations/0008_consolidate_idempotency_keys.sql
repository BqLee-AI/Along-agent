CREATE TABLE "idempotency_keys" (
  "owner_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT,
  "scope" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "request_hash" text,
  "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
  "expires_at" timestamp with time zone,
  CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("owner_id", "scope", "idempotency_key"),
  CONSTRAINT "idempotency_keys_scope_check" CHECK (scope = ANY (ARRAY[
    'conversation_run', 'bot_conversation', 'memory_manual', 'personal_skill',
    'recurring_reminder', 'standing_task', 'identity_invite_create', 'identity_invite_resend',
    'approval_revision', 'harness_cancel', 'harness_resume', 'harness_pause_resume'
  ])),
  CONSTRAINT "idempotency_keys_key_check" CHECK (length(idempotency_key) BETWEEN 1 AND 200),
  CONSTRAINT "idempotency_keys_payload_object_check" CHECK (jsonb_typeof(payload) = 'object'),
  CONSTRAINT "idempotency_keys_approval_revision_check" CHECK (
    scope <> 'approval_revision' OR (
      request_hash ~ '^[0-9a-f]{64}$'
      AND payload ? 'target_approval_id'
      AND (payload->>'successor_approval_id' IS NULL
           OR payload->>'successor_approval_id' <> payload->>'target_approval_id')
    )
  ),
  CONSTRAINT "idempotency_keys_identity_replay_check" CHECK (
    scope NOT IN ('identity_invite_create', 'identity_invite_resend') OR (
      request_hash ~ '^[0-9a-f]{64}$'
      AND expires_at IS NOT NULL
      AND expires_at >= created_at + interval '7 days'
    )
  ),
  CONSTRAINT "idempotency_keys_harness_pause_source_check" CHECK (
    scope <> 'harness_pause_resume' OR (payload->>'source' IN ('user', 'runtime'))
  )
);
--> statement-breakpoint
CREATE INDEX "idempotency_keys_expires_at_idx"
  ON "idempotency_keys" USING btree ("expires_at")
  WHERE ("expires_at" IS NOT NULL);
--> statement-breakpoint
CREATE INDEX "idempotency_keys_conversation_run_id_idx"
  ON "idempotency_keys" USING btree ((payload->>'run_id'))
  WHERE ("scope" = 'conversation_run');
--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_approval_successor_uniq"
  ON "idempotency_keys" USING btree ((payload->>'successor_approval_id'))
  WHERE ("scope" = 'approval_revision' AND (payload->>'successor_approval_id') IS NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_harness_resume_checkpoint_uniq"
  ON "idempotency_keys" USING btree ((payload->>'checkpoint_id'))
  WHERE ("scope" = 'harness_resume');
--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_harness_pause_uniq"
  ON "idempotency_keys" USING btree ((payload->>'pause_id'))
  WHERE ("scope" = 'harness_pause_resume');
--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_keys_harness_attempt_uniq"
  ON "idempotency_keys" USING btree ((payload->>'attempt_id'))
  WHERE ("scope" IN ('harness_resume', 'harness_pause_resume'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION idempotency_keys_guard_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.scope IN ('conversation_run', 'bot_conversation') THEN
      RETURN OLD;
    END IF;
    RAISE EXCEPTION 'idempotency_keys rows are immutable' USING ERRCODE = 'P0001';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.scope IN ('conversation_run', 'bot_conversation')
       AND NEW.scope = OLD.scope
       AND NEW.owner_id = OLD.owner_id
       AND NEW.idempotency_key = OLD.idempotency_key
       AND NEW.request_hash IS NOT DISTINCT FROM OLD.request_hash
       AND NEW.payload IS NOT DISTINCT FROM OLD.payload
       AND NEW.created_at = OLD.created_at THEN
      RETURN NEW;
    END IF;
    IF OLD.scope = 'approval_revision'
       AND NEW.scope = OLD.scope
       AND NEW.owner_id = OLD.owner_id
       AND NEW.idempotency_key = OLD.idempotency_key
       AND NEW.request_hash IS NOT DISTINCT FROM OLD.request_hash
       AND NEW.created_at = OLD.created_at
       AND (OLD.payload->>'successor_approval_id') IS NULL
       AND (NEW.payload->>'successor_approval_id') IS NOT NULL
       AND (NEW.payload->>'target_approval_id') = (OLD.payload->>'target_approval_id')
       AND (NEW.payload->>'anchor_received_at_utc') = (OLD.payload->>'anchor_received_at_utc') THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'idempotency_keys rows are immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE TRIGGER idempotency_keys_no_mutation
  BEFORE UPDATE OR DELETE ON "idempotency_keys"
  FOR EACH ROW EXECUTE FUNCTION idempotency_keys_guard_mutation();
--> statement-breakpoint
ALTER TABLE "idempotency_keys" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "idempotency_keys" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "idempotency_keys" AS PERMISSIVE FOR ALL TO PUBLIC
  USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))
  WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
DO $grants$
DECLARE target_schema name := current_schema();
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."idempotency_keys" TO along_app', target_schema);
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."idempotency_keys" TO along_worker', target_schema);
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
            UNION ALL SELECT owner_id FROM %1$I.tool_calls
            UNION ALL SELECT owner_id FROM %1$I.approvals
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
DROP TABLE IF EXISTS "conversation_idempotency";
--> statement-breakpoint
DROP TABLE IF EXISTS "bot_conversation_requests";
--> statement-breakpoint
DROP TABLE IF EXISTS "account_memory_manual_requests";
--> statement-breakpoint
DROP TABLE IF EXISTS "personal_skill_requests";
--> statement-breakpoint
DROP TABLE IF EXISTS "recurring_reminder_requests";
--> statement-breakpoint
DROP TABLE IF EXISTS "standing_task_receipts";
--> statement-breakpoint
DROP TABLE IF EXISTS "identity_action_keys";
--> statement-breakpoint
DROP TABLE IF EXISTS "approval_revision_requests";
--> statement-breakpoint
DROP TABLE IF EXISTS "harness_cancellations";
--> statement-breakpoint
DROP TABLE IF EXISTS "harness_resumes";
--> statement-breakpoint
DROP TABLE IF EXISTS "harness_pause_resumes";
