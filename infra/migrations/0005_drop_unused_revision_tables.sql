DO $fn$
BEGIN
  EXECUTE format($body$CREATE OR REPLACE FUNCTION has_orphan_history()
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'pg_temp'
 SET row_security TO 'off'
AS $function$
    SELECT EXISTS (
        SELECT FROM (
            SELECT owner_id FROM %1$I.conversations
            UNION ALL SELECT owner_id FROM %1$I.messages
            UNION ALL SELECT owner_id FROM %1$I.agent_runs
            UNION ALL SELECT owner_id FROM %1$I.run_attempts
            UNION ALL SELECT owner_id FROM %1$I.run_checkpoints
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
$function$$body$, current_schema());
END $fn$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION "has_orphan_history"() FROM PUBLIC;
--> statement-breakpoint
DROP TABLE IF EXISTS "agent_revisions";
--> statement-breakpoint
DROP TABLE IF EXISTS "prompt_versions";
--> statement-breakpoint
DROP FUNCTION IF EXISTS "agent_revisions_reject_mutation"();
--> statement-breakpoint
DROP FUNCTION IF EXISTS "prompt_versions_reject_mutation"();
