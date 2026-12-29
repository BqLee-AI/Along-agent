#!/usr/bin/env sh
# Initialize an empty development or CI database. Never migrate an existing one.
# CI sets DATABASE_URL; locally fall back to the B-line postgres (DB_PORT=55432).
set -eu

port="${DB_PORT:-55432}"
if [ -n "${DATABASE_URL:-}" ]; then
  dsn="$DATABASE_URL"
else
  dsn="postgresql://along:along@localhost:${port}/along"
fi

exec sh "$(dirname "$0")/../../infra/docker/bootstrap-db.sh" "$dsn"
