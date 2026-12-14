BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0071') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0070') THEN
    RAISE EXCEPTION '0070 must be applied before 0071';
  END IF;

  -- Named scoped pairing tokens for Chrome / Edge Side Panel extension.
  -- Plaintext tokens are returned once at issuance and never stored; only SHA-256 hash and non-secret metadata persist.
  CREATE TABLE browser_extension_tokens (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
    token_hash text NOT NULL UNIQUE CHECK (char_length(token_hash) = 64),
    token_prefix text NOT NULL CHECK (char_length(token_prefix) BETWEEN 4 AND 24),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    last_used_at timestamptz,
    revoked_at timestamptz
  );
  CREATE INDEX browser_extension_tokens_owner_created_idx
    ON browser_extension_tokens (owner_id, created_at DESC, id DESC);

  -- Optional explicitly attached webpage or selection context bound to a single user message.
  -- Stored separately from messages.content so user instructions stay unpolluted and webpage text stays isolated as untrusted data.
  CREATE TABLE message_page_contexts (
    message_id uuid PRIMARY KEY REFERENCES messages (id) ON DELETE CASCADE,
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    conversation_id uuid NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    mode text NOT NULL CHECK (mode IN ('page', 'selection')),
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 300),
    url text NOT NULL CHECK (char_length(btrim(url)) BETWEEN 1 AND 2048),
    content text NOT NULL CHECK (char_length(content) BETWEEN 1 AND 16000),
    truncated boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX message_page_contexts_owner_conversation_idx
    ON message_page_contexts (owner_id, conversation_id, created_at DESC);

  -- Short-lived, single-owner opaque prefill references created from the browser extension
  -- so private webpage titles, URLs, and draft goals never appear in browser address bars.
  CREATE TABLE extension_standing_prefills (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    bot_id uuid NOT NULL REFERENCES personal_bots (id) ON DELETE CASCADE,
    token_hash text NOT NULL UNIQUE CHECK (char_length(token_hash) = 64),
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 300),
    url text NOT NULL CHECK (char_length(btrim(url)) BETWEEN 1 AND 2048),
    output text NOT NULL CHECK (char_length(output) <= 2000),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    expires_at timestamptz NOT NULL CHECK (expires_at > created_at)
  );
  CREATE INDEX extension_standing_prefills_owner_expires_idx
    ON extension_standing_prefills (owner_id, expires_at DESC);

  INSERT INTO schema_migrations (version) VALUES ('0071');
END;
$migration$;
COMMIT;
