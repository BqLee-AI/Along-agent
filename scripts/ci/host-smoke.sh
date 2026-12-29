#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
release_image="${1:?usage: host-smoke.sh <local-standalone-bun-release>}"
[[ $# -eq 1 ]]
token="along-host-$RANDOM-$$"
net=$token
pg=$token-pg
release=$token-ts
docker image inspect --format 'Standalone Bun release: {{.Id}}' "$release_image"
cleanup() {
  local result=$?
  if ((result != 0)); then
    docker logs "$release" >&2 || true
  fi
  docker unpause "$pg" >/dev/null 2>&1 || true
  docker rm -fv "$release" "$pg" >/dev/null 2>&1 || true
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
for f in infra/migrations/*.sql; do
  docker exec -i "$pg" psql -v ON_ERROR_STOP=1 --single-transaction -U along -d along < "$f" >/dev/null
done

docker run --pull never -d --name "$release" --network "$net" \
  -e ROLE=api -e TZDB_VERSION=fixture-v1 \
  -e "DATABASE_URL=postgresql://along:along@$pg/along" \
  -e BETTER_AUTH_SECRET=isolated-test-only-host-probe "$release_image" >/dev/null

probe() {
  docker exec "$1" bun scripts/ci/host-smoke.mjs http://127.0.0.1:3000 "${2:-http}"
}

# HTTP black-box readiness, request-id, and unfinished upload rejection.
probe "$release"

# TLS black-box probe + minimal ROLE=worker boot & clean SIGTERM exit inside release image.
docker exec "$release" bash -ec '
  tls=$(mktemp -d)
  trap "rm -rf \"$tls\"" EXIT
  openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost \
    -addext "subjectAltName=DNS:localhost" -keyout "$tls/key.pem" -out "$tls/cert.pem" >/dev/null 2>&1
  export ALONG_HOST_TLS_CERT="$tls/cert.pem" ALONG_HOST_TLS_KEY="$tls/key.pem"
  export NODE_EXTRA_CA_CERTS="$tls/cert.pem"
  PORT=3001 bun --no-env-file apps/api/src/main.ts &
  pid=$!
  result=0
  bun scripts/ci/host-smoke.mjs https://localhost:3001 || result=$?
  kill -TERM "$pid"
  wait "$pid"
  test "$result" = 0

  # main.ts registers SIGTERM only after async startup. A live PID is not readiness.
  ROLE=worker READY_FILE="$tls/worker-ready" bun --no-env-file -e "
    await import(\"./apps/api/src/main.ts\");
    await Bun.write(process.env.READY_FILE, \"ready\");
  " &
  worker_pid=$!
  for ((i=0; ; i++)); do
    [[ -s "$tls/worker-ready" ]] && break
    if ! kill -0 "$worker_pid" 2>/dev/null; then
      echo "Worker exited before startup completed" >&2
      exit 1
    fi
    if ((i == 300)); then echo "Worker startup timed out" >&2; exit 1; fi
    sleep 0.1
  done
  kill -TERM "$worker_pid"
  wait "$worker_pid" || { status=$?; echo "Worker SIGTERM exit: $status" >&2; exit "$status"; }
'
printf '%s\n' 'TLS probe and ROLE=worker boot/SIGTERM passed.'

# Fail a real dependency without pausing or inspecting any process in the API container.
probe "$release" ready
docker pause "$pg" >/dev/null
probe "$release" database-paused
docker unpause "$pg" >/dev/null
probe "$release" ready
printf '%s\n' 'Readiness recovered after PostgreSQL resumed.'

docker stop -t 5 "$pg" >/dev/null
probe "$release" database-stopped
docker stop -t 7 "$release" >/dev/null
test "$(docker inspect "$release" --format '{{.State.ExitCode}}')" = 0
printf '%s: dependency failure and clean SIGTERM passed.\n' "$release"
