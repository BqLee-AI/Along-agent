-- Independent write authorizations for SMTP email sending and Feishu calendar/document writes.
-- Intentionally decoupled from email_connections read grants (no ON DELETE CASCADE) and
-- completely isolated from office_learning_grants / office_learning_roots.
BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0093') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0092') THEN
    RAISE EXCEPTION '0092 must be applied before 0093';
  END IF;

  -- Independent revocable SMTP write grant bound to an email_connections row (same owner).
  -- RESTRICT/NO ACTION prevents silent cascade deletion of write authorization history.
  CREATE TABLE email_write_grants (
    owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    connection_id uuid NOT NULL,
    purpose text NOT NULL DEFAULT 'email_send' CHECK (purpose = 'email_send'),
    sender_address text NOT NULL CHECK (char_length(sender_address) BETWEEN 3 AND 320),
    smtp_host text NOT NULL CHECK (char_length(smtp_host) BETWEEN 1 AND 255),
    smtp_port integer NOT NULL CHECK (smtp_port BETWEEN 1 AND 65535),
    tls_mode text NOT NULL CHECK (tls_mode IN ('smtps', 'starttls')),
    credential_ciphertext text,
    status text NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'revoked')),
    revision uuid NOT NULL DEFAULT gen_random_uuid(),
    write_grant_revision uuid NOT NULL DEFAULT gen_random_uuid(),
    last_verified_at timestamptz,
    last_error_code text CHECK (
      last_error_code IS NULL OR last_error_code IN (
        'authentication', 'timeout', 'tls', 'connection', 'blocked_address', 'protocol'
      )
    ),
    revoked_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (owner_id, connection_id, purpose),
    FOREIGN KEY (owner_id, connection_id) REFERENCES email_connections(owner_id, id),
    CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
    CHECK ((status = 'connected') = (credential_ciphertext IS NOT NULL AND octet_length(credential_ciphertext) > 0)),
    CHECK (status = 'connected' OR credential_ciphertext IS NULL)
  );
  CREATE INDEX email_write_grants_owner_status_idx
    ON email_write_grants (owner_id, status, updated_at DESC, connection_id);

  -- Completely isolated Feishu write grants: never added to office_learning_grants,
  -- never linked to office_learning_roots, never read by readConnectedOfficePurposes.
  CREATE TABLE office_write_grants (
    owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    purpose text NOT NULL CHECK (purpose IN ('calendar_write', 'document_write')),
    connection_id uuid NOT NULL DEFAULT gen_random_uuid(),
    grant_revision uuid NOT NULL DEFAULT gen_random_uuid(),
    authorization_revision uuid,
    authorization_app_id text,
    app_id text,
    open_id text,
    display_name text,
    scopes text[] NOT NULL DEFAULT '{}',
    access_ciphertext text,
    refresh_ciphertext text,
    access_expires_at timestamptz,
    refresh_expires_at timestamptz,
    status text NOT NULL DEFAULT 'disconnected' CHECK (
      status IN ('disconnected', 'connected', 'reconnect', 'permission_denied')
    ),
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (owner_id, purpose),
    UNIQUE (owner_id, connection_id),
    CHECK (
      status <> 'connected' OR (
        app_id IS NOT NULL AND open_id IS NOT NULL
        AND access_ciphertext IS NOT NULL AND refresh_ciphertext IS NOT NULL
        AND access_expires_at IS NOT NULL AND refresh_expires_at IS NOT NULL
      )
    ),
    CHECK (status = 'connected' OR (access_ciphertext IS NULL AND refresh_ciphertext IS NULL))
  );

  -- Dedicated PKCE and device-authorization handshake tables for write purposes.
  CREATE TABLE office_write_oauth (
    owner_id uuid NOT NULL,
    purpose text NOT NULL CHECK (purpose IN ('calendar_write', 'document_write')),
    session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    grant_revision uuid NOT NULL,
    state_hash text NOT NULL UNIQUE,
    verifier text NOT NULL,
    consumed boolean NOT NULL DEFAULT false,
    expires_at timestamptz NOT NULL,
    PRIMARY KEY (owner_id, purpose),
    FOREIGN KEY (owner_id, purpose) REFERENCES office_write_grants(owner_id, purpose) ON DELETE CASCADE
  );

  CREATE TABLE office_write_device_attempts (
    owner_id uuid NOT NULL,
    purpose text NOT NULL CHECK (purpose IN ('calendar_write', 'document_write')),
    attempt_id uuid NOT NULL UNIQUE,
    session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    grant_revision uuid NOT NULL,
    device_ciphertext text NOT NULL,
    expires_at timestamptz NOT NULL,
    next_poll_at timestamptz NOT NULL,
    interval_seconds integer NOT NULL CHECK (interval_seconds > 0),
    PRIMARY KEY (owner_id, purpose),
    FOREIGN KEY (owner_id, purpose) REFERENCES office_write_grants(owner_id, purpose) ON DELETE CASCADE
  );

  -- Enforce unidirectional state transitions for office_write_grants at DB level so neither
  -- a delayed refresh nor a compromised worker can resurrect a revoked/invalidated grant.
  CREATE FUNCTION office_write_grant_guard() RETURNS trigger LANGUAGE plpgsql AS $function$
  DECLARE
    is_super boolean := false;
    is_worker_only boolean := false;
  BEGIN
    IF NEW.owner_id IS DISTINCT FROM OLD.owner_id
       OR NEW.purpose IS DISTINCT FROM OLD.purpose
       OR NEW.connection_id IS DISTINCT FROM OLD.connection_id THEN
      RAISE EXCEPTION 'office write grant identity cannot change' USING ERRCODE = '23514';
    END IF;
    IF NEW.status <> 'connected'
       AND (NEW.access_ciphertext IS NOT NULL OR NEW.refresh_ciphertext IS NOT NULL) THEN
      RAISE EXCEPTION 'non-connected office write grant must clear credentials' USING ERRCODE = '23514';
    END IF;
    SELECT COALESCE(rolsuper, false) INTO is_super FROM pg_roles WHERE rolname = current_user;
    IF NOT is_super AND EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
      IF pg_has_role(current_user, 'along_worker', 'MEMBER') THEN
        IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app')
           OR NOT pg_has_role(current_user, 'along_app', 'MEMBER') THEN
          is_worker_only := true;
        END IF;
      END IF;
    END IF;
    IF is_worker_only THEN
      IF (NEW.grant_revision, NEW.authorization_revision, NEW.authorization_app_id,
          NEW.app_id, NEW.open_id, NEW.display_name, NEW.scopes)
         IS DISTINCT FROM
         (OLD.grant_revision, OLD.authorization_revision, OLD.authorization_app_id,
          OLD.app_id, OLD.open_id, OLD.display_name, OLD.scopes) THEN
        RAISE EXCEPTION 'worker cannot mutate office write grant authority' USING ERRCODE = '23514';
      END IF;
      IF OLD.status <> 'connected' AND NEW.status <> OLD.status THEN
        RAISE EXCEPTION 'worker cannot change non-connected office write grant status' USING ERRCODE = '23514';
      END IF;
      IF OLD.status = 'connected' AND NEW.status NOT IN ('connected', 'reconnect', 'permission_denied') THEN
        RAISE EXCEPTION 'worker cannot perform this office write grant status transition' USING ERRCODE = '23514';
      END IF;
    END IF;
    -- Even non-worker callers (app re-auth / disconnect) must rotate grant_revision when
    -- moving into/out of connected or altering bound identity or scopes.
    IF OLD.status <> 'connected' AND NEW.status = 'connected'
       AND NEW.grant_revision = OLD.grant_revision THEN
      RAISE EXCEPTION 'reconnecting office write grant requires a new grant_revision' USING ERRCODE = '23514';
    END IF;
    IF OLD.status = 'connected' AND NEW.status = 'connected'
       AND (NEW.app_id, NEW.open_id, NEW.scopes) IS DISTINCT FROM (OLD.app_id, OLD.open_id, OLD.scopes)
       AND NEW.grant_revision = OLD.grant_revision THEN
      RAISE EXCEPTION 'changing office write grant identity or scopes requires a new grant_revision' USING ERRCODE = '23514';
    END IF;
    IF OLD.status = 'connected' AND NEW.status = 'disconnected'
       AND NEW.grant_revision = OLD.grant_revision THEN
      RAISE EXCEPTION 'disconnecting office write grant requires a new grant_revision' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END;
  $function$;
  CREATE TRIGGER office_write_grant_state_guard
    BEFORE UPDATE ON office_write_grants
    FOR EACH ROW EXECUTE FUNCTION office_write_grant_guard();

  ALTER TABLE email_write_grants ENABLE ROW LEVEL SECURITY;
  ALTER TABLE email_write_grants FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON email_write_grants
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  ALTER TABLE office_write_grants ENABLE ROW LEVEL SECURITY;
  ALTER TABLE office_write_grants FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON office_write_grants
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  ALTER TABLE office_write_oauth ENABLE ROW LEVEL SECURITY;
  ALTER TABLE office_write_oauth FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON office_write_oauth
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  ALTER TABLE office_write_device_attempts ENABLE ROW LEVEL SECURITY;
  ALTER TABLE office_write_device_attempts FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON office_write_device_attempts
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON email_write_grants, office_write_grants, office_write_oauth, office_write_device_attempts FROM along_app;
    GRANT SELECT, INSERT, UPDATE ON email_write_grants, office_write_grants TO along_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON office_write_oauth, office_write_device_attempts TO along_app;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON email_write_grants, office_write_grants, office_write_oauth, office_write_device_attempts FROM along_worker;
    GRANT SELECT ON email_write_grants, office_write_grants, office_write_oauth, office_write_device_attempts TO along_worker;
    GRANT UPDATE (credential_ciphertext, last_verified_at, last_error_code, updated_at) ON email_write_grants TO along_worker;
    GRANT UPDATE (access_ciphertext, refresh_ciphertext, access_expires_at, refresh_expires_at, status, updated_at) ON office_write_grants TO along_worker;
    GRANT UPDATE (verifier) ON office_write_oauth TO along_worker;
    GRANT UPDATE (device_ciphertext) ON office_write_device_attempts TO along_worker;
  END IF;

  INSERT INTO schema_migrations (version) VALUES ('0093');
END;
$migration$;
COMMIT;
