# syntax=docker/dockerfile:1
# worker/Dockerfile. Build context: the repository root.
#   fly deploy --config worker/fly.toml --ha=false            # default target: runtime
#   fly deploy --config worker/fly.measure.toml --ha=false    # target: measure (build-target in the toml)
#   docker build --platform linux/amd64 --target measure -f worker/Dockerfile -t exhume-measure .
# Stage order is fixed: toolchain, bundle, measure, runtime (last = default target).

############################ toolchain (written first) ############################
FROM --platform=linux/amd64 node:24-bookworm-slim AS toolchain
ARG FOUNDRY_VERSION=1.5.1
# Hard-coded because engine/test is excluded from the build context. worker/test/dockerfile.pin.test.ts
# asserts this value equals FORGE_STD_PIN in engine/src/seance/forge-std-pin.ts.
ARG FORGE_STD_PIN=v1.9.4
ARG SOLC_LEGACY=0.4.19
ARG SOLC_MODERN=0.8.28
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
# Verbatim from engine/test/docker/Dockerfile.seance:
RUN apt-get update \
 && apt-get install -y --no-install-recommends bash ca-certificates curl git jq \
 && rm -rf /var/lib/apt/lists/*
# The non-root user is created first. /opt/forge-std is created empty so the clone can run as that user.
RUN groupadd --gid 10001 exhume \
 && useradd --uid 10001 --gid 10001 --create-home --home-dir /home/exhume --shell /bin/bash exhume \
 && install -d -o exhume -g exhume /opt/forge-std
ENV HOME=/home/exhume
ENV PATH=/home/exhume/.foundry/bin:$PATH
ENV SEANCE_FORGE_STD_DIR=/opt/forge-std
USER exhume
WORKDIR /home/exhume
# Verbatim from Dockerfile.seance, except HOME and the user (the file uses /root there):
RUN curl -fsSL https://foundry.paradigm.xyz | bash \
 && foundryup --install "${FOUNDRY_VERSION}" \
 && forge --version | tee /tmp/forge-version \
 && grep -Eq "^forge Version: ${FOUNDRY_VERSION//./\\.}(-|\$)" /tmp/forge-version \
 && rm /tmp/forge-version
RUN git clone --quiet https://github.com/foundry-rs/forge-std /opt/forge-std \
 && git -C /opt/forge-std -c advice.detachedHead=false checkout --quiet "${FORGE_STD_PIN}"
RUN mkdir /tmp/warm/ && cd /tmp/warm \
 && mkdir src \
 && printf 'pragma solidity =%s;\ncontract Old { uint256 public x; }\n' "${SOLC_LEGACY}" > src/Old.sol \
 && printf '// SPDX-License-Identifier: UNLICENSED\npragma solidity =%s;\ncontract New { uint256 public x; }\n' "${SOLC_MODERN}" > src/New.sol \
 && forge build \
 && grep -q "\"version\":\"${SOLC_LEGACY}+" out/Old.sol/Old.json \
 && grep -q "\"version\":\"${SOLC_MODERN}+" out/New.sol/New.json \
 && cd / && rm -rf /tmp/warm
# Make the toolchain root-owned: readable and executable for uid 10001, not writable by it (DD5).
USER root
RUN chown -R root:root /home/exhume /opt/forge-std \
 && chmod -R go-w,a+rX /home/exhume /opt/forge-std \
 && chmod 0755 /home/exhume
# Build-time check as uid 10001 (Requirement 20.15). Fails the build if forge cannot run read-only.
COPY worker/docker/check-toolchain.sh /opt/check-toolchain.sh
COPY worker/docker/fixture/ /opt/fixture/
RUN chmod 0755 /opt/check-toolchain.sh \
 && chmod -R go-w,a+rX /opt/fixture
USER exhume
RUN /opt/check-toolchain.sh \
 && cp -r /opt/fixture /tmp/fixture-run && cd /tmp/fixture-run \
 && forge build --offline \
 && forge test --offline \
 && cd / && rm -rf /tmp/fixture-run

############################ bundle ############################
FROM --platform=linux/amd64 node:24-bookworm-slim AS bundle
ARG PNPM_VERSION=11.25.0
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
RUN npm install -g "pnpm@${PNPM_VERSION}" && pnpm -v | grep -qx "${PNPM_VERSION}"
WORKDIR /repo
# Dependency layer: manifests only, so source edits do not reinstall.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY engine/package.json engine/
COPY worker/package.json worker/
RUN pnpm install --frozen-lockfile
COPY engine/ engine/
COPY worker/ worker/
WORKDIR /repo/worker
# esbuild bundles the engine CLI (and the Worker, once src/main.ts exists, task 24.1) into plain ESM. The banner
# gives CommonJS dependencies (ajv) a `require`. JSON schemas are imported with `type: "json"` and are bundled,
# so no schema files are copied. No tsx or other TypeScript loader exists at run time.
RUN set -eu; \
    banner="import { createRequire } from \"node:module\"; const require = createRequire(import.meta.url);"; \
    pnpm exec esbuild ../engine/src/seance/cli.ts --bundle --platform=node --target=node24 --format=esm \
      --loader:.json=json --banner:js="$banner" --outfile=dist/cli.js; \
    if [ -f src/main.ts ]; then \
      pnpm exec esbuild src/main.ts --bundle --platform=node --target=node24 --format=esm \
        --loader:.json=json --banner:js="$banner" --outfile=dist/server.js; \
    fi
# The templates are read at run time with new URL("./templates/", import.meta.url), so they sit next to the bundles.
RUN mkdir -p dist/templates && cp -r ../engine/src/seance/templates/. dist/templates/
# Build checks (DD6, Requirement 20.16): fail the image build if a template or a bundle is missing or differs.
RUN set -eu; \
    for f in Handler.sol Classifier.sol Seance.t.sol Witness.t.sol Replay.t.sol; do test -s "dist/templates/$f"; done; \
    test -s dist/cli.js; \
    if [ -f src/main.ts ]; then test -s dist/server.js; fi; \
    diff -r ../engine/src/seance/templates dist/templates; \
    node dist/cli.js --help > /dev/null

############################ measure (DD7, Requirement 27.9) ############################
# Building this target needs worker/measure/measure.sh (task 9.2).
FROM toolchain AS measure
USER root
WORKDIR /app
COPY --chown=root:root graveyard/bec/ /app/graveyard/bec/
COPY --from=bundle --chown=root:root /repo/worker/dist/cli.js /app/dist/cli.js
COPY --from=bundle --chown=root:root /repo/worker/dist/templates/ /app/dist/templates/
COPY --chown=root:root worker/measure/measure.sh /app/measure.sh
COPY --chown=root:root worker/measure/sampler-lib.sh /app/sampler-lib.sh
RUN chmod 0755 /app/measure.sh && chmod -R go-w,a+rX /app \
 && for f in Handler.sol Classifier.sol Seance.t.sol Witness.t.sol Replay.t.sol; do test -s "/app/dist/templates/$f"; done \
 && test -s /app/dist/cli.js
USER exhume
# No ENTRYPOINT and no CMD. fly.measure.toml starts `sleep infinity` through [processes].

############################ runtime (last stage = default target) ############################
# STATUS: written as the design specifies but NOT buildable yet. It needs worker/src/main.ts (task 24.1,
# which makes the bundle stage emit dist/server.js) and worker/seeds/ (seed reports, tasks 14 and 24).
# It is completed and verified in task 24.
FROM toolchain AS runtime
USER root
RUN install -d -o exhume -g exhume -m 0700 /data /tmp/exhume-runs
WORKDIR /app
COPY --from=bundle --chown=root:root /repo/worker/dist/server.js /app/dist/server.js
COPY --from=bundle --chown=root:root /repo/worker/dist/templates/ /app/dist/templates/
# TODO(task 24): enable once worker/seeds/ exists (a COPY with a missing source fails the build).
# COPY --chown=root:root worker/seeds/ /app/seeds/
COPY --chown=root:root graveyard/bec/ /app/graveyard/bec/
RUN chmod -R go-w,a+rX /app \
 && for f in Handler.sol Classifier.sol Seance.t.sol Witness.t.sol Replay.t.sol; do test -s "/app/dist/templates/$f"; done \
 && test -s /app/dist/server.js \
 && ! test -e /app/.git && ! find /app -name '.env*' | grep -q .
ENV NODE_ENV=production
ENV GRAVEYARD_DIR=/app/graveyard
ENV PORT=8080
ENV DATA_DIR=/data
ENV RUN_TMP_ROOT=/tmp/exhume-runs
USER exhume
EXPOSE 8080
ENTRYPOINT ["node", "/app/dist/server.js"]
