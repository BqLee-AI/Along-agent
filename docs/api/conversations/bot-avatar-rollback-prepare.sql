BEGIN;
LOCK TABLE personal_bots IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF to_regclass('personal_bot_avatar_rollback_archive') IS NOT NULL THEN
    RAISE EXCEPTION 'archive the previous Bot avatar rollback before preparing another';
  END IF;
END;
$$;

-- Deliberately fail if an earlier rollback is still active. This backup is
-- logged, durable, and independent of the lifetime of the live Bot rows.
CREATE TABLE personal_bot_avatar_rollback_backup (
  owner_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  avatar jsonb NOT NULL,
  PRIMARY KEY (owner_id, bot_id)
);
REVOKE ALL ON personal_bot_avatar_rollback_backup FROM PUBLIC;

INSERT INTO personal_bot_avatar_rollback_backup (owner_id, bot_id, avatar)
SELECT owner_id, id, config->'avatar' FROM personal_bots WHERE config ? 'avatar';

UPDATE personal_bots
SET config = config - 'avatar', revision = revision + 1
WHERE config ? 'avatar';

ALTER TABLE personal_bots ADD CONSTRAINT personal_bot_avatar_rollback_no_avatar
  CHECK (NOT (config ? 'avatar'));
COMMIT;
