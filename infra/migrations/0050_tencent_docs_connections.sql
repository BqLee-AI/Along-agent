BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0050') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0049') THEN
    RAISE EXCEPTION '0049 must be applied before 0050';
  END IF;

  CREATE TABLE tencent_docs_connections (
    owner_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    revision uuid NOT NULL,
    token_ciphertext text NOT NULL
  );
  INSERT INTO schema_migrations(version) VALUES ('0050');
END;
$migration$;
COMMIT;
