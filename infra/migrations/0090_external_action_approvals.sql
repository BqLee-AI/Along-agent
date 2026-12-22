BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0090') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0089') THEN
    RAISE EXCEPTION '0089 must be applied before 0090';
  END IF;

  CREATE TABLE external_action_approvals (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL REFERENCES users(id),
    source_kind text NOT NULL CHECK (source_kind IN ('conversation', 'standing')),
    source_invocation_id uuid,
    standing_run_id uuid,
    source_action_ordinal integer,
    delegation_id text NOT NULL,
    source_evidence jsonb NOT NULL CHECK (jsonb_typeof(source_evidence) = 'object'),
    correlation_basis jsonb NOT NULL CHECK (jsonb_typeof(correlation_basis) = 'object'),
    action_correlation_key text NOT NULL CHECK (action_correlation_key ~ '^[0-9a-f]{64}$'),
    target_connection_id uuid NOT NULL,
    target_purpose text NOT NULL,
    target_grant_revision uuid NOT NULL,
    action_kind text NOT NULL,
    frozen_action jsonb NOT NULL CHECK (jsonb_typeof(frozen_action) = 'object'),
    presentation_version text NOT NULL,
    presentation_hash text NOT NULL CHECK (presentation_hash ~ '^[0-9a-f]{64}$'),
    seen_content text NOT NULL,
    replaces_approval_id uuid,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'approved', 'rejected', 'expired', 'superseded')),
    effect_state text NOT NULL DEFAULT 'not_started' CHECK (effect_state IN ('not_started', 'dispatching', 'executed', 'failed', 'unknown')),
    permit_id uuid UNIQUE,
    permitted_at timestamptz,
    executor_instance_id uuid,
    executor_process_identity jsonb,
    dispatch_ended_at timestamptz,
    dispatch_end_reason text,
    dispatch_end_evidence jsonb,
    upstream_receipt_id text,
    upstream_receipt jsonb,
    effect_updated_at timestamptz,
    blocked_by_approval_id uuid,
    blocked_reason text,
    UNIQUE (owner_id, id),
    FOREIGN KEY (owner_id, source_invocation_id) REFERENCES tool_invocations(owner_id, invocation_id),
    FOREIGN KEY (owner_id, standing_run_id) REFERENCES standing_task_runs(owner_id, id),
    FOREIGN KEY (owner_id, replaces_approval_id) REFERENCES external_action_approvals(owner_id, id),
    FOREIGN KEY (owner_id, blocked_by_approval_id) REFERENCES external_action_approvals(owner_id, id),
    CONSTRAINT external_action_source_check CHECK (
      (source_kind = 'conversation' AND source_invocation_id IS NOT NULL AND standing_run_id IS NULL AND source_action_ordinal IS NULL) OR
      (source_kind = 'standing' AND source_invocation_id IS NULL AND standing_run_id IS NOT NULL AND source_action_ordinal IS NOT NULL AND source_action_ordinal >= 0)
    ),
    CONSTRAINT external_action_target_check CHECK (
      ((action_kind, target_purpose) IN (('email_send', 'email_send'), ('feishu_calendar_upsert', 'calendar_write'), ('feishu_doc_write', 'document_write')))
      AND (frozen_action->>'kind' = action_kind) IS TRUE
    ),
    CONSTRAINT external_action_expiry_check CHECK (expires_at > created_at),
    CONSTRAINT external_action_permit_check CHECK (
      (effect_state = 'not_started' AND num_nonnulls(permit_id, permitted_at, executor_instance_id, executor_process_identity) = 0) OR
      (effect_state <> 'not_started' AND state = 'approved' AND num_nonnulls(permit_id, permitted_at, executor_instance_id, executor_process_identity) = 4
        AND jsonb_typeof(executor_process_identity) = 'object' AND permitted_at >= created_at AND permitted_at < expires_at AND effect_updated_at IS NOT NULL)
    ),
    CONSTRAINT external_action_dispatch_end_check CHECK (
      num_nonnulls(dispatch_ended_at, dispatch_end_reason, dispatch_end_evidence) = 0 OR
      (num_nonnulls(dispatch_ended_at, dispatch_end_reason, dispatch_end_evidence) = 3 AND permit_id IS NOT NULL
        AND dispatch_ended_at >= permitted_at AND dispatch_end_reason IN ('transport_drained', 'never_started', 'process_exit_verified')
        AND jsonb_typeof(dispatch_end_evidence) = 'object')
    ),
    CONSTRAINT external_action_receipt_check CHECK (
      (effect_state = 'executed' AND upstream_receipt_id IS NOT NULL AND length(upstream_receipt_id) > 0 AND upstream_receipt IS NOT NULL AND jsonb_typeof(upstream_receipt) = 'object') OR
      (effect_state <> 'executed' AND upstream_receipt_id IS NULL AND upstream_receipt IS NULL)
    ),
    CONSTRAINT external_action_block_check CHECK (
      num_nonnulls(blocked_by_approval_id, blocked_reason) = 0 OR
      (num_nonnulls(blocked_by_approval_id, blocked_reason) = 2 AND blocked_by_approval_id <> id AND length(blocked_reason) > 0 AND effect_state = 'not_started')
    ),
    CONSTRAINT external_action_replaces_check CHECK (replaces_approval_id IS NULL OR replaces_approval_id <> id)
  );
  CREATE UNIQUE INDEX external_action_conversation_root_uniq ON external_action_approvals(owner_id, source_invocation_id)
    WHERE replaces_approval_id IS NULL AND source_kind = 'conversation';
  CREATE UNIQUE INDEX external_action_standing_root_uniq ON external_action_approvals(owner_id, standing_run_id, source_action_ordinal)
    WHERE replaces_approval_id IS NULL AND source_kind = 'standing';
  CREATE UNIQUE INDEX external_action_successor_uniq ON external_action_approvals(owner_id, replaces_approval_id)
    WHERE replaces_approval_id IS NOT NULL;
  CREATE INDEX external_action_correlation_idx ON external_action_approvals(owner_id, action_correlation_key);

  CREATE TABLE external_action_decisions (
    owner_id uuid NOT NULL REFERENCES users(id),
    idempotency_key uuid NOT NULL,
    target_approval_id uuid NOT NULL,
    action text NOT NULL CHECK (action IN ('confirm', 'reject', 'revise', 'resolve_not_effective')),
    request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    successor_approval_id uuid,
    reconciliation_basis jsonb,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (owner_id, idempotency_key),
    FOREIGN KEY (owner_id, target_approval_id) REFERENCES external_action_approvals(owner_id, id),
    FOREIGN KEY (owner_id, successor_approval_id) REFERENCES external_action_approvals(owner_id, id),
    CONSTRAINT external_action_decision_fields_check CHECK (
      (action IN ('confirm', 'reject') AND successor_approval_id IS NULL AND reconciliation_basis IS NULL) OR
      (action = 'revise' AND successor_approval_id IS NOT NULL AND successor_approval_id <> target_approval_id AND reconciliation_basis IS NULL) OR
      (action = 'resolve_not_effective' AND successor_approval_id IS NULL AND reconciliation_basis IS NOT NULL
        AND jsonb_typeof(reconciliation_basis) = 'object'
        AND jsonb_typeof(reconciliation_basis->'permit_id') = 'string'
        AND jsonb_typeof(reconciliation_basis->'action_correlation_key') = 'string'
        AND jsonb_typeof(reconciliation_basis->'basis') = 'string'
        AND length(reconciliation_basis->>'basis') > 0
        AND reconciliation_basis - ARRAY['permit_id','action_correlation_key','basis'] = '{}'::jsonb) IS TRUE
    )
  );
  CREATE UNIQUE INDEX external_action_terminal_decision_uniq ON external_action_decisions(owner_id, target_approval_id)
    WHERE action IN ('confirm', 'reject', 'revise');
  CREATE UNIQUE INDEX external_action_resolution_uniq ON external_action_decisions(owner_id, target_approval_id)
    WHERE action = 'resolve_not_effective';

  CREATE FUNCTION external_action_guard_approval() RETURNS trigger LANGUAGE plpgsql AS $function$
  BEGIN
    IF TG_OP = 'DELETE' THEN
      RAISE EXCEPTION 'external action approval cannot be deleted' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'INSERT' THEN
      IF NEW.state <> 'pending' OR NEW.effect_state <> 'not_started' OR num_nonnulls(
        NEW.permit_id, NEW.permitted_at, NEW.executor_instance_id, NEW.executor_process_identity,
        NEW.dispatch_ended_at, NEW.dispatch_end_reason, NEW.dispatch_end_evidence, NEW.upstream_receipt_id,
        NEW.upstream_receipt, NEW.effect_updated_at, NEW.blocked_by_approval_id, NEW.blocked_reason) <> 0 THEN
        RAISE EXCEPTION 'external action approval must start pending, without effect or block' USING ERRCODE = '23514';
      END IF;
      -- Require an already-created predecessor; multi-row inserts cannot
      -- construct a ring of otherwise internally matching revisions.
      IF NEW.replaces_approval_id IS NOT NULL AND NOT EXISTS (
        SELECT FROM external_action_approvals WHERE owner_id = NEW.owner_id AND id = NEW.replaces_approval_id
      ) THEN
        RAISE EXCEPTION 'external action predecessor must already exist' USING ERRCODE = '23514';
      END IF;
      RETURN NEW;
    END IF;
    IF (NEW.id, NEW.owner_id, NEW.source_kind, NEW.source_invocation_id, NEW.standing_run_id, NEW.source_action_ordinal,
        NEW.delegation_id, NEW.source_evidence, NEW.correlation_basis, NEW.action_correlation_key, NEW.target_connection_id,
        NEW.target_purpose, NEW.target_grant_revision, NEW.action_kind, NEW.frozen_action, NEW.presentation_version,
        NEW.presentation_hash, NEW.seen_content, NEW.replaces_approval_id, NEW.created_at, NEW.expires_at)
       IS DISTINCT FROM
       (OLD.id, OLD.owner_id, OLD.source_kind, OLD.source_invocation_id, OLD.standing_run_id, OLD.source_action_ordinal,
        OLD.delegation_id, OLD.source_evidence, OLD.correlation_basis, OLD.action_correlation_key, OLD.target_connection_id,
        OLD.target_purpose, OLD.target_grant_revision, OLD.action_kind, OLD.frozen_action, OLD.presentation_version,
        OLD.presentation_hash, OLD.seen_content, OLD.replaces_approval_id, OLD.created_at, OLD.expires_at) THEN
      RAISE EXCEPTION 'external action frozen facts are immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.state <> 'pending' AND NEW.state <> OLD.state THEN
      RAISE EXCEPTION 'external action decision is final' USING ERRCODE = '23514';
    END IF;
    IF NEW.effect_state <> OLD.effect_state AND NOT (
      (OLD.effect_state = 'not_started' AND NEW.effect_state = 'dispatching' AND OLD.state = 'approved') OR
      (OLD.effect_state = 'dispatching' AND NEW.effect_state IN ('executed', 'failed', 'unknown')) OR
      (OLD.effect_state = 'unknown' AND NEW.effect_state = 'executed')
    ) THEN
      RAISE EXCEPTION 'illegal external action effect transition' USING ERRCODE = '23514';
    END IF;
    IF OLD.permit_id IS NOT NULL AND (NEW.permit_id, NEW.permitted_at, NEW.executor_instance_id, NEW.executor_process_identity)
      IS DISTINCT FROM (OLD.permit_id, OLD.permitted_at, OLD.executor_instance_id, OLD.executor_process_identity) THEN
      RAISE EXCEPTION 'external action permit is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.dispatch_ended_at IS NOT NULL AND (NEW.dispatch_ended_at, NEW.dispatch_end_reason, NEW.dispatch_end_evidence)
      IS DISTINCT FROM (OLD.dispatch_ended_at, OLD.dispatch_end_reason, OLD.dispatch_end_evidence) THEN
      RAISE EXCEPTION 'external action dispatch end is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.upstream_receipt_id IS NOT NULL AND (NEW.upstream_receipt_id, NEW.upstream_receipt)
      IS DISTINCT FROM (OLD.upstream_receipt_id, OLD.upstream_receipt) THEN
      RAISE EXCEPTION 'external action upstream receipt is immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.effect_updated_at IS NOT NULL AND (NEW.effect_updated_at IS NULL OR NEW.effect_updated_at < OLD.effect_updated_at) THEN
      RAISE EXCEPTION 'external action effect time cannot go backwards' USING ERRCODE = '23514';
    END IF;
    IF OLD.blocked_by_approval_id IS NOT NULL AND (
      (NEW.blocked_by_approval_id, NEW.blocked_reason) IS DISTINCT FROM (OLD.blocked_by_approval_id, OLD.blocked_reason)
      OR (NEW.state <> OLD.state AND NEW.state IN ('approved', 'superseded'))
    ) THEN
      RAISE EXCEPTION 'external action block is permanent' USING ERRCODE = '23514';
    END IF;
    IF NEW.blocked_by_approval_id IS NOT NULL AND NOT EXISTS (
      SELECT FROM external_action_approvals WHERE owner_id = NEW.owner_id AND id = NEW.blocked_by_approval_id
        AND action_correlation_key = NEW.action_correlation_key AND permit_id IS NOT NULL AND id <> NEW.id
    ) THEN
      RAISE EXCEPTION 'external action block requires matching permitted approval' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END;
  $function$;
  CREATE TRIGGER external_action_approval_guard BEFORE INSERT OR UPDATE OR DELETE ON external_action_approvals
    FOR EACH ROW EXECUTE FUNCTION external_action_guard_approval();

  CREATE FUNCTION external_action_guard_decision() RETURNS trigger LANGUAGE plpgsql AS $function$
  BEGIN
    RAISE EXCEPTION 'external action decisions are append-only' USING ERRCODE = '23514';
  END;
  $function$;
  CREATE TRIGGER external_action_decision_append_only BEFORE UPDATE OR DELETE ON external_action_decisions
    FOR EACH ROW EXECUTE FUNCTION external_action_guard_decision();

  -- Validate final transaction state, not trigger event order. A successor and
  -- its parent's revise receipt must denote each other in the committed graph.
  CREATE FUNCTION external_action_validate_pair() RETURNS trigger LANGUAGE plpgsql AS $function$
  DECLARE
    a external_action_approvals%ROWTYPE;
    parent external_action_approvals%ROWTYPE;
    d external_action_decisions%ROWTYPE;
    child_id uuid;
    approval_id uuid;
  BEGIN
    IF TG_TABLE_NAME = 'external_action_decisions' THEN
      approval_id := NEW.target_approval_id;
    ELSE
      approval_id := NEW.id;
    END IF;
    SELECT * INTO STRICT a FROM external_action_approvals WHERE owner_id = NEW.owner_id AND id = approval_id;
    IF TG_TABLE_NAME = 'external_action_decisions' THEN
      IF NEW.action = 'resolve_not_effective' THEN
        IF a.effect_state <> 'unknown' OR a.dispatch_ended_at IS NULL OR a.permit_id IS NULL OR
          (NEW.reconciliation_basis->>'permit_id', NEW.reconciliation_basis->>'action_correlation_key')
            IS DISTINCT FROM (a.permit_id::text, a.action_correlation_key) THEN
          RAISE EXCEPTION 'external action resolution requires original ended unknown permit' USING ERRCODE = '23514';
        END IF;
      END IF;
    END IF;
    SELECT * INTO d FROM external_action_decisions WHERE owner_id = a.owner_id AND target_approval_id = a.id AND action IN ('confirm','reject','revise');
    SELECT id INTO child_id FROM external_action_approvals WHERE owner_id = a.owner_id AND replaces_approval_id = a.id;
    IF NOT ((a.state = 'approved' AND d.action IS NOT DISTINCT FROM 'confirm' AND child_id IS NULL) OR
      (a.state = 'rejected' AND d.action IS NOT DISTINCT FROM 'reject' AND child_id IS NULL) OR
      (a.state = 'superseded' AND d.action IS NOT DISTINCT FROM 'revise' AND child_id IS NOT NULL AND d.successor_approval_id IS NOT DISTINCT FROM child_id) OR
      (a.state IN ('pending','expired') AND d.action IS NULL AND child_id IS NULL)) THEN
      RAISE EXCEPTION 'external action approval and terminal decision must agree' USING ERRCODE = '23514';
    END IF;
    IF a.replaces_approval_id IS NOT NULL THEN
      SELECT * INTO STRICT parent FROM external_action_approvals WHERE owner_id = a.owner_id AND id = a.replaces_approval_id;
      IF parent.state <> 'superseded' OR NOT EXISTS (
        SELECT FROM external_action_decisions WHERE owner_id = a.owner_id AND target_approval_id = parent.id AND action = 'revise' AND successor_approval_id = a.id
      ) OR
      (a.source_kind, a.source_invocation_id, a.standing_run_id, a.source_action_ordinal, a.delegation_id, a.source_evidence,
       a.correlation_basis, a.action_correlation_key, a.target_connection_id, a.target_purpose, a.target_grant_revision, a.action_kind, a.expires_at)
      IS DISTINCT FROM
      (parent.source_kind, parent.source_invocation_id, parent.standing_run_id, parent.source_action_ordinal, parent.delegation_id, parent.source_evidence,
       parent.correlation_basis, parent.action_correlation_key, parent.target_connection_id, parent.target_purpose, parent.target_grant_revision, parent.action_kind, parent.expires_at) THEN
        RAISE EXCEPTION 'external action successor requires matching superseded parent and revise receipt' USING ERRCODE = '23514';
      END IF;
    END IF;
    RETURN NULL;
  END;
  $function$;
  CREATE CONSTRAINT TRIGGER external_action_approval_pair AFTER INSERT OR UPDATE ON external_action_approvals
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION external_action_validate_pair();
  CREATE CONSTRAINT TRIGGER external_action_decision_pair AFTER INSERT ON external_action_decisions
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION external_action_validate_pair();

  ALTER TABLE external_action_approvals ENABLE ROW LEVEL SECURITY;
  ALTER TABLE external_action_approvals FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON external_action_approvals
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  ALTER TABLE external_action_decisions ENABLE ROW LEVEL SECURITY;
  ALTER TABLE external_action_decisions FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON external_action_decisions
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);

  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON external_action_approvals, external_action_decisions FROM along_app;
    GRANT SELECT ON external_action_approvals, external_action_decisions TO along_app;
    GRANT INSERT (id, owner_id, source_kind, source_invocation_id, standing_run_id, source_action_ordinal, delegation_id,
      source_evidence, correlation_basis, action_correlation_key, target_connection_id, target_purpose, target_grant_revision,
      action_kind, frozen_action, presentation_version, presentation_hash, seen_content, replaces_approval_id, created_at, expires_at)
      ON external_action_approvals TO along_app;
    GRANT UPDATE (state) ON external_action_approvals TO along_app;
    GRANT INSERT ON external_action_decisions TO along_app;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON external_action_approvals, external_action_decisions FROM along_worker;
    GRANT SELECT ON external_action_approvals, external_action_decisions TO along_worker;
    GRANT INSERT (id, owner_id, source_kind, source_invocation_id, standing_run_id, source_action_ordinal, delegation_id,
      source_evidence, correlation_basis, action_correlation_key, target_connection_id, target_purpose, target_grant_revision,
      action_kind, frozen_action, presentation_version, presentation_hash, seen_content, replaces_approval_id, created_at, expires_at)
      ON external_action_approvals TO along_worker;
    GRANT UPDATE (effect_state, permit_id, permitted_at, executor_instance_id, executor_process_identity,
      dispatch_ended_at, dispatch_end_reason, dispatch_end_evidence, upstream_receipt_id, upstream_receipt,
      effect_updated_at, blocked_by_approval_id, blocked_reason) ON external_action_approvals TO along_worker;
  END IF;

  ALTER TABLE security_audit_events DROP CONSTRAINT security_audit_events_event_type_check,
    ADD CONSTRAINT security_audit_events_event_type_check CHECK (event_type IN (
      'auth.sign_in', 'auth.sign_out', 'auth.sign_up', 'auth.password_change',
      'auth.password_reset', 'auth.session_revoke', 'auth.invitation', 'auth.extension_token',
      'account.status_change', 'credential.model_provider', 'credential.feishu', 'credential.tencent_docs',
      'credential.email', 'credential.wechat', 'credential.mcp_server', 'credential.key_rotation',
      'billing.subscription_change', 'entitlement.override_change', 'external_action.approval'
    ));

  INSERT INTO schema_migrations (version) VALUES ('0090');
END;
$migration$;
COMMIT;
