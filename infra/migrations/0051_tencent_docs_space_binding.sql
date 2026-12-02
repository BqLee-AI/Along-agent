BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0051') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0050') THEN
    RAISE EXCEPTION '0050 must be applied before 0051';
  END IF;

  -- Keep tombstones so attempts using a pre-upgrade revision cannot bind a token.
  UPDATE tencent_docs_connections
  SET revision = gen_random_uuid(), token_ciphertext = ''
  WHERE token_ciphertext <> '';

  ALTER TABLE tencent_docs_connections
    ADD COLUMN space_id text,
    ADD COLUMN space_title text,
    ADD CONSTRAINT tencent_docs_connections_space_binding_check CHECK (
      (token_ciphertext = '' AND space_id IS NULL AND space_title IS NULL)
      OR (token_ciphertext <> '' AND space_id IS NOT NULL AND space_title IS NOT NULL)
    );
  INSERT INTO schema_migrations(version) VALUES ('0051');
END;
$migration$;
COMMIT;
