-- Message binary attachment metadata bound to stored_objects (#399 Phase 1).
-- Adds composite uniqueness on messages (owner_id, conversation_id, id) first,
-- then creates message_attachments with composite tenant-bound foreign keys,
-- forced per-owner RLS, and minimal runtime role privileges.

BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0086') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0085') THEN
    RAISE EXCEPTION '0085 must be applied before 0086';
  END IF;

  -- messages (0002) has only single-column PRIMARY KEY (id); add composite uniqueness
  -- so message_attachments can enforce tenant + conversation scoped FK without cross-tenant drift.
  ALTER TABLE messages
    ADD CONSTRAINT messages_owner_conversation_id_uniq UNIQUE (owner_id, conversation_id, id);

  CREATE TABLE message_attachments (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    conversation_id uuid NOT NULL,
    message_id uuid NOT NULL,
    object_id uuid NOT NULL,
    position smallint NOT NULL CHECK (position >= 0 AND position < 5),
    filename text NOT NULL CHECK (char_length(filename) BETWEEN 1 AND 255),
    content_type text NOT NULL CHECK (char_length(content_type) BETWEEN 1 AND 200),
    byte_size bigint NOT NULL CHECK (byte_size >= 0),
    sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
    kind text NOT NULL CHECK (kind IN ('image', 'pdf', 'xlsx', 'docx', 'csv')),
    parse_status text NOT NULL CHECK (
      parse_status IN ('ready', 'no_extractable_text', 'failed', 'not_applicable')
    ),
    extracted_meta jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(extracted_meta) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (message_id, position),
    UNIQUE (owner_id, object_id),
    FOREIGN KEY (owner_id, conversation_id, message_id)
      REFERENCES messages (owner_id, conversation_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (owner_id, object_id)
      REFERENCES stored_objects (owner_id, id) ON DELETE RESTRICT
  );
  CREATE INDEX message_attachments_owner_conv_msg_idx
    ON message_attachments (owner_id, conversation_id, message_id, position);

  ALTER TABLE message_attachments ENABLE ROW LEVEL SECURITY;
  ALTER TABLE message_attachments FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON message_attachments
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  -- Default privileges from init-roles.sql may grant broad CRUD on new tables.
  -- Explicitly revoke first so immutable message_attachments keeps minimal privileges.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON TABLE message_attachments FROM along_app;
    GRANT SELECT, INSERT ON TABLE message_attachments TO along_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON TABLE message_attachments FROM along_worker;
    GRANT SELECT ON TABLE message_attachments TO along_worker;
  END IF;

  INSERT INTO schema_migrations (version) VALUES ('0086');
END;
$migration$;
COMMIT;
