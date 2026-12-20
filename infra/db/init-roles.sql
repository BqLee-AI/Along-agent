-- Run once per cluster as an administrator, in the application database and schema.
-- No shared passwords: provision login credentials separately. Default privileges
-- apply only to future objects created by the role executing this bootstrap.
DO $$
DECLARE
  target_schema name := current_schema();
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_app') THEN
    CREATE ROLE along_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS LOGIN;
  ELSE
    ALTER ROLE along_app NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS LOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'along_worker') THEN
    CREATE ROLE along_worker NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS LOGIN;
  ELSE
    ALTER ROLE along_worker NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS LOGIN;
  END IF;

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO along_app, along_worker', target_schema);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO along_app, along_worker', target_schema);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO along_app, along_worker', target_schema);
  EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO along_app, along_worker', target_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO along_app, along_worker', target_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO along_app, along_worker', target_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT EXECUTE ON FUNCTIONS TO along_app, along_worker', target_schema);
END $$;
