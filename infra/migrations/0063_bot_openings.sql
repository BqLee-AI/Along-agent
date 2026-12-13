BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0063') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0062') THEN
    RAISE EXCEPTION '0062 must be applied before 0063';
  END IF;

  -- The unmodified prompt-safe part of an opening stays in content. Only the
  -- owner-facing message projection can read the complete, delivered wording.
  ALTER TABLE messages ADD COLUMN opening_display_content text
    CONSTRAINT assistant_opening_display_only CHECK (
      opening_display_content IS NULL OR (role = 'assistant' AND source_run_id IS NULL)
    );

  CREATE TABLE bot_openings (
    bot_id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    conversation_id uuid NOT NULL UNIQUE,
    creation_key uuid,
    creation_hash bytea,
    claim_id uuid,
    available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    message_id uuid UNIQUE REFERENCES messages(id) ON DELETE RESTRICT,
    memory_status text CHECK (memory_status IN ('available', 'partial')),
    memory_refs jsonb CHECK (jsonb_typeof(memory_refs) = 'array'),
    FOREIGN KEY (owner_id, bot_id) REFERENCES personal_bots(owner_id, id) ON DELETE RESTRICT,
    FOREIGN KEY (conversation_id, owner_id) REFERENCES conversations(id, owner_id) ON DELETE RESTRICT,
    UNIQUE (owner_id, creation_key),
    CHECK ((creation_key IS NULL) = (creation_hash IS NULL)),
    CHECK ((message_id IS NULL) = (memory_status IS NULL)),
    CHECK ((message_id IS NULL) = (memory_refs IS NULL)),
    CHECK (message_id IS NULL OR claim_id IS NULL)
  );
  CREATE INDEX bot_openings_pending_idx ON bot_openings(available_at, conversation_id)
    WHERE message_id IS NULL;

  INSERT INTO schema_migrations (version) VALUES ('0063');
END;
$migration$;
COMMIT;
