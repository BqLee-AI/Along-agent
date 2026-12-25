-- Run once per cluster as an administrator, in the application database and schema.
-- No shared passwords: provision login credentials separately. Default privileges
-- apply only to future objects created by the role executing this bootstrap.
DO $$
DECLARE
  target_schema name := current_schema();
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    CREATE ROLE along_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS LOGIN;
  ELSE
    ALTER ROLE along_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS LOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    CREATE ROLE along_worker NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS LOGIN;
  ELSE
    ALTER ROLE along_worker NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS LOGIN;
  END IF;

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO along_app, along_worker', target_schema);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO along_app, along_worker', target_schema);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO along_app, along_worker', target_schema);
  EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO along_app, along_worker', target_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO along_app, along_worker', target_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO along_app, along_worker', target_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT EXECUTE ON FUNCTIONS TO along_app, along_worker', target_schema);

  -- Preserve narrow least-privilege exceptions when init-roles.sql is run or re-run after migration 0084.
  IF to_regclass(format('%I.mcp_servers', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.mcp_servers FROM along_app, along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE %I.mcp_servers TO along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I.mcp_servers TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE (credential_ciphertext) ON TABLE %I.mcp_servers TO along_worker', target_schema);
  END IF;
  IF to_regclass(format('%I.mcp_server_tool_snapshots', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.mcp_server_tool_snapshots FROM along_app, along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.mcp_server_tool_snapshots TO along_app, along_worker', target_schema);
  END IF;
  IF to_regclass(format('%I.run_external_tool_exposures', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.run_external_tool_exposures FROM along_app, along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.run_external_tool_exposures TO along_app, along_worker', target_schema);
  END IF;
  IF to_regclass(format('%I.message_attachments', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.message_attachments FROM along_app, along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.message_attachments TO along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I.message_attachments TO along_worker', target_schema);
  END IF;
  IF to_regclass(format('%I.recurring_reminder_series', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.recurring_reminder_series, %I.recurring_reminder_exceptions, %I.recurring_reminder_requests FROM along_app, along_worker', target_schema, target_schema, target_schema);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.recurring_reminder_series, %I.recurring_reminder_exceptions, %I.recurring_reminder_requests TO along_app', target_schema, target_schema, target_schema);
    EXECUTE format('GRANT UPDATE (revision, note, rule, state, error, current_task_id, cursor_wall_time, updated_at) ON %I.recurring_reminder_series TO along_app', target_schema);
    EXECUTE format('GRANT UPDATE (kind, status, wall_time, fold, predecessor_task_id, next_generation, task_id) ON %I.recurring_reminder_exceptions TO along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I.recurring_reminder_series, %I.recurring_reminder_exceptions TO along_worker', target_schema, target_schema);
    EXECUTE format('GRANT UPDATE (state, error, current_task_id, cursor_wall_time, updated_at) ON %I.recurring_reminder_series TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE (status, task_id) ON %I.recurring_reminder_exceptions TO along_worker', target_schema);
  END IF;
  IF to_regclass(format('%I.channel_bindings', target_schema)) IS NOT NULL THEN
    EXECUTE format(
      'REVOKE ALL ON TABLE %1$I.channel_bindings, %1$I.channel_pairings, %1$I.channel_notification_preferences, %1$I.channel_deliveries, %1$I.channel_inbound_authorizations, %1$I.channel_inbound_cursors, %1$I.channel_inbound_messages FROM along_app, along_worker',
      target_schema
    );
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE ON TABLE %1$I.channel_bindings, %1$I.channel_notification_preferences, %1$I.channel_inbound_authorizations TO along_app',
      target_schema
    );
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.channel_pairings TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.channel_deliveries TO along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %1$I.channel_inbound_cursors, %1$I.channel_inbound_messages TO along_app', target_schema);
    EXECUTE format(
      'GRANT SELECT ON TABLE %1$I.channel_bindings, %1$I.channel_pairings, %1$I.channel_notification_preferences, %1$I.channel_inbound_authorizations TO along_worker',
      target_schema
    );
    EXECUTE format('GRANT UPDATE (credential_ciphertext, status, updated_at) ON TABLE %I.channel_bindings TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE (updated_at) ON TABLE %I.channel_notification_preferences TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE (secret_ciphertext) ON TABLE %I.channel_pairings TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE (active_conversation_id, default_bot_id, updated_at) ON TABLE %I.channel_inbound_authorizations TO along_worker', target_schema);
    EXECUTE format(
      'GRANT SELECT, INSERT, UPDATE ON TABLE %1$I.channel_deliveries, %1$I.channel_inbound_cursors, %1$I.channel_inbound_messages TO along_worker',
      target_schema
    );
  END IF;
  IF to_regclass(format('%I.run_artifacts', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.run_artifacts FROM along_app, along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.run_artifacts TO along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I.run_artifacts TO along_worker', target_schema);
  END IF;
  IF to_regclass(format('%I.run_chart_inspections', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.run_chart_inspections FROM along_app, along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.run_chart_inspections TO along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I.run_chart_inspections TO along_worker', target_schema);
  END IF;
  IF to_regclass(format('%I.external_action_approvals', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.external_action_approvals, %I.external_action_decisions FROM along_app, along_worker', target_schema, target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I.external_action_approvals, %I.external_action_decisions TO along_app, along_worker', target_schema, target_schema);
    EXECUTE format('GRANT INSERT (id, owner_id, source_kind, source_invocation_id, standing_run_id, source_action_ordinal, delegation_id, source_evidence, correlation_basis, action_correlation_key, target_connection_id, target_purpose, target_grant_revision, action_kind, frozen_action, presentation_version, presentation_hash, seen_content, replaces_approval_id, created_at, expires_at) ON %I.external_action_approvals TO along_app, along_worker', target_schema);
    EXECUTE format('GRANT UPDATE (state) ON %I.external_action_approvals TO along_app', target_schema);
    EXECUTE format('GRANT INSERT ON TABLE %I.external_action_decisions TO along_app', target_schema);
    EXECUTE format('GRANT UPDATE (effect_state, permit_id, permitted_at, executor_instance_id, executor_process_identity, dispatch_ended_at, dispatch_end_reason, dispatch_end_evidence, upstream_receipt_id, upstream_receipt, effect_updated_at, blocked_by_approval_id, blocked_reason) ON %I.external_action_approvals TO along_worker', target_schema);
  END IF;
  -- 0091 only: historical prefix bootstrap must not change grants before upgrade.
  IF EXISTS (
    SELECT FROM information_schema.columns
    WHERE table_schema=target_schema AND table_name='personal_skill_revisions' AND column_name='allowed_tools'
  ) THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.personal_skill_revisions FROM along_app, along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.personal_skill_revisions TO along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I.personal_skill_revisions TO along_worker', target_schema);
  END IF;
  -- 0092 only: keep retired legacy WeChat binding/pairing tables read-only after cutover.
  IF EXISTS (
    SELECT FROM information_schema.columns
    WHERE table_schema=target_schema AND table_name='proactive_matters' AND column_name='delivery_cancelled_revision'
  ) THEN
    IF to_regclass(format('%I.news_wechat_bindings', target_schema)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE %I.news_wechat_bindings FROM along_app, along_worker', target_schema);
      EXECUTE format('GRANT SELECT ON TABLE %I.news_wechat_bindings TO along_app, along_worker', target_schema);
    END IF;
    IF to_regclass(format('%I.news_wechat_pairings', target_schema)) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE %I.news_wechat_pairings FROM along_app, along_worker', target_schema);
      EXECUTE format('GRANT SELECT ON TABLE %I.news_wechat_pairings TO along_app, along_worker', target_schema);
    END IF;
  END IF;
  -- 0093: connector write grants least-privilege guards.
  IF to_regclass(format('%I.email_write_grants', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %1$I.email_write_grants, %1$I.office_write_grants, %1$I.office_write_oauth, %1$I.office_write_device_attempts FROM along_app, along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE %1$I.email_write_grants, %1$I.office_write_grants TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %1$I.office_write_oauth, %1$I.office_write_device_attempts TO along_app', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %1$I.email_write_grants, %1$I.office_write_grants, %1$I.office_write_oauth, %1$I.office_write_device_attempts TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE (credential_ciphertext, last_verified_at, last_error_code, updated_at) ON TABLE %I.email_write_grants TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE (access_ciphertext, refresh_ciphertext, access_expires_at, refresh_expires_at, status, updated_at) ON TABLE %I.office_write_grants TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE (verifier) ON TABLE %I.office_write_oauth TO along_worker', target_schema);
    EXECUTE format('GRANT UPDATE (device_ciphertext) ON TABLE %I.office_write_device_attempts TO along_worker', target_schema);
  END IF;
  -- 0095: local browser leases & one-shot command ledger (no DELETE for runtime roles).
  IF to_regclass(format('%I.local_browser_leases', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %1$I.local_browser_leases, %1$I.local_browser_commands FROM along_app, along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE %1$I.local_browser_leases, %1$I.local_browser_commands TO along_app, along_worker', target_schema);
  END IF;
  -- 0096: standing_task_action_blocks append-only least-privilege guards.
  IF to_regclass(format('%I.standing_task_action_blocks', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.standing_task_action_blocks FROM along_app, along_worker', target_schema);
    EXECUTE format('GRANT SELECT ON TABLE %I.standing_task_action_blocks TO along_app', target_schema);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.standing_task_action_blocks TO along_worker', target_schema);
  END IF;
  -- 0098: desktop_action_events is append-only (no UPDATE/DELETE grants).
  IF to_regclass(format('%I.desktop_action_events', target_schema)) IS NOT NULL THEN
    EXECUTE format('REVOKE ALL ON TABLE %I.desktop_action_events FROM along_app, along_worker', target_schema);
    EXECUTE format('GRANT SELECT, INSERT ON TABLE %I.desktop_action_events TO along_app, along_worker', target_schema);
  END IF;
END $$;
