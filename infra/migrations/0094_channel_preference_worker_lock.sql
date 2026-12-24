-- Grant minimal column UPDATE privilege so along_worker can acquire FOR SHARE on
-- channel_notification_preferences inside outbound permit transactions (#401 Inc-3).

BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0094') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0093') THEN
    RAISE EXCEPTION '0093 must be applied before 0094';
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_worker') THEN
    GRANT UPDATE (updated_at) ON TABLE channel_notification_preferences TO along_worker;
  END IF;

  INSERT INTO schema_migrations (version) VALUES ('0094');
END;
$migration$;
COMMIT;
