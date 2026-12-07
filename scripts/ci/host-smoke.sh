#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
release_image="${1:?usage: host-smoke.sh <local-standalone-bun-release> [local-fixed-cangjie-release]}"
baseline_image="${2:-}"
token="along-host-$RANDOM-$$"
net=$token
pg=$token-pg
release=$token-ts
baseline=$token-cangjie
scripts=(
  host-worker-smoke.ts
  host-chat-smoke.ts
  host-waiting-followup-smoke.ts
  host-followup-smoke.ts
  host-account-smoke.ts
  host-product-smoke.ts
)
docker image inspect --format 'Standalone Bun release: {{.Id}}' "$release_image"
if [[ -n "$baseline_image" ]]; then
  docker image inspect --format 'Fixed Cangjie release: {{.Id}}' "$baseline_image"
fi
cleanup() {
  local result=$?
  if ((result != 0)); then
    docker logs "$release" >&2 || true
    docker logs "$baseline" >&2 || true
  fi
  docker unpause "$pg" >/dev/null 2>&1 || true
  docker rm -fv "$release" "$baseline" "$pg" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
network_options=()
if [[ -n "${ALONG_HOST_SMOKE_SUBNET:-}" ]]; then
  network_options+=(--subnet "$ALONG_HOST_SMOKE_SUBNET")
fi
docker network create "${network_options[@]}" "$net" >/dev/null
docker run -d --name "$pg" --network "$net" -e POSTGRES_USER=along \
  -e POSTGRES_PASSWORD=along -e POSTGRES_DB=along postgres:16-alpine >/dev/null
for ((i=0; ; i++)); do
  if docker exec "$pg" pg_isready -h 127.0.0.1 -U along -d along >/dev/null 2>&1; then break; fi
  if ((i == 30)); then exit 1; fi
  sleep 1
done
start_release() {
  local container=$1 image=$2 cangjie=$3
  docker run --pull never -d --name "$container" --network "$net" \
    -e ROLE=api -e TZDB_VERSION=fixture-v1 -e "ALONG_SMOKE_CANGJIE=$cangjie" \
    -e "DATABASE_URL=postgresql://along:along@$pg/along" \
    -e BETTER_AUTH_SECRET=isolated-test-only-host-probe "$image" >/dev/null
}

probe() {
  docker exec "$1" bun scripts/ci/host-smoke.mjs http://127.0.0.1:3000 "${2:-http}"
}

suite() {
  local container=$1
  probe "$container"
  docker exec "$container" bash -ec '
    tls=$(mktemp -d)
    trap "rm -rf \"$tls\"" EXIT
    openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
      -addext "subjectAltName=DNS:localhost" -keyout "$tls/key.pem" -out "$tls/cert.pem" >/dev/null 2>&1
    export ALONG_HOST_TLS_CERT="$tls/cert.pem" ALONG_HOST_TLS_KEY="$tls/key.pem"
    export NODE_EXTRA_CA_CERTS="$tls/cert.pem"
    command=(bun --no-env-file apps/api/dist/main.js)
    if [[ "$ALONG_SMOKE_CANGJIE" == 1 ]]; then command=(/app/host/bin/along-host); fi
    PORT=3001 "${command[@]}" &
    pid=$!
    result=0
    bun scripts/ci/host-smoke.mjs https://localhost:3001 || result=$?
    kill -TERM "$pid"
    wait "$pid"
    test "$result" = 0
    bun scripts/ci/host-run-smoke.ts
  '
  for script in "${scripts[@]}"; do
    if [[ "$script" == host-followup-smoke.ts ]]; then
      docker exec "$container" bun "scripts/ci/$script" --batch
    fi
    docker exec "$container" bun "scripts/ci/$script"
  done
}

start_release "$release" "$release_image" 0
suite "$release"

# Fail a real dependency without pausing or inspecting any process in the API container.
probe "$release" ready
docker pause "$pg" >/dev/null
probe "$release" database-paused
docker unpause "$pg" >/dev/null
probe "$release" ready
printf '%s\n' 'Readiness recovered after PostgreSQL resumed.'

consumers=("$release")
if [[ -n "$baseline_image" ]]; then
  start_release "$baseline" "$baseline_image" 1
  # Apply the same black-box assertions without rebuilding or changing the fixed runtime.
  for script in "${scripts[@]}" host-smoke.mjs host-smoke-fixtures.ts host-run-smoke.ts; do
    docker cp "scripts/ci/$script" "$baseline:/app/scripts/ci/$script"
  done
  suite "$baseline"
  consumers+=("$baseline")
fi

docker stop -t 5 "$pg" >/dev/null
for container in "${consumers[@]}"; do
  probe "$container" database-stopped
  docker stop -t 7 "$container" >/dev/null
  test "$(docker inspect "$container" --format '{{.State.ExitCode}}')" = 0
  printf '%s: dependency failure and clean SIGTERM passed.\n' "$container"
done
