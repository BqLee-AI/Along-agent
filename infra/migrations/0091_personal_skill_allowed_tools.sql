-- A declaration belongs to its immutable revision. Leave historic rows NULL:
-- older imports did not persist declarations, so we cannot reconstruct them.
BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0091') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0090') THEN
    RAISE EXCEPTION '0090 must be applied before 0091';
  END IF;

  ALTER TABLE personal_skill_revisions ADD COLUMN allowed_tools text[];

  -- The application creates new immutable revisions; workers only read them.
  -- Revoke the broad bootstrap grants rather than merely adding narrower ones.
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    REVOKE ALL ON personal_skill_revisions FROM along_app;
    GRANT SELECT, INSERT ON personal_skill_revisions TO along_app;
  END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    REVOKE ALL ON personal_skill_revisions FROM along_worker;
    GRANT SELECT ON personal_skill_revisions TO along_worker;
  END IF;
  INSERT INTO schema_migrations (version) VALUES ('0091');
END;
$migration$;
COMMIT;
