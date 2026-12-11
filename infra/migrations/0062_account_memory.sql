BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0062') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0061') THEN
    RAISE EXCEPTION '0061 must be applied before 0062';
  END IF;

  CREATE TABLE account_memory_settings (
    owner_id uuid PRIMARY KEY,
    revision integer NOT NULL DEFAULT 1,
    chat_epoch uuid,
    office_epoch uuid,
    binding jsonb,
    binding_epoch uuid,
    office_stamp text,
    office_due_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((chat_epoch IS NULL AND office_epoch IS NULL) OR binding IS NOT NULL),
    CHECK ((binding IS NULL) = (binding_epoch IS NULL))
  );
  CREATE INDEX account_memory_office_due ON account_memory_settings (office_due_at, owner_id)
    WHERE office_epoch IS NOT NULL;

  CREATE TABLE account_memory_items (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL,
    topic_key text NOT NULL,
    current_revision integer NOT NULL DEFAULT 1,
    forgotten boolean NOT NULL DEFAULT false,
    UNIQUE (owner_id, topic_key),
    UNIQUE (owner_id, id)
  );
  CREATE TABLE account_memory_revisions (
    owner_id uuid NOT NULL,
    item_id uuid NOT NULL,
    revision integer NOT NULL,
    category text NOT NULL CHECK (category IN ('project','person','goal','preference','responsibility')),
    title text NOT NULL,
    summary text NOT NULL,
    scope text NOT NULL,
    evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'array'),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, item_id, revision),
    FOREIGN KEY (owner_id, item_id) REFERENCES account_memory_items(owner_id, id)
  );

  -- The durable job stores original source pointers only. Terminal rows are the replay ledger.
  CREATE TABLE account_memory_learning_jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_id uuid NOT NULL,
    epoch uuid NOT NULL,
    source_key text NOT NULL,
    source jsonb NOT NULL,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','done')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    paragraph_offset integer NOT NULL DEFAULT 0 CHECK (paragraph_offset >= 0),
    text_offset integer NOT NULL DEFAULT 0 CHECK (text_offset >= 0),
    available_at timestamptz NOT NULL DEFAULT now(),
    lease uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (owner_id, source_key)
  );

  CREATE INDEX account_memory_learning_due ON account_memory_learning_jobs(available_at, id)
    WHERE state='pending';

  -- Forgetting removes text but leaves identity and source fingerprints, even across a new consent epoch.
  CREATE TABLE account_memory_suppressed_sources (
    owner_id uuid NOT NULL,
    source_key text NOT NULL,
    PRIMARY KEY (owner_id, source_key)
  );
  CREATE TABLE account_memory_manual_requests (
    owner_id uuid NOT NULL,
    request_id uuid NOT NULL,
    item_id uuid NOT NULL,
    payload_hash text NOT NULL,
    PRIMARY KEY (owner_id, request_id),
    FOREIGN KEY (owner_id, item_id) REFERENCES account_memory_items(owner_id, id)
  );
  CREATE TABLE account_memory_run_context (
    run_id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    refs jsonb NOT NULL
  );
  CREATE TABLE account_inference_calls (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    provider_version_id uuid NOT NULL,
    purpose text NOT NULL CHECK (purpose IN ('opening','memory','service')),
    started_at timestamptz NOT NULL DEFAULT now(),
    charged_tokens integer NOT NULL CHECK (charged_tokens >= 0),
    actual_tokens integer CHECK (actual_tokens >= 0)
  );
  CREATE INDEX account_inference_calls_owner_time ON account_inference_calls (owner_id, started_at);

  INSERT INTO schema_migrations (version) VALUES ('0062');
END;
$migration$;
COMMIT;
