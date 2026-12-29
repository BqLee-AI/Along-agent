#!/bin/sh
set -eu
umask 077
export LC_ALL=C
cd "$(dirname "$0")/../.."

fail() { printf '%s\n' "$*" >&2; exit 1; }
psql_quiet() { psql -X -w -q -v ON_ERROR_STOP=1 "$@"; }

# A DSN is supplied only by scripts/db/apply.sh (fresh CI/development DBs).
case $# in
  0) mode=compose ;;
  1) mode=development ;;
  *) fail 'Usage: bootstrap-db.sh [development-dsn]' ;;
esac
verify_only=${ALONG_VERIFY_ONLY:-0}
if [ "$mode" = compose ]; then
  app_password=$(cat /run/db-keys/app)
  worker_password=$(cat /run/db-keys/worker)
  for password in "$app_password" "$worker_password"; do
    [ "${#password}" -eq 64 ] || fail 'Invalid Along database key file.'
    case $password in *[!0-9a-fA-F]*) fail 'Invalid Along database key file.' ;; esac
  done
fi

script=$(mktemp)
trap 'rm -f "$script"' EXIT
trap 'exit 1' HUP INT TERM

# The only ledger source is the unchanged set of migration files in this image.
expected=
for file in infra/migrations/*.sql; do
  [ -f "$file" ] || fail 'Along migration files are missing.'
  base=${file##*/}
  case $base in
    [0-9][0-9][0-9][0-9]_*.sql) ;;
    *) fail "Invalid Along migration filename: $base" ;;
  esac
  case $base in *[!a-zA-Z0-9_.-]*) fail "Invalid Along migration filename: $base" ;; esac
  if command -v sha256sum >/dev/null 2>&1; then
    digest=$(sha256sum "$file")
  else
    digest=$(shasum -a 256 "$file")
  fi
  expected="$expected${expected:+,}('${base%%_*}', '${digest%% *}')"
done

write_checks() {
  printf '\nWITH expected(version, sha256) AS (VALUES %s)\n' "$expected"
  cat <<'SQL'
SELECT (SELECT count(*) FROM expected) = (SELECT count(*) FROM public.schema_migrations)
  AND NOT EXISTS (
    SELECT FROM expected e FULL JOIN public.schema_migrations m USING (version)
    WHERE e.version IS NULL OR m.version IS NULL OR e.sha256 IS DISTINCT FROM m.sha256
  ) AS ledger_matches \gset
\if :ledger_matches
\else
  DO $$ BEGIN RAISE EXCEPTION 'Along migration ledger does not match this release'; END $$;
\endif

DO $$
DECLARE
  item record;
  role_name name;
BEGIN
  -- Installation, identity, chat, and scheduling dependencies needed at runtime.
  FOR item IN SELECT * FROM (VALUES
    ('schema_migrations', 'version', false),
    ('schema_migrations', 'sha256', false),
    ('schema_migrations', 'applied_at', false),
    ('installation_admin', 'singleton', false),
    ('auth_accounts', 'id', false),
    ('users', 'background_paused_since', false),
    ('sessions', 'id', false),
    ('model_providers', 'id', true),
    ('conversations', 'owner_id', true),
    ('conversation_summaries', 'owner_id', true),
    ('messages', 'owner_id', true),
    ('agent_runs', 'owner_id', true),
    ('run_checkpoints', 'owner_id', true),
    ('idempotency_keys', 'owner_id', true),
    ('approvals', 'owner_id', true),
    ('external_action_approvals', 'owner_id', true),
    ('tasks', 'owner_id', true),
    ('task_events', 'owner_id', true),
    ('task_leases', 'owner_id', true),
    ('outbox', 'owner_id', true)
  ) AS required(table_name, column_name, needs_rls)
  LOOP
    IF NOT EXISTS (
      SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid
      WHERE n.nspname = 'public' AND c.relname = item.table_name AND c.relkind IN ('r', 'p')
        AND a.attname = item.column_name AND a.attnum > 0 AND NOT a.attisdropped
        AND (NOT item.needs_rls OR (c.relrowsecurity AND c.relforcerowsecurity AND EXISTS (
          SELECT FROM pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'owner_isolation'
            AND p.polqual IS NOT NULL AND p.polwithcheck IS NOT NULL
        )))
    ) THEN
      RAISE EXCEPTION 'Missing Along structure or RLS: %.%', item.table_name, item.column_name;
    END IF;
  END LOOP;

  FOR item IN SELECT * FROM (VALUES
    ('tasks', 'tasks_creation_source_required', 'tasks_require_creation_source'),
    ('tasks', 'tasks_elapsed_basis_guard', 'tasks_guard_elapsed_basis'),
    ('tasks', 'tasks_frozen_fields_guard', 'tasks_guard_frozen_fields'),
    ('task_events', 'task_events_no_update_delete', 'task_events_reject_mutation'),
    ('run_checkpoints', 'run_checkpoints_no_update_delete', 'run_checkpoints_reject_mutation'),
    ('external_action_approvals', 'external_action_approval_guard', 'external_action_guard_approval'),
    ('idempotency_keys', 'idempotency_keys_no_mutation', 'idempotency_keys_guard_mutation')
  ) AS required(table_name, trigger_name, function_name)
  LOOP
    IF NOT EXISTS (
      SELECT FROM pg_trigger t
      WHERE t.tgrelid = to_regclass(format('public.%I', item.table_name))
        AND t.tgname = item.trigger_name AND NOT t.tgisinternal AND t.tgenabled IN ('O', 'A')
        AND t.tgfoid = to_regprocedure(format('public.%I()', item.function_name))
    ) THEN
      RAISE EXCEPTION 'Missing or disabled Along trigger: %.%', item.table_name, item.trigger_name;
    END IF;
  END LOOP;

  FOREACH role_name IN ARRAY ARRAY['along_app', 'along_worker']::name[]
  LOOP
    IF NOT EXISTS (
      SELECT FROM pg_roles r WHERE r.rolname = role_name
        AND r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication)
        AND r.rolbypassrls = (role_name = 'along_worker')
        AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member = r.oid)
    ) THEN
      RAISE EXCEPTION 'Unexpected Along role attributes: %', role_name;
    END IF;
    IF NOT has_schema_privilege(role_name, 'public', 'USAGE')
      OR has_schema_privilege(role_name, 'public', 'CREATE')
      OR NOT has_table_privilege(role_name, 'public.tasks', 'SELECT')
      OR NOT has_table_privilege(role_name, 'public.tasks', 'INSERT')
      OR NOT has_table_privilege(role_name, 'public.outbox', 'UPDATE')
    THEN
      RAISE EXCEPTION 'Unexpected Along runtime grants: %', role_name;
    END IF;
  END LOOP;
END $$;
SQL
}

# Generate the psql input before connecting so local I/O failures cannot leave a partial install.
{
  cat <<'SQL'
SET search_path TO public;
SELECT EXISTS (SELECT FROM pg_namespace WHERE nspname = 'public')
  AND NOT EXISTS (
    SELECT FROM pg_namespace
    WHERE nspname NOT IN ('public', 'information_schema') AND nspname !~ '^pg_'
  ) AND NOT EXISTS (
    SELECT FROM pg_extension WHERE extname <> 'plpgsql'
  ) AND NOT EXISTS (
    SELECT FROM pg_depend d JOIN pg_namespace n ON n.oid = d.refobjid
    WHERE d.refclassid = 'pg_namespace'::regclass AND n.nspname = 'public'
  ) AS empty_db,
  NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN ('along_app', 'along_worker')) AS no_runtime_roles
\gset
SQL
  if [ "$mode" = development ]; then
    cat <<'SQL'
\if :empty_db
\else
  DO $$ BEGIN RAISE EXCEPTION 'apply.sh requires an empty development database'; END $$;
\endif
BEGIN;
SQL
  else
    if [ "$verify_only" = 1 ]; then
      printf '\\set verify_only true\n'
    else
      printf '\\set verify_only false\n'
    fi
    cat <<'SQL'
\if :empty_db
  \if :verify_only
    DO $$ BEGIN RAISE EXCEPTION 'Installed Along database is empty; refusing to initialize'; END $$;
  \endif
  \if :no_runtime_roles
  \else
    DO $$ BEGIN RAISE EXCEPTION 'Empty Along database has existing runtime roles; refusing to initialize'; END $$;
  \endif
  BEGIN;
  \i infra/db/init-roles.sql
  SET LOCAL password_encryption TO 'scram-sha-256';
  \password along_app
  \password along_worker
\else
  BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SQL
    write_checks
    cat <<'SQL'
  COMMIT;
  \quit
\endif
SQL
  fi
  for file in infra/migrations/*.sql; do
    printf '\\i %s\n' "$file"
  done
  printf 'INSERT INTO public.schema_migrations (version, sha256) VALUES %s;\n' "$expected"
  if [ "$mode" = compose ]; then write_checks; fi
  printf 'COMMIT;\n'
} > "$script"

# Keep one session lock across classification and the entire transaction. The lock
# releases automatically on success, errors, or a disconnected bootstrap client.
lock='SELECT pg_advisory_lock(518, 0)'
if [ "$mode" = development ]; then
  psql_quiet -d "$1" -c "$lock" -f "$script" >/dev/null
  echo 'Along development database initialized.'
else
  # psql's \password encrypts client-side, avoiding plaintext SQL and password logs.
  if ! printf '%s\n' "$app_password" "$app_password" "$worker_password" "$worker_password" |
    psql_quiet -c "$lock" -f "$script" >/dev/null; then
    fail 'Along database bootstrap refused. Stop writes and restore a matching backup; automatic upgrades and repairs are not supported.'
  fi
  probe='SELECT 1 FROM public.tasks LIMIT 0'
  PGREQUIREAUTH=scram-sha-256 PGPASSWORD=$app_password psql_quiet -U along_app -c "$probe" >/dev/null ||
    fail 'Along application role login or access failed.'
  PGREQUIREAUTH=scram-sha-256 PGPASSWORD=$worker_password psql_quiet -U along_worker -c "$probe" >/dev/null ||
    fail 'Along worker role login or access failed.'
  echo 'Along database is ready.'
fi
