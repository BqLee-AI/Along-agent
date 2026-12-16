#!/usr/bin/env bash
# Runs the real-browser Playwright Web E2E journeys against PostgreSQL 16 + API + Next.js.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"

postgres="along-ci-web-e2e-postgres-$$"
report_dir="$(mktemp -d)"
report_file="$report_dir/web-e2e-junit.xml"
cleanup() {
  local result=$?
  trap - EXIT
  rm -rf "$report_dir" >/dev/null 2>&1 || true
  docker rm -f "$postgres" >/dev/null 2>&1 || true
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

docker run -d --rm --name "$postgres" \
  -e POSTGRES_USER=along -e POSTGRES_PASSWORD=along -e POSTGRES_DB=along \
  -p 127.0.0.1::5432 postgres:16-alpine >/dev/null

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
  echo 'Web E2E PostgreSQL did not become ready' >&2
  exit 1
fi

port="$(docker inspect --format '{{(index (index .NetworkSettings.Ports "5432/tcp") 0).HostPort}}' "$postgres")"
export DATABASE_URL="postgresql://along:along@127.0.0.1:$port/along"
export BETTER_AUTH_SECRET=ci-only-secret-for-web-e2e-tests
export TZDB_VERSION=fixture-v1

bun run build:api
bun run --bun --filter @along/web build
bun test --timeout 90000 --reporter=junit --reporter-outfile="$report_file" ./apps/web/e2e
node scripts/ci/verify-web-e2e-report.mjs "$report_file"
