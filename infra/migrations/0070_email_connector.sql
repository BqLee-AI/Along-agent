BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0070') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0069') THEN
    RAISE EXCEPTION '0069 must be applied before 0070';
  END IF;

  -- Provider-agnostic read-only personal email connections. First version uses
  -- standard IMAP (IMAPS or mandatory STARTTLS) with encrypted credentials.
  CREATE TABLE email_connections (
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    provider_kind text NOT NULL DEFAULT 'imap' CHECK (provider_kind IN ('imap')),
    label text NOT NULL DEFAULT '' CHECK (char_length(label) <= 120),
    email_address text NOT NULL CHECK (char_length(email_address) BETWEEN 3 AND 320),
    imap_host text NOT NULL CHECK (char_length(imap_host) BETWEEN 1 AND 255),
    imap_port integer NOT NULL CHECK (imap_port BETWEEN 1 AND 65535),
    tls_mode text NOT NULL CHECK (tls_mode IN ('imaps', 'starttls')),
    credential_ciphertext text,
    lookback_days integer NOT NULL DEFAULT 7 CHECK (lookback_days BETWEEN 1 AND 30),
    max_messages_per_read integer NOT NULL DEFAULT 20 CHECK (max_messages_per_read BETWEEN 1 AND 20),
    status text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'revoked')),
    revision uuid NOT NULL DEFAULT gen_random_uuid(),
    grant_revision uuid NOT NULL DEFAULT gen_random_uuid(),
    last_verified_at timestamptz,
    last_error_code text CHECK (
      last_error_code IS NULL OR last_error_code IN (
        'authentication', 'timeout', 'tls', 'folder_unavailable',
        'connection', 'blocked_address', 'protocol'
      )
    ),
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (owner_id, id),
    UNIQUE (id),
    CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
    CHECK ((status = 'connected') = (credential_ciphertext IS NOT NULL AND octet_length(credential_ciphertext) > 0))
  );
  CREATE INDEX email_connections_owner_status_idx
    ON email_connections (owner_id, status, updated_at DESC, id);

  -- Each confirmed read-only folder gets an immutable grant_revision; removing
  -- and re-adding the same folder creates a fresh grant so prior delegations
  -- and drafts cannot silently revive.
  CREATE TABLE email_connection_folders (
    owner_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    connection_id uuid NOT NULL,
    folder_name text NOT NULL CHECK (char_length(folder_name) BETWEEN 1 AND 255),
    display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 255),
    grant_revision uuid NOT NULL DEFAULT gen_random_uuid(),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    revoked_at timestamptz,
    PRIMARY KEY (owner_id, id),
    UNIQUE (id),
    FOREIGN KEY (owner_id, connection_id) REFERENCES email_connections (owner_id, id) ON DELETE CASCADE,
    CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
  );
  CREATE UNIQUE INDEX email_connection_folders_active_uidx
    ON email_connection_folders (owner_id, connection_id, folder_name)
    WHERE status = 'active';
  CREATE INDEX email_connection_folders_conn_idx
    ON email_connection_folders (owner_id, connection_id, status, folder_name);

  INSERT INTO schema_migrations (version) VALUES ('0070');
END;
$migration$;
COMMIT;
