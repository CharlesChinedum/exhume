#!/usr/bin/env bash
# Runs the worker integration tests (task 25) inside Docker, on Linux, with real forge.
#
# Image: the Worker runtime image (`exhume-worker`: Foundry 1.5.1, solc 0.4.19 and 0.8.28, forge-std) with the
# bundle stage's /repo (`exhume-worker-bundle`: linux node_modules) copied in. The current host sources
# (worker/src, worker/test, configs, engine/src, graveyard, seeds) are bind-mounted read-only over it, so no
# rebuild is needed after an edit. Build the two images first (they are not rebuilt here unless missing):
#   docker build --platform linux/amd64 -f worker/Dockerfile -t exhume-worker .
#   docker build --platform linux/amd64 -f worker/Dockerfile --target bundle -t exhume-worker-bundle .
#
# Usage: worker/scripts/run-integration-docker.sh [vitest args...]   (default: the whole integration directory)
# Env:   WORKER_IMAGE (exhume-worker), BUNDLE_IMAGE (exhume-worker-bundle), INTEGRATION_IMAGE (exhume-worker-integration),
#        SEANCE_TIMEOUT_SECONDS (passed through when set)
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORKER_IMAGE="${WORKER_IMAGE:-exhume-worker}"
BUNDLE_IMAGE="${BUNDLE_IMAGE:-exhume-worker-bundle}"
INTEGRATION_IMAGE="${INTEGRATION_IMAGE:-exhume-worker-integration}"
START=$SECONDS

if ! docker image inspect "$WORKER_IMAGE" >/dev/null 2>&1; then
  docker build --platform linux/amd64 -f "$ROOT/worker/Dockerfile" -t "$WORKER_IMAGE" "$ROOT"
fi
if ! docker image inspect "$BUNDLE_IMAGE" >/dev/null 2>&1; then
  docker build --platform linux/amd64 -f "$ROOT/worker/Dockerfile" --target bundle -t "$BUNDLE_IMAGE" "$ROOT"
fi

# Dockerfile from stdin, no build context: only COPY --from is used.
docker build --platform linux/amd64 -t "$INTEGRATION_IMAGE" - <<EOF
FROM ${BUNDLE_IMAGE} AS bundle
FROM ${WORKER_IMAGE}
USER root
COPY --from=bundle --chown=10001:10001 /repo /repo
USER 10001
WORKDIR /repo/worker
EOF

ENV_ARGS=()
if [[ -n "${SEANCE_TIMEOUT_SECONDS:-}" ]]; then ENV_ARGS+=(-e "SEANCE_TIMEOUT_SECONDS=$SEANCE_TIMEOUT_SECONDS"); fi

ARGS=("$@")
if [[ ${#ARGS[@]} -eq 0 ]]; then ARGS=(test/integration); fi

set +e
docker run --rm --platform linux/amd64 \
  --entrypoint /repo/worker/node_modules/.bin/vitest \
  -e GRAVEYARD_DIR=/repo/graveyard \
  -e SEEDS_DIR=/repo/worker/seeds \
  ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} \
  -v "$ROOT/worker/src:/repo/worker/src:ro" \
  -v "$ROOT/worker/test:/repo/worker/test:ro" \
  -v "$ROOT/worker/seeds:/repo/worker/seeds:ro" \
  -v "$ROOT/worker/vitest.config.ts:/repo/worker/vitest.config.ts:ro" \
  -v "$ROOT/worker/vitest.integration.config.ts:/repo/worker/vitest.integration.config.ts:ro" \
  -v "$ROOT/worker/tsconfig.json:/repo/worker/tsconfig.json:ro" \
  -v "$ROOT/engine/src:/repo/engine/src:ro" \
  -v "$ROOT/graveyard:/repo/graveyard:ro" \
  "$INTEGRATION_IMAGE" \
  --run --config vitest.integration.config.ts "${ARGS[@]}"
STATUS=$?
set -e
echo "run-integration-docker: exit $STATUS, wall time $((SECONDS - START)) s"
exit "$STATUS"
