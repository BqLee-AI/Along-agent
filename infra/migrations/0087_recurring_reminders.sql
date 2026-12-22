-- Repeated reminders materialize one ordinary task at a time; historic tasks and
-- their original creation provenance remain untouched.
BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0087') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0086') THEN
    RAISE EXCEPTION '0086 must be applied before 0087';
  END IF;

  -- Composite foreign keys bind the new references to the same owner even
  -- when a trusted worker bypasses RLS for candidate discovery.
  ALTER TABLE tool_invocations ADD CONSTRAINT tool_invocations_owner_invocation_uniq UNIQUE (owner_id, invocation_id);
  ALTER TABLE tasks ADD CONSTRAINT tasks_owner_id_uniq UNIQUE (owner_id, id);

  CREATE TABLE recurring_reminder_series (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users(id),
    revision integer NOT NULL CHECK (revision >= 1),
    note text NOT NULL,
    rule jsonb NOT NULL CHECK (jsonb_typeof(rule) = 'object'),
    state text NOT NULL CHECK (state IN ('active', 'paused', 'stopped', 'completed', 'schedule_error')),
    error jsonb,
    current_task_id uuid,
    cursor_wall_time text,
    source_invocation_id uuid UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (owner_id, id),
    FOREIGN KEY (owner_id, current_task_id) REFERENCES tasks(owner_id, id),
    FOREIGN KEY (owner_id, source_invocation_id) REFERENCES tool_invocations(owner_id, invocation_id)
  );
  CREATE INDEX recurring_reminder_series_state_idx ON recurring_reminder_series (state, updated_at, id);

  ALTER TABLE tasks
    ADD COLUMN series_id uuid,
    ADD COLUMN series_revision integer,
    ADD COLUMN series_slot_key text,
    ADD CONSTRAINT tasks_series_owner_fk FOREIGN KEY (owner_id, series_id) REFERENCES recurring_reminder_series(owner_id, id),
    ADD CONSTRAINT tasks_series_slot_uniq UNIQUE (series_id, series_slot_key),
    ADD CONSTRAINT tasks_series_fields_check CHECK (
      num_nonnulls(series_id, series_revision, series_slot_key) IN (0, 3) AND
      (series_revision IS NULL OR series_revision >= 1)
    ),
    DROP CONSTRAINT tasks_source_xor_check,
    ADD CONSTRAINT tasks_source_xor_check CHECK (num_nonnulls(source_approval_id, source_invocation_id, series_id) <= 1);

  CREATE OR REPLACE FUNCTION tasks_require_creation_source() RETURNS trigger
    LANGUAGE plpgsql AS $function$
  BEGIN
    IF num_nonnulls(NEW.source_approval_id, NEW.source_invocation_id, NEW.series_id) <> 1 THEN
      RAISE EXCEPTION 'task requires exactly one creation source'
        USING ERRCODE = '23514', CONSTRAINT = 'tasks_source_xor_check';
    END IF;
    RETURN NEW;
  END;
  $function$;
  DROP TRIGGER tasks_creation_source_required ON tasks;
  CREATE TRIGGER tasks_creation_source_required
    BEFORE INSERT OR UPDATE OF source_approval_id, source_invocation_id, series_id ON tasks
    FOR EACH ROW EXECUTE FUNCTION tasks_require_creation_source();

  -- Trigger names sort by execution order: source cardinality is checked
  -- before immutability, preserving the existing source error contract.
  CREATE FUNCTION tasks_guard_frozen_fields() RETURNS trigger LANGUAGE plpgsql AS $function$
  BEGIN
    IF (NEW.id, NEW.owner_id, NEW.kind, NEW.source_approval_id, NEW.source_invocation_id,
        NEW.series_id, NEW.series_revision, NEW.series_slot_key, NEW.recreated_from_task_id,
        NEW.fire_at_utc, NEW.wall_time, NEW.timezone_id, NEW.fold, NEW.resolved_utc_offset_seconds,
        NEW.tzdb_version, NEW.occurrence, NEW.original_note, NEW.time_basis, NEW.display_version, NEW.created_at)
      IS DISTINCT FROM
       (OLD.id, OLD.owner_id, OLD.kind, OLD.source_approval_id, OLD.source_invocation_id,
        OLD.series_id, OLD.series_revision, OLD.series_slot_key, OLD.recreated_from_task_id,
        OLD.fire_at_utc, OLD.wall_time, OLD.timezone_id, OLD.fold, OLD.resolved_utc_offset_seconds,
        OLD.tzdb_version, OLD.occurrence, OLD.original_note, OLD.time_basis, OLD.display_version, OLD.created_at) THEN
      RAISE EXCEPTION 'task frozen facts are immutable' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END;
  $function$;
  CREATE TRIGGER tasks_frozen_fields_guard BEFORE UPDATE ON tasks
    FOR EACH ROW EXECUTE FUNCTION tasks_guard_frozen_fields();

  -- Revision is part of the original-slot identity. A rule replacement must
  -- not erase old exception history or reinterpret it under the new rule.
  CREATE TABLE recurring_reminder_exceptions (
    owner_id uuid NOT NULL,
    series_id uuid NOT NULL,
    series_revision integer NOT NULL CHECK (series_revision >= 1),
    original_slot_wall_time text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('skip', 'override', 'restore')),
    status text NOT NULL CHECK (status IN ('pending', 'materialized', 'settled')),
    wall_time text,
    fold text NOT NULL DEFAULT 'none' CHECK (fold IN ('first', 'second', 'none')),
    predecessor_task_id uuid,
    next_generation integer NOT NULL DEFAULT 1 CHECK (next_generation >= 1),
    task_id uuid,
    PRIMARY KEY (series_id, series_revision, original_slot_wall_time),
    FOREIGN KEY (owner_id, series_id) REFERENCES recurring_reminder_series(owner_id, id),
    FOREIGN KEY (owner_id, predecessor_task_id) REFERENCES tasks(owner_id, id),
    FOREIGN KEY (owner_id, task_id) REFERENCES tasks(owner_id, id)
  );

  CREATE TABLE recurring_reminder_requests (
    owner_id uuid NOT NULL REFERENCES users(id),
    idempotency_key uuid NOT NULL,
    command jsonb NOT NULL,
    result jsonb NOT NULL,
    PRIMARY KEY (owner_id, idempotency_key)
  );

  ALTER TABLE recurring_reminder_series ENABLE ROW LEVEL SECURITY;
  ALTER TABLE recurring_reminder_series FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON recurring_reminder_series
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  ALTER TABLE recurring_reminder_exceptions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE recurring_reminder_exceptions FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON recurring_reminder_exceptions
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  ALTER TABLE recurring_reminder_requests ENABLE ROW LEVEL SECURITY;
  ALTER TABLE recurring_reminder_requests FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON recurring_reminder_requests
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  -- Revoke broad bootstrap defaults. App owns commands; worker may only
  -- advance durable progress, never edit the rule or erase history.
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON recurring_reminder_series, recurring_reminder_exceptions, recurring_reminder_requests FROM along_app;
    GRANT SELECT, INSERT ON recurring_reminder_series, recurring_reminder_exceptions, recurring_reminder_requests TO along_app;
    GRANT UPDATE (revision, note, rule, state, error, current_task_id, cursor_wall_time, updated_at) ON recurring_reminder_series TO along_app;
    GRANT UPDATE (kind, status, wall_time, fold, predecessor_task_id, next_generation, task_id) ON recurring_reminder_exceptions TO along_app;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON recurring_reminder_series, recurring_reminder_exceptions, recurring_reminder_requests FROM along_worker;
    GRANT SELECT ON recurring_reminder_series, recurring_reminder_exceptions TO along_worker;
    GRANT UPDATE (state, error, current_task_id, cursor_wall_time, updated_at) ON recurring_reminder_series TO along_worker;
    GRANT UPDATE (status, task_id) ON recurring_reminder_exceptions TO along_worker;
  END IF;

  INSERT INTO schema_migrations (version) VALUES ('0087');
END;
$migration$;
COMMIT;
