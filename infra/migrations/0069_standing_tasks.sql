BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0069') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0068') THEN
    RAISE EXCEPTION '0068 must be applied before 0069';
  END IF;

  -- Removing and re-adding the same model ID must not revive a prior delegation.
  ALTER TABLE model_provider_models ADD COLUMN grant_revision uuid NOT NULL DEFAULT gen_random_uuid();

  -- Keep reply provenance independent of source_run_id, which excludes private output from model history.
  ALTER TABLE messages
    ADD COLUMN reply_run_id uuid,
    ADD CONSTRAINT messages_reply_run_fkey FOREIGN KEY (reply_run_id,owner_id,conversation_id)
      REFERENCES agent_runs (id,owner_id,conversation_id) ON DELETE SET NULL (reply_run_id),
    ADD CONSTRAINT messages_reply_run_assistant CHECK (reply_run_id IS NULL OR role='assistant');

  CREATE TABLE standing_tasks (
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
    generation integer NOT NULL DEFAULT 1 CHECK (generation >= revision),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','stopped')),
    definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
    authority jsonb NOT NULL CHECK (jsonb_typeof(authority) = 'object'),
    deliver_only_on_change boolean NOT NULL DEFAULT true,
    next_fire_at timestamptz,
    next_slot jsonb,
    schedule_error jsonb,
    conversation_id uuid,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (owner_id,id),
    UNIQUE (id),
    CHECK ((next_fire_at IS NULL) = (next_slot IS NULL)),
    CHECK (num_nonnulls(next_fire_at,schedule_error) = CASE WHEN status = 'active' THEN 1 ELSE 0 END)
  );
  CREATE INDEX standing_tasks_due_idx ON standing_tasks (next_fire_at,id) WHERE next_fire_at IS NOT NULL;

  -- The receipt is atomic with the user's requested effect, including blocked trials.
  CREATE TABLE standing_task_receipts (
    owner_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    request_id uuid NOT NULL,
    request_hash bytea NOT NULL CHECK (octet_length(request_hash) = 32),
    response jsonb NOT NULL CHECK (jsonb_typeof(response) = 'object'),
    PRIMARY KEY (owner_id,request_id)
  );

  CREATE TABLE standing_task_runs (
    owner_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    standing_task_id uuid NOT NULL,
    revision integer NOT NULL CHECK (revision > 0),
    generation integer NOT NULL CHECK (generation >= revision),
    trigger_kind text NOT NULL CHECK (trigger_kind IN ('scheduled','trial')),
    slot_at timestamptz,
    slot_display text,
    slot_end timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (owner_id,id),
    FOREIGN KEY (owner_id,standing_task_id) REFERENCES standing_tasks (owner_id,id) ON DELETE CASCADE,
    UNIQUE (standing_task_id,slot_at),
    CHECK ((trigger_kind = 'scheduled') = (slot_at IS NOT NULL)),
    CHECK ((slot_display IS NULL) = (slot_at IS NULL)),
    CHECK (slot_at IS NULL OR slot_end > slot_at)
  );
  CREATE INDEX standing_task_runs_history_idx ON standing_task_runs (owner_id,standing_task_id,created_at DESC,id DESC);

  -- A durable single-use handoff. Expiry permits terminal accounting, never another handoff.
  CREATE TABLE standing_task_handoffs (
    owner_id uuid NOT NULL,
    run_id uuid NOT NULL,
    started_at timestamptz NOT NULL,
    lease_until timestamptz NOT NULL CHECK (lease_until > started_at),
    PRIMARY KEY (owner_id,run_id),
    FOREIGN KEY (owner_id,run_id) REFERENCES standing_task_runs (owner_id,id) ON DELETE CASCADE
  );

  CREATE TABLE standing_task_results (
    owner_id uuid NOT NULL,
    run_id uuid NOT NULL,
    status text NOT NULL CHECK (status IN ('silent','draft','blocked','budget','failed','interrupted','missed')),
    reason text,
    basis bytea CHECK (octet_length(basis) = 32),
    recorded_at timestamptz NOT NULL,
    PRIMARY KEY (owner_id,run_id),
    FOREIGN KEY (owner_id,run_id) REFERENCES standing_task_runs (owner_id,id) ON DELETE CASCADE,
    CHECK ((status IN ('silent','draft')) = (basis IS NOT NULL)),
    CHECK ((basis IS NOT NULL) = (reason IS NULL))
  );

  CREATE TABLE standing_task_drafts (
    owner_id uuid NOT NULL,
    run_id uuid NOT NULL,
    content bytea NOT NULL CHECK (octet_length(content) BETWEEN 1 AND 65536),
    digest bytea NOT NULL CHECK (octet_length(digest) = 32),
    authority jsonb NOT NULL CHECK (jsonb_typeof(authority) = 'object'),
    proof jsonb NOT NULL CHECK (jsonb_typeof(proof) = 'object'),
    PRIMARY KEY (owner_id,run_id),
    FOREIGN KEY (owner_id,run_id) REFERENCES standing_task_results (owner_id,run_id) ON DELETE CASCADE
  );

  CREATE TABLE standing_task_deliveries (
    owner_id uuid NOT NULL,
    run_id uuid NOT NULL,
    channel text NOT NULL CHECK (channel IN ('conversation','brief','wechat')),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','accepted','failed','unknown','skipped','recorded')),
    due_at timestamptz NOT NULL,
    retry_at timestamptz,
    permitted_at timestamptz,
    recorded_at timestamptz NOT NULL,
    reason text,
    conversation_id uuid,
    PRIMARY KEY (owner_id,run_id),
    FOREIGN KEY (owner_id,run_id) REFERENCES standing_task_drafts (owner_id,run_id) ON DELETE CASCADE,
    CHECK ((status IN ('sending','accepted','unknown')) = (permitted_at IS NOT NULL) OR (channel='wechat' AND status='failed')),
    CHECK (channel='wechat' OR status NOT IN ('sending','accepted','unknown')),
    CHECK ((conversation_id IS NOT NULL) = (channel='conversation' AND status='recorded'))
  );
  CREATE INDEX standing_task_deliveries_due_idx ON standing_task_deliveries ((coalesce(retry_at,due_at)),run_id)
    WHERE status='pending';

  CREATE FUNCTION standing_task_history_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    -- Permit the declared account cascade, but not direct removal of a history row.
    IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
    RAISE EXCEPTION 'standing task history is append-only';
  END;
  $$;
  CREATE TRIGGER standing_tasks_owner_cascade_only BEFORE DELETE ON standing_tasks
    FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();
  CREATE TRIGGER standing_task_receipts_append_only BEFORE UPDATE OR DELETE ON standing_task_receipts
    FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();
  CREATE TRIGGER standing_task_runs_append_only BEFORE UPDATE OR DELETE ON standing_task_runs
    FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();
  CREATE TRIGGER standing_task_handoffs_append_only BEFORE UPDATE OR DELETE ON standing_task_handoffs
    FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();
  CREATE TRIGGER standing_task_results_append_only BEFORE UPDATE OR DELETE ON standing_task_results
    FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();
  CREATE TRIGGER standing_task_drafts_append_only BEFORE UPDATE OR DELETE ON standing_task_drafts
    FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();

  INSERT INTO schema_migrations (version) VALUES ('0069');
END;
$migration$;
COMMIT;
