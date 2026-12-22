-- Unified external channel bindings, preferences, outbound deliveries, explicit
-- inbound authorizations, cursors and recoverable inbound messages (#401 Inc-1).
-- Preserves legacy news_wechat_bindings/news_wechat_pairings in place for the
-- four un-cutover WeChat senders; backfills bindings without enabling inbound.

BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0088') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0087') THEN
    RAISE EXCEPTION '0087 must be applied before 0088';
  END IF;

  CREATE TABLE channel_bindings (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users(id),
    channel_kind text NOT NULL CHECK (channel_kind IN ('wechat_ilink', 'feishu_bot')),
    platform_user_id text NOT NULL,
    credential_ciphertext text NOT NULL,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'needs_rebind', 'revoked')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    UNIQUE (owner_id, id),
    UNIQUE (owner_id, channel_kind, id),
    CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
  );
  -- Enforce at most one active binding per (owner, channel) and per external identity.
  CREATE UNIQUE INDEX channel_bindings_active_owner_kind_idx
    ON channel_bindings (owner_id, channel_kind)
    WHERE revoked_at IS NULL;
  CREATE UNIQUE INDEX channel_bindings_active_platform_user_idx
    ON channel_bindings (channel_kind, platform_user_id)
    WHERE revoked_at IS NULL;

  CREATE TABLE channel_pairings (
    owner_id uuid NOT NULL REFERENCES users(id),
    channel_kind text NOT NULL CHECK (channel_kind IN ('wechat_ilink', 'feishu_bot')),
    id uuid NOT NULL UNIQUE,
    secret_ciphertext text NOT NULL,
    expires_at timestamptz NOT NULL,
    poll_lease_id uuid,
    poll_lease_expires_at timestamptz,
    PRIMARY KEY (owner_id, channel_kind)
  );

  CREATE TABLE channel_notification_preferences (
    owner_id uuid NOT NULL REFERENCES users(id),
    source_kind text NOT NULL CHECK (
      source_kind IN ('reminder', 'news', 'standing', 'proactive', 'approval_notice')
    ),
    channel_kind text NOT NULL CHECK (channel_kind IN ('wechat_ilink', 'feishu_bot')),
    enabled boolean NOT NULL DEFAULT false,
    binding_id uuid,
    revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, source_kind, channel_kind),
    FOREIGN KEY (owner_id, channel_kind, binding_id)
      REFERENCES channel_bindings (owner_id, channel_kind, id),
    CHECK (NOT enabled OR binding_id IS NOT NULL)
  );

  CREATE TABLE channel_deliveries (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users(id),
    channel_kind text NOT NULL CHECK (channel_kind IN ('wechat_ilink', 'feishu_bot')),
    binding_id uuid NOT NULL,
    source_kind text NOT NULL CHECK (
      source_kind IN (
        'reminder',
        'news',
        'bot_run',
        'standing',
        'proactive',
        'approval_notice',
        'im_run_reply',
        'im_cmd_reply'
      )
    ),
    source_id text NOT NULL,
    idempotency_key text NOT NULL UNIQUE,
    client_id text NOT NULL UNIQUE,
    status text NOT NULL CHECK (
      status IN ('pending', 'sending', 'accepted', 'failed', 'unknown', 'skipped')
    ),
    payload_text text NOT NULL,
    metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata_json) = 'object'),
    provider_receipt_id text,
    failure_code text,
    attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    eligible_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz,
    permitted_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (owner_id, channel_kind, id),
    FOREIGN KEY (owner_id, channel_kind, binding_id)
      REFERENCES channel_bindings (owner_id, channel_kind, id),
    CHECK (client_id = 'along-dlv-' || id::text)
  );
  CREATE INDEX channel_deliveries_pending_idx
    ON channel_deliveries (status, eligible_at)
    WHERE status = 'pending';
  CREATE INDEX channel_deliveries_sending_idx
    ON channel_deliveries (status, permitted_at)
    WHERE status = 'sending';
  CREATE INDEX channel_deliveries_source_idx
    ON channel_deliveries (owner_id, source_kind, source_id);

  -- Explicit bidirectional inbound authorization is separated from channel_bindings
  -- so legacy one-way bindings and rebinds never silently inherit inbound execution.
  CREATE TABLE channel_inbound_authorizations (
    owner_id uuid NOT NULL REFERENCES users(id),
    channel_kind text NOT NULL CHECK (channel_kind IN ('wechat_ilink', 'feishu_bot')),
    binding_id uuid NOT NULL,
    enabled boolean NOT NULL DEFAULT false,
    default_bot_id uuid,
    active_conversation_id uuid,
    enabled_at timestamptz,
    revoked_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, channel_kind, binding_id),
    FOREIGN KEY (owner_id, channel_kind, binding_id)
      REFERENCES channel_bindings (owner_id, channel_kind, id),
    FOREIGN KEY (owner_id, default_bot_id)
      REFERENCES personal_bots (owner_id, id),
    FOREIGN KEY (active_conversation_id, owner_id)
      REFERENCES conversations (id, owner_id),
    CHECK (
      NOT enabled OR (default_bot_id IS NOT NULL AND enabled_at IS NOT NULL AND revoked_at IS NULL)
    )
  );

  CREATE TABLE channel_inbound_cursors (
    binding_id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users(id),
    channel_kind text NOT NULL CHECK (channel_kind IN ('wechat_ilink', 'feishu_bot')),
    cursor_token text NOT NULL DEFAULT '',
    lease_owner text,
    lease_expires_at timestamptz,
    backoff_until timestamptz,
    last_error_code text,
    updated_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (owner_id, channel_kind, binding_id)
      REFERENCES channel_bindings (owner_id, channel_kind, id)
  );

  CREATE TABLE channel_inbound_messages (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users(id),
    channel_kind text NOT NULL CHECK (channel_kind IN ('wechat_ilink', 'feishu_bot')),
    binding_id uuid NOT NULL,
    external_message_id text NOT NULL,
    idempotency_key text NOT NULL UNIQUE,
    message_kind text NOT NULL CHECK (message_kind IN ('text', 'command', 'unsupported')),
    payload_ciphertext text,
    status text NOT NULL CHECK (
      status IN (
        'received',
        'processing',
        'admitted',
        'handled',
        'replied',
        'rejected',
        'ignored',
        'expired'
      )
    ),
    failure_reason text,
    rate_limit_charged_at timestamptz,
    processing_lease_owner text,
    processing_lease_expires_at timestamptz,
    admit_deadline_at timestamptz NOT NULL,
    route_conversation_id uuid,
    admitted_run_id uuid,
    reply_delivery_id uuid,
    received_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (channel_kind, binding_id, external_message_id),
    FOREIGN KEY (owner_id, channel_kind, binding_id)
      REFERENCES channel_bindings (owner_id, channel_kind, id),
    FOREIGN KEY (route_conversation_id, owner_id)
      REFERENCES conversations (id, owner_id),
    FOREIGN KEY (admitted_run_id, owner_id)
      REFERENCES agent_runs (id, owner_id),
    FOREIGN KEY (owner_id, channel_kind, reply_delivery_id)
      REFERENCES channel_deliveries (owner_id, channel_kind, id)
  );
  CREATE INDEX channel_inbound_messages_pending_idx
    ON channel_inbound_messages (status, admit_deadline_at)
    WHERE status IN ('received', 'processing');

  -- Temporarily lift FORCE RLS inside this atomic migration transaction so a plain
  -- non-BYPASSRLS table owner can backfill cross-owner historical rows without setting
  -- app.current_owner_id, then restore FORCE RLS immediately afterward.
  ALTER TABLE news_wechat_bindings NO FORCE ROW LEVEL SECURITY;
  ALTER TABLE news_wechat_pairings NO FORCE ROW LEVEL SECURITY;

  INSERT INTO channel_bindings (
    id, owner_id, channel_kind, platform_user_id, credential_ciphertext, status, revoked_at
  )
  SELECT
    id,
    owner_id,
    'wechat_ilink',
    platform_user_id,
    credential_ciphertext,
    CASE WHEN revoked_at IS NULL THEN 'active' ELSE 'revoked' END,
    revoked_at
  FROM news_wechat_bindings
  ON CONFLICT (id) DO NOTHING;

  -- One-shot backfill of unexpired pairing sessions only; expired rows stay behind.
  INSERT INTO channel_pairings (
    owner_id, channel_kind, id, secret_ciphertext, expires_at, poll_lease_id, poll_lease_expires_at
  )
  SELECT
    owner_id,
    'wechat_ilink',
    id,
    secret_ciphertext,
    expires_at,
    poll_lease_id,
    poll_lease_expires_at
  FROM news_wechat_pairings
  WHERE expires_at > clock_timestamp()
  ON CONFLICT (owner_id, channel_kind) DO NOTHING;

  ALTER TABLE news_wechat_bindings FORCE ROW LEVEL SECURITY;
  ALTER TABLE news_wechat_pairings FORCE ROW LEVEL SECURITY;

  ALTER TABLE channel_bindings ENABLE ROW LEVEL SECURITY;
  ALTER TABLE channel_bindings FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON channel_bindings
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  ALTER TABLE channel_pairings ENABLE ROW LEVEL SECURITY;
  ALTER TABLE channel_pairings FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON channel_pairings
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  ALTER TABLE channel_notification_preferences ENABLE ROW LEVEL SECURITY;
  ALTER TABLE channel_notification_preferences FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON channel_notification_preferences
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  ALTER TABLE channel_deliveries ENABLE ROW LEVEL SECURITY;
  ALTER TABLE channel_deliveries FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON channel_deliveries
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  ALTER TABLE channel_inbound_authorizations ENABLE ROW LEVEL SECURITY;
  ALTER TABLE channel_inbound_authorizations FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON channel_inbound_authorizations
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  ALTER TABLE channel_inbound_cursors ENABLE ROW LEVEL SECURITY;
  ALTER TABLE channel_inbound_cursors FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON channel_inbound_cursors
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  ALTER TABLE channel_inbound_messages ENABLE ROW LEVEL SECURITY;
  ALTER TABLE channel_inbound_messages FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON channel_inbound_messages
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  -- Revoke broad init-roles default privileges first so runtime roles only hold
  -- exact minimal privileges (along_app cannot mutate or delete channel_deliveries;
  -- along_worker cannot insert/delete/revoke channel_bindings).
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON TABLE
      channel_bindings,
      channel_pairings,
      channel_notification_preferences,
      channel_deliveries,
      channel_inbound_authorizations,
      channel_inbound_cursors,
      channel_inbound_messages
    FROM along_app;
    GRANT SELECT, INSERT, UPDATE ON TABLE
      channel_bindings,
      channel_notification_preferences,
      channel_inbound_authorizations
    TO along_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE channel_pairings TO along_app;
    GRANT SELECT, INSERT ON TABLE channel_deliveries TO along_app;
    GRANT SELECT ON TABLE channel_inbound_cursors, channel_inbound_messages TO along_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON TABLE
      channel_bindings,
      channel_pairings,
      channel_notification_preferences,
      channel_deliveries,
      channel_inbound_authorizations,
      channel_inbound_cursors,
      channel_inbound_messages
    FROM along_worker;
    GRANT SELECT ON TABLE
      channel_bindings,
      channel_pairings,
      channel_notification_preferences,
      channel_inbound_authorizations
    TO along_worker;
    GRANT UPDATE (credential_ciphertext, status, updated_at) ON TABLE channel_bindings TO along_worker;
    GRANT UPDATE (secret_ciphertext) ON TABLE channel_pairings TO along_worker;
    GRANT UPDATE (active_conversation_id, default_bot_id, updated_at)
      ON TABLE channel_inbound_authorizations TO along_worker;
    GRANT SELECT, INSERT, UPDATE ON TABLE
      channel_deliveries,
      channel_inbound_cursors,
      channel_inbound_messages
    TO along_worker;
  END IF;

  INSERT INTO schema_migrations (version) VALUES ('0088');
END;
$migration$;
COMMIT;
