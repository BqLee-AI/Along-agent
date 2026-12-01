BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
LOCK TABLE users, personal_bots IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF (SELECT max(version) FROM schema_migrations) IS DISTINCT FROM '0048'
     OR (SELECT count(*) FROM schema_migrations WHERE version IN ('0046', '0047', '0048')) <> 3
     OR EXISTS (SELECT FROM schema_migrations WHERE version !~ '^[0-9]{4}$') THEN
    RAISE EXCEPTION 'avatar rollback requires the exact 0048 database, with 0046 and 0047 applied';
  END IF;
  IF to_regclass('personal_bot_avatar_rollback_archive') IS NOT NULL
     OR to_regclass('account_avatar_rollback_archive') IS NOT NULL THEN
    RAISE EXCEPTION 'rename both previous avatar rollback archives before preparing another';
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
CREATE TABLE account_avatar_rollback_backup (
  user_id uuid PRIMARY KEY,
  avatar text NOT NULL
);
REVOKE ALL ON account_avatar_rollback_backup FROM PUBLIC;

INSERT INTO personal_bot_avatar_rollback_backup (owner_id, bot_id, avatar)
SELECT owner_id, id, config->'avatar' FROM personal_bots WHERE config ? 'avatar';
INSERT INTO account_avatar_rollback_backup (user_id, avatar)
SELECT id, avatar FROM users WHERE avatar IS NOT NULL;

-- Restore the 0046 layout in reverse migration order; do not cascade into
-- unknown objects. Only remove the migration stamps once the inverse DDL has succeeded.
ALTER TABLE users DROP CONSTRAINT users_avatar_check, DROP COLUMN avatar;

UPDATE personal_bots
SET config = config - 'avatar', revision = revision + 1
WHERE config ? 'avatar';

ALTER TABLE personal_bots DROP CONSTRAINT personal_bot_config_shape,
  ADD CONSTRAINT personal_bot_config_shape CHECK (personal_bot_skill_config_valid(config));

DELETE FROM schema_migrations WHERE version IN ('0047', '0048');
COMMIT;
