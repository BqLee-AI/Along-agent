BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0052') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT 1 FROM schema_migrations WHERE version = '0051') THEN
    RAISE EXCEPTION '0051 must be applied before 0052';
  END IF;

  CREATE TABLE bot_run_wechat_deliveries (
    run_id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    binding_id uuid,
    bot_name text NOT NULL,
    status text NOT NULL,
    requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    permitted_at timestamptz,
    CONSTRAINT bot_run_wechat_run_fk
      FOREIGN KEY (run_id, owner_id) REFERENCES agent_runs (id, owner_id) ON DELETE CASCADE,
    CONSTRAINT bot_run_wechat_binding_fk
      FOREIGN KEY (owner_id, binding_id) REFERENCES news_wechat_bindings (owner_id, id),
    CONSTRAINT bot_run_wechat_status_check
      CHECK (status IN ('pending', 'unbound', 'sending', 'accepted', 'failed', 'unknown', 'skipped')),
    CONSTRAINT bot_run_wechat_binding_check CHECK ((binding_id IS NULL) = (status = 'unbound')),
    CONSTRAINT bot_run_wechat_permit_check
      CHECK ((permitted_at IS NOT NULL) = (status IN ('sending', 'accepted', 'failed', 'unknown')))
  );
  CREATE INDEX bot_run_wechat_pending_idx ON bot_run_wechat_deliveries (requested_at, run_id)
    WHERE status = 'pending';
  CREATE INDEX bot_run_wechat_sending_idx ON bot_run_wechat_deliveries (permitted_at)
    WHERE status = 'sending';

  INSERT INTO schema_migrations(version) VALUES ('0052');
END;
$migration$;
COMMIT;
