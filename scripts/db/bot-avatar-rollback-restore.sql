BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
LOCK TABLE users, personal_bots IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF (SELECT max(version) FROM schema_migrations) IS DISTINCT FROM '0048'
     OR (SELECT count(*) FROM schema_migrations WHERE version IN ('0046', '0047', '0048')) <> 3
     OR EXISTS (SELECT FROM schema_migrations WHERE version !~ '^[0-9]{4}$') THEN
    RAISE EXCEPTION 'avatar restore requires the exact 0048 database after applying original 0047 and 0048';
  END IF;
  IF EXISTS (
    SELECT FROM users AS account
    JOIN account_avatar_rollback_backup AS backup ON account.id = backup.user_id
    WHERE account.avatar IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'refusing to overwrite an existing account avatar';
  END IF;
  IF EXISTS (
    SELECT FROM personal_bots AS bot
    JOIN personal_bot_avatar_rollback_backup AS backup
      ON (bot.owner_id, bot.id) = (backup.owner_id, backup.bot_id)
    WHERE bot.config ? 'avatar'
  ) THEN
    RAISE EXCEPTION 'refusing to overwrite an existing Bot avatar';
  END IF;
END;
$$;

-- Merge only avatar values. Leave account profile fields and access state,
-- and Bot text and grants, as last written by the downgraded application.
UPDATE users AS account
SET avatar = backup.avatar
FROM account_avatar_rollback_backup AS backup
WHERE account.id = backup.user_id;

-- Bot avatar changes invalidate stale edits just as an ordinary save would.
UPDATE personal_bots AS bot
SET config = jsonb_set(bot.config, '{avatar}', backup.avatar), revision = bot.revision + 1
FROM personal_bot_avatar_rollback_backup AS backup
WHERE (bot.owner_id, bot.id) = (backup.owner_id, backup.bot_id);

-- Retain both backups, including any entries for rows no longer present.
ALTER TABLE personal_bot_avatar_rollback_backup RENAME TO personal_bot_avatar_rollback_archive;
ALTER TABLE account_avatar_rollback_backup RENAME TO account_avatar_rollback_archive;
COMMIT;
