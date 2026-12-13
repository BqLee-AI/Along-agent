BEGIN;

DO $$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0066') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0065') THEN
    RAISE EXCEPTION '0065 must be applied before 0066';
  END IF;

  ALTER TABLE proactive_feedback ADD COLUMN rejected_attempts integer NOT NULL DEFAULT 0;
  ALTER TABLE feishu_pending_disclosures ADD COLUMN source_kind text;
  UPDATE feishu_pending_disclosures p SET source_kind=CASE
    WHEN r.frozen_context->>'feishuDocx' IS NULL THEN 'account_memory' ELSE 'feishu_docx' END
  FROM agent_runs r WHERE r.id=p.run_id;
  ALTER TABLE feishu_pending_disclosures ALTER COLUMN source_kind SET NOT NULL;
  INSERT INTO schema_migrations (version) VALUES ('0066');
END $$;

COMMIT;
