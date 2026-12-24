-- Retire the browser extension and Phase 2 local browser tab lease control plane (#456).
-- Drops the extension auth token resolver function and the five retired tables while keeping
-- historical security_audit_events rows and Phase 1 cloud browser_use tables intact.
BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0097') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0096') THEN
    RAISE EXCEPTION '0096 must be applied before 0097';
  END IF;

  DROP FUNCTION IF EXISTS resolve_extension_token_owner(text);
  DROP TABLE IF EXISTS local_browser_commands;
  DROP TABLE IF EXISTS local_browser_leases;
  DROP TABLE IF EXISTS extension_standing_prefills;
  DROP TABLE IF EXISTS message_page_contexts;
  DROP TABLE IF EXISTS browser_extension_tokens;

  INSERT INTO schema_migrations (version) VALUES ('0097');
END;
$migration$;
COMMIT;
