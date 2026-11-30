#!/usr/bin/env bash
# Produces worker/seeds/bec-planted.json offline (Requirements 6.10, 6.13).
#
# 1. Builds the exhume-seance image (engine/test/docker/Dockerfile.seance, linux/amd64) unless SKIP_BUILD=1.
# 2. Runs the engine's runPlantedBugAcceptance (plant: plantAllowanceBug) inside it through
#    worker/scripts/make-planted-seed.mts, with graveyard/ mounted read-only and a scratch dir mounted at /out.
#    The engine writes <scratch>/bec-planted/seance-report.json only when checkPlantedBugAcceptance passes;
#    any other outcome exits non-zero and this script fails.
# 3. Sanity-checks the produced file with jq (a port-bug on transferFrom) and copies it to worker/seeds/bec-planted.json.
#
# Usage: worker/scripts/make-planted-seed.sh      Env: SEANCE_IMAGE (default exhume-seance), SKIP_BUILD=1
# The BEC seed is graveyard/bec/seance-report.json and is not copied into worker/seeds.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
IMAGE="${SEANCE_IMAGE:-exhume-seance}"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/exhume-planted-seed.XXXXXX")"
trap 'rm -rf "$SCRATCH"' EXIT

if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
  docker build --platform linux/amd64 -f "$ROOT/engine/test/docker/Dockerfile.seance" -t "$IMAGE" "$ROOT"
fi

docker run --rm --platform linux/amd64 \
  -v "$ROOT/graveyard:/app/graveyard:ro" \
  -v "$ROOT/worker/scripts/make-planted-seed.mts:/app/engine/make-planted-seed.mts:ro" \
  -v "$SCRATCH:/out" \
  --entrypoint pnpm \
  "$IMAGE" \
  exec tsx make-planted-seed.mts

REPORT="$SCRATCH/bec-planted/seance-report.json"
[[ -s "$REPORT" ]] || { echo "make-planted-seed: no report produced" >&2; exit 1; }
jq -e '.counts["port-bug"] >= 1 and ((.portBugs | map(select(.function == "transferFrom" and .classification == "port-bug")) | length) >= 1)' "$REPORT" >/dev/null \
  || { echo "make-planted-seed: report has no transferFrom port-bug" >&2; exit 1; }

mkdir -p "$ROOT/worker/seeds"
cp "$REPORT" "$ROOT/worker/seeds/bec-planted.json"
echo "make-planted-seed: wrote worker/seeds/bec-planted.json ($(wc -c < "$ROOT/worker/seeds/bec-planted.json") bytes)"
