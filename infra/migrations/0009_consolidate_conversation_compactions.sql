CREATE TABLE "conversation_compactions" (
  "id" uuid PRIMARY KEY NOT NULL DEFAULT gen_random_uuid(),
  "owner_id" uuid NOT NULL,
  "conversation_id" uuid NOT NULL REFERENCES "conversations"("id") ON DELETE RESTRICT,
  "kind" text NOT NULL,
  "run_id" uuid REFERENCES "agent_runs"("id") ON DELETE RESTRICT,
  "attempt_id" uuid REFERENCES "run_attempts"("id") ON DELETE RESTRICT,
  "pause_id" uuid REFERENCES "harness_pauses"("id") ON DELETE RESTRICT,
  "input_message_id" uuid REFERENCES "messages"("id") ON DELETE RESTRICT,
  "idempotency_key" uuid,
  "freeze_id" uuid,
  "summary_id" uuid,
  "previous_summary_id" uuid,
  "revision" bigint,
  "is_head" boolean NOT NULL DEFAULT false,
  "status" text,
  "covered_message_ids" uuid[],
  "continuation_attempt_id" uuid REFERENCES "run_attempts"("id") ON DELETE RESTRICT,
  "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "conversation_compactions_pause_binding_fkey"
    FOREIGN KEY ("pause_id", "owner_id", "conversation_id", "run_id", "attempt_id")
    REFERENCES "harness_pauses"("id", "owner_id", "conversation_id", "run_id", "attempt_id")
    ON DELETE RESTRICT,
  CONSTRAINT "conversation_compactions_kind_check"
    CHECK (kind = ANY (ARRAY['context_freeze', 'idle_request', 'operation', 'freeze', 'summary'])),
  CONSTRAINT "conversation_compactions_head_kind_check"
    CHECK (kind = 'summary' OR NOT is_head),
  CONSTRAINT "conversation_compactions_context_freeze_check" CHECK (
    kind <> 'context_freeze' OR (
      run_id IS NOT NULL
      AND octet_length(payload::text) <= 1048576
      AND COALESCE(
        (input_message_id IS NULL AND (payload->'input') = '{"type":"compact_control"}'::jsonb)
        OR (input_message_id IS NOT NULL AND (payload->'input'->>'type') = 'user'
            AND (payload->'input'->>'message_id') = input_message_id::text),
        false
      )
    )
  ),
  CONSTRAINT "conversation_compactions_idle_request_check" CHECK (
    kind <> 'idle_request' OR idempotency_key IS NOT NULL
  ),
  CONSTRAINT "conversation_compactions_freeze_check" CHECK (
    kind <> 'freeze' OR (
      run_id IS NOT NULL AND attempt_id IS NOT NULL AND pause_id IS NOT NULL
      AND revision IS NOT NULL AND revision >= 0
      AND length(payload->>'model_id') BETWEEN 1 AND 512
      AND length(payload->>'prompt_revision') BETWEEN 1 AND 128
      AND jsonb_typeof(payload->'sources') = 'array'
    )
  ),
  CONSTRAINT "conversation_compactions_summary_check" CHECK (
    kind <> 'summary' OR (
      run_id IS NOT NULL AND freeze_id IS NOT NULL
      AND revision IS NOT NULL AND revision > 0
      AND covered_message_ids IS NOT NULL AND cardinality(covered_message_ids) > 0
      AND octet_length(payload->>'summary_text') BETWEEN 1 AND 65536
      AND jsonb_typeof(payload->'sources') = 'array'
    )
  ),
  CONSTRAINT "conversation_compactions_operation_check" CHECK (
    kind <> 'operation' OR (
      run_id IS NOT NULL AND attempt_id IS NOT NULL AND pause_id IS NOT NULL
      AND status = ANY (ARRAY['pending', 'running', 'published', 'failed', 'cancelled'])
      AND (payload->>'candidate_status') = ANY (ARRAY['pending', 'saved', 'failed', 'cancelled'])
      AND (NOT COALESCE((payload->>'usage_recorded')::boolean, false)
           OR COALESCE((payload->>'call_started')::boolean, false))
      AND ((payload->>'usage_tokens') IS NULL
           OR (COALESCE((payload->>'usage_recorded')::boolean, false)
               AND (payload->>'usage_tokens')::bigint >= 0))
      AND (status <> 'running'
           OR (COALESCE((payload->>'call_started')::boolean, false) AND freeze_id IS NOT NULL))
      AND (status <> 'published'
           OR (COALESCE((payload->>'call_started')::boolean, false)
               AND COALESCE((payload->>'usage_recorded')::boolean, false)
               AND summary_id IS NOT NULL))
      AND (summary_id IS NULL OR status = 'published')
      AND (status <> 'failed'
           OR (length(payload->>'error_code') BETWEEN 1 AND 128))
      AND ((payload->>'candidate_status') <> 'failed'
           OR (length(payload->>'candidate_error_code') BETWEEN 1 AND 128))
      AND COALESCE((payload->>'candidate_saved_count')::integer, 0) >= 0
      AND COALESCE((payload->>'candidate_failed_count')::integer, 0) >= 0
      AND (continuation_attempt_id IS NULL OR (
        payload ? 'continuation_snapshot' AND payload ? 'continuation_context'
        AND (CASE WHEN (payload->'continuation_snapshot') ? 'encoding'
             THEN (((payload->'continuation_snapshot'->>'encoding') = 'feishu-snapshot-aead/1'
               AND jsonb_typeof(payload->'continuation_snapshot'->'ciphertext') = 'string'
               AND (((payload->'continuation_snapshot') - 'encoding') - 'ciphertext') = '{}'::jsonb
               AND length(regexp_replace(payload->'continuation_snapshot'->>'ciphertext', '^v1:[A-Za-z0-9_-]{1,64}:', '')) BETWEEN 40 AND 1398140) IS TRUE)
             ELSE octet_length((payload->'continuation_snapshot')::text) <= 1048576 END)
        AND (CASE WHEN (payload->'continuation_context') ? 'encoding'
             THEN (((payload->'continuation_context'->>'encoding') = 'feishu-snapshot-aead/1'
               AND jsonb_typeof(payload->'continuation_context'->'ciphertext') = 'string'
               AND (((payload->'continuation_context') - 'encoding') - 'ciphertext') = '{}'::jsonb
               AND length(regexp_replace(payload->'continuation_context'->>'ciphertext', '^v1:[A-Za-z0-9_-]{1,64}:', '')) BETWEEN 40 AND 1398140) IS TRUE)
             ELSE octet_length((payload->'continuation_context')::text) <= 1048576 END)
      ))
    )
  )
);
--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_compactions_context_freeze_run_uniq"
  ON "conversation_compactions" USING btree ("run_id")
  WHERE ("kind" = 'context_freeze');
--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_compactions_idle_request_key_uniq"
  ON "conversation_compactions" USING btree ("owner_id", "idempotency_key")
  WHERE ("kind" = 'idle_request');
--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_compactions_idle_request_run_uniq"
  ON "conversation_compactions" USING btree ("run_id")
  WHERE ("kind" = 'idle_request' AND "run_id" IS NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_compactions_operation_pause_uniq"
  ON "conversation_compactions" USING btree ("pause_id")
  WHERE ("kind" = 'operation');
--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_compactions_operation_freeze_uniq"
  ON "conversation_compactions" USING btree ("freeze_id")
  WHERE ("kind" = 'operation' AND "freeze_id" IS NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_compactions_operation_summary_uniq"
  ON "conversation_compactions" USING btree ("summary_id")
  WHERE ("kind" = 'operation' AND "summary_id" IS NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_compactions_operation_continuation_uniq"
  ON "conversation_compactions" USING btree ("continuation_attempt_id")
  WHERE ("kind" = 'operation' AND "continuation_attempt_id" IS NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_compactions_summary_freeze_uniq"
  ON "conversation_compactions" USING btree ("freeze_id")
  WHERE ("kind" = 'summary');
--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_compactions_summary_conv_rev_uniq"
  ON "conversation_compactions" USING btree ("conversation_id", "revision")
  WHERE ("kind" = 'summary');
--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_compactions_summary_head_uniq"
  ON "conversation_compactions" USING btree ("conversation_id")
  WHERE ("kind" = 'summary' AND "is_head");
--> statement-breakpoint
CREATE INDEX "conversation_compactions_owner_conv_kind_idx"
  ON "conversation_compactions" USING btree ("owner_id", "conversation_id", "kind");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION conversation_compactions_guard_mutation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'conversation_compactions rows are append-only' USING ERRCODE = 'P0001';
  END IF;
  IF NEW.kind <> OLD.kind OR NEW.id <> OLD.id OR NEW.owner_id <> OLD.owner_id
     OR NEW.conversation_id <> OLD.conversation_id THEN
    RAISE EXCEPTION 'conversation_compactions identity is immutable' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.kind IN ('context_freeze', 'idle_request', 'freeze') THEN
    RAISE EXCEPTION 'conversation_compactions % rows are immutable', OLD.kind USING ERRCODE = 'P0001';
  END IF;
  IF OLD.kind = 'summary' THEN
    IF OLD.is_head AND NOT NEW.is_head
       AND NEW.run_id IS NOT DISTINCT FROM OLD.run_id
       AND NEW.freeze_id IS NOT DISTINCT FROM OLD.freeze_id
       AND NEW.previous_summary_id IS NOT DISTINCT FROM OLD.previous_summary_id
       AND NEW.revision IS NOT DISTINCT FROM OLD.revision
       AND NEW.covered_message_ids IS NOT DISTINCT FROM OLD.covered_message_ids
       AND NEW.payload IS NOT DISTINCT FROM OLD.payload THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'conversation_compactions summary content is immutable' USING ERRCODE = 'P0001';
  END IF;
  IF OLD.continuation_attempt_id IS NOT NULL AND (
       NEW.continuation_attempt_id IS DISTINCT FROM OLD.continuation_attempt_id
       OR (NEW.payload->'continuation_snapshot') IS DISTINCT FROM (OLD.payload->'continuation_snapshot')
       OR (NEW.payload->'continuation_context') IS DISTINCT FROM (OLD.payload->'continuation_context')
     ) THEN
    RAISE EXCEPTION 'compact continuation receipt is immutable' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$function$;
--> statement-breakpoint
CREATE TRIGGER conversation_compactions_no_mutation
  BEFORE UPDATE OR DELETE ON "conversation_compactions"
  FOR EACH ROW EXECUTE FUNCTION conversation_compactions_guard_mutation();
--> statement-breakpoint
ALTER TABLE "conversation_compactions" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "conversation_compactions" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "conversation_compactions" AS PERMISSIVE FOR ALL TO PUBLIC
  USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))
  WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
DO $grants$
DECLARE target_schema name := current_schema();
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."conversation_compactions" TO along_app', target_schema);
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."conversation_compactions" TO along_worker', target_schema);
  END IF;
END $grants$;
--> statement-breakpoint
DROP TABLE IF EXISTS "compact_continuations" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "compact_operations" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "compact_heads" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "compact_summary_sources" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "compact_freeze_sources" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "compact_summaries" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "compact_freezes" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "r3_context_freezes" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "idle_compact_requests" CASCADE;
