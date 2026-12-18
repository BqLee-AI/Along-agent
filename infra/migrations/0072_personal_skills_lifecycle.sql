BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0072') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0071') THEN
    RAISE EXCEPTION '0071 must be applied before 0072';
  END IF;

  -- Soft-delete flag hides removed skills from catalog and Bot selection while keeping
  -- immutable personal_skill_revisions intact for historical message and Run audits.
  ALTER TABLE personal_skills ADD COLUMN deleted_at timestamptz;
  ALTER TABLE personal_skills
    ADD CONSTRAINT personal_skills_deleted_requires_disabled
    CHECK (deleted_at IS NULL OR disabled_at IS NOT NULL);

  -- Allow active <-> disabled toggling at the same revision, content updates only while active,
  -- and terminal soft-delete from either active or disabled state.
  CREATE OR REPLACE FUNCTION personal_skill_guard_state() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN
    IF NEW.id <> OLD.id OR NEW.owner_id <> OLD.owner_id OR OLD.deleted_at IS NOT NULL THEN
      RAISE EXCEPTION 'invalid personal skill transition';
    END IF;
    IF NEW.deleted_at IS NOT NULL THEN
      IF NEW.disabled_at IS NULL OR NEW.current_revision <> OLD.current_revision THEN
        RAISE EXCEPTION 'invalid personal skill transition';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.disabled_at IS NULL AND NEW.disabled_at IS NULL THEN
      IF NEW.current_revision <> OLD.current_revision + 1 THEN
        RAISE EXCEPTION 'invalid personal skill transition';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.disabled_at IS NULL AND NEW.disabled_at IS NOT NULL THEN
      IF NEW.current_revision <> OLD.current_revision THEN
        RAISE EXCEPTION 'invalid personal skill transition';
      END IF;
      RETURN NEW;
    END IF;
    IF OLD.disabled_at IS NOT NULL AND NEW.disabled_at IS NULL THEN
      IF NEW.current_revision <> OLD.current_revision THEN
        RAISE EXCEPTION 'invalid personal skill transition';
      END IF;
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'invalid personal skill transition';
  END;
  $$;

  INSERT INTO schema_migrations (version) VALUES ('0072');
END;
$migration$;
COMMIT;
