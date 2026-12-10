BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0064') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0063') THEN
    RAISE EXCEPTION '0063 must be applied before 0064';
  END IF;

  CREATE TABLE proactive_service_settings (
    owner_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    consent_id uuid NOT NULL DEFAULT gen_random_uuid(),
    binding jsonb,
    policy jsonb NOT NULL,
    enabled boolean NOT NULL,
    wechat_binding_id uuid,
    source_stamp text,
    scan_stamp text,
    scan_offset integer NOT NULL DEFAULT 0 CHECK (scan_offset >= 0),
    calendar_at timestamptz,
    last_failure_at timestamptz,
    probe_at timestamptz NOT NULL DEFAULT now(),
    lease_token uuid,
    lease_until timestamptz,
    changed_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((lease_token IS NULL) = (lease_until IS NULL)),
    CHECK (NOT enabled OR binding IS NOT NULL)
  );
  CREATE INDEX proactive_service_due_idx ON proactive_service_settings (probe_at, owner_id) WHERE enabled;

  CREATE TABLE proactive_matters (
    owner_id uuid NOT NULL REFERENCES proactive_service_settings (owner_id) ON DELETE CASCADE,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    anchor_source_id text NOT NULL,
    matter_key text NOT NULL,
    bot_id uuid NOT NULL,
    conversation_id uuid,
    status text NOT NULL CHECK (status IN ('watching','open','waiting','todo','resolved','stopped')),
    consent_id uuid NOT NULL,
    visibility text NOT NULL CHECK (visibility IN ('silent','brief','timely')),
    brief_at timestamptz,
    snooze_until timestamptz,
    review_at timestamptz,
    deadline_at timestamptz,
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    draft_revision integer CHECK (draft_revision > 0),
    result jsonb NOT NULL,
    changed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id,id),
    UNIQUE (owner_id,anchor_source_id,matter_key),
    UNIQUE (owner_id,conversation_id),
    FOREIGN KEY (owner_id,bot_id) REFERENCES personal_bots (owner_id,id) ON DELETE RESTRICT,
    FOREIGN KEY (conversation_id,owner_id) REFERENCES conversations (id,owner_id) ON DELETE RESTRICT
  );
  CREATE INDEX proactive_matters_review_idx ON proactive_matters (owner_id,review_at) WHERE review_at IS NOT NULL;

  -- Draft bytes are distinct from notification text. Each verified content version is
  -- retained separately so a download never substitutes content from another revision.
  CREATE TABLE proactive_drafts (
    owner_id uuid NOT NULL,
    matter_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 65536),
    digest bytea NOT NULL CHECK (octet_length(digest)=32),
    PRIMARY KEY (owner_id,matter_id,revision),
    FOREIGN KEY (owner_id,matter_id) REFERENCES proactive_matters (owner_id,id) ON DELETE CASCADE
  );

  CREATE TABLE proactive_feedback (
    owner_id uuid NOT NULL,
    matter_id uuid NOT NULL,
    id uuid NOT NULL,
    command text NOT NULL CHECK (command IN ('reply','stop','brief','later','todo','continue')),
    text text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    consent_id uuid NOT NULL,
    processed_at timestamptz,
    cancelled_at timestamptz,
    PRIMARY KEY (owner_id,matter_id,id),
    FOREIGN KEY (owner_id,matter_id) REFERENCES proactive_matters (owner_id,id) ON DELETE CASCADE,
    CHECK ((command='reply')=(text IS NOT NULL)),
    CHECK (processed_at IS NULL OR cancelled_at IS NULL)
  );
  CREATE INDEX proactive_feedback_pending_idx ON proactive_feedback (owner_id,created_at) WHERE processed_at IS NULL AND cancelled_at IS NULL;

  CREATE TABLE proactive_deliveries (
    owner_id uuid NOT NULL,
    matter_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    binding_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','accepted','failed','unknown','skipped')),
    settings_revision integer NOT NULL CHECK (settings_revision > 0),
    retry_at timestamptz NOT NULL DEFAULT now(),
    permitted_at timestamptz,
    PRIMARY KEY (owner_id,matter_id,revision),
    FOREIGN KEY (owner_id,matter_id) REFERENCES proactive_matters (owner_id,id) ON DELETE CASCADE
  );
  CREATE INDEX proactive_deliveries_due_idx ON proactive_deliveries (retry_at,owner_id,matter_id,revision) WHERE status='pending';

  INSERT INTO schema_migrations (version) VALUES ('0064');
END;
$migration$;
COMMIT;
