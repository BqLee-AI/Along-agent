#!/usr/bin/env bash
# Own the current-tree images. Each consumer owns its database and containers.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
mode="${1:-all}"
if (( $# > 2 )) || [[ "$mode" != all && ( "$mode" != contracts || $# -gt 1 ) ]]; then
  echo 'Usage: bash scripts/ci/runtime.sh [all [local-fixed-cangjie-release]|contracts]' >&2
  exit 1
fi
if [[ "$(uname -s)" != Linux || "$(uname -m)" != x86_64 ]]; then
  echo 'Runtime checks require Linux x64 Docker; on Windows use WSL.' >&2
  exit 1
fi
owned="$(mktemp -d "${TMPDIR:-/tmp}/along-runtime.XXXXXX")"
release_image="along-release:$(basename "$owned")"
comparator_image="along-native-comparator:$(basename "$owned")"
pids=()
cleanup() {
  local result=$?
  trap - EXIT
  for pid in "${pids[@]}"; do
    if kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid" 2>/dev/null || true; fi
  done
  for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || true; done
  for image in "$release_image" "$comparator_image"; do
    if docker image inspect "$image" >/dev/null 2>&1; then
      docker image rm "$image" >/dev/null || result=1
    fi
  done
  rmdir "$owned" || result=1
  exit "$result"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
build_image() {
  local target=$1 image=$2
  echo "== current-tree $target image build =="
  if [[ -n "${CI_DOCKER_CACHE:-}" ]]; then
    local cache="$CI_DOCKER_CACHE/$target"
    local cache_args=()
    if [[ -f "$cache/index.json" ]]; then
      cache_args+=(--cache-from "type=local,src=$cache")
    fi
    docker buildx build --load --target "$target" --tag "$image" --file infra/docker/Dockerfile \
      "${cache_args[@]}" --cache-to "type=local,dest=$cache-next,mode=max" .
    rm -rf "$cache"
    mv "$cache-next" "$cache"
  else
    docker build --target "$target" --tag "$image" --file infra/docker/Dockerfile .
  fi
}

if [[ "$mode" == all ]]; then
  build_image release "$release_image"
fi
build_image native-comparator "$comparator_image"
bash scripts/ci/contracts.sh "$comparator_image" &
pids+=("$!")
if [[ "$mode" == all ]]; then
  bash scripts/ci/host-smoke.sh "$release_image" "${@:2}" &
  pids+=("$!")
  env -u DATABASE_URL -u TZDB_VERSION \
    COMPOSE_PROJECT_NAME="along-ci-smoke-$(basename "$owned" | tr '[:upper:].' '[:lower:]-')" \
    bash scripts/ci/compose-smoke.sh "$release_image" &
  pids+=("$!")
fi
result=0
for pid in "${pids[@]}"; do
  if ! wait "$pid"; then result=1; fi
done
pids=()
exit "$result"
