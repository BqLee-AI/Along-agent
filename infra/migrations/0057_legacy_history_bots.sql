BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0057') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0056') THEN
    RAISE EXCEPTION '0056 must be applied before 0057';
  END IF;

  -- The installer-only 0042 compatibility transaction creates and populates
  -- this relation early. The installer verifies it at every committed version.
  CREATE TABLE IF NOT EXISTS legacy_history_bots (
    owner_id uuid PRIMARY KEY,
    bot_id uuid NOT NULL UNIQUE,
    FOREIGN KEY (owner_id, bot_id) REFERENCES personal_bots (owner_id, id)
  );

  INSERT INTO schema_migrations (version) VALUES ('0057');
END;
$migration$;
COMMIT;
