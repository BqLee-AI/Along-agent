-- Tenant isolation for all business tables introduced in migrations 0001–0073.
-- The runtime sets app.current_owner_id transaction-locally. Missing or empty
-- owner context denies access. Both reads and writes are scoped; FORCE also
-- subjects table owners without BYPASSRLS to the policies.
--
-- Deliberately exempt from tenant RLS:
--   users, sessions, auth_accounts, installation_admin: account authentication
--   and installation admission, including requests before owner resolution.
--   identity_account_admissions, identity_contacts, identity_invitations,
--   identity_challenges, identity_mail_deliveries, identity_action_keys,
--   identity_rate_limits: pre-auth identity workflows and global rate limits.
--   prompt_versions, search_budget_settings: shared installation configuration.
--   schema_migrations: migration bookkeeping.
-- These tables require their existing application authorization boundaries.

BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0074') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0073') THEN
    RAISE EXCEPTION '0073 must be applied before 0074';
  END IF;

-- Tables with a materialized owner_id (including nullable agent_revisions.owner_id).
-- NULL owners are not visible in tenant context.
DO $$
DECLARE
    tbl text;
BEGIN
    FOREACH tbl IN ARRAY ARRAY[
        'account_background_pauses', 'account_inference_calls', 'account_memory_items',
        'account_memory_learning_jobs', 'account_memory_manual_requests', 'account_memory_revisions',
        'account_memory_run_context', 'account_memory_settings', 'account_memory_suppressed_sources',
        'agent_event_inbox', 'agent_followups', 'agent_revisions', 'agent_runs',
        'approval_revision_requests', 'approvals', 'bot_conversation_requests', 'bot_openings',
        'bot_run_wechat_deliveries', 'browser_extension_tokens', 'browser_reports',
        'compact_freezes', 'compact_heads', 'compact_operations', 'compact_summaries',
        'conversation_idempotency', 'conversations', 'document_approval_decisions', 'document_approvals',
        'email_connection_folders', 'email_connections', 'extension_standing_prefills',
        'feishu_bot_connections', 'feishu_docx_connections', 'harness_cancellations',
        'harness_pause_resumes', 'harness_pauses', 'harness_resumes', 'idle_compact_requests',
        'legacy_history_bots', 'message_page_contexts', 'messages', 'model_provider_defaults',
        'model_provider_run_bindings', 'model_provider_versions', 'model_providers',
        'news_editions', 'news_subscriptions', 'news_wechat_bindings', 'news_wechat_pairings',
        'notifications', 'office_learning_device_attempts', 'office_learning_grants',
        'office_learning_oauth', 'office_learning_roots', 'outbox', 'personal_bots',
        'personal_skill_requests', 'personal_skills', 'proactive_assessments', 'proactive_deliveries',
        'proactive_drafts', 'proactive_feedback', 'proactive_matters', 'proactive_service_settings',
        'r3_context_freezes', 'r3_memories', 'r3_memory_recall_receipts', 'r3_memory_requests',
        'r3_memory_revisions', 'r3_memory_vectors', 'run_attempts', 'run_checkpoints',
        'run_context_policies', 'search_budget_reservations', 'security_events',
        'standing_task_deliveries', 'standing_task_drafts', 'standing_task_handoffs',
        'standing_task_receipts', 'standing_task_results', 'standing_task_runs', 'standing_tasks',
        'task_events', 'task_leases', 'tasks', 'tencent_docs_connections', 'tool_calls', 'tool_invocations'
    ] LOOP
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
        EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
        EXECUTE format('DROP POLICY IF EXISTS owner_isolation ON %I', tbl);
        EXECUTE format('CREATE POLICY owner_isolation ON %I
            USING (owner_id = NULLIF(current_setting(''app.current_owner_id'', true), '''')::uuid)
            WITH CHECK (owner_id = NULLIF(current_setting(''app.current_owner_id'', true), '''')::uuid)', tbl);
    END LOOP;
END
$$;

-- Tables without owner_id inherit ownership through their parent links.
-- All ownership-bearing foreign keys must resolve to the current owner; nullable
-- links may be absent. The FK itself does not enforce tenant identity.
-- Existing PK/UNIQUE/index prefixes cover most child links. Add the missing
-- leading indexes only for the links participating in these policies.
CREATE INDEX IF NOT EXISTS compact_freeze_sources_message_id_rls_idx ON compact_freeze_sources (message_id);
CREATE INDEX IF NOT EXISTS compact_summary_sources_message_id_rls_idx ON compact_summary_sources (message_id);
CREATE INDEX IF NOT EXISTS agent_followup_results_read_invocation_id_rls_idx ON agent_followup_results (read_invocation_id);
CREATE INDEX IF NOT EXISTS browser_use_actions_run_id_rls_idx ON browser_use_actions (run_id);
CREATE INDEX IF NOT EXISTS browser_use_approvals_checkpoint_id_rls_idx ON browser_use_approvals (checkpoint_id);

ALTER TABLE model_provider_models ENABLE ROW LEVEL SECURITY;
ALTER TABLE model_provider_models FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON model_provider_models
    USING (
        EXISTS (
            SELECT 1 FROM model_providers AS parent
            WHERE parent.id = model_provider_models.provider_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM model_providers AS parent
            WHERE parent.id = model_provider_models.provider_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    );

ALTER TABLE compact_freeze_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE compact_freeze_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON compact_freeze_sources
    USING (
        EXISTS (
            SELECT 1 FROM compact_freezes AS parent
            WHERE parent.id = compact_freeze_sources.freeze_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND EXISTS (
            SELECT 1 FROM messages AS parent
            WHERE parent.id = compact_freeze_sources.message_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM compact_freezes AS parent
            WHERE parent.id = compact_freeze_sources.freeze_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND EXISTS (
            SELECT 1 FROM messages AS parent
            WHERE parent.id = compact_freeze_sources.message_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    );

ALTER TABLE compact_summary_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE compact_summary_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON compact_summary_sources
    USING (
        EXISTS (
            SELECT 1 FROM compact_summaries AS parent
            WHERE parent.id = compact_summary_sources.summary_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND EXISTS (
            SELECT 1 FROM messages AS parent
            WHERE parent.id = compact_summary_sources.message_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM compact_summaries AS parent
            WHERE parent.id = compact_summary_sources.summary_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND EXISTS (
            SELECT 1 FROM messages AS parent
            WHERE parent.id = compact_summary_sources.message_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    );

ALTER TABLE compact_continuations ENABLE ROW LEVEL SECURITY;
ALTER TABLE compact_continuations FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON compact_continuations
    USING (
        EXISTS (
            SELECT 1 FROM compact_operations AS parent
            WHERE parent.pause_id = compact_continuations.pause_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND EXISTS (
            SELECT 1 FROM run_attempts AS parent
            WHERE parent.id = compact_continuations.attempt_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM compact_operations AS parent
            WHERE parent.pause_id = compact_continuations.pause_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND EXISTS (
            SELECT 1 FROM run_attempts AS parent
            WHERE parent.id = compact_continuations.attempt_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    );

ALTER TABLE feishu_pending_disclosures ENABLE ROW LEVEL SECURITY;
ALTER TABLE feishu_pending_disclosures FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON feishu_pending_disclosures
    USING (
        EXISTS (
            SELECT 1 FROM agent_runs AS parent
            WHERE parent.id = feishu_pending_disclosures.run_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM agent_runs AS parent
            WHERE parent.id = feishu_pending_disclosures.run_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    );

ALTER TABLE news_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE news_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON news_deliveries
    USING (
        EXISTS (
            SELECT 1 FROM news_editions AS parent
            WHERE parent.id = news_deliveries.edition_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM news_editions AS parent
            WHERE parent.id = news_deliveries.edition_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    );

ALTER TABLE personal_skill_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE personal_skill_revisions FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON personal_skill_revisions
    USING (
        EXISTS (
            SELECT 1 FROM personal_skills AS parent
            WHERE parent.id = personal_skill_revisions.skill_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM personal_skills AS parent
            WHERE parent.id = personal_skill_revisions.skill_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    );

ALTER TABLE agent_followup_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_followup_results FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON agent_followup_results
    USING (
        EXISTS (
            SELECT 1 FROM agent_followups AS parent
            WHERE parent.id = agent_followup_results.followup_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND EXISTS (
            SELECT 1 FROM agent_event_inbox AS parent
            WHERE parent.run_id = agent_followup_results.run_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND (agent_followup_results.read_invocation_id IS NULL OR EXISTS (
            SELECT 1 FROM tool_invocations AS parent
            WHERE parent.invocation_id = agent_followup_results.read_invocation_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        ))
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM agent_followups AS parent
            WHERE parent.id = agent_followup_results.followup_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND EXISTS (
            SELECT 1 FROM agent_event_inbox AS parent
            WHERE parent.run_id = agent_followup_results.run_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND (agent_followup_results.read_invocation_id IS NULL OR EXISTS (
            SELECT 1 FROM tool_invocations AS parent
            WHERE parent.invocation_id = agent_followup_results.read_invocation_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        ))
    );

ALTER TABLE agent_followup_notices ENABLE ROW LEVEL SECURITY;
ALTER TABLE agent_followup_notices FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON agent_followup_notices
    USING (
        EXISTS (
            SELECT 1 FROM agent_followup_results AS parent
            JOIN agent_followups AS followup ON followup.id = parent.followup_id
            WHERE parent.followup_id = agent_followup_notices.followup_id
              AND followup.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM agent_followup_results AS parent
            JOIN agent_followups AS followup ON followup.id = parent.followup_id
            WHERE parent.followup_id = agent_followup_notices.followup_id
              AND followup.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    );

ALTER TABLE web_research_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE web_research_dispatches FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON web_research_dispatches
    USING (
        EXISTS (
            SELECT 1 FROM tool_invocations AS parent
            WHERE parent.invocation_id = web_research_dispatches.invocation_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
              AND parent.run_id = web_research_dispatches.run_id
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM tool_invocations AS parent
            WHERE parent.invocation_id = web_research_dispatches.invocation_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
              AND parent.run_id = web_research_dispatches.run_id
        )
    );

ALTER TABLE browser_use_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE browser_use_actions FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON browser_use_actions
    USING (
        EXISTS (
            SELECT 1 FROM tool_invocations AS parent
            WHERE parent.invocation_id = browser_use_actions.invocation_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND EXISTS (
            SELECT 1 FROM agent_runs AS parent
            WHERE parent.id = browser_use_actions.run_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM tool_invocations AS parent
            WHERE parent.invocation_id = browser_use_actions.invocation_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND EXISTS (
            SELECT 1 FROM agent_runs AS parent
            WHERE parent.id = browser_use_actions.run_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    );

ALTER TABLE browser_use_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE browser_use_approvals FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON browser_use_approvals
    USING (
        EXISTS (
            SELECT 1 FROM tool_invocations AS parent
            WHERE parent.invocation_id = browser_use_approvals.invocation_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND (browser_use_approvals.checkpoint_id IS NULL OR EXISTS (
            SELECT 1 FROM run_checkpoints AS parent
            WHERE parent.id = browser_use_approvals.checkpoint_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        ))
        AND (browser_use_approvals.release_invocation_id IS NULL OR EXISTS (
            SELECT 1 FROM tool_invocations AS parent
            WHERE parent.invocation_id = browser_use_approvals.release_invocation_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        ))
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM tool_invocations AS parent
            WHERE parent.invocation_id = browser_use_approvals.invocation_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
        AND (browser_use_approvals.checkpoint_id IS NULL OR EXISTS (
            SELECT 1 FROM run_checkpoints AS parent
            WHERE parent.id = browser_use_approvals.checkpoint_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        ))
        AND (browser_use_approvals.release_invocation_id IS NULL OR EXISTS (
            SELECT 1 FROM tool_invocations AS parent
            WHERE parent.invocation_id = browser_use_approvals.release_invocation_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        ))
    );

ALTER TABLE browser_use_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE browser_use_artifacts FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON browser_use_artifacts
    USING (
        EXISTS (
            SELECT 1 FROM tool_invocations AS parent
            WHERE parent.invocation_id = browser_use_artifacts.invocation_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM tool_invocations AS parent
            WHERE parent.invocation_id = browser_use_artifacts.invocation_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    );

ALTER TABLE browser_private_releases ENABLE ROW LEVEL SECURITY;
ALTER TABLE browser_private_releases FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON browser_private_releases
    USING (
        EXISTS (
            SELECT 1 FROM agent_runs AS parent
            WHERE parent.id = browser_private_releases.run_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM agent_runs AS parent
            WHERE parent.id = browser_private_releases.run_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    );

ALTER TABLE office_learning_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE office_learning_evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_isolation ON office_learning_evidence
    USING (
        EXISTS (
            SELECT 1 FROM office_learning_roots AS parent
            WHERE parent.id = office_learning_evidence.root_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM office_learning_roots AS parent
            WHERE parent.id = office_learning_evidence.root_id
              AND parent.owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid
        )
    );

-- Browser extension authentication must resolve the owner before establishing
-- tenant context. Expose only a lookup by the existing unique token hash.
-- The migration owner needs BYPASSRLS to resolve this lookup under FORCE RLS;
-- the migration itself does not require that privilege or create any roles.
-- The SQL-standard body binds the table when the function is defined.
-- PostgreSQL validates these bodies as the installer. Apply row_security=off
-- after validation so a non-BYPASSRLS installer can still migrate the schema.
CREATE FUNCTION resolve_extension_token_owner(text) RETURNS uuid
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    RETURN (SELECT owner_id FROM browser_extension_tokens WHERE token_hash = $1 AND revoked_at IS NULL);
ALTER FUNCTION resolve_extension_token_owner(text) SET row_security = off;
REVOKE ALL ON FUNCTION resolve_extension_token_owner(text) FROM PUBLIC;

-- Installation-wide quota accounting needs the global daily reservation count,
-- not reservation details. The definer must have BYPASSRLS; row_security = off
-- makes both privileged lookups fail rather than silently return filtered data.
CREATE FUNCTION installation_search_usage(date) RETURNS int
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path = pg_catalog, pg_temp
    RETURN (SELECT count(*)::int FROM search_budget_reservations WHERE budget_day = $1 AND baidu_reserved);
ALTER FUNCTION installation_search_usage(date) SET row_security = off;
REVOKE ALL ON FUNCTION installation_search_usage(date) FROM PUBLIC;

-- First-admin initialization must refuse orphaned legacy history even when no
-- actor exists. Return a single bit, never another account's rows or owner IDs.
-- A string body permits migration replay to rebuild history tables. Bind every
-- relation to the installation schema now, never to the caller's search_path.
EXECUTE format($ddl$
    CREATE FUNCTION has_orphan_history() RETURNS boolean
        LANGUAGE sql STABLE SECURITY DEFINER
        SET search_path = pg_catalog, pg_temp
        AS %L
$ddl$, format($fn$
    SELECT EXISTS (
        SELECT FROM (
            SELECT owner_id FROM %1$I.conversations
            UNION ALL SELECT owner_id FROM %1$I.messages
            UNION ALL SELECT owner_id FROM %1$I.agent_runs
            UNION ALL SELECT owner_id FROM %1$I.run_attempts
            UNION ALL SELECT owner_id FROM %1$I.run_checkpoints
            UNION ALL SELECT owner_id FROM %1$I.agent_revisions
            UNION ALL SELECT owner_id FROM %1$I.conversation_idempotency
            UNION ALL SELECT owner_id FROM %1$I.tool_calls
            UNION ALL SELECT owner_id FROM %1$I.harness_resumes
            UNION ALL SELECT owner_id FROM %1$I.harness_cancellations
            UNION ALL SELECT owner_id FROM %1$I.approvals
            UNION ALL SELECT owner_id FROM %1$I.approval_revision_requests
            UNION ALL SELECT owner_id FROM %1$I.document_approvals
            UNION ALL SELECT owner_id FROM %1$I.document_approval_decisions
            UNION ALL SELECT owner_id FROM %1$I.tasks
            UNION ALL SELECT owner_id FROM %1$I.task_events
            UNION ALL SELECT owner_id FROM %1$I.outbox
            UNION ALL SELECT owner_id FROM %1$I.task_leases
            UNION ALL SELECT owner_id FROM %1$I.security_events
            UNION ALL SELECT owner_id FROM %1$I.notifications
            UNION ALL SELECT owner_id FROM %1$I.tool_invocations
        ) AS history
        WHERE history.owner_id IS NOT NULL
          AND NOT EXISTS (SELECT FROM %1$I.users WHERE users.id = history.owner_id)
    )
$fn$, current_schema()));
ALTER FUNCTION has_orphan_history() SET row_security = off;
REVOKE ALL ON FUNCTION has_orphan_history() FROM PUBLIC;

INSERT INTO schema_migrations (version) VALUES ('0074');
END;
$migration$;

-- Runtime roles are provisioned outside migrations. Grant permissions if present;
-- repeated GRANT statements are safe, and test databases need not define roles.
DO $$
DECLARE
    runtime_role text;
    target_schema text := current_schema();
BEGIN
    FOREACH runtime_role IN ARRAY ARRAY['along_app', 'along_worker'] LOOP
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = runtime_role) THEN
            EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', target_schema, runtime_role);
            EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I', target_schema, runtime_role);
            EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I', target_schema, runtime_role);
            EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO %I', target_schema, runtime_role);
        END IF;
    END LOOP;
END
$$;
COMMIT;
