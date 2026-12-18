BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0073') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0072') THEN
    RAISE EXCEPTION '0072 must be applied before 0073';
  END IF;

  -- Persist the encrypted self-built app secret obtained from Feishu bot pairing so the same
  -- user-owned Feishu app powers personal OAuth document/calendar learning without separate
  -- deployment-wide FEISHU_APP_ID / FEISHU_LEARNING_APP_SECRET setup.
  ALTER TABLE feishu_bot_connections
    ADD COLUMN IF NOT EXISTS secret_ciphertext text;

  -- Distinguish auto-inherited default-model grants from explicit user choices/opt-outs so
  -- global default changes or Feishu reconnects never overwrite explicit settings, and
  -- clearing the global default cleanly withdraws inherited grants.
  ALTER TABLE account_memory_settings
    ADD COLUMN IF NOT EXISTS auto_managed boolean NOT NULL DEFAULT false;

  ALTER TABLE proactive_service_settings
    ADD COLUMN IF NOT EXISTS auto_managed boolean NOT NULL DEFAULT false;

  -- Bind in-flight OAuth/device reservations to the initiating app so removing a paired
  -- user bot revokes only its own reservations and never unrelated deployment attempts.
  ALTER TABLE office_learning_grants
    ADD COLUMN IF NOT EXISTS authorization_app_id text;

  INSERT INTO schema_migrations(version) VALUES ('0073');
END;
$migration$;
COMMIT;
