BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0047') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0046') THEN
    RAISE EXCEPTION '0046 must be applied before 0047';
  END IF;

  ALTER TABLE personal_bots DROP CONSTRAINT personal_bot_config_shape;
  ALTER TABLE personal_bots ADD CONSTRAINT personal_bot_config_shape CHECK (
    personal_bot_skill_config_valid(config - 'avatar')
    AND (
      NOT config ? 'avatar'
      OR (
        jsonb_typeof(config->'avatar') = 'string'
        AND length(config->>'avatar') <= 65536
        AND config->>'avatar' ~ '^data:image/jpeg;base64,/9j/(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$'
      )
    )
  );

  INSERT INTO schema_migrations (version) VALUES ('0047');
END;
$migration$;
COMMIT;
