#!/usr/bin/env bash
# Own the current-tree images. Each consumer owns its database and containers.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$root"
mode="${1:-all}"
if (( $# > 1 )) || [[ "$mode" != all && "$mode" != contracts ]]; then
  echo 'Usage: bash scripts/ci/runtime.sh [all|contracts]' >&2
  exit 1
fi
if [[ "$(uname -s)" != Linux || "$(uname -m)" != x86_64 ]]; then
  echo 'Runtime checks require Linux x64 Docker; on Windows use WSL.' >&2
  exit 1
fi
owned="$(mktemp -d "${TMPDIR:-/tmp}/along-runtime.XXXXXX")"
release_image="along-release:$(basename "$owned")"
pids=()
cleanup() {
  local result=$?
  trap - EXIT
  for pid in "${pids[@]}"; do
    if kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid" 2>/dev/null || true; fi
  done
  for pid in "${pids[@]}"; do wait "$pid" 2>/dev/null || true; done
  if docker image inspect "$release_image" >/dev/null 2>&1; then
    docker image rm "$release_image" >/dev/null || result=1
  fi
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

build_image release "$release_image"
bash scripts/ci/contracts.sh "$release_image" &
pids+=("$!")
if [[ "$mode" == all ]]; then
  # A fixed subnet can only belong to one Docker network at a time.
  host_modes=(all)
  if [[ -z "${ALONG_HOST_SMOKE_SUBNET:-}" ]]; then host_modes=(conversations lifecycle); fi
  for host_mode in "${host_modes[@]}"; do
    bash scripts/ci/host-smoke.sh "$release_image" "$host_mode" &
    pids+=("$!")
  done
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
