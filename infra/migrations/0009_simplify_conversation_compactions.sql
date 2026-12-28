ALTER TABLE "agent_runs" ADD COLUMN IF NOT EXISTS "r3_context" jsonb;
--> statement-breakpoint
CREATE TABLE "conversation_summaries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "owner_id" uuid NOT NULL,
  "conversation_id" uuid NOT NULL REFERENCES "conversations"("id") ON DELETE CASCADE,
  "revision" integer NOT NULL CHECK (revision > 0),
  "summary_text" text NOT NULL CHECK (length(trim(summary_text)) > 0),
  "covered_message_ids" uuid[] NOT NULL DEFAULT '{}'::uuid[],
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "conversation_summaries_conv_rev_uniq" UNIQUE ("conversation_id", "revision")
);
--> statement-breakpoint
CREATE INDEX "conversation_summaries_owner_conv_rev_idx"
  ON "conversation_summaries" USING btree ("owner_id", "conversation_id", "revision" DESC);
--> statement-breakpoint
ALTER TABLE "conversation_summaries" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "conversation_summaries" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "owner_isolation" ON "conversation_summaries" AS PERMISSIVE FOR ALL TO PUBLIC
  USING ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid))
  WITH CHECK ((owner_id = (NULLIF(current_setting('app.current_owner_id'::text, true), ''::text))::uuid));
--> statement-breakpoint
DO $grants$
DECLARE target_schema name := current_schema();
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."conversation_summaries" TO along_app', target_schema);
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I."conversation_summaries" TO along_worker', target_schema);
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
DROP TABLE IF EXISTS "compact_summaries" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "compact_freeze_sources" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "compact_freezes" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "r3_context_freezes" CASCADE;
--> statement-breakpoint
DROP TABLE IF EXISTS "idle_compact_requests" CASCADE;
