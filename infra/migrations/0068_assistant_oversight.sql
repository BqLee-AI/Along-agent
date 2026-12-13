BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0068') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0067') THEN
    RAISE EXCEPTION '0067 must be applied before 0068';
  END IF;

  CREATE TABLE account_background_pauses (
    owner_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    paused_since timestamptz NOT NULL,
    paused_until timestamptz,
    resumed_at timestamptz,
    updated_at timestamptz NOT NULL
  );

  -- No decision time is recoverable for all legacy reminder approvals.
  ALTER TABLE approvals ADD COLUMN decided_at timestamptz;

  -- NULL on older reservations: positive charges alone cannot prove dispatch.
  ALTER TABLE account_inference_calls ADD COLUMN dispatched boolean;
  ALTER TABLE account_inference_calls ALTER COLUMN dispatched SET DEFAULT false;
  ALTER TABLE account_inference_calls ADD COLUMN dispatched_at timestamptz;
  CREATE INDEX account_inference_calls_activity_idx
    ON account_inference_calls (owner_id, (coalesce(dispatched_at, started_at)));

  -- The opportunity time never advances with retries. The old schema only
  -- knew permit/retry times, so old results do not get invented outcome times.
  ALTER TABLE proactive_service_settings ADD COLUMN scan_opportunity_at timestamptz;
  ALTER TABLE proactive_drafts ADD COLUMN recorded_at timestamptz;
  ALTER TABLE proactive_drafts ALTER COLUMN recorded_at SET DEFAULT clock_timestamp();
  ALTER TABLE proactive_deliveries ADD COLUMN eligible_at timestamptz;
  ALTER TABLE proactive_deliveries ADD COLUMN recorded_at timestamptz;
  ALTER TABLE proactive_deliveries ALTER COLUMN recorded_at SET DEFAULT clock_timestamp();
  UPDATE proactive_deliveries d
     SET eligible_at = coalesce(d.permitted_at, least(d.retry_at, m.changed_at))
    FROM proactive_matters m
   WHERE (m.owner_id, m.id) = (d.owner_id, d.matter_id);
  ALTER TABLE proactive_deliveries ALTER COLUMN eligible_at SET DEFAULT clock_timestamp();
  ALTER TABLE proactive_deliveries ALTER COLUMN eligible_at SET NOT NULL;
  CREATE INDEX proactive_deliveries_activity_idx
    ON proactive_deliveries (owner_id, recorded_at DESC, matter_id, revision)
    WHERE recorded_at IS NOT NULL;

  CREATE TABLE proactive_assessments (
    owner_id uuid NOT NULL REFERENCES proactive_service_settings (owner_id) ON DELETE CASCADE,
    id uuid NOT NULL,
    consent_id uuid NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('quiet','revoked','unverifiable','failed','skipped')),
    recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (owner_id, id)
  );
  CREATE INDEX proactive_assessments_activity_idx
    ON proactive_assessments (owner_id, recorded_at DESC, id);

  INSERT INTO schema_migrations (version) VALUES ('0068');
END;
$migration$;
COMMIT;
