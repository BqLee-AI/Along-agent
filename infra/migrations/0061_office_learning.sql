BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0061') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0060') THEN
    RAISE EXCEPTION '0060 must be applied before 0061';
  END IF;

  CREATE TABLE office_learning_grants (
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    purpose text NOT NULL CHECK (purpose IN ('documents', 'calendar')),
    revision uuid NOT NULL DEFAULT gen_random_uuid(),
    source_stamp uuid NOT NULL DEFAULT gen_random_uuid(),
    app_id text,
    open_id text,
    display_name text,
    scopes text[] NOT NULL DEFAULT '{}',
    access_ciphertext text,
    refresh_ciphertext text,
    access_expires_at timestamptz,
    refresh_expires_at timestamptz,
    status text NOT NULL DEFAULT 'disconnected' CHECK (status IN ('disconnected','connected','reconnect','permission_denied')),
    PRIMARY KEY (owner_id, purpose),
    CHECK (status <> 'connected' OR (app_id IS NOT NULL AND open_id IS NOT NULL AND access_ciphertext IS NOT NULL
      AND refresh_ciphertext IS NOT NULL AND access_expires_at IS NOT NULL AND refresh_expires_at IS NOT NULL))
  );

  CREATE TABLE office_learning_oauth (
    consumed boolean NOT NULL DEFAULT false,
    owner_id uuid NOT NULL,
    purpose text NOT NULL,
    session_id uuid NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
    grant_revision uuid NOT NULL,
    state_hash text NOT NULL UNIQUE,
    verifier text NOT NULL,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (owner_id, purpose),
    FOREIGN KEY (owner_id, purpose) REFERENCES office_learning_grants (owner_id, purpose) ON DELETE CASCADE
  );

  CREATE TABLE office_learning_roots (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL,
    purpose text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('wiki', 'drive', 'calendar')),
    remote_id text NOT NULL,
    title text NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','scanning','ready','partial','permission_denied','temporary_failure')),
    due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    checked_at timestamptz,
    lease_id uuid,
    lease_until timestamptz,
    scan_id uuid,
    scan_cursor jsonb,
    UNIQUE (owner_id, kind, remote_id),
    FOREIGN KEY (owner_id, purpose) REFERENCES office_learning_grants (owner_id, purpose) ON DELETE CASCADE,
    CHECK ((kind = 'calendar') = (purpose = 'calendar'))
  );
  CREATE INDEX office_learning_due ON office_learning_roots (due_at);

  CREATE TABLE office_learning_evidence (
    root_id uuid NOT NULL REFERENCES office_learning_roots (id) ON DELETE CASCADE,
    remote_id text NOT NULL,
    source_id text NOT NULL,
    seen_scan uuid NOT NULL,
    grant_revision uuid NOT NULL,
    permission_version uuid NOT NULL DEFAULT gen_random_uuid(),
    path text[] NOT NULL,
    format text NOT NULL,
    status text NOT NULL CHECK (status IN ('read','unsupported','permission_denied','temporary_failure','too_large')),
    version text,
    title text NOT NULL,
    url text,
    modified_at timestamptz,
    observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    paragraphs jsonb,
    event jsonb,
    PRIMARY KEY (root_id, remote_id),
    CHECK ((status = 'read') = (version IS NOT NULL AND paragraphs IS NOT NULL))
  );
  CREATE INDEX office_learning_evidence_source ON office_learning_evidence (source_id);

  INSERT INTO schema_migrations(version) VALUES ('0061');
END;
$migration$;
COMMIT;
