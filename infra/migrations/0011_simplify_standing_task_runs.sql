-- 0011: Collapse 5 1:1 standing_task_runs sub-tables onto standing_task_runs (108 -> 103 PG tables).
-- Retires: standing_task_results, standing_task_drafts, standing_task_deliveries,
-- standing_task_handoffs, standing_task_action_blocks.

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
  ADD COLUMN draft_object_id uuid REFERENCES stored_objects(id),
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
  ADD CONSTRAINT standing_task_runs_handoff_check
    CHECK ((handoff_started_at IS NULL) = (handoff_lease_until IS NULL) AND (handoff_lease_until IS NULL OR handoff_lease_until > handoff_started_at)),
  ADD CONSTRAINT standing_task_runs_result_status_check
    CHECK (result_status IS NULL OR result_status IN ('silent', 'draft', 'blocked', 'budget', 'failed', 'interrupted', 'missed')),
  ADD CONSTRAINT standing_task_runs_result_basis_check
    CHECK (result_basis IS NULL OR octet_length(result_basis) = 32),
  ADD CONSTRAINT standing_task_runs_draft_digest_check
    CHECK (draft_digest IS NULL OR octet_length(draft_digest) = 32),
  ADD CONSTRAINT standing_task_runs_delivery_channel_check
    CHECK (delivery_channel IS NULL OR delivery_channel IN ('conversation', 'brief', 'wechat')),
  ADD CONSTRAINT standing_task_runs_delivery_status_check
    CHECK (delivery_status IS NULL OR delivery_status IN ('pending', 'sending', 'accepted', 'failed', 'unknown', 'skipped', 'recorded')),
  ADD CONSTRAINT standing_task_runs_action_blocks_check
    CHECK (jsonb_typeof(action_blocks) = 'array');

-- Allow lifecycle column updates on standing_task_runs while still blocking direct DELETE.
DROP TRIGGER IF EXISTS standing_task_runs_append_only ON standing_task_runs;
CREATE TRIGGER standing_task_runs_no_delete
  BEFORE DELETE ON standing_task_runs
  FOR EACH ROW EXECUTE FUNCTION standing_task_history_append_only();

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
