-- Phase 2A: explicit disclosure classification for account shared memory revisions.
-- Existing rows and automated background learning default to `private_readonly`.
-- `work_preference` is restricted to user-confirmed non-office entries so tool-capable
-- Runs can consult workflow/style preferences without exfiltrating private/office facts.
BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0082') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0081') THEN
    RAISE EXCEPTION '0081 must be applied before 0082';
  END IF;

  ALTER TABLE account_memory_revisions
    ADD COLUMN disclosure_scope text NOT NULL DEFAULT 'private_readonly'
      CHECK (disclosure_scope IN ('private_readonly', 'work_preference')),
    ADD CONSTRAINT account_memory_revisions_disclosure_evidence_check
      CHECK (
        disclosure_scope = 'private_readonly'
        OR NOT (evidence @> '[{"kind":"office"}]'::jsonb)
      );

  INSERT INTO schema_migrations (version) VALUES ('0082');
END;
$migration$;
COMMIT;
