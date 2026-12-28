ALTER TABLE "channel_deliveries" ALTER COLUMN "binding_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "channel_deliveries" DROP CONSTRAINT IF EXISTS "channel_deliveries_status_check";
--> statement-breakpoint
ALTER TABLE "channel_deliveries" ADD CONSTRAINT "channel_deliveries_status_check" CHECK ((status = ANY (ARRAY['pending'::text, 'sending'::text, 'accepted'::text, 'failed'::text, 'unknown'::text, 'skipped'::text, 'unbound'::text])));
--> statement-breakpoint
ALTER TABLE "channel_deliveries" ADD CONSTRAINT "channel_deliveries_unbound_binding_check" CHECK (((binding_id IS NULL) = (status = 'unbound'::text)));
--> statement-breakpoint
ALTER TABLE IF EXISTS "r3_memories" DROP CONSTRAINT IF EXISTS "r3_memories_current_revision_fk";
--> statement-breakpoint
DROP TABLE IF EXISTS "r3_memory_vectors";
--> statement-breakpoint
DROP TABLE IF EXISTS "r3_memory_recall_receipts";
--> statement-breakpoint
DROP TABLE IF EXISTS "r3_memory_requests";
--> statement-breakpoint
DROP TABLE IF EXISTS "r3_memory_revisions";
--> statement-breakpoint
DROP TABLE IF EXISTS "r3_memories";
--> statement-breakpoint
DROP TABLE IF EXISTS "feishu_docx_connections";
--> statement-breakpoint
DROP TABLE IF EXISTS "bot_run_wechat_deliveries";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "r3_memory_recall_receipt_immutable"();
--> statement-breakpoint
DROP FUNCTION IF EXISTS "r3_memory_revision_immutable"();
