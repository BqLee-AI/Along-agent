BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0048') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0047') THEN
    RAISE EXCEPTION '0047 must be applied before 0048';
  END IF;

  ALTER TABLE users ADD COLUMN avatar text;
  ALTER TABLE users ADD CONSTRAINT users_avatar_check CHECK (
    avatar IS NULL OR (
      length(avatar) <= 65536
      AND avatar ~ '^data:image/jpeg;base64,/9j/(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$'
    )
  );

  INSERT INTO schema_migrations (version) VALUES ('0048');
END;
$migration$;
COMMIT;
