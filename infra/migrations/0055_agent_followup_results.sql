BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0055') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0054') THEN
    RAISE EXCEPTION '0054 must be applied before 0055';
  END IF;

  CREATE TABLE agent_followup_results (
    followup_id uuid PRIMARY KEY REFERENCES agent_followups(id),
    run_id uuid NOT NULL UNIQUE REFERENCES agent_event_inbox(run_id),
    outcome text NOT NULL CHECK (outcome IN ('condition_met','condition_not_met','needs_input','failed')),
    reason text,
    read_invocation_id uuid REFERENCES tool_invocations(invocation_id),
    delivery_status text CHECK (delivery_status IN ('pending','unknown','accepted')),
    delivery_reason text,
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((outcome IN ('condition_met','condition_not_met')) = (read_invocation_id IS NOT NULL)),
    CHECK ((read_invocation_id IS NULL) = (reason IS NOT NULL)),
    CHECK (delivery_status IS NULL OR outcome = 'condition_met'),
    CHECK (delivery_reason IS NULL OR (outcome = 'condition_met' AND delivery_status IS NULL))
  );

  -- A committed row is the owner-visible in-app intake and its receipt. The
  -- stable followup key makes the intake unique, including during recovery.
  CREATE TABLE agent_followup_notices (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    followup_id uuid NOT NULL UNIQUE REFERENCES agent_followup_results(followup_id),
    accepted_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );

  CREATE INDEX agent_followup_results_pending ON agent_followup_results (recorded_at, followup_id)
    WHERE delivery_status='pending';

  INSERT INTO schema_migrations(version) VALUES ('0055');
END;
$migration$;
COMMIT;
