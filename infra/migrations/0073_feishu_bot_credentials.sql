BEGIN;
DO $migration$
BEGIN
IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0073') THEN
  RETURN;
END IF;

-- Persist the encrypted self-built app secret obtained from Feishu bot pairing so the same
-- user-owned Feishu app powers personal OAuth document/calendar learning without separate
-- deployment-wide FEISHU_APP_ID / FEISHU_LEARNING_APP_SECRET setup.
ALTER TABLE feishu_bot_connections
  ADD COLUMN IF NOT EXISTS secret_ciphertext text;

INSERT INTO schema_migrations(version) VALUES ('0073');
END;
$migration$;
COMMIT;
