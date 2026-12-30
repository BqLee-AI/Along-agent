#!/usr/bin/env bash
# PostgreSQL checks; only the storage suites also get a disposable S3 endpoint.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
scope="${CI_SCOPE:-full}"
if [[ "$scope" != api && "$scope" != api-tests ]]; then scope=full; fi

storage_tests=(
  apps/api/test/integration/object-storage.test.ts
  apps/api/test/integration/cloud-workspaces.test.ts
)
pg_tests=()
if [[ "$scope" == api-tests ]]; then
  read -r -a api_tests <<< "${CI_API_TESTS:-}"
  if (( ${#api_tests[@]} == 0 )); then
    echo 'No API integration tests selected' >&2
    exit 1
  fi
  selected_storage=()
  for test in "${api_tests[@]}"; do
    if [[ ! "$test" =~ ^apps/api/test/integration/[a-z0-9-]+\.test\.ts$ || ! -f "$test" ]]; then
      echo "Invalid selected API test: $test" >&2
      exit 1
    fi
    if [[ " ${storage_tests[*]} " == *" $test "* ]]; then
      selected_storage+=("$test")
    else
      pg_tests+=("./$test")
    fi
  done
else
  selected_storage=("${storage_tests[@]}")
fi

postgres="along-ci-postgres-$$"
storage=''
storage_dir=''
storage_pid=''
cleanup() {
  local result=$?
  trap - EXIT
  trap '' INT TERM
  if [[ -n "$storage_pid" ]]; then kill "$storage_pid" 2>/dev/null || true; fi
  if [[ -n "$storage" ]]; then docker rm -fv "$storage" >/dev/null 2>&1 || true; fi
  docker rm -fv "$postgres" >/dev/null 2>&1 || true
  if [[ -n "$storage_pid" ]]; then wait "$storage_pid" 2>/dev/null || true; fi
  if [[ -n "$storage_dir" ]]; then rm -rf "$storage_dir"; fi
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

run_storage_tests() {
  local image secret endpoint storage_ready=false status=0
  local bucket=along-ci access_key=along-ci
  # Neither shell tracing nor a failing test may print credentials or signed URLs.
  set +x
  image="$(docker compose --env-file /dev/null -f compose.yaml \
    config --no-interpolate --no-env-resolution --format json | bun --no-env-file -e '
    const image = (await Bun.stdin.json()).services.storage.image;
    if (!/@sha256:[0-9a-f]{64}$/.test(image)) throw new Error("The deployment storage image must be pinned");
    console.log(image);
  ')"
  storage_dir="$(mktemp -d)"
  secret="$(bun --no-env-file -e 'console.log(crypto.randomUUID().replaceAll("-", ""))')"
  printf '{"identities":[{"name":"ci","credentials":[{"accessKey":"%s","secretKey":"%s"}],"actions":["Read:%s","Write:%s","List:%s"]}]}\n' \
    "$access_key" "$secret" "$bucket" "$bucket" "$bucket" > "$storage_dir/config.json"
  storage="along-ci-storage-$$"
  docker create --name "$storage" -p 127.0.0.1::8333 "$image" \
    mini -dir=/data "-bucket=$bucket" -s3.config=/ci-config.json \
    -s3.iam=false -admin.ui=false -webdav=false -mq.broker=false >/dev/null
  docker cp "$storage_dir/config.json" "$storage:/ci-config.json"
  docker start "$storage" >/dev/null
  for _ in {1..60}; do
    if docker exec "$storage" wget -qO- http://127.0.0.1:8333/readyz >/dev/null 2>&1; then
      storage_ready=true
      break
    fi
    sleep 1
  done
  if [[ "$storage_ready" != true ]]; then
    echo 'CI object storage did not become ready' >&2
    return 1
  fi
  endpoint="http://127.0.0.1:$(docker inspect --format '{{(index (index .NetworkSettings.Ports "8333/tcp") 0).HostPort}}' "$storage")"
  OBJECT_STORAGE_ENDPOINT="$endpoint" OBJECT_STORAGE_PUBLIC_ENDPOINT="$endpoint" \
    OBJECT_STORAGE_REGION=us-east-1 OBJECT_STORAGE_FORCE_PATH_STYLE=true \
    OBJECT_STORAGE_BUCKET="$bucket" OBJECT_STORAGE_ACCESS_KEY_ID="$access_key" \
    OBJECT_STORAGE_SECRET_ACCESS_KEY="$secret" WORKSPACE_BACKEND=cloud \
    bun --no-env-file test --timeout 30000 --reporter=junit \
    --reporter-outfile "$storage_dir/junit.xml" "${@/#/./}" >/dev/null 2>&1 &
  storage_pid=$!
  wait "$storage_pid" || status=$?
  storage_pid=''
  if (( status != 0 )); then
    echo "CI storage test process exited with status $status" >&2
  fi
  bun --no-env-file -e '
    import { basename } from "node:path";
    import { verifyJunit } from "./scripts/ci/verify-junit.mjs";
    const [, report, ...files] = process.argv;
    try {
      const { total } = verifyJunit(await Bun.file(report).text(), files.map((file) => basename(file)), "storage tests", true);
      console.log(`Storage tests: ${total} passed across ${files.length} selected files (0 skipped, 0 failed).`);
    } catch (error) {
      console.error(`CI storage test verification failed: ${error.message}`);
      process.exitCode = 1;
    }
  ' "$storage_dir/junit.xml" "$@"
  return "$status"
}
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
# apply.sh requires an empty database and doesn't provision cluster roles.
# Create them before any test can clone a role-less template.
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f infra/db/init-roles.sql
if [[ "$scope" == api-tests ]]; then
  if (( ${#pg_tests[@]} > 0 )); then
    bun --no-env-file test --parallel=4 --timeout 30000 "${pg_tests[@]}"
  fi
else
  bun --no-env-file run test:scheduler
  bun --no-env-file test --timeout 30000 ./apps/api/test/integration/tool-invocations-workspace.test.ts
  bun --no-env-file scripts/check-migrations.mjs
  for sql in d3-d5.test.sql conversation.test.sql agent-support.test.sql; do
    psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "scripts/db/$sql"
  done
  sh scripts/db/d3-concurrent.test.sh
  mapfile -t runtime_tests < ci/runtime-tests.txt
  mapfile -t scheduler_tests < ci/scheduler-tests.txt
  separate=(tool-invocations-workspace.test.ts)
  for file in "${runtime_tests[@]}" "${scheduler_tests[@]}" "${storage_tests[@]}"; do
    name="${file##*/}"
    separate+=("${name%$'\r'}")
  done
  ignore="$(IFS=,; echo "${separate[*]}")"
  bun --no-env-file test --parallel=4 --timeout 30000 \
    --path-ignore-patterns "**/test/integration/{$ignore}" ./apps/api/test/integration
fi
if (( ${#selected_storage[@]} > 0 )); then
  run_storage_tests "${selected_storage[@]}"
fi
