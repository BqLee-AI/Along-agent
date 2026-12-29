#!/usr/bin/env bash
# PG16 integration regression. Never connects to a host port or external database.
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD
if [[ -n ${MSYSTEM:-} ]]; then
  root=$(pwd -W)
  export MSYS_NO_PATHCONV=1
fi
pg="along-db-bootstrap-test-$$-$RANDOM"
image=postgres:16-alpine
container=$(docker run -d --rm --name "$pg" --network none \
  --mount "type=bind,source=$root,target=/app,readonly" \
  --env POSTGRES_USER=along --env POSTGRES_DB=along --env POSTGRES_PASSWORD=bootstrap-test-only \
  --env POSTGRES_INITDB_ARGS=--auth-host=scram-sha-256 \
  --health-cmd 'pg_isready -h 127.0.0.1 -U along -d along' --health-interval 1s "$image")
trap 'docker rm -fv "$container" >/dev/null' EXIT
for ((i=0; ; i++)); do
  if [[ $(docker inspect --format '{{.State.Health.Status}}' "$container") == healthy ]]; then break; fi
  if ((i == 15)); then docker logs "$container" >&2; exit 1; fi
  sleep 1
done

docker exec "$container" sh -ec '
  umask 077
  mkdir -p /run/db-keys
  printf "%064d" 1 > /run/db-keys/app
  printf "%064d" 2 > /run/db-keys/worker
'

in_db() {
  local database=$1
  shift
  docker exec -e PGDATABASE="$database" -e PGUSER=along -e PGHOST=127.0.0.1 \
    -e PGPASSWORD=bootstrap-test-only "$container" "$@"
}
query() { in_db "$1" psql -XAtq -v ON_ERROR_STOP=1 -c "$2"; }
bootstrap() {
  in_db "$1" env ALONG_VERIFY_ONLY="${2:-0}" sh /app/infra/docker/bootstrap-db.sh
}
apply() {
  in_db "$1" env DATABASE_URL="postgresql://along:bootstrap-test-only@127.0.0.1/$1" sh /app/scripts/db/apply.sh
}
expect_failure() {
  local expected=$1 output
  shift
  if output=$("$@" 2>&1) || [[ $output != *"$expected"* ]]; then
    printf 'Expected rejection containing %s; got:\n%s\n' "$expected" "$output" >&2
    exit 1
  fi
  if [[ $output == *"$(printf '%064d' 1)"* || $output == *"$(printf '%064d' 2)"* ]]; then
    echo 'Runtime password leaked in bootstrap output' >&2
    exit 1
  fi
}

# The previous release genuinely has schemas and a non-null pause row that 0010 drops.
query along 'CREATE DATABASE legacy'
in_db legacy sh -ec '
  cd /app
  q=$(printf "\\047")
  for file in infra/migrations/000[0-9]_*.sql; do
    base=${file##*/}
    digest=$(sha256sum "$file"); digest=${digest%% *}
    psql -Xq -v ON_ERROR_STOP=1 --single-transaction -f "$file" \
      -c "INSERT INTO schema_migrations(version, sha256) VALUES ($q${base%%_*}$q, $q$digest$q)" >/dev/null
  done
'
query legacy "INSERT INTO users (id, auth_email) VALUES ('00000000-0000-0000-0000-000000000001', 'migration-pause@example.test');
  INSERT INTO account_background_pauses (owner_id, paused_since, paused_until, updated_at)
  VALUES ('00000000-0000-0000-0000-000000000001', '2026-01-01Z', '2027-01-01Z', '2026-01-01Z')"
legacy_snapshot="SELECT row_to_json(p) FROM account_background_pauses p;
  SELECT row_to_json(m) FROM schema_migrations m ORDER BY version;
  SELECT count(*) FROM pg_attribute WHERE attrelid = 'users'::regclass AND attname = 'background_paused_since' AND NOT attisdropped"
before=$(query legacy "$legacy_snapshot")
expect_failure 'migration ledger does not match' bootstrap legacy
expect_failure 'requires an empty development database' apply legacy
[[ $(query legacy "$legacy_snapshot") == "$before" ]]

# Verify-only is fail-closed even before any runtime roles exist.
expect_failure 'Installed Along database is empty' bootstrap along 1
[[ -z $(query along "SELECT to_regclass('public.schema_migrations')") ]]

# A late migration error must roll back the tables, ledger and cluster-wide roles.
in_db along sh -ec '
  mkdir -p /tmp/along-broken/infra/docker
  cp -R /app/infra/db /app/infra/migrations /tmp/along-broken/infra/
  cp /app/infra/docker/bootstrap-db.sh /tmp/along-broken/infra/docker/
  q=$(printf "\\047")
  echo "DO \$\$ BEGIN RAISE EXCEPTION ${q}injected late migration error${q}; END \$\$;" > /tmp/along-broken/infra/migrations/9999_broken.sql
'
expect_failure 'ERROR:  injected late migration error' in_db along sh /tmp/along-broken/infra/docker/bootstrap-db.sh
[[ -z $(query along "SELECT to_regclass('public.schema_migrations')") ]]
[[ $(query along "SELECT count(*) FROM pg_roles WHERE rolname IN ('along_app','along_worker')") == 0 ]]

bootstrap along
# Verify each real file SHA independently, and compare ledger timestamps + SCRAM
# verifiers across a repeat to catch reapplying migrations or resetting passwords.
expected=$(for file in infra/migrations/*.sql; do
  base=${file##*/}
  digest=$(sha256sum "$file")
  printf '%s|%s\n' "${base%%_*}" "${digest%% *}"
done)
[[ $(query along 'SELECT version, sha256 FROM schema_migrations ORDER BY version') == "$expected" ]]
snapshot="SELECT row_to_json(m) FROM schema_migrations m ORDER BY version;
  SELECT rolpassword FROM pg_authid WHERE rolname IN ('along_app','along_worker') ORDER BY rolname"
before=$(query along "$snapshot")
bootstrap along 1
[[ $(query along "$snapshot") == "$before" ]]
expect_failure 'requires an empty development database' apply along
in_db along sh -ec 'printf "%064d" 3 > /run/db-keys/worker'
expect_failure 'Along worker role login or access failed' bootstrap along 1
[[ $(query along "$snapshot") == "$before" ]]
in_db along sh -ec 'printf "%064d" 2 > /run/db-keys/worker'

query along "INSERT INTO schema_migrations(version, sha256) VALUES ('9999', repeat('a', 64))"
expect_failure 'migration ledger does not match' bootstrap along
query along "DELETE FROM schema_migrations WHERE version = '9999'; UPDATE schema_migrations SET sha256 = repeat('a', 64) WHERE version = '0000'"
expect_failure 'migration ledger does not match' bootstrap along
[[ $(query along "SELECT sha256 = repeat('a', 64) FROM schema_migrations WHERE version = '0000'") == t ]]
digest=$(sha256sum infra/migrations/0000_baseline.sql)
query along "UPDATE schema_migrations SET sha256 = '${digest%% *}' WHERE version = '0000'; ALTER TABLE tasks NO FORCE ROW LEVEL SECURITY"
expect_failure 'Missing Along structure or RLS: tasks.owner_id' bootstrap along
query along 'ALTER TABLE tasks FORCE ROW LEVEL SECURITY; ALTER TABLE task_events DISABLE TRIGGER task_events_no_update_delete'
expect_failure 'Missing or disabled Along trigger: task_events.task_events_no_update_delete' bootstrap along
query along 'ALTER TABLE task_events ENABLE TRIGGER task_events_no_update_delete; DROP TABLE conversation_summaries'
expect_failure 'Missing Along structure or RLS: conversation_summaries.owner_id' bootstrap along
[[ -z $(query along "SELECT to_regclass('public.conversation_summaries')") ]]

query along 'SET client_min_messages TO warning; DROP SCHEMA public CASCADE; CREATE SCHEMA public'
expect_failure 'Installed Along database is empty' bootstrap along 1
[[ -z $(query along "SELECT to_regclass('public.schema_migrations')") ]]

query along 'CREATE DATABASE development'
apply development
[[ $(query development 'SELECT version, sha256 FROM schema_migrations ORDER BY version') == "$expected" ]]
printf '%s\n' 'Along database bootstrap regressions passed.'
