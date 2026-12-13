BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0065') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0064') THEN
    RAISE EXCEPTION '0064 must be applied before 0065';
  END IF;

  CREATE TABLE office_learning_device_attempts (
    owner_id uuid NOT NULL,
    purpose text NOT NULL,
    attempt_id uuid NOT NULL UNIQUE,
    session_id uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    grant_revision uuid NOT NULL,
    device_ciphertext text NOT NULL,
    expires_at timestamptz NOT NULL,
    next_poll_at timestamptz NOT NULL,
    interval_seconds integer NOT NULL CHECK (interval_seconds > 0),
    PRIMARY KEY (owner_id, purpose),
    FOREIGN KEY (owner_id, purpose) REFERENCES office_learning_grants (owner_id, purpose) ON DELETE CASCADE
  );
  CREATE INDEX office_learning_device_attempts_session_id_idx ON office_learning_device_attempts (session_id);

  INSERT INTO schema_migrations (version) VALUES ('0065');
END;
$migration$;
COMMIT;
