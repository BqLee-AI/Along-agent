-- Gen-3 pure-PG retrieval upgrade: structured trigger hints ("task-card" channel)
-- and built-in pg_catalog GIN indexes for both account shared memory and note memory.
-- Zero PostgreSQL extensions required; compatible with isolated integration schemas.
BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0083') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0082') THEN
    RAISE EXCEPTION '0082 must be applied before 0083';
  END IF;

  ALTER TABLE account_memory_revisions
    ADD COLUMN trigger_hints text[] NOT NULL DEFAULT '{}'
      CONSTRAINT account_memory_revisions_trigger_hints_check
      CHECK (cardinality(trigger_hints) <= 8 AND array_position(trigger_hints, NULL) IS NULL);

  ALTER TABLE r3_memory_revisions
    ADD COLUMN trigger_hints text[] NOT NULL DEFAULT '{}'
      CONSTRAINT r3_memory_revisions_trigger_hints_check
      CHECK (cardinality(trigger_hints) <= 8 AND array_position(trigger_hints, NULL) IS NULL);

  CREATE INDEX account_memory_revisions_trigger_hints_gin_idx
    ON account_memory_revisions USING gin (trigger_hints);

  CREATE INDEX r3_memory_revisions_trigger_hints_gin_idx
    ON r3_memory_revisions USING gin (trigger_hints);

  CREATE INDEX account_memory_revisions_fts_gin_idx
    ON account_memory_revisions
    USING gin (to_tsvector('simple', lower(title || ' ' || scope || ' ' || summary)));

  CREATE INDEX r3_memory_revisions_fts_gin_idx
    ON r3_memory_revisions
    USING gin (to_tsvector('simple', lower(content)));

  INSERT INTO schema_migrations (version) VALUES ('0083');
END;
$migration$;
COMMIT;
