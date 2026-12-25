#!/usr/bin/env sh
# Apply migrations in sorted order and record (version, sha256) in schema_migrations.
# CI sets DATABASE_URL; locally fall back to the B-line postgres (DB_PORT=55432).
set -eu

port="${DB_PORT:-55432}"
if [ -n "${DATABASE_URL:-}" ]; then
  dsn="$DATABASE_URL"
else
  dsn="postgresql://along:along@localhost:${port}/along"
fi

dir="$(dirname "$0")/../../infra/migrations"
count=0
for f in "$dir"/*.sql; do
  base="$(basename "$f")"
  version="${base%%_*}"
  if command -v sha256sum >/dev/null 2>&1; then
    digest="$(sha256sum "$f" | awk '{print $1}')"
  else
    digest="$(shasum -a 256 "$f" | awk '{print $1}')"
  fi
  echo "== applying $base"
  {
    cat "$f"
    printf "\nINSERT INTO schema_migrations (version, sha256) VALUES ('%s', '%s') ON CONFLICT (version) DO UPDATE SET sha256 = EXCLUDED.sha256 WHERE schema_migrations.sha256 IS NULL;\n" "$version" "$digest"
  } | psql "$dsn" -v ON_ERROR_STOP=1 --single-transaction
  count=$((count + 1))
done
echo "applied $count migration(s)"
