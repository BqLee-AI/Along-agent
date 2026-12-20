BEGIN;
LOCK TABLE schema_migrations IN EXCLUSIVE MODE;
DO $migration$
BEGIN
  IF EXISTS (SELECT FROM schema_migrations WHERE version = '0078') THEN RETURN; END IF;
  IF NOT EXISTS (SELECT FROM schema_migrations WHERE version = '0077') THEN
    RAISE EXCEPTION '0077 must be applied before 0078';
  END IF;

  CREATE TABLE stored_objects (
    id uuid PRIMARY KEY,
    owner_id uuid NOT NULL,
    category text NOT NULL CHECK (category IN ('avatar','attachment','workspace_file','browser_artifact','proactive_draft','standing_draft')),
    storage_key text NOT NULL UNIQUE,
    original_filename text,
    content_type text NOT NULL,
    byte_size bigint NOT NULL CHECK (byte_size >= 0),
    sha256 text NOT NULL,
    etag text,
    status text NOT NULL CHECK (status IN ('pending','committed','deleted')),
    bound boolean NOT NULL DEFAULT false,
    expires_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    committed_at timestamptz,
    deleted_at timestamptz,
    purged_at timestamptz,
    UNIQUE (owner_id,id)
  );
  CREATE INDEX stored_objects_owner_status_category_idx ON stored_objects (owner_id,status,category);
  CREATE INDEX stored_objects_pending_idx ON stored_objects (status,expires_at) WHERE status='pending';
  CREATE INDEX stored_objects_deleted_idx ON stored_objects (status,deleted_at) WHERE status='deleted';

  CREATE TABLE owner_storage_usage (
    owner_id uuid PRIMARY KEY,
    committed_bytes bigint NOT NULL DEFAULT 0 CHECK (committed_bytes >= 0),
    pending_bytes bigint NOT NULL DEFAULT 0 CHECK (pending_bytes >= 0),
    object_count integer NOT NULL DEFAULT 0 CHECK (object_count >= 0),
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  ALTER TABLE browser_use_artifacts
    ALTER COLUMN content DROP NOT NULL,
    ADD COLUMN object_id uuid REFERENCES stored_objects (id),
    ADD CONSTRAINT browser_use_artifacts_content_or_object_check CHECK (content IS NOT NULL OR object_id IS NOT NULL);
  ALTER TABLE proactive_drafts
    ALTER COLUMN content DROP NOT NULL,
    ADD COLUMN object_id uuid,
    ADD CONSTRAINT proactive_drafts_object_fkey FOREIGN KEY (owner_id,object_id) REFERENCES stored_objects (owner_id,id),
    ADD CONSTRAINT proactive_drafts_content_or_object_check CHECK (content IS NOT NULL OR object_id IS NOT NULL);
  ALTER TABLE standing_task_drafts
    ALTER COLUMN content DROP NOT NULL,
    ADD COLUMN object_id uuid,
    ADD CONSTRAINT standing_task_drafts_object_fkey FOREIGN KEY (owner_id,object_id) REFERENCES stored_objects (owner_id,id),
    ADD CONSTRAINT standing_task_drafts_content_or_object_check CHECK (content IS NOT NULL OR object_id IS NOT NULL);

  ALTER TABLE stored_objects ENABLE ROW LEVEL SECURITY;
  ALTER TABLE stored_objects FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON stored_objects
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  ALTER TABLE owner_storage_usage ENABLE ROW LEVEL SECURITY;
  ALTER TABLE owner_storage_usage FORCE ROW LEVEL SECURITY;
  CREATE POLICY owner_isolation ON owner_storage_usage
    USING (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid)
    WITH CHECK (owner_id = NULLIF(current_setting('app.current_owner_id', true), '')::uuid);
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_app') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON stored_objects, owner_storage_usage TO along_app;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'along_worker') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON stored_objects, owner_storage_usage TO along_worker;
  END IF;
  INSERT INTO schema_migrations(version) VALUES ('0078');
END;
$migration$;
COMMIT;
