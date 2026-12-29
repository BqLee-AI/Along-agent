#!/bin/sh
set -eu
# Secrets stay out of Compose interpolation, image history and command arguments.
cd /run/db-keys
app=$(cat app)
worker=$(cat worker)
export APP_DATABASE_URL="postgresql://along_app:$app@postgres/along"
export WORKER_DATABASE_URL="postgresql://along_worker:$worker@postgres/along"
BETTER_AUTH_SECRET=$(cat auth)
ALONG_LOCAL_MODEL_PROXY_TOKEN=$(cat /proxy/token)
export ALONG_LOCAL_MODEL_PROXY_TOKEN
MODEL_PROVIDER_ENCRYPTION_KEY=$(cat model)
SANDBOX_RUNNER_AUTH_SECRET=$(cat sandbox)
OBJECT_STORAGE_SECRET_ACCESS_KEY=$(cat storage)
export BETTER_AUTH_SECRET MODEL_PROVIDER_ENCRYPTION_KEY SANDBOX_RUNNER_AUTH_SECRET OBJECT_STORAGE_SECRET_ACCESS_KEY
export IDENTITY_KEYRING_FILE=/run/db-keys/identity.json
cd /app
if [ "$#" -eq 0 ]; then
  exec bun --no-env-file apps/api/src/main.ts
fi
exec bun --no-env-file apps/api/src/bin/maintain-account.ts "$@"
