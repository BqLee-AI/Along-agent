-- 0011: Collapse 5 1:1 standing_task_runs sub-tables onto standing_task_runs (108 -> 103 PG tables).
-- Retires: standing_task_results, standing_task_drafts, standing_task_deliveries,
-- standing_task_handoffs, standing_task_action_blocks.

-- Fail closed if the migrating role lacks BYPASSRLS so FORCE RLS never silently skips backfill rows.
SET LOCAL row_security = off;

ALTER TABLE standing_task_runs
  ADD COLUMN handoff_started_at timestamptz,
  ADD COLUMN handoff_lease_until timestamptz,
  ADD COLUMN result_status text,
  ADD COLUMN result_reason text,
  ADD COLUMN result_basis bytea,
  ADD COLUMN result_recorded_at timestamptz,
  ADD COLUMN draft_content bytea,
  ADD COLUMN draft_digest bytea,
  ADD COLUMN draft_authority jsonb,
  ADD COLUMN draft_proof jsonb,
  ADD COLUMN draft_object_id uuid,
  ADD COLUMN delivery_channel text,
  ADD COLUMN delivery_status text,
  ADD COLUMN delivery_due_at timestamptz,
  ADD COLUMN delivery_retry_at timestamptz,
  ADD COLUMN delivery_permitted_at timestamptz,
  ADD COLUMN delivery_recorded_at timestamptz,
  ADD COLUMN delivery_reason text,
  ADD COLUMN delivery_conversation_id uuid,
  ADD COLUMN action_blocks jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE standing_task_runs
  ADD CONSTRAINT standing_task_runs_draft_object_fkey
    FOREIGN KEY (owner_id, draft_object_id) REFERENCES stored_objects(owner_id, id),
  ADD CONSTRAINT standing_task_runs_handoff_check
    CHECK (
      (handoff_started_at IS NULL) = (handoff_lease_until IS NULL)
      AND (handoff_lease_until IS NULL OR handoff_lease_until > handoff_started_at)
    ),
  ADD CONSTRAINT standing_task_runs_result_status_check
    CHECK (
      result_status IS NULL
      OR result_status IN ('silent', 'draft', 'blocked', 'budget', 'failed', 'interrupted', 'missed')
    ),
  ADD CONSTRAINT standing_task_runs_result_group_check
    CHECK (
      (result_status IS NULL) = (result_recorded_at IS NULL)
      AND (result_status IS NOT NULL OR (result_reason IS NULL AND result_basis IS NULL))
      AND (result_basis IS NULL OR octet_length(result_basis) = 32)
    ),
  ADD CONSTRAINT standing_task_runs_draft_group_check
    CHECK (
      (draft_digest IS NULL) = (draft_authority IS NULL)
      AND (draft_digest IS NULL) = (draft_proof IS NULL)
      AND (draft_digest IS NULL OR octet_length(draft_digest) = 32)
      AND (draft_digest IS NULL OR draft_content IS NOT NULL OR draft_object_id IS NOT NULL)
      AND (draft_digest IS NOT NULL OR (draft_content IS NULL AND draft_object_id IS NULL))
    ),
  ADD CONSTRAINT standing_task_runs_delivery_group_check
    CHECK (
      (delivery_channel IS NULL OR delivery_channel IN ('conversation', 'brief', 'wechat'))
      AND (delivery_status IS NULL OR delivery_status IN ('pending', 'sending', 'accepted', 'failed', 'unknown', 'skipped', 'recorded'))
      AND (delivery_channel IS NULL) = (delivery_status IS NULL)
      AND (delivery_channel IS NULL) = (delivery_due_at IS NULL)
      AND (delivery_channel IS NULL) = (delivery_recorded_at IS NULL)
      AND (
        delivery_channel IS NOT NULL
        OR (
          delivery_retry_at IS NULL
          AND delivery_permitted_at IS NULL
          AND delivery_reason IS NULL
          AND delivery_conversation_id IS NULL
        )
      )
    ),
  ADD CONSTRAINT standing_task_runs_action_blocks_check
    CHECK (jsonb_typeof(action_blocks) = 'array');

-- Drop old append-only trigger while backfilling, then install lifecycle immutability guard.
DROP TRIGGER IF EXISTS standing_task_runs_append_only ON standing_task_runs;

-- Backfill existing rows before dropping the 5 1:1 sub-tables.
UPDATE standing_task_runs r
SET
  handoff_started_at = h.started_at,
  handoff_lease_until = h.lease_until
FROM standing_task_handoffs h
WHERE (h.owner_id, h.run_id) = (r.owner_id, r.id);

UPDATE standing_task_runs r
SET
  result_status = z.status,
  result_reason = z.reason,
  result_basis = z.basis,
  result_recorded_at = z.recorded_at
FROM standing_task_results z
WHERE (z.owner_id, z.run_id) = (r.owner_id, r.id);

UPDATE standing_task_runs r
SET
  draft_content = d.content,
  draft_digest = d.digest,
  draft_authority = d.authority,
  draft_proof = d.proof,
  draft_object_id = d.object_id
FROM standing_task_drafts d
WHERE (d.owner_id, d.run_id) = (r.owner_id, r.id);

UPDATE standing_task_runs r
SET
  delivery_channel = q.channel,
  delivery_status = q.status,
  delivery_due_at = q.due_at,
  delivery_retry_at = q.retry_at,
  delivery_permitted_at = q.permitted_at,
  delivery_recorded_at = q.recorded_at,
  delivery_reason = q.reason,
  delivery_conversation_id = q.conversation_id
FROM standing_task_deliveries q
WHERE (q.owner_id, q.run_id) = (r.owner_id, r.id);

UPDATE standing_task_runs r
SET action_blocks = b.blocks
FROM (
  SELECT
    owner_id,
    run_id,
    jsonb_agg(
      jsonb_build_object(
        'ordinal', source_action_ordinal,
        'action_kind', action_kind,
        'reason', reason,
        'action_correlation_key', action_correlation_key,
        'blocked_by_approval_id', blocked_by_approval_id,
        'recorded_at', recorded_at
      )
      ORDER BY source_action_ordinal
    ) AS blocks
  FROM standing_task_action_blocks
  GROUP BY owner_id, run_id
) b
WHERE (b.owner_id, b.run_id) = (r.owner_id, r.id);

-- Enforce no-DELETE, immutable admission identity, and write-once lifecycle fields.
CREATE OR REPLACE FUNCTION standing_task_runs_lifecycle_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'standing task history is append-only';
  END IF;
  IF NEW.owner_id IS DISTINCT FROM OLD.owner_id
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.standing_task_id IS DISTINCT FROM OLD.standing_task_id
    OR NEW.revision IS DISTINCT FROM OLD.revision
    OR NEW.generation IS DISTINCT FROM OLD.generation
    OR NEW.trigger_kind IS DISTINCT FROM OLD.trigger_kind
    OR NEW.slot_at IS DISTINCT FROM OLD.slot_at
    OR NEW.slot_display IS DISTINCT FROM OLD.slot_display
    OR NEW.slot_end IS DISTINCT FROM OLD.slot_end
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'standing task history is append-only';
  END IF;
  IF OLD.handoff_started_at IS NOT NULL AND (
    NEW.handoff_started_at IS DISTINCT FROM OLD.handoff_started_at
    OR NEW.handoff_lease_until IS DISTINCT FROM OLD.handoff_lease_until
  ) THEN
    RAISE EXCEPTION 'standing task history is append-only';
  END IF;
  IF OLD.result_status IS NOT NULL AND (
    NEW.result_status IS DISTINCT FROM OLD.result_status
    OR NEW.result_reason IS DISTINCT FROM OLD.result_reason
    OR NEW.result_basis IS DISTINCT FROM OLD.result_basis
    OR NEW.result_recorded_at IS DISTINCT FROM OLD.result_recorded_at
  ) THEN
    RAISE EXCEPTION 'standing task history is append-only';
  END IF;
  IF OLD.draft_digest IS NOT NULL AND (
    NEW.draft_content IS DISTINCT FROM OLD.draft_content
    OR NEW.draft_digest IS DISTINCT FROM OLD.draft_digest
    OR NEW.draft_authority IS DISTINCT FROM OLD.draft_authority
    OR NEW.draft_proof IS DISTINCT FROM OLD.draft_proof
    OR NEW.draft_object_id IS DISTINCT FROM OLD.draft_object_id
  ) THEN
    RAISE EXCEPTION 'standing task history is append-only';
  END IF;
  IF jsonb_array_length(OLD.action_blocks) > 0
    AND NEW.action_blocks IS DISTINCT FROM OLD.action_blocks
  THEN
    RAISE EXCEPTION 'standing task history is append-only';
  END IF;
  IF OLD.delivery_channel IS NOT NULL AND (
    NEW.delivery_channel IS DISTINCT FROM OLD.delivery_channel
    OR NEW.delivery_due_at IS DISTINCT FROM OLD.delivery_due_at
  ) THEN
    RAISE EXCEPTION 'standing task history is append-only';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER standing_task_runs_lifecycle_guard
  BEFORE UPDATE OR DELETE ON standing_task_runs
  FOR EACH ROW EXECUTE FUNCTION standing_task_runs_lifecycle_guard();

-- Restrict along_app to SELECT + admission-column INSERT (no UPDATE/DELETE on lifecycle/action_blocks).
DO $$
DECLARE
  target_schema name := current_schema();
BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.standing_task_runs FROM along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I.standing_task_runs TO along_app', target_schema);
    EXECUTE format(
      'GRANT INSERT (owner_id, id, standing_task_id, revision, generation, trigger_kind, slot_at, slot_display, slot_end, created_at) ON TABLE %I.standing_task_runs TO along_app',
      target_schema
    );
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.standing_task_runs FROM along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.standing_task_runs TO along_worker', target_schema);
    EXECUTE format(
      'GRANT UPDATE (handoff_started_at, handoff_lease_until, result_status, result_reason, result_basis, result_recorded_at, draft_content, draft_digest, draft_authority, draft_proof, draft_object_id, delivery_channel, delivery_status, delivery_due_at, delivery_retry_at, delivery_permitted_at, delivery_recorded_at, delivery_reason, delivery_conversation_id, action_blocks) ON TABLE %I.standing_task_runs TO along_worker',
      target_schema
    );
  END IF;
END $$;

CREATE INDEX standing_task_runs_pending_idx
  ON standing_task_runs (owner_id, created_at, id)
  WHERE result_status IS NULL;

CREATE INDEX standing_task_runs_pending_delivery_idx
  ON standing_task_runs (owner_id, coalesce(delivery_retry_at, delivery_due_at), id)
  WHERE delivery_status = 'pending';

DROP TABLE
  standing_task_action_blocks,
  standing_task_deliveries,
  standing_task_drafts,
  standing_task_handoffs,
  standing_task_results;
