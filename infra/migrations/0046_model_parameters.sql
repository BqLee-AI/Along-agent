BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0046') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0045') THEN
    RAISE EXCEPTION '0045 must be applied before 0046';
  END IF;

  ALTER TABLE model_provider_models
    ADD COLUMN max_output_tokens bigint CONSTRAINT model_provider_models_max_output_tokens_check
      CHECK (max_output_tokens > 0 AND max_output_tokens <= 9007199254740991::bigint),
    ADD COLUMN image_input boolean;
  INSERT INTO schema_migrations(version) VALUES ('0046');
END;
$migration$;
COMMIT;
