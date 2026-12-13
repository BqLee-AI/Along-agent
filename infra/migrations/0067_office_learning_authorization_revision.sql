BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0067') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0066') THEN
    RAISE EXCEPTION '0066 must be applied before 0067';
  END IF;

  ALTER TABLE office_learning_grants ADD COLUMN authorization_revision uuid;
  INSERT INTO schema_migrations (version) VALUES ('0067');
END;
$migration$;
COMMIT;
