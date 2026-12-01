BEGIN;
LOCK TABLE personal_bots IN ACCESS EXCLUSIVE MODE;

-- Both the guard and the active backup must exist. Rename the backup instead
-- of dropping it, including entries for Bots deleted during the downgrade.
ALTER TABLE personal_bots DROP CONSTRAINT personal_bot_avatar_rollback_no_avatar;
ALTER TABLE personal_bot_avatar_rollback_backup RENAME TO personal_bot_avatar_rollback_archive;

DO $$
BEGIN
  IF EXISTS (
    SELECT FROM personal_bots AS bot
    JOIN personal_bot_avatar_rollback_archive AS backup
      ON (bot.owner_id, bot.id) = (backup.owner_id, backup.bot_id)
    WHERE bot.config ? 'avatar'
  ) THEN
    RAISE EXCEPTION 'refusing to overwrite an existing Bot avatar';
  END IF;
END;
$$;

-- Merge into the live version, retaining the downgraded API's text, grants,
-- and revision history; the restored avatar itself advances the revision.
UPDATE personal_bots AS bot
SET config = jsonb_set(bot.config, '{avatar}', backup.avatar), revision = bot.revision + 1
FROM personal_bot_avatar_rollback_archive AS backup
WHERE (bot.owner_id, bot.id) = (backup.owner_id, backup.bot_id);
COMMIT;
