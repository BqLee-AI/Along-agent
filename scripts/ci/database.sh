#!/usr/bin/env bash
# PostgreSQL-only checks; native consumers run in the production image instead.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
scope="${CI_SCOPE:-full}"
if [[ "$scope" != api && "$scope" != api-tests ]]; then scope=full; fi
postgres="along-ci-postgres-$$"
cleanup() {
  local result=$?
  trap - EXIT
  docker rm -f "$postgres" >/dev/null 2>&1 || true
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Parallel schema-per-test isolation across 89+ migrations locks hundreds of
# relations per DROP/CREATE batch; PG16's default 64 hits 53200 under --parallel=4.
docker run -d --rm --name "$postgres" \
  -e POSTGRES_USER=along -e POSTGRES_PASSWORD=along -e POSTGRES_DB=along \
  -p 127.0.0.1::5432 postgres:16-alpine -c max_locks_per_transaction=256 >/dev/null
ready=false
for _ in {1..60}; do
  if docker exec "$postgres" pg_isready -h 127.0.0.1 -U along -d along >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
if [[ "$ready" != true ]]; then
  docker logs "$postgres"
  echo 'CI PostgreSQL did not become ready' >&2
  exit 1
fi
port="$(docker inspect --format '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}' "$postgres")"
export DATABASE_URL="postgresql://along:along@127.0.0.1:$port/along"
export BETTER_AUTH_SECRET=ci-only-secret-for-identity-tests
# Match the fixture rules used by the API when tests start it without injecting time.
export TZDB_VERSION=fixture-v1
sh scripts/db/apply.sh
if [[ "$scope" == api-tests ]]; then
  read -r -a api_tests <<< "${CI_API_TESTS:-}"
  if (( ${#api_tests[@]} == 0 )); then
    echo 'No API integration tests selected' >&2
    exit 1
  fi
  for test in "${api_tests[@]}"; do
    if [[ ! "$test" =~ ^apps/api/test/integration/[a-z0-9-]+\.test\.ts$ || ! -f "$test" ]]; then
      echo "Invalid selected API test: $test" >&2
      exit 1
    fi
  done
  bun test --parallel=4 --timeout 30000 "${api_tests[@]}"
  exit
fi
bun run test:scheduler
bun test --timeout 30000 ./apps/api/test/integration/tool-invocations-workspace.test.ts
bun scripts/check-migrations.mjs
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/db/verify-constraints.sql
if [[ "$scope" == full ]]; then
  bun --no-env-file test scripts/test/local-database.test.ts
fi
for sql in verify-conversation.sql d3-d5.test.sql conversation.test.sql verify-agent-support.sql agent-support.test.sql; do
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "scripts/db/$sql"
done
sh scripts/db/d3-concurrent.test.sh
mapfile -t runtime_tests < ci/runtime-tests.txt
runtime_names=(
  scheduler-fault.test.ts
  scheduler-schedule.test.ts
  tasks-cancel.test.ts
  scheduler-recovery.test.ts
  recurring-fence.test.ts
  tool-invocations-workspace.test.ts
)
for test in "${runtime_tests[@]}"; do runtime_names+=("${test##*/}"); done
ignore="$(IFS=,; echo "${runtime_names[*]}")"
bun test --parallel=4 --timeout 30000 \
  --path-ignore-patterns "**/test/integration/{$ignore}" ./apps/api/test/integration
