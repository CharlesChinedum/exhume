# Design Document

## Overview

The Worker is the `worker/` HTTP service of Exhume. It wraps `runSeance` (`runSeanceEntry` from `engine/src/seance/entry.ts`, re-exported as `runSeance` from `engine/src/seance/index.ts`) and serves four fixed routes for the web app: a two-entry catalogue, a start endpoint that runs exactly one séance at a time, a status/poll endpoint, and a Server-Sent-Events progress stream. It also serves each entry's last good report instantly, from a cache that survives across runs but not across restarts.

The Worker runs inside a single always-on Fly.io Machine, `shared-cpu-1x` with 512 MB RAM and 512 MB swap, in `iad`. That size is proven, not assumed: Requirement 27 made a one-time **Measurement Run** the first task of the design phase, before any Worker code is written, and it passed (40.1 s wall, 308 MB peak, no swap use; see "Measurement first"). The Measurement Run needs the toolchain and `measure` stages of `worker/Dockerfile`, the bundled engine CLI, and a throwaway Fly config, but no Worker source. The rest of this document is organised around that proof plus the HTTP service built on top of it. The numbered decisions DD1 to DD7 below record choices that the maintainer has accepted.

Because `forge test` runs with cheatcodes, and a defect or an unexpected cheatcode interaction in a generated test is a code-execution risk, the Worker accepts no Solidity, no path, and no compiler setting from a request. The only input that selects behaviour is an `entryId` from a two-element, code-defined allow-list (`bec`, `bec-planted`). `bec-planted` is derived from the golden port by one fixed, server-side text edit (removing the `transferFrom` allowance decrement) — never from request text.

## Design decisions

Numbered decisions of the maintainer that shape this design. They are named `DD<n>` to keep them apart from the requirement-level decisions `D1` to `D13`.

- **DD1: `bash -c` wrapper for `oom_score_adj` and ulimits (accepted).** Every `forge` process of a Run starts through one fixed `bash -c` script (spawned as `/bin/bash`) that writes `1000` to `/proc/self/oom_score_adj`, sets the process-count and open-file ulimits, and then `exec`s `forge`. The script text is a constant. The two limits, the `forge` binary name, the subcommand, and its arguments are passed as discrete positional parameters (`"$1"`, `"$2"`, `"$@"`) and are never interpolated into a command string. The Worker accepts only the subcommands `build` and `test`, checked in TypeScript before any process starts. This satisfies Requirement 14.15 to 14.17 (no shell interpolation of request data; no request-derived value reaches the wrapper). `RUN_MAX_PIDS` defaults to 512 because `RLIMIT_NPROC` counts every thread of uid 10001, including the Worker's own Node threads and the thread pools of `forge` (see "Process_Runner" below).
- **DD2: separate `worker/Dockerfile` with a verbatim toolchain install.** The production image does not depend on a path under `engine/test/`. Its toolchain steps (the apt package list `bash ca-certificates curl git jq`, the `foundryup` install with version check, the forge-std clone and pin, the solc warm build with its two `grep` assertions) are copied verbatim from `engine/test/docker/Dockerfile.seance`. The only changes are the user and `HOME` relocation of DD5 and the omission of the pnpm install from the runtime toolchain stage (pnpm lives in the bundle stage only).
- **DD3: the throwaway measurement app is destroyed only after the user has seen the numbers.** The findings file is shown to the user before any commit, and `fly apps destroy exhume-measure` is the last step of the measurement procedure (Requirement 27.8), run after the user has seen the figures, so no second Machine accrues cost next to the Worker app.
- **DD4: one engine helper defines the replay-tail boundary.** `findTailStart(idxs, runs)` lives in `engine/src/seance/report.ts`, is exported from `engine/src/seance/index.ts`, and is used by `parseRecords` and by the Worker's live progress reader. The Worker holds no copy of the boundary (Requirement 8.18, 26.9).
- **DD5: the toolchain is installed as uid 10001 and then made root-owned.** `foundryup`, the forge-std clone, and the solc warm build run as the user `exhume`, so they land under `HOME=/home/exhume`. A later `chown -R root:root` and `chmod -R go-w,a+rX` makes them readable and executable but not writable for uid 10001 (Requirement 14.2, 14.3, 20.13).
- **DD6: templates ship next to the bundle.** `project-generator.ts` resolves its templates with `new URL("./templates/", import.meta.url)`, so after bundling to `/app/dist/server.js` they live in `/app/dist/templates/`. The JSON schemas are imported with `type: "json"` and are bundled by esbuild, so no schema files are copied (Requirement 20.16, 20.17).
- **DD7: the measurement uses a `measure` build target of `worker/Dockerfile`.** It reuses the toolchain stage and adds `graveyard/bec`, the bundled engine CLI, and a measurement script (Requirement 27.9, 27.10). The measurement therefore also proves that DD5 and DD6 work, before any Worker code exists.

## Measurement first

Requirement 27 requires this run, and its findings file, before any Worker code is written. It answers one question: does a 512 MB + 512 MB swap `shared-cpu-1x` Machine hold one BEC séance without being OOM-killed, within the 300 s default timeout, once the Burst_Balance has recovered. It needs no Worker source. It needs only the toolchain stage and `measure` target of `worker/Dockerfile`, the esbuild bundle of the engine CLI, a throwaway `worker/fly.measure.toml`, and a measurement script.

### Result (Measurement Run completed: PASS)

The Measurement Run has been run on the real image, and the 512 MB + 512 MB swap `shared-cpu-1x` Machine passes both rules of Requirement 27.5. The full figures are in `worker/findings/fly-512mb-measurement.md`.

| Figure | Measured | Pass rule |
|---|---|---|
| Machine | `shared-cpu-1x`, 1 vCPU, 512 MB RAM (462 MB usable), 512 MB swap, `iad` | n/a |
| Machine uptime at start of run | 953 s (the protocol's 15-minute wait was met) | at least 15 minutes after `started` |
| Run as | uid 10001 (`exhume`) | uid 10001 |
| Wall time | 40.1 s | at most 300 s: **pass** |
| CPU seconds (user + system, children included) | 30.4 s | n/a |
| Peak memory (`MemTotal` - min `MemAvailable`) | 308 MB of 462 MB usable | with swap, at most 1,024 MB: **pass** |
| Swap use | 0 MB | **pass** |
| OOM kill | none (no OOM lines in `dmesg`) | none: **pass** |
| Report | valid: 7,466 calls, 203 `exorcised`, 0 `port-bug`, `firstExorcismFuzzOrdinal` 50 | valid |

Consequences for this design:

- The 512 MB Machine is kept. The "design assumes a pass" caveat of the earlier draft is withdrawn, and no decision from the user is pending under Requirement 27.6.
- The run took 40.1 s of wall time for 30.4 CPU-s, so one séance uses about 30 CPU-s. This number drives the throttling analysis in "Known risks" and the 30-minute post-deploy wait of the release procedure.
- The memory margin is about 154 MB of RAM (462 - 308) with swap unused. Swap stays configured as a safety net and is not part of the normal path.
- The run also shows that the toolchain layout of DD5, the template layout of DD6, and the bundled CLI work as uid 10001 on the real image.

The draft of this section deployed the existing `exhume-seance` image. That does not work: Fly cannot pull an image that exists only on a developer machine, the image contains no `graveyard/`, its entrypoint is the engine CLI and exits at once, and it installs the toolchain under `/root`, which uid 10001 cannot read.

### Artefacts built before the run

1. **`worker/Dockerfile`, toolchain stage first** (full text in "Dockerfile (worker)" below). The stage creates uid 10001, installs Foundry, forge-std and the solc versions as that user, makes them root-owned, and checks that `forge build` and `forge test` work as uid 10001.
2. **`bundle` stage**: esbuild bundles the engine CLI to `dist/cli.js` and copies the Solidity templates to `dist/templates/`. The stage fails the image build if `dist/templates/Handler.sol`, `Classifier.sol`, `Seance.t.sol`, `Witness.t.sol`, or `Replay.t.sol`, or `dist/cli.js`, is missing.
3. **`measure` target**: the toolchain stage with `graveyard/bec` copied to `/app/graveyard`, `/app/dist/cli.js`, `/app/dist/templates/`, and `/app/measure.sh`, with `USER exhume` and no `ENTRYPOINT`.
4. **`worker/fly.measure.toml`** (throwaway):

   ```toml
   app = "exhume-measure"
   primary_region = "iad"
   swap_size_mb = 512                  # top-level key; this is what enables swap

   [build]
     dockerfile = "Dockerfile"                     # resolved relative to this toml's folder (worker/)
     build-target = "measure"
     ignorefile = "Dockerfile.dockerignore"        # same rule

   [processes]
     app = "sleep infinity"

   [[vm]]
     size = "shared-cpu-1x"
     memory = "512mb"
   ```

   There is no `[http_service]` and no `[[services]]`. The key names `dockerfile`, `build-target`, `ignorefile`, `swap_size_mb`, `[processes]`, and `[[vm]]` `size`/`memory` match the [fly.toml reference](https://docs.fly.io/reference/configuration) (checked while writing this design; content rephrased for compliance with licensing restrictions). Fly resolves `dockerfile` and `ignorefile` relative to the folder that contains the toml, even when the value is an absolute-looking path. The first deploy with `dockerfile = "worker/Dockerfile"` made Fly look for `worker/worker/Dockerfile`, so both keys hold bare file names. The build context is still the repository root, because the deploy command passes `.` (see Procedure step 1). The reference says that a `build-target` stage must have a `CMD` or `ENTRYPOINT`. The `measure` stage defines neither, and it inherits `CMD ["node"]` from the `node:24-bookworm-slim` base image, which the `[processes]` entry then overrides with `sleep infinity`.
5. **`worker/Dockerfile.dockerignore`**: excludes `.git`, every `node_modules`, `engine/test/docker/.cache`, `.kiro`, and `web/`, so that the remote builder receives a small context. It keeps `engine/`, `worker/`, `graveyard/bec/`, and the root manifests.

### Procedure

**Every `fly` command is run by the user.** The automation harness blocks `fly`, so the agent never runs `fly apps create`, `fly deploy`, `fly ssh`, `fly logs`, or `fly apps destroy`. The agent prepares files and hands the user the exact commands below, and the user pastes the output back.

1. **Create the app and deploy.** The user runs, from the repository root:

   ```bash
   fly apps create exhume-measure --org personal
   fly deploy . --config worker/fly.measure.toml --ha=false
   ```

   The `.` is the build context (the repository root), and the Dockerfile is found through `dockerfile = "Dockerfile"` in the toml, relative to `worker/`. There is no `--dockerfile` flag. After the deploy, the user checks that swap is active: `fly ssh console -a exhume-measure -C "cat /proc/meminfo"` must show `SwapTotal` of about 512 MB. Fly's remote builder builds linux/amd64 natively, so no local image or cross-build is involved. `--ha=false` is required, because a bare `fly deploy` creates two Machines. Swap comes only from `swap_size_mb` in the config; there is no `--metadata` flag for it. The deploy fails if any image-build check fails (toolchain checks of DD5, template checks of DD6). If the push stalls after `pushing layer` for more than 10 minutes, the user cancels and reruns the same command (see "Deployment / release procedure").
2. **Wait at least 15 minutes** after `fly machine status -a exhume-measure` reports `started`, so the Burst_Balance has accrued (Requirement 27.3). This is the protocol that was run: the measured run started at uptime 953 s. The 30-minute wait of the release procedure applies to the full smoke test, which runs two séances, and not to this single-séance measurement.
3. **Run the measurement script as uid 10001** (the user runs this command). The `fly ssh console` command has a `-u/--user` flag (default `root`) and a `-C/--command` flag ([fly ssh console reference](https://docs.fly.io/flyctl/ssh-console)):

   ```bash
   fly ssh console -a exhume-measure -u exhume -C "/app/measure.sh"
   ```

   If the `--user` flag is not honoured by the installed flyctl, open a root session and use `runuser -u exhume -- /app/measure.sh` (`runuser` is part of `util-linux` in the base image). The script refuses to run unless `id -u` is 10001. It exports `HOME=/home/exhume`, the `PATH` with `/home/exhume/.foundry/bin`, and `SEANCE_FORGE_STD_DIR=/opt/forge-std` itself, and unsets `SVM_HOME` and `XDG_DATA_HOME`, because an SSH session need not carry the image `ENV`.
4. **What the script does** (sketch, not final code):

   ```bash
   #!/bin/bash
   set -u
   [ "$(id -u)" = 10001 ] || { echo "FAIL: not uid 10001" >&2; exit 2; }
   export HOME=/home/exhume PATH=/home/exhume/.foundry/bin:$PATH SEANCE_FORGE_STD_DIR=/opt/forge-std
   unset SVM_HOME XDG_DATA_HOME
   OUT=/tmp/measure; rm -rf "$OUT" /tmp/gy; mkdir -p "$OUT"
   cp -r /app/graveyard /tmp/gy            # /app is read-only; the CLI writes the report next to its input
   echo "machine_uptime_s=$(cut -d' ' -f1 /proc/uptime)"

   # (a) Requirement 27.15: the same check script that the image build runs, plus the templates
   /opt/check-toolchain.sh                   # forge, both solc versions, forge-std: readable, executable, not writable
   for t in Handler.sol Classifier.sol Seance.t.sol Witness.t.sol Replay.t.sol; do
     [ -s "/app/dist/templates/$t" ] && echo "ok   template $t" || echo "FAIL template $t"
   done

   # (b) sampler, every 0.5 s: minimum MemAvailable, minimum SwapFree, VmHWM per forge/solc/node pid
   sampler & SAMPLER=$!                     # loop over /proc/meminfo and /proc/<pid>/{comm,status}

   # (c) the séance; bash `time` includes the forge and solc children
   export TIMEFORMAT='wall_s=%R user_s=%U sys_s=%S'
   bash -c 'time node /app/dist/cli.js run --graveyard bec --graveyard-root /tmp/gy --tmp-root /tmp' \
     > "$OUT/report.json" 2> "$OUT/stderr.txt"
   echo "cli_exit=$?"
   kill "$SAMPLER"; print_summary           # wall, user+sys, MemTotal/SwapTotal and the minima, per-process VmHWM
   ```

   The memory figures follow Requirement 27.13: the sampler reads `/proc/meminfo` for `MemAvailable` and `SwapFree` and keeps the minimum of each, and reads `VmHWM` from `/proc/<pid>/status` for each process whose `comm` is `forge`, `solc*`, or `node`. It does not read `/sys/fs/cgroup/memory.peak`, which a Fly VM may not provide (Requirement 27.14). Because a process shorter than one sampling interval can be missed, the per-process `VmHWM` values are supplementary. The system-level minima are the figures used for the pass rule.
5. **Check for OOM kills.** `dmesg` is usually restricted for a non-root user, so the user runs it from a separate root session after the run: `fly ssh console -a exhume-measure -C "dmesg | grep -iE 'out of memory|oom-kill|killed process'"`. If `dmesg` is unavailable, record that in the findings and rely on `cli_exit`, a `Killed` line in `stderr.txt`, and exit status 137 of a child.
6. **Record the figures** in `worker/findings/fly-512mb-measurement.md` (shape below): wall time, CPU seconds (user plus system from bash `time`), peak memory, swap use, and the machine uptime at the start of the run. Define peak memory as `(MemTotal - min MemAvailable)` and swap use as `(SwapTotal - min SwapFree)`, both in MB.
7. **Apply the pass rule of Requirement 27.5**:
   - **Time**: pass if wall time is at most 300 s, fail otherwise.
   - **Memory**: pass if no process was OOM-killed and peak memory plus swap use is at most 1,024 MB, fail otherwise.
8. **If either result is fail, stop.** Ask the user for a decision (Requirement 27.6). Do not pick a 1 GB Machine and do not write Worker code until the user decides.
9. **Show the findings, then destroy the throwaway app.** Show `worker/findings/fly-512mb-measurement.md` to the user before any commit. The user destroys the app only after having seen the numbers (DD3, Requirement 27.8): `fly apps destroy exhume-measure`.

Path resolution is settled by measurement: with `fly deploy . --config worker/fly.measure.toml --ha=false` from the repository root, the build context is the repository root, and `dockerfile` and `ignorefile` are resolved relative to the toml's folder (`worker/`). Both toml files therefore hold bare file names, and no `--dockerfile` flag is used.

### What a passing run also proves

A successful séance as uid 10001 shows that `forge`, both solc versions, and forge-std are usable from `/home/exhume` and `/opt/forge-std` without write access (bug A of the earlier draft is fixed), that the bundled CLI finds its templates at `dist/templates/` (bug B), and which paths `forge` writes to, if any. If `forge` needs a path under `HOME` to be writable, the image-build check of DD5 already fails first, and that path is the only one opened for writing (see "Dockerfile (worker)").

### Findings file shape

```markdown
# Fly 512 MB measurement (Requirement 27)

- Date / commit:
- Machine: shared-cpu-1x, 512 MB, swap_size_mb=512, region iad
- Machine uptime at start of run: <seconds>
- Run as: uid 10001 (exhume), via `fly ssh console --user exhume` | `runuser`
- Wall time: <seconds>
- CPU seconds (user+system, children included): <seconds>
- Peak memory (MemTotal - min MemAvailable): <MB>
- Swap use (SwapTotal - min SwapFree): <MB>
- Per-process VmHWM (forge / solc / node): <MB each>
- OOM kill observed: yes/no (dmesg available: yes/no)
- Toolchain permission checks (forge, solc 0.4.19, solc 0.8.28, forge-std readable+executable, not writable): ok/FAIL
- Templates present at dist/templates/ (5 files): ok/FAIL
- svm location of solc on this image: <path>

## Result
- Time: pass/fail (<= 300 s)
- Memory: pass/fail (no OOM kill, peak + swap <= 1024 MB)
```

**The Measurement Run passed** (see "Result" above), so every section below that depends on the 512 MB Machine (Architecture, Dockerfile, fly.toml, cost table) stands as written. The figure of about 400 MB peak in the requirements' Pricing Facts was a native estimate; the measured peak on the Machine is 308 MB.

## Architecture

### HTTP server choice

**Decision: `node:http` with a hand-rolled router, no framework.** Candidates and why they lose on a 512 MB, throttled-CPU budget:

| Option | Cold-require cost | Fit |
|---|---|---|
| `node:http` + small router | ~0 (built in) | Chosen. A few routes, one POST body shape, SSE need manual flush control anyway. |
| Fastify | ~5–8 MB resident, schema compiler, plugin system | Rejected: its main value (schema validation, plugin ecosystem) is not needed for 6 routes, and every MB matters against 512. |
| Hono | small, but its Node adapter and routing add a dependency surface with no benefit over a 6-route manual table | Rejected: no meaningful SSE ergonomics gain over raw `http`, and it is one more dependency to vet for the sandboxed, zero-secret deployment. |
| Express | heavier than Fastify, unmaintained-feeling SSE story | Rejected outright. |

A manual router is ~40 lines: match method + path against a small table of `{ pattern: RegExp, handler }`, extract path params with named capture groups. CORS, body limits, and rate limiting are small enough to write as a handful of composable functions rather than middleware-stack machinery.

### Module layout

```
worker/
  src/
    server.ts            # node:http server, graceful shutdown, wires routes
    router.ts             # tiny path/method router
    routes/
      entries.ts          # GET /entries, GET /entries/:entryId/report
      seances.ts           # POST /seances, GET /seances/:id, GET /seances/:id/events
      health.ts            # GET /healthz, GET /readyz
    catalogue.ts           # Entry_Catalogue (code-defined), CatalogueEntry type
    run-manager.ts         # single-run lock, Run state machine, Run_Id generation, retention sweep
    progress.ts            # argv -> Run_Phase mapping; live reader built on the engine's findTailStart and createKeptFilter (imported, no copy)
    sse.ts                 # SSE hub: per-run subscriber list, event framing, heartbeat
    report-cache.ts        # Cached_Report per entry, atomic temp+rename, seed loading/validation
    planted.ts              # plantAllowanceBug import + server-side planting step for bec-planted
    process-runner.ts       # Worker's ProcessRunner: fixed bash -c wrapper (DD1), subcommand allow-list, group kill
    cleanup.ts              # Run_Directory lifecycle: create, remove, startup sweep
    rate-limit.ts            # sliding window per IP, start-per-hour, daily budget, bounded maps
    cors.ts                  # origin allow-list, preflight
    errors.ts                # Error_Body construction, SeanceError -> HTTP/Error_Code mapping
    config.ts                # env var parsing, validation, defaults
    logging.ts               # JSON-line logger
    seeds/                   # (re-exported from worker/seeds/*.json at build)
  seeds/
    bec-planted.json         # D9: offline-produced Seed_Report for bec-planted
  Dockerfile               # stages: toolchain, bundle, measure, runtime (DD2, DD5 to DD7)
  Dockerfile.dockerignore
  docker/
    check-toolchain.sh     # run by the image build and by measure.sh
    fixture/               # tiny forge project for the build-time forge build/test check
  measure/
    measure.sh             # Measurement Run script (Requirement 27)
  fly.toml
  fly.measure.toml         # throwaway, destroyed with its app after the findings are committed
  findings/
    fly-512mb-measurement.md
  smoke-test.sh
  README.md
  test/                       # vitest unit/property tests (no forge)
```

**Engine change required for `planted.ts`:** the planting function (`plantAllowanceBug`) currently lives in `engine/test/seance/planted-bug.ts`, a test helper, not shipped in the published package surface. Per Requirement 26.2 the engine must export it (and `checkPlantedBugAcceptance`, `deriveSenderLegacyBalance`, `parseRecords`) from `engine/src/seance/index.ts`. This is an **engine-side task**, tracked in the engine's own task list, not the worker's: move (or duplicate with the test re-importing it) `plantAllowanceBug` into `engine/src/seance/planted-bug.ts`, export it from `index.ts`, and keep `engine/test/seance/planted-bug.ts` as a thin re-export (or delete it and have the vitest test import from `src/`) so test coverage does not regress. The worker imports only from `engine/src/seance/index.ts` (Requirement 26.1), never from `engine/test/`.

### Run state machine

```mermaid
stateDiagram-v2
    [*] --> running: POST /seances (no Active_Run)
    running --> succeeded: Entry_Point ok + Good_Report
    running --> failed: Entry_Point error, or Good_Report check fails (ACCEPTANCE_FAILED), or process fault
    running --> timed-out: deadline reached during build/discovery
    succeeded --> [*]: retention expiry (60 min / 20 runs)
    failed --> [*]: retention expiry
    timed-out --> [*]: retention expiry
```

No `queued` state exists: at most one Run is `running` at a time (Requirement 5.1), and a second start attempt while one is active is rejected outright with the Busy_Response, never buffered.

### Run_Id

128 bits from `node:crypto randomBytes(16)`, hex-encoded (lowercase, 32 chars) — matches the `^[0-9a-f]{32}$` pattern of Requirement 4.10. Never derived from a counter, timestamp, or client data (Requirement 4.8).

### Busy vs. rate-limit and check order

Both are HTTP 429 but distinguished by `error.code`:

| | `BUSY` | `RATE_LIMITED` |
|---|---|---|
| Trigger | an Active_Run exists | a configured limit (ip-requests, ip-starts, global-daily) exceeded |
| Body extra field | `busy: {...}`, `cachedReport: {...}` | `error.details.scope` |
| Counts toward limits | no (Requirement 12.8) | — |

Per Requirement 12.9, a `POST /seances` request is evaluated in this fixed order: **CORS → ip-requests limit → method → content-type → body size/validation → ip-starts limit → global-daily budget → busy check → start**. This order means a request that would be rejected for a bad body never consumes a start-budget slot, and busy is checked last so rate limits are enforced uniformly regardless of server state.

### SSE protocol

- Event types: `progress`, `phase`, `done`, `heartbeat` — no others (Requirement 9.3, 9.19).
- Each event carries `id: <monotonic per-run integer>` and a single-line JSON `data:`. `retry: 3000` is sent once, as the first line of the stream.
- On connect to an active Run: send `phase` (current) then `progress` (current) immediately — a late subscriber gets current state, not history (Requirement 9.5). `Last-Event-ID` is accepted but **not used for replay**; the Worker always treats a (re)connection the same way (Requirement 9.12) because progress is a projection of current state, not a durable log, and replaying stale aggregated counts would not add value over just re-sending "now".
- On connect to a Run that already has a Terminal_Status: send `done` immediately and close.
- Heartbeat every 15 s of silence, so Fly's proxy and any client/browser idle timeout see traffic.
- `done` is sent exactly once, closes every connection to that run's stream within 5 s, and no event follows it.

### Progress derivation

**`argv -> Run_Phase` mapping.** The engine's `buildForgeArgs` (`runner.ts`) is the single source of truth for what argv each phase produces: `build` passes `["build", "--offline"]`; discovery matches `--match-contract ^SeanceDiscovery$`; witness matches `--match-contract ^Witness<k>$`; replay matches `--match-contract ^SeanceReplay<k>$`. The Worker's `ProcessRunner.run(cmd, args, opts)` sees these exact argv arrays (Requirement 26.6), so phase detection is a pure function over `args`:

```ts
export type RunPhase = "building" | "discovery" | "witness" | "replay";

export function phaseFromArgv(args: readonly string[]): RunPhase | undefined {
  if (args[0] === "build") return "building";
  if (args[0] !== "test") return undefined;
  const mc = args.indexOf("--match-contract");
  const pattern = mc === -1 ? undefined : args[mc + 1];
  if (pattern === "^SeanceDiscovery$") return "discovery";
  if (pattern !== undefined && /^\^Witness\d+\$$/.test(pattern)) return "witness";
  if (pattern !== undefined && /^\^SeanceReplay\d+\$$/.test(pattern)) return "replay";
  return undefined;
}
```

The function is total: it returns `undefined` and never throws, for any argv. Property 1 checks this.

**The replay-tail boundary (one definition, in the engine).** Foundry re-appends the lines of the last fuzz sequence to `records.jsonl` after the campaign (the replay tail). `parseRecords(jsonl, runs)` finds the tail at the `runs + 1`-th line with `idx === 0` (`starts[INVARIANT_RUNS]`, the 257th) and keeps every line before it, setup lines (`idx === -1`) included. Today that rule is inline in `parseRecords`. It moves into one exported engine helper that both `parseRecords` and the Worker use (DD4, Requirement 8.18, 26.9):

```ts
// engine/src/seance/report.ts, exported from engine/src/seance/index.ts
/**
 * `idxs` is the `idx` of every complete, parsed record line, in file order.
 * `starts` are the positions of the lines with idx === 0. `tailStart` is the position of the
 * (runs + 1)-th such line, or idxs.length when the file has no tail yet.
 */
export function findTailStart(
  idxs: readonly number[],
  runs: number,
): { starts: number[]; tailStart: number } {
  const starts: number[] = [];
  idxs.forEach((idx, i) => {
    if (idx === 0) starts.push(i);
  });
  return { starts, tailStart: starts.length > runs ? starts[runs]! : idxs.length };
}
```

`parseRecords` step 2 becomes `const { starts, tailStart } = findTailStart(parsed.map((p) => p.rec.idx), runs)`. The remaining uses of `starts` (`starts[runs - 1]` for tail verification) stay as they are.

`parseRecords` also keeps only the lines of a fuzz sequence up to and including its first `exorcised` record (step 5, `seqDone`). Requirement 8.19 compares live progress with the lines that `parseRecords` keeps, so the live reader needs the same rule. That rule is extracted the same way, as `createKeptFilter()` (a small stateful predicate: it returns `false` for the lines of a sequence after its first `exorcised` line and resets on `idx === 0`), exported from the engine and used by `parseRecords` step 5. This second helper is an addition to Requirement 26.9, which names only the boundary; without it, the Worker would hold a second copy of a `parseRecords` rule (see Deviations and clarifications).

**Live reader (Worker, `progress.ts`).** The reader imports `findTailStart` and `createKeptFilter` from `engine/src/seance/index.ts` and copies neither. It keeps a byte offset per Run and, on each poll (every 500 ms or less while `discovery` is active, Requirement 8.8), reads only the bytes appended since the last offset (the Worker does not lock, truncate, or modify the file, Requirement 8.15). Its `push(chunk)` does this:

1. Append the chunk to a buffer, split off every complete (newline-terminated) line, and keep the incomplete tail of the buffer for the next push. A trailing incomplete line is never parsed or counted.
2. `JSON.parse` each complete line. A line that is not valid JSON or has no valid `classification` is skipped (Requirement 8.6). The `idx` and `classification` of every parsed line are appended to the reader's line list.
3. Call `findTailStart(idxs, runs)` once per push, with `runs = INVARIANT_RUNS` (256). Lines at positions `tailStart` and later are never counted. `tailStart` only grows while no tail exists, and it is fixed once the 257th sequence start has been read, so the reader stops retaining lines after that point and its memory is bounded.
4. Fold every line at a position below `tailStart` that it has not yet counted through the `createKeptFilter()` predicate. For a kept line, add 1 to `calls` and to its `counts` entry. For a kept line with `idx >= 0`, add 1 to `fuzzCalls` and, when its classification is `exorcised` and `firstExorcismFuzzOrdinal` is still null, set `firstExorcismFuzzOrdinal` to the new `fuzzCalls` value (the 1-based position among the kept lines with `idx >= 0`, the same ordinal that `parseRecords` assigns).

The scan of `idxs` in step 3 costs O(lines) per push, on at most a few thousand numbers at 2 pushes per second, which is cheap. The per-line work (parsing and counting) is O(new bytes). Re-parsing the whole file with `partialCountsFromJsonl` or `parseRecords` on each poll is not used for live progress.

Setup lines (`idx === -1`) are counted in `calls` and `counts` and not in `fuzzCalls`, exactly as `parseRecords` counts them in `totalCalls` and `counts`.

**Consequence for the final value.** Over a complete file, the live reader and `parseRecords` keep the same lines, so the reader's final `calls`, `fuzzCalls`, `counts`, and `firstExorcismFuzzOrdinal` equal `totalCalls`, the fuzz-line count, `counts`, and `firstExorcismFuzzOrdinal` of the report (Property 11). On `succeeded`, the Worker still overwrites Progress with the values from the Séance_Report (Requirement 8.11), so that the final Progress equals the report even if the reader had stopped before the last append. The live values are never above the final ones, which keeps Property 4 (monotonicity) true.

On `failed` or `timed-out`, Progress keeps the last live value, or `partialCounts` from the engine error when present (Requirement 8.12). `partialCountsFromJsonl` is an engine failure-path helper with different semantics (no tail stripping), and the live reader does not use it.

### Error mapping table

| Séance_Engine `SeanceError.code` | Run_Status | HTTP (via `GET /seances/:id`) | `error.code` |
|---|---|---|---|
| `TIMEOUT` | `timed-out` | 200 (embedded) | `TIMEOUT` |
| `HANDLER_FAULT` | `failed` | 200 (embedded) | `HANDLER_FAULT` |
| `BUILD_FAILED` | `failed` | 200 (embedded) | `BUILD_FAILED` (message replaced, Requirement 10.9) |
| `BYTECODE_MISMATCH` | `failed` | 200 (embedded) | `BYTECODE_MISMATCH` |
| `SOLC_MISSING` | `failed` | 200 (embedded) | `SOLC_MISSING` |
| `REPORT_WRITE_FAILED` | `failed` | 200 (embedded) | `REPORT_WRITE_FAILED` |
| `ACCEPTANCE_FAILED` | `failed` | 200 (embedded) | `ACCEPTANCE_FAILED` (`error.details.failed` = condition names) |
| `SEANCE_FAILED` | `failed` | 200 (embedded) | `SEANCE_FAILED` (message replaced, Requirement 10.9) |
| `MISSING_INPUT` / `INVALID_INPUT` / `AUTOPSY_REJECTED` | `failed` | 200 (embedded) | the engine code itself (Requirement 10.6), with a fixed generic message |
| (process-limit kill: pids/files) | `failed` | 200 (embedded) | `SEANCE_FAILED` |
| (OOM-killed `forge`) | `failed` | 200 (embedded) | `SEANCE_FAILED` |
| (worker-induced SIGTERM at shutdown) | `failed` | 200 (embedded) | `SHUTTING_DOWN` |

A separate Worker-level table (HTTP request errors, not Run outcomes) is in **Error Handling** below.

### Process_Runner: oom_score_adj and resource limits

The engine's `createProcessRunner()` spawns `forge` directly with `spawn(cmd, args, { detached: true, ... })` and no shell (`process-runner.ts`). Node has no API to set a child's `oom_score_adj` or `RLIMIT_*` at spawn time, and writing `/proc/<pid>/oom_score_adj` after `spawn()` returns leaves a window in which the process can already allocate. The Worker therefore supplies its own `ProcessRunner` (through `opts.runner`) that starts every `forge` process through a fixed `bash -c` wrapper (DD1, Requirement 14.15 to 14.17).

```ts
// The script text is a constant. Nothing is interpolated into it.
const FORGE_WRAPPER =
  'echo 1000 > /proc/self/oom_score_adj && ulimit -u "$1" && ulimit -n "$2" && shift 2 && exec "$@"';

const FORGE_SUBCOMMANDS = new Set(["build", "test"]);

function startForge(args: string[], limits: { maxPids: number; maxFiles: number }) {
  // args[0] is the forge subcommand generated by the engine (buildForgeArgs).
  if (!FORGE_SUBCOMMANDS.has(args[0] ?? "")) throw new Error("forge subcommand not allowed"); // no process started
  return spawn(
    "/bin/bash",
    ["-c", FORGE_WRAPPER, "forge-wrapper", String(limits.maxPids), String(limits.maxFiles), "forge", ...args],
    { cwd, env: FORGE_ENV, detached: true, stdio: [...] },
  );
}
```

Why this is safe:

- `"$1"` and `"$2"` are the two limits (integers that `config.ts` validated, never request data). `"$@"` after `shift 2` is `forge` followed by the engine-generated subcommand and arguments. The shell receives them as positional parameters. It never parses them as code, so nothing in `args` can change what the script does.
- The subcommand allow-list (`build`, `test`) is enforced in TypeScript before the spawn (Requirement 14.16). A rejected call starts no process and ends the Run with `SEANCE_FAILED`.
- The `&&` chain makes the wrapper fail closed. If the write to `oom_score_adj` or either `ulimit` fails, `forge` does not start and the Run fails with `SEANCE_FAILED`.
- Raising one's own `oom_score_adj` needs no privilege. Only lowering it does.
- The runtime image's `/bin/sh` is `dash`, whose `ulimit` uses `-p` for the process limit and rejects `-u`, which made every `forge` spawn fail in the image. `bash` accepts `-u` on both Linux and macOS and is present in the image. The readiness check `config` asserts that `/bin/bash` exists and that `/proc/self/oom_score_adj` is writable.
- Every other child process of the Worker (the single `forge --version` readiness check, and any `rm`-style helper if one is ever needed) starts with an argument array and no shell (Requirement 14.17).

An alternative was `choom` / `prlimit` from `util-linux`, which avoid a shell. They were not chosen, because `bash` is present in the image and the shell never sees request data.

**Process and file ceilings.** `RUN_MAX_PIDS` defaults to **512** and `RUN_MAX_FILES` to 1,024 (Requirement 14.13, 19.1). `RLIMIT_NPROC` is a per-user count: the kernel compares it with the number of tasks of the real user id across the whole system, and Linux counts threads as tasks. The `forge` process, its `solc` children, the thread pools of `forge`, and the Worker's own Node process (libuv pool and V8 worker threads, all running as uid 10001) are counted together. A ceiling such as 256 could stop a healthy séance for a reason unrelated to a fork bomb, so 512 is the default. The limit still stops an unbounded fork, because it is applied only in the `forge` child, so the Worker can still spawn processes of its own. When a ceiling is hit, `forge` or `solc` fails with a fork or open error and the Run ends `failed` with `SEANCE_FAILED`, and the Worker stays responsive (Requirement 14.14).

- **Deadline kill:** unchanged from the engine's own `ProcessRunner`: SIGTERM to the process group (`kill(-pid, "SIGTERM")`, since `detached: true` makes the leader its own group, and `exec` keeps the pid), SIGKILL 3 s later if still alive (Requirement 16.3). The Worker's own backstop timer runs in addition to the engine's internal one, at `timeoutSeconds + 10` s, as a last resort if the engine's handling hangs.
- **No memory ceiling** is applied (no `ulimit -v`, no cgroup limit beyond the Machine itself). Requirement 14.12 makes the kernel OOM killer, biased by `oom_score_adj = 1000`, the only memory enforcement, so a `forge` process that legitimately needs memory is not stopped by an artificial ceiling. A test starts a process through the Process_Runner and reads `/proc/<pid>/oom_score_adj`, which must contain 1000.
- **Environment allow-list:** the `env` of the wrapper is built from `{ PATH, HOME, SEANCE_FORGE_STD_DIR, LANG }` only (Requirement 14.7). `HOME` is `/home/exhume`, the same value as in the image `ENV`, so `forge` finds the svm solc binaries. `PATH` contains `/home/exhume/.foundry/bin`. `SVM_HOME` and `XDG_DATA_HOME` are set neither in the image nor in the allow-list, so the Worker process and each `forge` process resolve the same svm roots (see "Dockerfile (worker)").

### Temp directory lifecycle

- `RUN_TMP_ROOT` (default `/tmp/exhume-runs`) is created at startup if missing, mode `0700`.
- The engine itself creates the per-run project directory via `mkdtempSync(join(tmpRoot, "exhume-seance-"))` inside the `Run_Directory` the Worker passes as `tmpRoot` per-Run — so the Worker's own `Run_Directory` is one level up: `RUN_TMP_ROOT/<run-id>/`, passed as `opts.tmpRoot`, and the engine's own `exhume-seance-*` mkdtemp happens inside it (Requirement 26.5: the Worker must locate that inner directory to read `records.jsonl`, since the Entry_Point does not return the project directory before completion — the Worker lists `Run_Directory` for its single `exhume-seance-*` child once it exists, polling until found or discovery's phase event is observed).
- Worker-created `Run_Directory` mode `0700`, name = `RUN_TMP_ROOT/<run-id>` (Run_Id already contains no request data, Requirement 14.5).
- Removed in a `finally` after the engine call settles, on every Terminal_Status, and (for the Active_Run) on SIGTERM/SIGINT before exit.
- **Startup sweep:** on boot, remove every entry under `RUN_TMP_ROOT` not created by the current process (i.e., every pre-existing entry, since a fresh process has created none yet) — covers orphans left by a crash or forced restart (Requirement 16.9, 21.3).
- `keepTempOnFailure: false` is passed to the engine for every Run (Requirement 15.6), so a failed Run's project directory is removed by the engine itself; the Worker's own `Run_Directory` (the parent) is still removed by the Worker regardless, as a backstop.

### Cached report policy

- "Good" = passes `validateReport` (schema + semantic) **and** the entry's Acceptance_Check (`checkBecAcceptance` with a derived sender balance for `bec`; `checkPlantedBugAcceptance` for `bec-planted`).
- Stored at `<DATA_DIR>/reports/<entryId>.json` on the ephemeral root filesystem (no volume, Decision D5).
- **Atomic replace:** write the full new document to `<DATA_DIR>/reports/.<entryId>.json.tmp-<random>`, `fsync`, then `rename()` over `<entryId>.json`. `rename(2)` within the same filesystem is atomic on Linux, so a concurrent reader's `open`+`read` always sees either the whole old file or the whole new file, never a partial write — this is the basis for Property 5 below.
- **Seeds:** `bec`'s seed is `graveyard/bec/seance-report.json`, copied into the image at build. `bec-planted`'s seed is `worker/seeds/bec-planted.json`, produced **offline** (not at Worker runtime) by one run of `runPlantedBugAcceptance` inside the `exhume-seance` image (`engine/test/docker/run-planted.sh` is the closest existing harness; the offline procedure additionally calls `runPlantedBugAcceptance` with `outputRoot` pointed at a scratch directory and copies the resulting `seance-report.json` into `worker/seeds/bec-planted.json`, then commits it to the repo). Both seeds are validated at image build time (a dedicated vitest test loads and checks them, failing the build if invalid, Requirement 6.17) and again at Worker startup (Requirement 6.13).
- On startup, an Entry's Cached_Report file is read; if missing or invalid, it's (re)initialised from the seed via the same atomic-replace path, with `source: "seed"`.

### Planted run implementation

`routes/seances.ts`'s start handler, on `entryId === "bec-planted"`, calls `loadGraveyardInput(graveyardRoot, "bec")` (never a `"bec-planted"` graveyard directory — none exists), then replaces `input.portSource` with `plantAllowanceBug(input.portSource)` before calling `runSeance`. `plantAllowanceBug` throws if the one target statement is not found exactly once; the Worker catches that and returns `INTERNAL` without starting a Run (Requirement 2.3). No request field ever reaches `plantAllowanceBug`'s argument — it is always `graveyard/bec/port.golden.sol`'s text, read fresh every time (not cached across Runs, so a corrected golden file is picked up without a Worker restart, Requirement 2.4's "no file written" is satisfied trivially since the function is pure string-to-string).

### Config table

| Variable | Default | Requirement |
|---|---|---|
| `PORT` | `8080` | 19.1 |
| `ALLOWED_ORIGIN` | `http://localhost:3000` | 13.1 |
| `GRAVEYARD_DIR` | `/app/graveyard` | 19.1 |
| `SEEDS_DIR` | `/app/seeds` (absolute path; the directory that holds `bec-planted.json`) | 6.9, 19.1 |
| `DATA_DIR` | `/data` | 6.9, 19.1 |
| `RUN_TMP_ROOT` | `/tmp/exhume-runs` | 14.5, 19.1 |
| `SEANCE_TIMEOUT_SECONDS` | `300` | 16.1 |
| `SHUTDOWN_GRACE_SECONDS` | `10` | 16.8 |
| `MAX_BODY_BYTES` | `1024` | 11.2 |
| `RATE_LIMIT_REQUESTS_PER_MINUTE` | `120` | 12.2 |
| `RATE_LIMIT_STARTS_PER_HOUR` | `5` | 12.3 |
| `DAILY_RUN_BUDGET` | `24` | 12.4 |
| `SSE_MAX_CONNECTIONS` | `20` | 9.15 |
| `SSE_MAX_PER_IP` | `3` | 9.15 |
| `RUN_RETENTION_MINUTES` | `60` | 4.11 |
| `MAX_RETAINED_RUNS` | `20` | 4.11 |
| `RUN_DISK_LIMIT_MB` | `256` | 14.6 |
| `RUN_MAX_PIDS` | `512` | 14.13 |
| `RUN_MAX_FILES` | `1024` | 14.13 |
| `TRUST_FLY_CLIENT_IP` | `true` | 12.1 |
| `LOG_CLIENT_IP` | `false` | 18.5 |

All validated at startup against type/range (Requirement 19.2); invalid value → exit non-zero, printing only the variable *name*, never its value (Requirement 19.3).

### Logging format

One JSON object per line to stdout, fields `ts`, `level`, `msg`, plus `msg`-specific fields (`run`, `request`, `startup`, `busy-rejected`, `rate-limited`, `acceptance-failed`, `run-killed`, `cleanup-failed`, `startup-sweep`, `seed-invalid`, `cached-report-updated` — Requirement 18.8). No request/response bodies, no env values, no query strings, no Client_IP unless `LOG_CLIENT_IP=true`. Engine error `details` are logged in full except any `tempDir` key, which is dropped before logging (Requirement 18.6) since it is a filesystem path.

### Graceful shutdown

On `SIGTERM`/`SIGINT`: stop accepting new connections (server `close()`), mark `/readyz` 503 immediately, SIGTERM then (3 s later) SIGKILL the Active_Run's process group, mark that Run `failed`/`SHUTTING_DOWN`, push `done` to its SSE subscribers, remove every `Run_Directory`, and `process.exit(0)` within `SHUTDOWN_GRACE_SECONDS` (default 10) regardless of whether cleanup fully finished (a hard exit timer races the cleanup).

### Health and readiness

- `/healthz`: always 200 while the process can accept connections; includes `busy`. Must answer within 1 s even mid-Run (Requirement 17.7) — implemented as a fully synchronous handler that touches no shared mutable Run state beyond a boolean flag, so it can never block behind the single-run lock or a file read.
- `/readyz`: aggregates named checks (`config`, `forge`, `solc`, `forgeStdDir`, `graveyard`, `dataDir`, `runTmpRoot`, `reports`), each pre-computed once at startup except `dataDir`/`runTmpRoot` writability and `reports` validity, which are re-checked at startup only (not per-request) — Requirement 17.6 bars starting a `forge` process on every `/readyz` call, so the one `forge --version` check (Requirement 17.4) runs once at boot and its cached result is served thereafter.

### Rate limiter data structures

- **Sliding window per IP** (`ip-requests`, 120/min; `ip-starts`, 5/hour): a `Map<string, number[]>` of timestamps per IP, pruned to the window on each check (remove entries older than the window, then compare `length` to the limit before pushing `now`). Bounded to `10,000` tracked IPs (Requirement 12.10): an LRU eviction order is maintained by re-inserting a touched key at the end of the Map's iteration order (JS `Map` preserves insertion order; `delete` + `set` moves a key to the end cheaply) and evicting from the front when the size cap is exceeded.
- **Daily budget**: one in-memory counter plus the UTC day string it belongs to; a request on a new UTC day resets the counter to 0 before checking. In-memory only — a restart resets to 0 for the remainder of that UTC day. This is an accepted consequence (Requirement 12.10's "in memory only" + the always-on Machine means restarts are rare — deploys and crashes, not routine), and bounding cost is already handled by the fixed Machine price (Requirement 22.6): the budget exists to bound *CPU load*, not spend, so an occasional reset giving a few extra Runs on a restart day is immaterial to the Monthly_Cost_Ceiling.

### CORS rules

Origins read once at startup from `ALLOWED_ORIGIN` (comma-separated), validated to be exact `scheme://host[:port]` strings with no wildcard (exit at startup otherwise, Requirement 13.2). Per-request: exact string match of the `Origin` header against the allow-list; match → echo that exact origin in `Access-Control-Allow-Origin` + `Vary: Origin`; no match → 403 `CORS_ORIGIN_NOT_ALLOWED`, no `Access-Control-*` header, no Run started; no `Origin` header → process normally with no CORS header (Requirement 13.8). No credentials flag, no `*` anywhere.

### Security hardening list

- Non-root numeric `USER` in the image for the Worker process and every spawned `forge`/`solc`.
- `forge`'s environment is the allow-list `{ PATH, HOME, SEANCE_FORGE_STD_DIR, LANG }` only — no Worker secrets (there are none; Requirement 14.8: zero Fly secrets) and no `DATA_DIR`/`RUN_TMP_ROOT` leak through env.
- `ffi = false` written explicitly by the engine's `foundry-config.ts` (engine change, see below) — currently that file emits `fs_permissions` but no `ffi` key, which defaults to `false` in Foundry but the requirement wants it explicit so a future Foundry default change cannot silently re-enable FFI.
- `fs_permissions` stays exactly `[{ access: "read", path: "./out" }, { access: "read-write", path: "./seance-out" }]` — unchanged by the Worker.
- `forge` always runs `--offline` (already baked into every `buildForgeArgs` phase).
- No RPC URL, fork URL, or Etherscan key ever configured.
- Image root filesystem: every path owned by `root` without other-write, except `DATA_DIR` and `RUN_TMP_ROOT` owned by the non-root user. This includes `/home/exhume` itself (root-owned, mode 0755), `/home/exhume/.foundry`, the svm directories, `/opt/forge-std`, and `/app` (DD5). The image build runs `check-toolchain.sh`, `forge build`, and `forge test` as uid 10001 against that read-only layout. Mounting the root file system read-only is added where the Fly runtime supports it (checked during the release procedure, not guaranteed by `fly.toml` alone today).
- `forge` is started only through the fixed `bash -c` wrapper with the subcommand allow-list `build`, `test` (DD1).

### Dockerfile (worker)

**Decision (DD2, DD5, DD6, DD7):** `worker/Dockerfile` is a separate, production Dockerfile with four stages, in this order: `toolchain` (written first), `bundle`, `measure`, and `runtime` (last, so it is the default target of `fly deploy`). Its toolchain steps are copied verbatim from `engine/test/docker/Dockerfile.seance`, which is the working reference. An earlier draft dropped `git` from the apt list, which would have made the forge-std clone fail. The `apt-get install` line below is the reference line, unchanged.

**Why the earlier layout failed for a non-root user.** The earlier draft installed Foundry under `HOME=/root` and solc through svm under `/root/.svm`, then switched to `USER exhume`. On Debian `/root` is mode 0700, so uid 10001 could neither run `forge` nor find solc.

**Layout of the new toolchain stage.**

- The user `exhume` (uid and gid 10001, home `/home/exhume`) is created first. `HOME=/home/exhume` and `PATH=/home/exhume/.foundry/bin:$PATH` are set with `ENV`.
- `foundryup`, the forge-std clone (into `/opt/forge-std`, a directory created empty and owned by `exhume` for the clone), and the solc warm build all run as `USER exhume`. Foundry therefore lands in `/home/exhume/.foundry`, and svm puts solc under `$HOME`.
- **Where svm puts solc.** The engine's `listInstalledSolc()` looks in `svmRoots()` (`engine/src/seance/bytecode.ts`): `$SVM_HOME`, `~/.svm`, and on Linux `$XDG_DATA_HOME/svm` or `~/.local/share/svm`. With `HOME=/home/exhume` and neither `SVM_HOME` nor `XDG_DATA_HOME` set, solc is at `/home/exhume/.svm/<version>/solc-<version>` or at `/home/exhume/.local/share/svm/<version>/solc-<version>`. Which of the two svm picks depends on the svm version bundled in Foundry 1.5.1 and was not confirmed in this design. The image build therefore does not hard-code either: it searches the two roots, prints the path it finds for each of 0.4.19 and 0.8.28, and fails if neither root has a readable, executable `solc-<version>`. The Measurement Run records the path in the findings file.
- After the install, a root step runs `chown -R root:root /home/exhume /opt/forge-std`, `chmod -R go-w,a+rX /home/exhume /opt/forge-std`, and `chmod 0755 /home/exhume`. The home directory itself must be root-owned: the owner of a directory can rename or delete the entries inside it, so a user-owned `/home/exhume` would let uid 10001 replace `.foundry` even when every file in it is root-owned. With the whole tree root-owned, forge, solc, and forge-std are readable and executable for uid 10001 and not writable (Requirement 14.2, 14.3, 20.13).
- **What must stay writable is decided by a build-time check, not guessed.** After hardening, the stage runs as `USER exhume` and builds and tests a fixture project in `/tmp/fixture-run` (a copy of `worker/docker/fixture/`): one 0.8.28 contract, one 0.4.19 contract, and one test that imports forge-std from `SEANCE_FORGE_STD_DIR`, with a `foundry.toml` that uses the same remapping and allow-path form as the engine's `foundry-config.ts`. `forge build --offline` and `forge test --offline` must succeed, or the image build fails (Requirement 20.15). The intended result is that nothing under `HOME` has to be writable, because each Run writes `cache/`, `out/`, and `seance-out/` inside its own Run_Directory. If the check shows that `forge` needs to write one directory under `HOME` (for example `/home/exhume/.foundry/cache`), that single directory is created empty and owned by `exhume` in the root step, and nothing else is opened. The Measurement Run is the first place where this is observed on the real image, and the findings file records the outcome.

```dockerfile
# syntax=docker/dockerfile:1
# worker/Dockerfile. Build context: the repository root.
#   fly deploy . --config worker/fly.toml --ha=false --build-arg WORKER_VERSION=$(git rev-parse --short HEAD)            # default target: runtime
#   fly deploy . --config worker/fly.measure.toml --ha=false    # target: measure (build-target in the toml)
# Run from the repository root (the `.` is the build context). Both tomls name the Dockerfile as
# `dockerfile = "Dockerfile"`, which Fly resolves relative to the toml's folder (worker/).

############################ toolchain (written first) ############################
FROM --platform=linux/amd64 node:24-bookworm-slim AS toolchain
ARG FOUNDRY_VERSION=1.5.1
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
# Make the toolchain root-owned: readable and executable for uid 10001, not writable by it.
USER root
RUN chown -R root:root /home/exhume /opt/forge-std \
 && chmod -R go-w,a+rX /home/exhume /opt/forge-std \
 && chmod 0755 /home/exhume
# Build-time check as uid 10001 (Requirement 20.15). Fails the build if forge cannot run read-only.
COPY worker/docker/check-toolchain.sh /opt/check-toolchain.sh
COPY worker/docker/fixture/ /opt/fixture/
RUN chmod 0755 /opt/check-toolchain.sh
USER exhume
RUN /opt/check-toolchain.sh \
 && cp -r /opt/fixture /tmp/fixture-run && cd /tmp/fixture-run \
 && forge build --offline \
 && forge test --offline \
 && cd / && rm -rf /tmp/fixture-run

############################ bundle ############################
FROM --platform=linux/amd64 node:24-bookworm-slim AS bundle
ARG PNPM_VERSION=11.25.0
RUN npm install -g "pnpm@${PNPM_VERSION}" && pnpm -v | grep -qx "${PNPM_VERSION}"
WORKDIR /repo
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY engine/package.json engine/
COPY worker/package.json worker/
RUN pnpm install --frozen-lockfile
COPY engine/ engine/
COPY worker/ worker/
WORKDIR /repo/worker
# esbuild bundles the Worker and the engine modules it imports into plain ESM. The banner gives CommonJS
# dependencies (ajv) a `require`. JSON schemas are imported with `type: "json"` and are bundled, so no
# schema files are copied. No tsx or other TypeScript loader exists at run time.
RUN pnpm exec esbuild src/server.ts --bundle --platform=node --target=node24 --format=esm \
      --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" \
      --outfile=dist/server.js \
 && pnpm exec esbuild ../engine/src/seance/cli.ts --bundle --platform=node --target=node24 --format=esm \
      --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" \
      --outfile=dist/cli.js
# The templates are read at run time with new URL("./templates/", import.meta.url), so they sit next to the bundles.
RUN mkdir -p dist/templates && cp -r ../engine/src/seance/templates/. dist/templates/
# Build checks (Requirement 20.16): fail the image build if a template or a bundle is missing.
RUN set -eu; \
    for f in Handler.sol Classifier.sol Seance.t.sol Witness.t.sol Replay.t.sol; do test -s "dist/templates/$f"; done; \
    test -s dist/server.js; test -s dist/cli.js; \
    diff -r ../engine/src/seance/templates dist/templates; \
    node dist/cli.js --help > /dev/null
# Seed Reports must validate before the image is built (Requirement 6.17).
RUN pnpm exec vitest --run test/seeds.test.ts

############################ measure (Requirement 27.9) ############################
FROM toolchain AS measure
USER root
WORKDIR /app
COPY --chown=root:root graveyard/bec/ /app/graveyard/bec/
COPY --from=bundle --chown=root:root /repo/worker/dist/cli.js /app/dist/cli.js
COPY --from=bundle --chown=root:root /repo/worker/dist/templates/ /app/dist/templates/
COPY --chown=root:root worker/measure/measure.sh /app/measure.sh
RUN chmod 0755 /app/measure.sh && chmod -R go-w,a+rX /app \
 && for f in Handler.sol Classifier.sol Seance.t.sol Witness.t.sol Replay.t.sol; do test -s "/app/dist/templates/$f"; done \
 && test -s /app/dist/cli.js
USER exhume
# No ENTRYPOINT. fly.measure.toml starts `sleep infinity` through [processes].

############################ runtime (last stage = default target) ############################
FROM toolchain AS runtime
USER root
RUN install -d -o exhume -g exhume -m 0700 /data /tmp/exhume-runs
WORKDIR /app
COPY --from=bundle --chown=root:root /repo/worker/dist/server.js /app/dist/server.js
COPY --from=bundle --chown=root:root /repo/worker/dist/templates/ /app/dist/templates/
COPY --chown=root:root worker/seeds/ /app/seeds/
COPY --chown=root:root graveyard/bec/ /app/graveyard/bec/
RUN chmod -R go-w,a+rX /app \
 && for f in Handler.sol Classifier.sol Seance.t.sol Witness.t.sol Replay.t.sol; do test -s "/app/dist/templates/$f"; done \
 && test -s /app/dist/server.js \
 && ! test -e /app/.git && ! find /app -name '.env*' | grep -q .
ENV NODE_ENV=production
ENV GRAVEYARD_DIR=/app/graveyard
ENV SEEDS_DIR=/app/seeds
USER exhume
EXPOSE 8080
ENTRYPOINT ["node", "/app/dist/server.js"]
```

`worker/docker/check-toolchain.sh` is one small bash script, written with an explicit failure flag per check and not with `set -e` and `!`, because `set -e` ignores a negated command, which would let a writable path pass silently. It checks, as the current user: `forge` is on `PATH`, readable, executable, and not writable; each of `solc-0.4.19` and `solc-0.8.28` exists in `$HOME/.svm/<v>/` or `$HOME/.local/share/svm/<v>/`, is readable and executable, and is not writable (it prints the path it found); `/opt/forge-std/src/Test.sol` is readable and `/opt/forge-std` is not writable; and `touch /home/exhume/.probe` fails. It exits non-zero if any check failed. `measure.sh` runs the same script (Requirement 27.15).

Notes on the file:

- The templates are in `/app/dist/templates/`, next to `/app/dist/server.js`, because `templatesDir()` is `new URL("./templates/", import.meta.url)`. The earlier draft put them in `/app/templates/`, which the bundle would not have found.
- Only `/data` and `/tmp/exhume-runs` are owned by uid 10001. Everything under `/app`, `/opt`, and `/home/exhume` is root-owned without group or other write (Requirement 14.2, 14.3).
- The image sets no `SVM_HOME`, no `XDG_DATA_HOME`, and no RPC or Etherscan variable.
- The `measure` target is not used for production. The `runtime` target is last, so `fly deploy --config worker/fly.toml` builds it without a `build-target` key.
- The `.git` and `.env` check in the `runtime` stage covers Requirement 20.4 for the paths copied into the image; the `worker/Dockerfile.dockerignore` keeps `.git` and `.env*` out of the build context.

### fly.toml

```toml
app = "exhume-worker"               # placeholder; set at `fly launch`
primary_region = "iad"
swap_size_mb = 512                  # top-level, not inside [[vm]]

[build]
  dockerfile = "Dockerfile"              # relative to this toml's folder (worker/); no build-target: the last stage, `runtime`, is built
  ignorefile = "Dockerfile.dockerignore" # same rule

[http_service]
  internal_port = 8080
  force_https = true
  auto_stop_machines = "off"
  auto_start_machines = true
  min_machines_running = 1

  [[http_service.checks]]
    grace_period = "90s"
    interval = "15s"
    timeout = "5s"
    method = "GET"
    path = "/healthz"

[[vm]]
  size = "shared-cpu-1x"
  memory = "512mb"

[env]
  PORT = "8080"
  ALLOWED_ORIGIN = "https://exhume-ecru.vercel.app,http://localhost:3000"
  GRAVEYARD_DIR = "/app/graveyard"
  SEEDS_DIR = "/app/seeds"
  DATA_DIR = "/data"
  RUN_TMP_ROOT = "/tmp/exhume-runs"
  SEANCE_TIMEOUT_SECONDS = "300"
  TRUST_FLY_CLIENT_IP = "true"
  LOG_CLIENT_IP = "false"
```

Non-secret only (Requirement 20.8/14.8 — zero Fly secrets exist for this app).

### Deployment / release procedure

**Every `fly` command below is run by the user.** The automation harness blocks `fly`, so the agent does not run any of them. The agent prepares the files and gives the user these exact commands, run from the repository root, and the user reports the output.

```bash
# one-time: create the app
fly apps create exhume-worker --org personal

# build & deploy, exactly one Machine (the `.` is the build context)
fly deploy . --config worker/fly.toml --ha=false --build-arg WORKER_VERSION=$(git rev-parse --short HEAD)

# verify
fly config show --app exhume-worker | grep -A2 auto_stop_machines
fly machine status <id> --app exhume-worker   # one machine, shared-cpu-1x, 512mb
fly logs --app exhume-worker                  # startup line, no errors

# wait 30 minutes, then the full smoke test (it runs two séances back to back)
sleep 1800
worker/smoke-test.sh https://exhume-worker.fly.dev --full

# rollback
fly releases --app exhume-worker
fly deploy . --config worker/fly.toml --image <previous-release-image> --ha=false
```

**Stalled push.** The first full deploy hung for over 30 minutes after `pushing layer`, and a plain retry with the builder cache finished in about a minute. If the push stalls for more than 10 minutes, the user cancels the command (Ctrl-C) and runs the same `fly deploy` command again. No other change is needed.

**Why 30 minutes.** One séance costs about 30 CPU-s (measured: 30.4 CPU-s, 40.1 s wall). A shared-cpu-1x Machine that idles for 15 minutes earns about 56 s of burst balance, which pays for one séance. The full smoke test runs `bec` and `bec-planted` back to back and needs about 60 CPU-s, so the wait before it doubles to 30 minutes. The Measurement Run keeps its own 15-minute wait, because it runs one séance.

### GitHub Actions probe workflow

A `schedule`-triggered workflow (outside the Fly app, in this repository) runs every 6 hours, hitting the read-only Smoke_Test subset (`/healthz`, `/readyz`, `GET /entries`, `GET /entries/:id/report` validate against the schema) against the deployed URL. Two consecutive failures require the operator to check `fly status`/`fly logs` and redeploy or roll back within 24 hours (Requirement 23.8). Because GitHub disables a `schedule` workflow after 60 days with no repository activity, and 3 Dec 2026 to 29 Jan 2027 (Service_End_Date) is 57 days, **a commit must land by 15 Jan 2027** to keep the schedule alive through the end date (Requirement 23.7) — tracked as a dated release-procedure step, not automated, since nothing in this repository can force a human to commit.

### Cost table

| Line | Basis | Monthly |
|---|---|---|
| Machine compute | `shared-cpu-1x`, 512 MB, always on, 30 days, `iad` | $3.69 |
| Outbound data transfer | 5 GB assumed, $0.02/GB (North America) | $0.10 |
| **Total** | | **$3.79** |

Against the $4.00 Monthly_Cost_Ceiling (Requirement 22.4), leaving ~$0.21 margin and, combined, a ≥$1.00 margin below the Free plan's $5 limit as required. Swap (`swap_size_mb = 512`) adds no separate line item — Fly does not bill swap as a distinct resource, it is part of the Machine configuration. No volume is provisioned (Decision D5), consistent with "no fixed charge beyond the Machine" (Requirement 22.2).

### Engine change list

The following are **engine-side** changes the Worker depends on; they belong on the engine's task list, not the worker's, per Requirement 26:

1. **`foundry-config.ts`: write `ffi = false` explicitly.** Currently the renderer emits `fs_permissions` but no `ffi` key (Requirement 15.1 names this a dependency on the engine spec, accepted by the maintainer).
2. **`index.ts`: export `checkPlantedBugAcceptance`, `deriveSenderLegacyBalance`, `parseRecords`, and the planting function** (moved from `engine/test/seance/planted-bug.ts` to `engine/src/seance/planted-bug.ts`, exported as `plantAllowanceBug`). All four are already implemented in `acceptance.ts`/`report.ts`/the test helper; only the export surface changes (Requirement 26.2).
3. **`runBecAcceptance`: separate output root from graveyard input root.** Today it writes to `<graveyardRoot>/bec/seance-report.json` (same root it reads from); the Worker never calls `runBecAcceptance` to update the graveyard (Requirement 2.4/26.3), so this is cosmetic for the Worker's own code paths (the Worker calls `runSeance`/`checkBecAcceptance` directly, not `runBecAcceptance`), but the requirement names it as a dependency to fix regardless — add an `outputRoot` option mirroring `runPlantedBugAcceptance`'s existing `outputRoot` field, defaulting to `graveyardRoot` for backward compatibility with the CLI's `accept-bec` command.
4. **`report.ts` / `index.ts`: export `findTailStart` and `createKeptFilter`, and use both inside `parseRecords`.** `findTailStart(idxs, runs)` returns `{ starts, tailStart }` and replaces the inline boundary computation of `parseRecords` step 2 (Requirement 26.9, DD4). `createKeptFilter()` replaces the inline `seqDone` logic of step 5. `parseRecords` behaviour does not change, and its existing tests must keep passing. The Worker's live reader imports both and keeps no copy.
5. **`ProcessRunner` hook via `opts.runner`: already supported, no change needed.** `entry.ts`'s `SeanceOptions.runner` is passed straight into `resolveDeps` and from there into `RunnerDeps.runner`, which is exactly the seam the Worker's custom oom/limit-wrapping `ProcessRunner` plugs into (Requirement 26.6 confirmed satisfied as-is — verified by reading `entry.ts` lines defining `resolveDeps`).

## Components and Interfaces

```ts
// catalogue.ts
export interface CatalogueEntry {
  id: "bec" | "bec-planted";
  name: string;
  description: string;
  contract: string;
  address: string;
  network: string;
  solcVersion: string;
  optimizer: boolean;
  causeOfDeath: string;
  plantedBugDemonstration: boolean;
}
export function catalogue(): readonly CatalogueEntry[];

// run-manager.ts
export type RunStatus = "running" | "succeeded" | "failed" | "timed-out";
export type RunPhase = "building" | "discovery" | "witness" | "replay";

export interface Run {
  id: string;                      // ^[0-9a-f]{32}$
  entryId: "bec" | "bec-planted";
  status: RunStatus;
  phase: RunPhase | null;          // null once terminal
  startedAt: string;               // ISO 8601 UTC
  finishedAt: string | null;
  timeoutSeconds: number;
  deadlineAt: number;              // ms epoch, monotonic-clock anchored
  progress: Progress;
  report: SeanceReport | null;     // set only on succeeded
  error: ErrorBody["error"] | null; // set only on failed/timed-out
  cachedReportUpdated: boolean;
}

export interface RunManager {
  start(entryId: "bec" | "bec-planted"): Result<Run, "BUSY">;
  get(id: string): Run | undefined;
  activeRun(): Run | undefined;
  sweepRetention(): void;          // drops terminal runs beyond 60 min / 20 retained
}

// progress.ts
export interface Progress {
  phase: RunPhase;
  elapsedMs: number;
  calls: number;
  fuzzCalls: number;
  counts: Record<"match" | "reason-modernised" | "exorcised" | "port-bug", number>;
  firstExorcismFuzzOrdinal: number | null;
  updatedAt: string;               // ISO 8601 UTC
}

export function phaseFromArgv(args: readonly string[]): RunPhase | undefined;

export interface IncrementalJsonlReader {
  /** Feeds newly appended bytes; returns the updated aggregate. Buffers a partial trailing line. */
  push(chunk: string): Progress["counts"] & { calls: number; fuzzCalls: number; firstExorcismFuzzOrdinal: number | null };
}
export function createIncrementalJsonlReader(maxSequences: number): IncrementalJsonlReader;

// report-cache.ts
export interface CachedReport {
  entryId: "bec" | "bec-planted";
  generatedAt: string;
  source: "seed" | "run";
  runId: string | null;
  report: SeanceReport;
}
export interface ReportCache {
  get(entryId: string): CachedReport | undefined;
  replace(entryId: string, report: SeanceReport, runId: string): Promise<void>; // atomic temp+rename
  loadOrSeed(entryId: string): Promise<void>;                                   // startup path
}

// errors.ts
export interface ErrorBody {
  error: {
    code: string;          // upper-snake-case, member of the documented set
    message: string;       // printable ASCII, <=500 chars
    details?: Record<string, unknown>;
  };
}
export function mapSeanceError(e: SeanceError): { status: number; body: ErrorBody };

// rate-limit.ts
export interface RateLimiter {
  checkRequest(ip: string): { allowed: boolean; retryAfterSeconds?: number };
  checkStart(ip: string): { allowed: boolean; retryAfterSeconds?: number };
  checkDaily(): { allowed: boolean; retryAfterSeconds?: number };
  recordStart(ip: string): void;
}

// process-runner.ts (worker's own, wrapping the engine's ProcessRunner contract)
export function createWorkerProcessRunner(limits: { maxPids: number; maxFiles: number }): ProcessRunner; // from engine's process-runner.ts type
```

## Data Models

```ts
// Entry element of GET /entries (Requirement 1.3, 1.7)
interface EntryResponse extends CatalogueEntry {
  lastReport: {
    available: boolean;
    generatedAt: string | null;
    source: "seed" | "run" | null;
    runId: string | null;
    firstExorcismFuzzOrdinal: number | null;
    counts: Record<"match" | "reason-modernised" | "exorcised" | "port-bug", number> | null;
  };
  busy: boolean;
}

// POST /seances response body (Requirement 3.2)
interface StartResponse {
  id: string;
  entryId: string;
  status: "running";
  phase: "building";
  startedAt: string;
  timeoutSeconds: number;
  links: { self: string; events: string };
}

// GET /seances/:id response body (Requirement 4.2)
interface RunStatusResponse {
  id: string;
  entryId: string;
  status: RunStatus;
  phase: RunPhase | null;
  startedAt: string;
  finishedAt: string | null;
  elapsedMs: number;
  timeoutSeconds: number;
  progress: Progress | null;
  report: SeanceReport | null;
  error: ErrorBody["error"] | null;
  cachedReportUpdated: boolean;
}

// Busy_Response body (Requirement 5.3-5.6)
interface BusyResponse {
  error: { code: "BUSY"; message: string };
  busy: {
    runId: string; entryId: string; status: "running"; phase: RunPhase;
    startedAt: string; elapsedMs: number; timeoutSeconds: number; progress: Progress;
  };
  cachedReport: CachedReport | null;
}
```

All of these are plain, serializable objects; `SeanceReport` is the engine's own type (`engine/src/seance/types.ts`), passed through unchanged (round-trip property below).

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: argv-to-phase mapping is total and correct

For any argv array produced by the engine's `buildForgeArgs` for any `Phase` (`build`, `discovery`, `witness{k}`, `replay{k}`, k in 1..10), `phaseFromArgv` returns the matching `RunPhase`; and for any array of arbitrary strings (fast-check `fc.array(fc.string())`), `phaseFromArgv` returns a value (possibly `undefined`) without throwing.

**Validates: Requirements 8.16**

### Property 2: run lock admits exactly one starter

For any N concurrent `start()` calls (N from 2 to 50) issued with no Active_Run at the start, exactly one returns a Run (HTTP 202 path) and N - 1 return the busy result (HTTP 429 `BUSY`), regardless of call interleaving.

**Validates: Requirements 5.7, 5.8**

### Property 3: rate limiter never exceeds its configured limit and evicts bounded

For any sequence of requests from one IP within one rolling window, the number of requests the limiter marks `allowed: true` for a given scope never exceeds the configured limit for that scope; and for any sequence of distinct IPs larger than the tracked-IP cap, the tracked-IP map size never exceeds the cap (least-recently-seen evicted first).

**Validates: Requirements 12.11, 12.10**

### Property 4: progress counts sum to calls, and are monotone over prefixes

For any generated `records.jsonl`-shaped stream (setup lines, fuzz sequences, and a replay tail, with lines that may be malformed) fed to the live reader in arbitrary chunks, at every point the four `counts` values sum to `calls`, and `fuzzCalls` is at most `calls`. For any two points where the first precedes the second, every `counts` value, `calls`, and `fuzzCalls` at the second is at least the value at the first, and a non-null `firstExorcismFuzzOrdinal` at the first equals that at the second (including after the replay tail has started, when the counts no longer change).

**Validates: Requirements 8.13, 8.14, 8.18**

### Property 5: cached-report replacement is atomic under interleaved reads

For any sequence of alternating `replace()` calls and concurrent reads of the Cached_Report file (simulated by injecting a delay/crash between the temp-write and the `rename`), every read returns either the complete previous document or the complete new document, never a partial document; and the served `report` always validates against the Report_Schema.

**Validates: Requirements 6.6, 7.8**

### Property 6: report round-trips through the cache unchanged

For any valid `SeanceReport`-shaped value, `serializeReport(parseReport(serializeReport(report)))` is byte-identical to `serializeReport(report)`, so storing and re-serving a report through the cache does not alter its content.

**Validates: Requirements 7.9**

### Property 7: SSE stream is well-formed and ends in exactly one `done`

For any simulated Run lifecycle (a sequence of phase transitions and a terminal outcome), the bytes written to the SSE response parse as valid Server-Sent-Events frames, each `data:` line parses as JSON, the event id strictly increases by 1, and the last event is `done`, with no event following it.

**Validates: Requirements 9.17, 9.14**

### Property 8: Run_Id is unguessable and collision-free within a process

For any number of Run_Ids generated by one Worker process (up to a few thousand, a practical fast-check bound), every id matches `^[0-9a-f]{32}$`, and all generated ids are pairwise distinct.

**Validates: Requirements 4.8, 4.9**

### Property 9: Run_Directory never leaks under fault injection

For any Run that ends via success, failure, timeout, or a simulated mid-run process crash (injected exception from the `ProcessRunner`), the Run_Directory does not exist on disk 30 seconds after the Run reaches a Terminal_Status.

**Validates: Requirements 16.11**

### Property 10: CORS echoes only the configured origin

For any `Origin` header value (arbitrary string, including values resembling allowed origins with extra characters, subdomains, or scheme/port changes) and any configured `ALLOWED_ORIGIN` list, the response's `Access-Control-Allow-Origin` header is present and equals the request's `Origin` **only** when the `Origin` is an exact string member of the configured list; otherwise no `Access-Control-Allow-Origin` header is set and the response is 403.

**Validates: Requirements 13.3, 13.5**

### Property 11: live progress equals the lines that `parseRecords` keeps

For any valid Record_File (setup lines with `idx` -1, 1 to `runs + 1` fuzz sequences whose lines are consecutive `idx` values, any classifications including lines after an `exorcised` line, and a replay tail that repeats a prefix of the last kept sequence when more than `runs` sequence starts exist), split into arbitrary chunks (including cuts inside a line) and optionally ending in a truncated last line without a newline, the live reader's final `calls`, `fuzzCalls`, four `counts` values, and `firstExorcismFuzzOrdinal` equal `totalCalls`, the number of kept records with `idx >= 0`, `counts`, and the `firstExorcismFuzzOrdinal` derived from `parseRecords(file, runs)`. Setup lines are counted, tail lines are not, and the truncated last line is ignored. The same equality holds at every newline-aligned prefix that `parseRecords` accepts. The test uses a small `runs` (for example 3) for the boundary and `INVARIANT_RUNS` in one fixed example.

**Validates: Requirements 8.18, 8.19**

**Property reflection.** Property 4's monotonicity subsumes a separately-considered "counts never decrease" property (redundant, folded in). A considered "Progress phase only moves forward" property was dropped: it restates Requirement 8.9's ordering constraint on a value (`phase`) that Property 1 already pins down structurally (it's a pure function of argv order, which the engine itself guarantees is monotonic by construction — build before test invocations), so testing it again as a Worker-level property would duplicate engine-level guarantees rather than test Worker logic. Property 11 is kept next to Property 4 because they test different things: Property 4 holds for any line stream, including malformed lines, while Property 11 pins the live reader to the engine's `parseRecords`, so any drift between the two boundaries fails a test. A considered "busy response always includes a validating cachedReport" property was folded into Property 5 (cache correctness implies any served `cachedReport` validates, regardless of which endpoint serves it).

## Error Handling

| Error_Code | HTTP | Where |
|---|---|---|
| `INVALID_REQUEST` | 400 | `POST /seances` malformed/unknown body fields |
| `UNKNOWN_ENTRY` | 400 (`POST /seances`) / 404 (`GET /entries/:id/report`) | unknown `entryId` |
| `RUN_NOT_FOUND` | 404 | bad/unknown Run_Id |
| `NO_CACHED_REPORT` | 404 | entry has no Cached_Report yet |
| `NOT_FOUND` | 404 | unknown route |
| `METHOD_NOT_ALLOWED` | 405 | wrong method on a known route (`Allow` header set) |
| `PAYLOAD_TOO_LARGE` | 413 | body exceeds `MAX_BODY_BYTES` |
| `UNSUPPORTED_MEDIA_TYPE` | 415 | non-JSON content-type on `POST /seances` |
| `BUSY` | 429 | Active_Run exists |
| `RATE_LIMITED` | 429 | a configured limit exceeded (`error.details.scope`) |
| `CORS_ORIGIN_NOT_ALLOWED` | 403 | disallowed `Origin` |
| `NOT_READY` | 503 | readiness check failing or shutting down |
| `INTERNAL` | 500 | unexpected exception, planting failure before a Run starts, or the graveyard input failing to load before a Run exists at `POST /seances` (Requirement 3.11). A Run that ends with the engine codes `MISSING_INPUT`, `INVALID_INPUT` or `AUTOPSY_REJECTED` reports that engine code, not `INTERNAL` |

Run-outcome errors (engine `SeanceError` codes) are never HTTP error statuses — they ride inside a 200 `GET /seances/:id` body or the SSE `done` event, per the "the failure belongs to the Run, not the HTTP request" rule (Requirement 10.4). Every error body validates against one JSON schema (`error.code`/`error.message`/`error.details?`), and every `error.code` the Worker emits is in the documented set above or the engine set in the mapping table — a vitest contract test asserts `SEANCE_ERROR_CODES` (engine) ⊆ the Worker's mapped codes (Requirement 26.8).

## Testing Strategy

**Unit tests** (vitest, no `forge`): request validation edge cases (missing/extra/malformed body fields), CORS header combinations, Error_Body shape for each documented code, config parsing with invalid values, SSE frame formatting for a scripted lifecycle, the planted-bug invocation wiring (mocking `plantAllowanceBug`), seed loading/validation at startup.

**Property tests** (vitest + fast-check, ≥100 iterations each, tagged `Feature: seance-worker, Property N: <text>`): the eleven properties above. Each test imports the pure function under test directly (`phaseFromArgv`, the rate limiter's check functions, the incremental JSONL reader, the atomic-replace path with injected faults, `serializeReport`/`parseReport`, the SSE framer, Run_Id generation, the cleanup sweep, the CORS matcher) — none of them starts `forge`.

**Engine tests** (in the engine suite, because the helpers live there): unit and property tests of `findTailStart` (boundary at the `runs + 1`-th `idx === 0` line, `idxs.length` when no tail exists) and of `createKeptFilter`, plus the unchanged existing `parseRecords` tests, which must pass after the refactor.

**Image-build checks** (run by `docker build`, not by vitest): `check-toolchain.sh` and `forge build` / `forge test --offline` on the fixture as uid 10001 (Requirement 20.15); the presence of `dist/templates/Handler.sol`, `Classifier.sol`, `Seance.t.sol`, `Witness.t.sol`, `Replay.t.sol`, `dist/server.js`, and `dist/cli.js` (Requirement 20.16); `node dist/cli.js --help` runs; the seed validation test (Requirement 6.17).

**Integration tests** (require the real engine, run inside the `worker/Dockerfile` image (the `toolchain` stage is enough) or an environment with Foundry 1.5.1 + solc installed): a contract test that runs one real (shortened fuzz-seed) séance through the Worker's actual `ProcessRunner` wrapper and asserts `records.jsonl` exists at the expected path and parses, and that logged argv for each phase maps to the expected `RunPhase` (Requirement 26.4) — this is the one test that cannot be faked with a scripted `ProcessRunner`, because it is verifying the *real* engine's argv shapes haven't drifted from what `phaseFromArgv` expects.

**Smoke test** (`worker/smoke-test.sh`, Requirement 24): read-only subset (`/healthz`, `/readyz`, `GET /entries`, `GET /entries/:id/report` schema-validated) runnable any time; full mode (real `bec` and `bec-planted` runs, busy-response check, SSE phase-order check, CORS check, bad-body checks) run only ≥30 minutes after a deploy/restart (two séances at about 30 CPU-s each), against a locally-started image or the deployed URL.

## Known risks

- **CPU throttling right after a restart.** Burst_Balance resets to ~5 s; a Run started in that window may legitimately time out. The Worker treats this as a normal `timed-out` outcome, not a bug (Requirement 21.5). The measured cost of one séance is about 30 CPU-s (30.4 CPU-s over 40.1 s wall), and 15 minutes idle earns only about 56 s of burst balance, enough for one séance and not two. The full smoke test, which runs two séances back to back, therefore waits 30 minutes after a deploy or restart. Any monitoring that fires immediately after a deploy should expect a possible early timeout, and so should a second Run started soon after a first.
- **Swap on a shared-CPU Machine** mitigates transient memory spikes but swapped memory is drastically slower; a séance that spills to swap risks compounding with CPU throttling to exceed the 300 s deadline. The measured run used 0 MB of swap, so it did not exercise the slow path, and the 300 s limit is untested under swap pressure. Swap stays a safety net only.
- **Measured headroom is moderate, not large.** The Measurement Run peaked at 308 MB of the 462 MB usable RAM, a margin of about 154 MB with swap unused. That run was the engine CLI alone. In production the Worker's Node process (a few tens of MB) runs next to the séance in the same Machine, so the real peak is higher than 308 MB by roughly that amount. The first production smoke test records the Worker's own resident size. A séance for `bec-planted` has not been measured separately, and is expected to be similar because it differs from `bec` by one source edit.
- **SSE behind Fly's proxy.** Fly's edge proxy has its own idle-connection behavior that is not fully documented for long-lived SSE; the 15 s heartbeat is sized well under commonly-seen idle timeouts (60 s+) but was not verified against Fly's current proxy behavior specifically for this design — worth confirming empirically once deployed.
- **Daily budget resets on restart**, as noted in the config section — acceptable given the fixed-cost billing model, but means the budget is a soft CPU-load cap, not a hard spend cap.
- **GitHub Actions schedule auto-disable.** A missed 15 Jan 2027 commit silently stops the external probe; there is no automated safeguard for this beyond the written release-procedure reminder.
- **Engine progress/cancel gaps (Assumption A3).** The engine's `ProcessRunner` has no cancellation hook and no progress callback; the Worker's entire progress and phase-tracking design is built around *inference* from argv and file polling rather than a first-class API, which is inherently a bit fragile to engine-internal changes (mitigated by the contract test in Testing Strategy, but that test only catches drift, it doesn't prevent the underlying coupling).

## Implementation notes

- The run manager calls `resolveDeps`, drops `graveyardRoot`, and then calls `runSeanceWithDeps`. The engine entry `runSeance` always fills `graveyardRoot`, so it would write a report into the graveyard.
- SSE event ids count per connection, not per run. Per-client progress throttling would leave gaps in a per-run counter.
- `/healthz` still applies the CORS origin check, so a disallowed browser Origin gets 403. Fly's checks send no Origin.
- The 429 `BUSY` body has the top-level keys `busy` and `cachedReport` besides `error`. `ERROR_BODY_SCHEMA` allows exactly those two optional extra keys.
- `phaseFromArgv` accepts any digits for k: `^Witness11$` gives witness with k 11, and `^Witness01$` gives k 1. The engine only ever emits k 1..10.
- The disk-limit kill is logged with the `run-killed` reason `disk`.

## Deviations and clarifications

- **`planted.ts`'s dependency on an engine export that does not exist yet.** The design assumes `engine/src/seance/index.ts` will export `plantAllowanceBug`, `checkPlantedBugAcceptance`, `deriveSenderLegacyBalance`, and `parseRecords` (Requirement 26.2). Today only `checkBecAcceptance` is exported from `index.ts`; the others live in `acceptance.ts`/`report.ts` (not re-exported) or in `engine/test/seance/planted-bug.ts` (a test file). This is called out in the requirements themselves as a dependency, not a silent gap, but the Worker's task list cannot proceed on `bec-planted` until the engine task list ships this change.
- **`runBecAcceptance`'s output-root parameter (Requirement 26.3) is not actually called by the Worker.** The Worker calls `runSeance` + `checkBecAcceptance` directly (so it can supply its own `ProcessRunner` and avoid writing into the graveyard at all, by simply not passing `graveyardRoot` to `runSeance`), not `runBecAcceptance`. The requirement still asks for the engine fix, presumably for the CLI's own `accept-bec` command's hygiene, so this design implements it as an engine change without the Worker depending on it functionally.
- **`createKeptFilter` goes beyond Requirement 26.9.** The requirement names one helper for the replay-tail boundary. Requirement 8.19 compares live progress with the lines `parseRecords` keeps, and `parseRecords` also drops the lines of a sequence after its first `exorcised` line. To avoid a second copy of that rule in the Worker, this design extracts it as `createKeptFilter` in the engine. If the maintainer prefers to keep the requirement's scope, the alternative is to drop the post-exorcism rule from the live reader and weaken Property 11 to files without lines after an `exorcised` line.
- **Fly path resolution (resolved by measurement).** Fly resolves `[build] dockerfile` and `ignorefile` relative to the folder of the toml, even for a path that looks absolute. The first deploy, with `dockerfile = "worker/Dockerfile"`, looked for `worker/worker/Dockerfile`. Both tomls now use `dockerfile = "Dockerfile"` and `ignorefile = "Dockerfile.dockerignore"`, and deploys run from the repository root as `fly deploy . --config worker/<file>.toml --ha=false`. The build context is then the repository root, and no `--dockerfile` flag is used.
- **Stalled image push.** The first full deploy hung for over 30 minutes after `pushing layer`, and a retry with the builder cache finished in about a minute. The release procedure says to cancel and rerun if a push stalls for more than 10 minutes. The cause is not known.
- **Post-deploy wait is 30 minutes, not 15.** The measured cost of about 30 CPU-s per séance and about 56 s of burst balance earned by 15 idle minutes show that the full smoke test (two séances) needs 30 minutes. The Measurement Run keeps its 15-minute wait, which is the protocol that was run.
- **Fly commands are run by the user.** The automation harness blocks `fly`. The measurement and release procedures list the exact commands, and the user runs them.
- **svm layout and writable paths under `HOME` are decided by the build, not by this document.** Which of `~/.svm` and `~/.local/share/svm` svm uses in Foundry 1.5.1, and whether `forge` needs any writable directory under `/home/exhume`, are not confirmed here. `check-toolchain.sh` and the fixture build and test as uid 10001 settle both at image-build time, and the Measurement Run records the result.
- **SSE heartbeat interval vs. Fly proxy idle timeout** is a known risk (above) rather than a resolved design point, since the requirement fixes the heartbeat at 15 s but the actual safety margin against Fly's proxy depends on undocumented proxy behavior.
