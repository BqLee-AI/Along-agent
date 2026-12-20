BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0079') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0078') THEN
    RAISE EXCEPTION '0078 must be applied before 0079';
  END IF;

  CREATE TABLE cloud_workspaces (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    label text NOT NULL,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (owner_id,id)
  );
  CREATE UNIQUE INDEX cloud_workspaces_active_label_idx ON cloud_workspaces (owner_id,label) WHERE status='active';

  CREATE TABLE cloud_workspace_files (
    id uuid PRIMARY KEY,
    workspace_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    relative_path text NOT NULL CHECK (
      relative_path !~ '(^|/)([.]{1,2})?(/|$)'
      AND relative_path !~ '[[:cntrl:]]'
      AND position(chr(92) in relative_path) = 0
    ),
    object_id uuid NOT NULL UNIQUE,
    version_sha256 text NOT NULL,
    byte_size bigint NOT NULL CHECK (byte_size >= 0),
    revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (workspace_id,relative_path),
    FOREIGN KEY (owner_id,workspace_id) REFERENCES cloud_workspaces (owner_id,id) ON DELETE CASCADE,
    FOREIGN KEY (owner_id,object_id) REFERENCES stored_objects (owner_id,id)
  );
  CREATE INDEX cloud_workspace_files_owner_path_idx ON cloud_workspace_files (owner_id,workspace_id,relative_path);

  ALTER TABLE cloud_workspaces ENABLE ROW LEVEL SECURITY;
  ALTER TABLE cloud_workspaces FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON cloud_workspaces
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  ALTER TABLE cloud_workspace_files ENABLE ROW LEVEL SECURITY;
  ALTER TABLE cloud_workspace_files FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON cloud_workspace_files
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_workspaces, cloud_workspace_files TO along_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON cloud_workspaces, cloud_workspace_files TO along_worker;
  END IF;
  INSERT INTO schema_migrations(version) VALUES ('0079');
END;
$migration$;
COMMIT;
