# Implementation Plan: Séance Worker

## Overview

The plan has three parts, and the order is mandatory.

- **Part A, engine changes (tasks 1 to 6).** The Worker depends on small changes in `engine/src/seance`: `ffi = false` in the generated `foundry.toml`, the shared replay-tail helpers (`findTailStart`, `createKeptFilter`), the planting function and acceptance helpers exported from `index.ts`, a separate output root for the acceptance runners, and a test that pins the argv shapes the Worker maps to run phases. Checkpoint 6 closes Part A.
- **Part B, toolchain and measurement (tasks 7 to 11).** Worker scaffolding, the `toolchain`, `bundle`, and `measure` stages of `worker/Dockerfile`, the throwaway `worker/fly.measure.toml`, `worker/measure/measure.sh`, and the Measurement Run on Fly (Requirement 27). Checkpoint 11 is "Checkpoint - Measurement passes: stop and ask the user if it failed".
- **Part C, the Worker (tasks 12 to 29).** All Worker source code. **No Worker source code (`worker/src/**`) may be written before checkpoint 11 passes.** Tasks 7 to 10 add only scaffolding, Docker, shell, and config files.

Notes that apply to the whole plan:

- **The Worker runs the engine in-process.** It calls `runSeance` from `engine/src/seance/index.ts` inside the Worker's Node process and passes its own `ProcessRunner` as `opts.runner`. There is no child Node process (Requirement 26.6).
- **Fly tasks need the user.** The automation harness blocks `fly` commands, so the user runs every `fly` step of tasks 10.1, 10.2, 28.1, and 28.2. The automation does only the file work and reads the output the user pastes back. The steps need the user's Fly account: `flyctl` logged in (`fly auth whoami`), an organisation, the app names, and the payment-card status of the organisation (Assumption A6). If any of these is missing, the task stops and asks the user. It never guesses an app name, never creates an organisation, and never changes billing.
- **Fly build paths.** Fly resolves `[build] dockerfile` and `ignorefile` relative to the folder of the TOML file, even for absolute paths. Both TOML files are in `worker/`, so they use `dockerfile = "Dockerfile"` and `ignorefile = "Dockerfile.dockerignore"`. Every deploy runs from the repository root as `fly deploy . --config worker/<file>.toml --ha=false`, so the build context is the repository root. The measurement app `exhume-measure` is throwaway and is destroyed after the findings file is committed (DD3, Requirement 27.8).
- **Measurement failure means ask the user.** If the Measurement Run shows an OOM kill, a wall time over 300 s, or peak memory plus swap use over 1,024 MB (Requirement 27.5), the work stops and the user decides (Requirement 27.6). The agent never selects a 1 GB Machine on its own. Everything under `worker/src` stays unwritten until the user answers.
- Local Docker runs of the `measure` image (task 8.3) emulate linux/amd64 on Apple Silicon. They prove that the toolchain permissions and the bundle layout work as uid 10001. They are **not** the Measurement Run and their timings and memory figures are not recorded as measurement results.
- Implementation language is TypeScript (strict, Node 24, pnpm workspace, vitest, fast-check). The Worker follows the engine's test conventions (tests in `worker/test/`, engine tests in `engine/test/seance/`).
- Design decisions DD1 to DD7 are implemented as follows: DD1 in task 16.1, DD2 and DD5 in 8.2, DD3 in 10.2, DD4 in 2.1 and 17.3, DD6 in 8.2 and 24.1, DD7 in 8.2 and 9.2.
- The design's `createKeptFilter` helper (Deviations and clarifications) is implemented in task 2.1 as decided by the design.
- Two paths follow the design and not the wording of the request: the measurement script is `worker/measure/measure.sh`, and the smoke script is `worker/smoke-test.sh`. The bundle entry is `worker/src/main.ts` (boot code) which imports `server.ts`, and it is bundled to `dist/server.js`, the file named in the design's Dockerfile.

## Tasks

- [x] 1. Engine: write `ffi = false` explicitly in the generated `foundry.toml`
  - [x] 1.1 Emit `ffi = false` from `renderFoundryToml`
    - In `engine/src/seance/foundry-config.ts`, add the line `ffi = false` to the `[profile.default]` section, next to `fs_permissions`.
    - Keep `fs_permissions = [{ access = "read", path = "./out" }, { access = "read-write", path = "./seance-out" }]` byte for byte, and add no other path.
    - _Requirements: 15.1, 15.2, 26.7_

  - [x] 1.2 Update the tests that assert exact `foundry.toml` text
    - Update `engine/test/seance/foundry-config.test.ts` and `engine/test/seance/project-generator.test.ts` (and any other exact-text or snapshot test that fails). Add an assertion that `ffi = false` is present exactly once and that `fs_permissions` is unchanged.
    - Run `pnpm --filter engine exec vitest --run test/seance/foundry-config.test.ts test/seance/project-generator.test.ts`.
    - _Requirements: 15.1, 15.2_

- [x] 2. Engine: shared replay-tail helpers for `parseRecords` and live progress
  - [x] 2.1 Extract `findTailStart` and `createKeptFilter` in `engine/src/seance/report.ts`
    - Add `export function findTailStart(idxs: readonly number[], runs: number): { starts: number[]; tailStart: number }` exactly as in the design (DD4): `starts` are the positions of lines with `idx === 0`, and `tailStart` is `starts[runs]` or `idxs.length` when no tail exists.
    - Add `export function createKeptFilter(): (rec: { idx: number; classification: string }) => boolean`, a stateful predicate that returns `false` for the lines of a sequence after its first `exorcised` line and resets on `idx === 0` (the rule of `parseRecords` step 5, `seqDone`).
    - Refactor `parseRecords` step 2 to use `findTailStart` and step 5 to use `createKeptFilter`. Behaviour must not change: every existing test in `engine/test/seance/report.records.test.ts`, `report.findings.test.ts`, `report.exorcism.property.test.ts`, and `acceptance.test.ts` must still pass unchanged.
    - Do not edit `index.ts` here. Task 3.2 exports both helpers.
    - _Requirements: 8.18, 26.9_

  - [x] 2.2 Write engine tests for the two helpers
    - New file `engine/test/seance/report.tail.test.ts`. Unit tests: no tail (`tailStart === idxs.length`), the boundary at the `runs + 1`-th `idx === 0` line, `runs = 3` with a repeated last sequence, empty input, setup lines (`idx === -1`) before the first sequence.
    - fast-check property: for any generated record file, the lines that `parseRecords` keeps equal the lines before `tailStart` after `createKeptFilter` is applied (this is the engine-side basis of Property 11).
    - _Requirements: 8.18, 8.19, 26.9_

- [x] 3. Engine: planting function and public exports
  - [x] 3.1 Move `plantAllowanceBug` into `engine/src`
    - Create `engine/src/seance/planting.ts` with `ALLOWANCE_DECREMENT` and `plantAllowanceBug(portSource)` copied from `engine/test/seance/planted-bug.ts` (same behaviour: it throws unless the statement occurs exactly once, and it removes the statement and the line it sits on).
    - Reduce `engine/test/seance/planted-bug.ts` to a thin re-export from `../../src/seance/planting.js`, so `planted-bug.test.ts` and `planted-bug.docker.test.ts` keep working unchanged.
    - Do not edit `index.ts` here. Task 3.2 exports the function.
    - _Requirements: 2.2, 2.3, 26.2_

  - [x] 3.2 Export the Worker's engine surface from `index.ts` and test it
    - In `engine/src/seance/index.ts` add the exports `findTailStart`, `createKeptFilter`, `parseRecords` (from `report.js`), `plantAllowanceBug` (from `planting.js`), `checkPlantedBugAcceptance`, `deriveSenderLegacyBalance`, `runPlantedBugAcceptance`, and the types `ProcessRunOptions` and `ProcessResult` (from `process-runner.js`). `checkBecAcceptance`, `validateReport`, `parseReport`, `serializeReport`, `seanceReportSchema`, `SEANCE_ERROR_CODES`, `loadGraveyardInput`, `runSeance`, `createProcessRunner`, and `ProcessRunner` are already exported and stay.
    - New test `engine/test/seance/index.exports.test.ts`: import each name from `../../src/seance/index.js` and assert it is a function (or defined). This pins the surface the Worker may import.
    - _Requirements: 26.1, 26.2, 26.9_

- [x] 4. Engine: separate output root for the acceptance runners
  - [x] 4.1 Add `outputRoot` to `runBecAcceptance`
    - In `engine/src/seance/acceptance.ts`, add `outputRoot?: string` to `BecAcceptanceDeps`, defaulting to `graveyardRoot` so the CLI command `accept-bec` keeps its behaviour. Write the report with `writeReportAtomic(outputRoot ?? graveyardRoot, name, report)`. Input is read only from `graveyardRoot`.
    - `runPlantedBugAcceptance` already has `outputRoot` and never writes into `graveyardRoot`. Keep that, and document both options in the doc comments.
    - _Requirements: 15.5, 26.3_

  - [x] 4.2 Test that the input graveyard is never written
    - In `engine/test/seance/acceptance.test.ts` (use the `seance` test seam, no forge needed), add tests: with `outputRoot` set, the report appears under `<outputRoot>/bec/seance-report.json` and the input graveyard directory is byte-identical before and after; without `outputRoot`, the old behaviour is unchanged. Repeat the no-write check for `runPlantedBugAcceptance` with `outputRoot` unset (nothing written anywhere).
    - _Requirements: 2.4, 26.3_

- [x] 5. Engine: pin the `opts.runner` seam and the argv shapes
  - [x] 5.1 Record the argv sequence of a fake-runner run
    - New test `engine/test/seance/entry.argv.test.ts`. Call `runSeance(input, { runner })` (the Entry_Point) with a fake `ProcessRunner` that records `{ cmd, args }` of every call and returns canned forge results (reuse the fakes of `entry.test.ts` and `runner.run.test.ts`). Assert that the Entry_Point accepts `opts.runner` and passes it through `resolveDeps` to the Runner.
    - Assert the recorded argv sequence: `["build", "--offline", ...]`; discovery `["test", "--match-contract", "^SeanceDiscovery$", ...]`; witness `["test", ..., "^Witness<k>$", ...]`; replay `["test", ..., "^SeanceReplay<k>$", ...]`, for k from 1 (use an input that yields at least one exorcism or port-bug finding so witness and replay run).
    - Write the recorded argv arrays (only `args`) to `engine/test/fixtures/argv/phases.json`, regenerated by the test when `UPDATE_FIXTURES=1`, and compared otherwise. The Worker's contract test (task 17.2) reads this file.
    - _Requirements: 8.16, 26.4, 26.6_

- [x] 6. Checkpoint - Part A complete
  - Run `pnpm --filter engine exec tsc --noEmit` and the full engine suite `pnpm --filter engine exec vitest --run`. Both must pass. Docker-only tests may stay skipped as before.
  - Ensure all tests pass, ask the user if questions arise.

- [x] 7. Worker package scaffolding
  - [x] 7.1 Create the `@exhume/worker` package
    - Create `worker/package.json`: `name` `@exhume/worker`, `private` true, `type` `module`, `engines.node` `>=24 <25`, no runtime dependencies (the engine is bundled from its source by esbuild, and `node:http` is built in), devDependencies `esbuild`, `typescript`, `vitest`, `fast-check`, `@types/node` at the versions that `engine/package.json` uses. Scripts: `typecheck` (`tsc --noEmit`), `test` (`vitest --run`), `bundle` (added in task 24.1).
    - Create `worker/tsconfig.json` (strict, `module` and `moduleResolution` `NodeNext`, `target` ES2023, `resolveJsonModule`, includes `src` and `test`) following `engine/tsconfig.json`. Create `worker/vitest.config.ts` (include `test/**/*.test.ts`, exclude `test/integration/**`, which task 25 runs separately).
    - Add `worker` to `pnpm-workspace.yaml` `packages` and run `pnpm install`.
    - Scaffolding only: no file under `worker/src` yet.
    - _Requirements: 20.12, 24.14_

- [x] 8. Worker Dockerfile: toolchain, bundle, and measure stages
  - [x] 8.1 Toolchain check script, fixture, and ignore file
    - Create `worker/docker/check-toolchain.sh` as described in the design: explicit failure flags (no `set -e` with `!`), checks `forge` on `PATH`, readable, executable, not writable; `solc-0.4.19` and `solc-0.8.28` under `$HOME/.svm/<v>/` or `$HOME/.local/share/svm/<v>/`, readable, executable, not writable (prints the path found); `/opt/forge-std/src/Test.sol` readable and `/opt/forge-std` not writable; `touch /home/exhume/.probe` must fail. Exit non-zero if any check failed.
    - Create `worker/docker/fixture/`: `foundry.toml` with the same remapping, `allow_paths`, and `compilation_restrictions` form as `engine/src/seance/foundry-config.ts` (including `ffi = false`), one 0.8.28 contract, one 0.4.19 contract, one test that imports forge-std from `SEANCE_FORGE_STD_DIR`.
    - Create `worker/Dockerfile.dockerignore` excluding `.git`, every `node_modules`, `engine/test/docker/.cache`, `.kiro`, `web/`, and `.env*`, and keeping `engine/`, `worker/`, `graveyard/bec/`, and the root manifests.
    - _Requirements: 14.2, 14.3, 20.4, 20.13, 20.15, 27.15_

  - [x] 8.2 Write `worker/Dockerfile` with the `toolchain`, `bundle`, `measure`, and `runtime` stages
    - Write the stages in the order of the design: `toolchain` first, then `bundle`, `measure`, `runtime` (last, so it is the default target). The apt line, `foundryup` install with the version check, forge-std clone and pin, and the solc warm build with its two `grep` assertions are verbatim from `engine/test/docker/Dockerfile.seance`, including `git` (DD2). The user `exhume` (uid and gid 10001, home `/home/exhume`) is created first, `HOME=/home/exhume` is set, installs run as that user, then `chown -R root:root` and `chmod -R go-w,a+rX` make the toolchain root-owned (DD5). `check-toolchain.sh` and `forge build --offline` plus `forge test --offline` on the fixture run as uid 10001, and any failure fails the build.
    - `bundle` stage: install pnpm 11.25.0, `pnpm install --frozen-lockfile`, bundle `worker/src/main.ts` to `dist/server.js` only when it exists (task 24.1 adds it; until then the stage bundles only the engine CLI) and `engine/src/seance/cli.ts` to `dist/cli.js`, both ESM with the `createRequire` banner. Copy `engine/src/seance/templates/.` to `dist/templates/`. Fail the build if any of `Handler.sol`, `Classifier.sol`, `Seance.t.sol`, `Witness.t.sol`, `Replay.t.sol` or `dist/cli.js` is missing, if `diff -r` of the template directories differs, or if `node dist/cli.js --help` fails (DD6). JSON schemas are bundled with `type: "json"`, not copied.
    - `measure` target (DD7): `FROM toolchain`, copy `graveyard/bec/`, `dist/cli.js`, `dist/templates/`, and `worker/measure/measure.sh` root-owned, `chmod 0755` the script, re-check the templates, `USER exhume`, no `ENTRYPOINT` and no `CMD`.
    - `runtime` target: written now as specified in the design, completed and verified in task 24.
    - _Requirements: 14.1, 14.2, 14.3, 20.1, 20.3, 20.12, 20.13, 20.14, 20.15, 20.16, 20.17, 27.9_

  - [x] 8.3 Verify the image locally as uid 10001 (not the measurement)
    - Run `docker build --platform linux/amd64 --target measure -f worker/Dockerfile -t exhume-measure .`. The build itself runs `check-toolchain.sh` and the fixture `forge build` and `forge test` as uid 10001.
    - Run `docker run --rm --platform linux/amd64 --user 10001 exhume-measure bash -c 'cp -r /app/graveyard /tmp/gy && cd /tmp && time node /app/dist/cli.js run --graveyard bec --graveyard-root /tmp/gy --tmp-root /tmp'` and require exit 0 and a valid report. This proves that forge, solc, and forge-std work for uid 10001 without write access and that the bundled CLI finds `dist/templates/`.
    - Record the outcome in `worker/findings/local-image-check.md` with the sentence "This is an emulated local run and is not the Measurement Run." Do not copy its timing into `fly-512mb-measurement.md`.
    - If the build or run fails because svm puts solc in a different root or `forge` needs a writable directory under `HOME`, fix the Dockerfile as the design describes (open exactly one directory) and record the path.
    - _Requirements: 14.1, 14.2, 20.3, 20.13, 20.15, 20.16, 27.15_

- [x] 9. Measurement artefacts
  - [x] 9.1 Create `worker/fly.measure.toml`
    - Fly resolves `[build] dockerfile` and `ignorefile` relative to the folder of the TOML file, even when the path is absolute. Both files live in `worker/`, next to `fly.measure.toml`, so the values are the bare names `Dockerfile` and `Dockerfile.dockerignore`. The build context is the repository root, because the deploy command is run from the root (see 10.1).
    - Content as in the design: `app = "exhume-measure"`, `primary_region = "iad"`, top-level `swap_size_mb = 512`, `[build]` with `dockerfile = "Dockerfile"`, `build-target = "measure"`, `ignorefile = "Dockerfile.dockerignore"`, `[processes] app = "sleep infinity"`, `[[vm]]` `size = "shared-cpu-1x"` `memory = "512mb"`. No `[http_service]` and no `[[services]]`.
    - _Requirements: 27.2, 27.10_

  - [x] 9.2 Write `worker/measure/measure.sh`
    - Follow the design sketch: refuse to run unless `id -u` is 10001; export `HOME=/home/exhume`, `PATH` with `/home/exhume/.foundry/bin`, `SEANCE_FORGE_STD_DIR=/opt/forge-std`; unset `SVM_HOME` and `XDG_DATA_HOME`; copy `/app/graveyard` to `/tmp/gy`; print `machine_uptime_s` from `/proc/uptime`; run `/opt/check-toolchain.sh` and check the five template files; run the sampler in the background; run the séance with the bash `time` keyword (`TIMEFORMAT='wall_s=%R user_s=%U sys_s=%S'`); print `cli_exit`; stop the sampler and print the summary.
    - The sampler reads `/proc/meminfo` every 0.5 s and keeps the minimum `MemAvailable` and minimum `SwapFree`, and reads `VmHWM` from `/proc/<pid>/status` for each process whose `comm` is `forge`, `solc*`, or `node`. It must not read `/sys/fs/cgroup/memory.peak`. Put the parsing functions in a sourced file `worker/measure/sampler-lib.sh` so they can be tested on canned input. The summary prints `peak_memory_mb` (`MemTotal` minus min `MemAvailable`) and `swap_used_mb` (`SwapTotal` minus min `SwapFree`).
    - _Requirements: 27.3, 27.4, 27.11, 27.12, 27.13, 27.14, 27.15_

  - [x] 9.3 Test the sampler parsing on canned `/proc` samples
    - New `worker/test/measure.sampler.test.ts` (vitest, runs `bash` on `sampler-lib.sh` with files under `worker/test/fixtures/proc/`): canned `/proc/meminfo` samples give the right minimum `MemAvailable`, minimum `SwapFree`, peak memory, and swap use; canned `/proc/<pid>/status` files give `VmHWM` and are selected only for `forge`, `solc*`, and `node`; a missing or truncated file is skipped without failing. Skip the test when `bash` is not available.
    - _Requirements: 27.13, 27.14_

- [x] 10. Fly measurement (needs the user's Fly account)
  - Tasks 10.1 and 10.2 involve `fly` commands, and the harness blocks them, so the user runs them. The user has already run the measurement (see 10.2). If `flyctl` is not logged in, or the organisation or the payment-card status is unknown, **stop and ask the user**. The app `exhume-measure` is throwaway.
  - [x] 10.1 Deploy the throwaway app and run the measurement
    - The app `exhume-measure` already exists in the personal organization (created by the user). Do not run `fly apps create`. Deploy from the repository root with `fly deploy . --config worker/fly.measure.toml --ha=false`. The Dockerfile and ignore file come from the `[build]` section of the TOML, resolved relative to `worker/`. Do not pass a `--dockerfile` flag. Verify with `fly machine status` that one Machine runs as `shared-cpu-1x`, 512 MB.
    - Check that swap is active with `fly ssh console -a exhume-measure -C "cat /proc/meminfo"`. `SwapTotal` must be about 512 MB. If it is not, stop and ask the user.
    - Wait at least 15 minutes after the Machine is `started` (Requirement 27.3). Run the measurement as uid 10001 with `fly ssh console -a exhume-measure -u exhume -C "/app/measure.sh"`. If `-u` is not honoured, open a root session and run `runuser -u exhume -- /app/measure.sh`. Save the full output.
    - Capture dmesg as root (no `-u`): `fly ssh console -a exhume-measure -C "dmesg | grep -iE 'out of memory|oom-kill|killed process'"`. If `dmesg` is unavailable, note that and rely on `cli_exit`, a `Killed` line in `stderr.txt`, and exit status 137.
    - _Requirements: 27.1, 27.2, 27.3, 27.10, 27.11, 27.13, 27.15_

  - [x] 10.2 Write the findings file, show it to the user, commit it, and have the user destroy the throwaway app
    - **Status: the user has already run the measurement.** The raw output is saved in `worker/findings/fly-512mb-measurement.raw.txt`. The user reports the result as **PASS**: wall time 40.1 s, CPU 30.4 s, peak memory 308 MB of 462 MB usable, swap use 0, no OOM kill, 7,466 calls, 203 exorcised, 0 port bugs, `firstExorcismFuzzOrdinal` 50. The automation does not rerun the measurement and does not run any `fly` command.
    - The work of this task is: read the raw capture, write `worker/findings/fly-512mb-measurement.md` from it (check the figures above against the raw text and report any difference to the user), and show the file to the user BEFORE any commit. It has the shape of the design: date and commit, machine, uptime at the start, run-as user, wall time, CPU seconds (user plus system), peak memory (`MemTotal` minus min `MemAvailable`), swap use (`SwapTotal` minus min `SwapFree`), per-process `VmHWM`, OOM kill observed (and whether `dmesg` was available), toolchain permission checks (forge, solc 0.4.19, solc 0.8.28, forge-std readable and executable, not writable), templates present at `dist/templates/` (5 files), the svm location of solc, and the result lines.
    - Apply the rule of Requirement 27.5. **Time**: pass if wall time is at most 300 s. **Memory**: pass if no process was OOM-killed and peak memory plus swap use is at most 1,024 MB. Anything else is fail.
    - Commit the findings file (`git add worker/findings/fly-512mb-measurement.md worker/findings/fly-512mb-measurement.raw.txt` and commit) only after the user has seen it.
    - The destroy of the throwaway app (DD3, Requirement 27.8) is **run by the user**, after the findings file is committed. Give the user this exact command: `fly apps destroy exhume-measure --yes`. Expected result: the command reports that the app was destroyed, and `fly apps list` no longer shows `exhume-measure`. Ask the user to paste the `fly apps list` output back, and record the confirmation in the findings file.
    - **If either result is fail, or any step needed an account detail that is missing, stop here and ask the user. Do not pick a 1 GB Machine and do not continue to checkpoint 11 as passed.**
    - _Requirements: 27.4, 27.5, 27.6, 27.7, 27.8, 27.15_

- [x] 11. Checkpoint - Measurement passes: stop and ask the user if it failed
  - Read `worker/findings/fly-512mb-measurement.md`. Continue to task 12 only if both results are pass. If the time result or the memory result is fail (OOM kill, wall time over 300 s, or peak memory plus swap use over 1,024 MB), stop and ask the user for a decision. Never choose a 1 GB Machine.
  - Ensure all tests pass, ask the user if questions arise.

- [x] 12. Worker configuration and logging
  - [x] 12.1 Implement `worker/src/config.ts`
    - Parse the environment variables of the design's config table with their defaults, types, and ranges (Requirement 19.1). Empty string counts as missing. `SEANCE_TIMEOUT_SECONDS` must be an integer from 30 to 600. `ALLOWED_ORIGIN` is a comma-separated list of exact `scheme://host[:port]` origins; `*` or an invalid entry is an error. Return a typed `Config` object or throw `ConfigError` carrying only the variable name and the expected format, never the value.
    - Export `loadConfig(env)` so tests pass a plain object. `main.ts` (task 22.3) exits non-zero on `ConfigError`.
    - _Requirements: 13.1, 13.2, 16.2, 19.1, 19.2, 19.3, 19.5, 19.6_

  - [x] 12.2 Write unit tests for configuration
    - `worker/test/config.test.ts`: defaults for every variable; each invalid value names only its variable; `*` in `ALLOWED_ORIGIN` and a path in an origin are rejected; timeout 29 and 601 rejected, 30 and 600 accepted; an invalid value is never printed in the error.
    - _Requirements: 13.2, 16.2, 19.2, 19.3, 19.5_

  - [x] 12.3 Implement `worker/src/logging.ts`
    - One JSON object per line to stdout with `ts`, `level`, `msg`; helpers for the event lines of Requirement 18.8 (`run`, `request`, `startup`, `busy-rejected`, `rate-limited`, `acceptance-failed`, `run-killed`, `cleanup-failed`, `startup-sweep`, `seed-invalid`, `cached-report-updated`). The access line carries `method`, route pattern, `status`, `durationMs`, and `ip` only when `LOG_CLIENT_IP` is `true`. Never log bodies, query strings, header values other than `Origin` and the `User-Agent` length, or environment values. Truncate engine messages to 2,000 ASCII characters and drop any `tempDir` key from engine `details`.
    - _Requirements: 14.9, 18.1, 18.2, 18.3, 18.4, 18.5, 18.6, 18.7, 18.8, 18.9_

  - [x] 12.4 Write unit tests for logging
    - `worker/test/logging.test.ts`: each line parses as JSON with `ts`, `level`, `msg`; no `ip` field when `LOG_CLIENT_IP` is false; a `tempDir` key is dropped; a 5,000 character message is truncated; the `run` line has the fields of Requirement 18.2.
    - _Requirements: 18.1, 18.2, 18.4, 18.5, 18.6_

- [x] 13. Error model, catalogue, and planted entry
  - [x] 13.1 Implement `worker/src/errors.ts`
    - `ErrorBody` type, `errorBody(code, message, details?)` (printable ASCII, at most 500 characters, no paths or stack traces), the documented Error_Code set, and `mapSeanceError(e: SeanceError)` implementing the design's error mapping table: `TIMEOUT` gives `timed-out` with `details.phase` and `partialCounts`; `BUILD_FAILED` and `SEANCE_FAILED` get fixed messages (engine text goes to the log only); `HANDLER_FAULT` keeps `partialCounts`; `ACCEPTANCE_FAILED` keeps `details.failed`; the other engine codes pass through as `failed`.
    - Export a JSON schema constant for the Error_Body so tests can validate responses.
    - _Requirements: 10.1, 10.2, 10.3, 10.4, 10.5, 10.6, 10.7, 10.9, 10.12_

  - [x] 13.2 Write tests for errors
    - `worker/test/errors.test.ts`: every engine code maps to a documented code; `SEANCE_ERROR_CODES` from the engine is a subset of the Worker's mapped codes (mapping completeness); messages are ASCII and at most 500 characters; every produced body validates against the Error_Body schema; `TIMEOUT` carries `phase` and `partialCounts`; `BUILD_FAILED` text never contains compiler output.
    - _Requirements: 10.2, 10.5, 10.9, 10.12, 26.8_

  - [x] 13.3 Implement `worker/src/catalogue.ts`
    - `CatalogueEntry` and `catalogue()` returning exactly `bec` then `bec-planted` with the fields and values of Requirement 1.3 to 1.6, defined in code. Export `isEntryId(s)` using the allow-list and the id pattern `^[a-z0-9]+(-[a-z0-9]+)*$` (1 to 32 characters).
    - _Requirements: 1.1, 1.3, 1.4, 1.5, 1.6, 1.11_

  - [x] 13.4 Implement `worker/src/planted.ts`
    - `loadInputForEntry(entryId, graveyardDir)`: for `bec`, `loadGraveyardInput(graveyardDir, "bec", { timeoutSeconds })`; for `bec-planted`, the same load for `bec` followed by replacing `portSource` with `plantAllowanceBug(input.portSource)`, reading `port.golden.sol` fresh each time. A planting failure returns `INTERNAL` data without starting a Run. Nothing from a request reaches either function and no file is written.
    - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.7, 3.8, 3.11, 15.5_

  - [x] 13.5 Write unit tests for catalogue and planting
    - `worker/test/catalogue.test.ts`: order and field values of both entries, `plantedBugDemonstration` flags, id pattern. `worker/test/planted.test.ts`: planting is deterministic, the output is shorter by the removed line and contains zero occurrences of the statement, a missing statement returns the `INTERNAL` result, no file in the graveyard directory changes (compare directory hashes), and `bec` input is unplanted.
    - _Requirements: 1.1, 1.3, 1.11, 2.2, 2.3, 2.4, 2.5, 2.6_

- [x] 14. Seed reports
  - [x] 14.1 Produce `worker/seeds/bec-planted.json` offline in the exhume image
    - Create `worker/scripts/make-planted-seed.sh` (documented in the README, task 27.1). It builds the `exhume-seance` image from `engine/test/docker/Dockerfile.seance` (or the `measure` image of task 8), runs the engine's planted acceptance in it (`runPlantedBugAcceptance` with `plant: plantAllowanceBug`, `outputRoot` set to a scratch directory, as `engine/test/docker/run-planted.sh` does), and copies `<scratch>/bec-planted/seance-report.json` to `worker/seeds/bec-planted.json`. The script fails unless `checkPlantedBugAcceptance` passes.
    - Run the script once and commit the produced seed. The `bec` seed is `graveyard/bec/seance-report.json` and is not copied into `worker/seeds`.
    - _Requirements: 6.10, 6.13_

  - [x] 14.2 Implement seed validation and its test
    - `worker/src/seeds.ts`: `validateSeed(entryId, report)` runs `validateReport`, then the report-based conditions of the entry's Acceptance_Check. For `bec` call `checkBecAcceptance` and ignore only the sender-balance condition (needs the Record_File); for `bec-planted` use all conditions of `checkPlantedBugAcceptance`. Return the failed condition names.
    - `worker/test/seeds.test.ts`: load `graveyard/bec/seance-report.json` and `worker/seeds/bec-planted.json` and require both to validate. This test fails the image build (the `bundle` stage runs it, task 24.1) and also runs in the normal suite. Add a negative case with a tampered report.
    - _Requirements: 6.13, 6.14, 6.17_

- [x] 15. Cached report store
  - [x] 15.1 Implement `worker/src/report-cache.ts`
    - `ReportCache` per the design: `get(entryId)`, `replace(entryId, report, runId)`, `loadOrSeed(entryId)`. Files are `<DATA_DIR>/reports/<entryId>.json`. `replace` validates (`validateReport` plus the Acceptance_Check done by the caller), writes the complete document to `.<entryId>.json.tmp-<random>` in the same directory, `fsync`s, then `rename`s over the target. Serialize with the engine's `serializeReport` so storing does not change the report. `loadOrSeed` keeps a valid existing file, otherwise writes the seed with `source: "seed"` through the same atomic path; an invalid seed with no valid cache logs `seed-invalid` and marks the entry unavailable. Nothing deletes a cached file except replacement. Serve reads from memory after load; never serve a document that fails `validateReport`.
    - Seeds come from `GRAVEYARD_DIR/bec/seance-report.json` and `/app/seeds/bec-planted.json` (path from config).
    - _Requirements: 6.1, 6.2, 6.4, 6.5, 6.7, 6.9, 6.11, 6.12, 6.14, 6.15, 6.16, 7.5, 7.7, 7.8_

  - [x] 15.2 Write Property 5 test: cached-report replacement is atomic and never serves an invalid report
    - **Property 5: Cached-report replacement is atomic under interleaved reads**
    - `worker/test/report-cache.atomic.property.test.ts` with fast-check (at least 100 iterations): inject a delay or crash between the temp write and the `rename`, interleave `replace()` and reads of the file, and require every read to be either the complete old or the complete new document. Also require that every document that `get()` returns validates against the Report_Schema, and that a crash before the rename leaves the old report in place and no partial file under the final name.
    - **Validates: Requirements 6.6, 7.8**

  - [ ]* 15.3 Write Property 6 test: report round-trip through the cache
    - **Property 6: Report round-trips through the cache unchanged**
    - `worker/test/report-cache.roundtrip.property.test.ts`: for generated valid reports, `serializeReport(parseReport(serializeReport(r)))` is byte-identical to `serializeReport(r)`, and a report stored by `replace` and read back is byte-identical.
    - **Validates: Requirements 7.9**

- [x] 16. Process runner (sandbox wrapper)
  - [x] 16.1 Implement `worker/src/process-runner.ts` (DD1)
    - `createWorkerProcessRunner({ maxPids, maxFiles, env })` implementing the engine's `ProcessRunner`. Every call spawns `/bin/bash` with the constant script `echo 1000 > /proc/self/oom_score_adj && ulimit -u "$1" && ulimit -n "$2" && shift 2 && exec "$@"` and the arguments `["-c", SCRIPT, "forge-wrapper", String(maxPids), String(maxFiles), "forge", ...args]`, with `detached: true` so the child leads its own process group. The script text is a constant and no argument is ever interpolated into it.
    - Accept only the subcommands `build` and `test` (`args[0]`), checked before any spawn; any other call returns an error result and starts no process. The environment is built only from `PATH`, `HOME` (`/home/exhume`), `SEANCE_FORGE_STD_DIR`, and `LANG`; never pass `--ffi` or `FOUNDRY_FFI`.
    - Before the first `test` invocation of a Run, read `cwd/foundry.toml` and fail the Run with `SEANCE_FAILED` unless it contains `ffi = false` and exactly the two `fs_permissions` entries of Requirement 15.2.
    - Timeouts: honour `timeoutMs` and `signal` with SIGTERM to the group (`process.kill(-pid, "SIGTERM")`), then SIGKILL after 3 s if the group still exists. Expose `onInvoke(args)` so the progress tracker (task 17) sees every argv, and `killAll(reason)` for the deadline backstop (`timeoutSeconds + 10`) and shutdown. A child that ends by SIGKILL not sent by the Worker is reported as `run-killed` with reason `memory`.
    - _Requirements: 14.1, 14.7, 14.9, 14.10, 14.12, 14.13, 14.14, 14.15, 14.16, 14.17, 15.3, 15.4, 16.3, 16.5, 20.14_

  - [x] 16.2 Write tests for the process runner
    - `worker/test/process-runner.test.ts`: a subcommand other than `build` or `test` starts no process; arguments containing shell metacharacters (`; touch /tmp/x`, `$(id)`, backticks) arrive as literal positional parameters and nothing is executed; the environment contains only the four allow-listed names; a missing `ffi = false` in `foundry.toml` fails before the spawn.
    - Linux-only test (`describe.skipIf(process.platform !== "linux")`): start a forge-like child (a stub `forge` script on `PATH` that sleeps) through the runner, read `/proc/<pid>/oom_score_adj` and require `1000`, read `/proc/<pid>/limits` and require the configured process and file ceilings, and check that SIGTERM then SIGKILL after 3 s ends a stub that ignores SIGTERM and kills a grandchild in the same group. The same test runs inside the Docker image in task 24.3.
    - _Requirements: 14.12, 14.13, 14.15, 14.16, 14.17, 15.3, 16.3, 16.5_

- [x] 17. Progress tracker
  - [x] 17.1 Implement `phaseFromArgv` in `worker/src/progress.ts`
    - Export `RunPhase` and the total, pure function from the design. It returns `undefined` for anything else and never throws, including for empty arrays and odd strings.
    - _Requirements: 8.9, 8.16_

  - [x] 17.2 Write Property 1 test and the argv contract test
    - **Property 1: argv-to-phase mapping is total and correct**
    - `worker/test/progress.phase.property.test.ts`: for arbitrary `fc.array(fc.string())`, `phaseFromArgv` returns without throwing; for the argv arrays of `engine/test/fixtures/argv/phases.json` (task 5.1) it returns `building`, `discovery`, `witness`, `replay` in that order, and for generated `buildForgeArgs`-shaped arrays with k from 1 to 10 it returns the matching phase.
    - **Validates: Requirements 8.16, 26.4**

  - [x] 17.3 Implement the incremental Record_File reader
    - In `worker/src/progress.ts` add `createIncrementalJsonlReader(runs)` and the `Progress` builder per the design. `push(chunk)` buffers a partial trailing line, skips lines that are not valid JSON or have no valid `classification`, collects `idx` and classification, calls the engine's `findTailStart` (imported from `engine/src/seance/index.ts`, no copy) once per push, never counts lines at or after `tailStart`, and folds new lines through `createKeptFilter()` into `calls`, `fuzzCalls`, `counts`, and `firstExorcismFuzzOrdinal`. Setup lines (`idx === -1`) count in `calls` and `counts` but not in `fuzzCalls`. Stop retaining lines once the tail has started so memory is bounded.
    - Add a file poller: locate the single `exhume-seance-*` directory inside the Run_Directory, read only the bytes appended since the last offset every 500 ms or less during `discovery`, never lock, truncate, or modify the file, and stop reading at a Terminal_Status. On `succeeded` the final Progress is overwritten with `totalCalls`, `counts`, and `firstExorcismFuzzOrdinal` of the report; on `failed` or `timed-out` it keeps the last value or `partialCounts`.
    - Progress carries only aggregates (no record line, no calldata).
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 8.5, 8.6, 8.7, 8.8, 8.10, 8.11, 8.12, 8.15, 8.17, 8.18, 26.5, 26.9_

  - [x] 17.4 Write Property 11 test: live progress equals the lines `parseRecords` keeps
    - **Property 11: Live progress equals the lines that `parseRecords` keeps**
    - `worker/test/progress.parity.property.test.ts`: generate record files (setup lines, 1 to `runs + 1` sequences with consecutive `idx`, classifications including lines after an `exorcised` line, a replay tail), split them into arbitrary chunks including cuts inside a line and an optional truncated last line, feed the reader, and require the final `calls`, `fuzzCalls`, `counts`, and `firstExorcismFuzzOrdinal` to equal `totalCalls`, the number of kept records with `idx >= 0`, `counts`, and `firstExorcismFuzzOrdinal` of the engine's `parseRecords(file, runs)`. Use `runs = 3` for the boundary and one fixed example with `INVARIANT_RUNS` (256). The equality also holds at every newline-aligned prefix that `parseRecords` accepts.
    - **Validates: Requirements 8.18, 8.19**

  - [ ]* 17.5 Write Property 4 test: progress counts sum to calls and are monotone
    - **Property 4: Progress counts sum to calls, and are monotone over prefixes**
    - `worker/test/progress.monotone.property.test.ts`: for generated streams that include malformed lines, fed in arbitrary chunks, at every step the four `counts` sum to `calls`, `fuzzCalls <= calls`, every value is at least its earlier value, and a non-null `firstExorcismFuzzOrdinal` never changes, including after the replay tail starts.
    - **Validates: Requirements 8.13, 8.14, 8.18**

- [x] 18. Run manager
  - [x] 18.1 Implement `worker/src/cleanup.ts` (temp directory lifecycle)
    - `RUN_TMP_ROOT` created at startup with mode `0700`. `createRunDirectory(runId)` makes `RUN_TMP_ROOT/<runId>` with mode `0700`. `removeRunDirectory` retries up to 3 times at 1 s intervals and logs `cleanup-failed`. `startupSweep()` removes every entry under `RUN_TMP_ROOT` and logs `startup-sweep` with the count. A disk watcher polls the Run_Directory size and ends the Run with `SEANCE_FAILED` when it exceeds `RUN_DISK_LIMIT_MB`. Record in a comment whether `RUN_TMP_ROOT` is a normal directory on the root file system (the choice for Requirement 14.4: not tmpfs, so it does not use RAM).
    - _Requirements: 14.4, 14.5, 14.6, 16.6, 16.7, 16.9, 16.11_

  - [x] 18.2 Implement `worker/src/run-manager.ts`
    - `RunManager` per the design: `start(entryId)` is synchronous and atomic (a single boolean check and set, no await between), returns the Run or `BUSY`; Run_Id is `randomBytes(16).toString("hex")`; states `running`, `succeeded`, `failed`, `timed-out`, never reopened; retention of finished Runs for `RUN_RETENTION_MINUTES` and at most `MAX_RETAINED_RUNS`, the Active_Run never dropped, in memory only.
    - The Run executes in the same process: create the Run_Directory, `loadInputForEntry`, call `runSeance(input, { runner, tmpRoot: runDir, keepTempOnFailure: false, timeoutSeconds })` with no `graveyardRoot`, wire `onInvoke` to the phase, start the poller. On success: read `records.jsonl` from the kept project directory for `deriveSenderLegacyBalance` (use `keepTempOnSuccess` and remove it afterwards), apply the Acceptance_Check (`checkBecAcceptance` for `bec`, `checkPlantedBugAcceptance` for `bec-planted`), then `ReportCache.replace` only for a Good_Report; set `cachedReportUpdated`. A report with `shrinking.deadlineReached` still goes through the check. Map errors with `mapSeanceError`; an acceptance failure ends `failed` with `ACCEPTANCE_FAILED` and `details.failed`; an unexpected exception ends `failed` with `SEANCE_FAILED`. Remove the Run_Directory in a `finally` on every outcome. Backstop timer at `timeoutSeconds + 10` calls `killAll("deadline-backstop")`. Emit one `run` log line per Run.
    - `shutdown()`: kill the Active_Run's groups (SIGTERM, SIGKILL after 3 s), mark it `failed` with `SHUTTING_DOWN`, notify subscribers, remove every Run_Directory.
    - _Requirements: 3.1, 3.9, 3.10, 3.12, 4.1, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.11, 4.12, 4.13, 5.1, 5.9, 6.2, 6.3, 6.4, 6.7, 6.8, 10.5, 10.6, 10.8, 10.11, 15.5, 15.6, 16.1, 16.3, 16.4, 16.6, 16.8, 18.2, 26.5, 26.6_

  - [x] 18.3 Write Property 2 test: the run lock admits exactly one starter
    - **Property 2: Run lock admits exactly one starter**
    - `worker/test/run-manager.lock.property.test.ts`: use a fake `runSeance` seam and a fake runner that never finish until released. For N concurrent `start()` calls (N from 2 to 50, issued with `Promise.all` and random microtask interleavings), exactly one returns a Run and N - 1 return `BUSY`; after the Run reaches a Terminal_Status the next `start()` succeeds immediately.
    - **Validates: Requirements 5.7, 5.8**

  - [ ]* 18.4 Write Property 8 test: Run_Id format and uniqueness
    - **Property 8: Run_Id is unguessable and collision-free within a process**
    - `worker/test/run-id.property.test.ts`: generate several thousand ids; each matches `^[0-9a-f]{32}$` and all are distinct.
    - **Validates: Requirements 4.8, 4.9**

  - [ ]* 18.5 Write Property 9 test: Run_Directory never leaks under fault injection
    - **Property 9: Run_Directory never leaks under fault injection**
    - `worker/test/run-manager.cleanup.property.test.ts`: for success, failure, timeout, and an injected mid-run exception from the runner, the Run_Directory does not exist after the Run reaches a Terminal_Status (use fake timers for the 30 s bound); a pre-populated `RUN_TMP_ROOT` is empty after `startupSweep()`.
    - **Validates: Requirements 16.11**

  - [x] 18.6 Write unit tests for the run manager
    - `worker/test/run-manager.test.ts` with a scripted fake engine: each `SeanceError` code ends in the right status and error body; a good `bec` report replaces the cache and sets `cachedReportUpdated`; a report failing the Acceptance_Check leaves the cache unchanged and returns `ACCEPTANCE_FAILED`; retention drops the oldest finished Run beyond 20 and any older than 60 minutes but never the Active_Run; `bec-planted` runs the planted source and never the plain `bec` source; shutdown ends the Run with `SHUTTING_DOWN`.
    - _Requirements: 4.4, 4.5, 4.7, 4.11, 4.12, 6.4, 6.7, 6.8, 10.5, 10.6, 16.8_

- [x] 19. SSE hub
  - [x] 19.1 Implement `worker/src/sse.ts`
    - Per-run subscriber set. Frames: `retry: 3000` once at the start, then events `phase`, `progress`, `done`, `heartbeat` only, each with `id: <n>` (strictly increasing per Run) and single-line JSON `data`. A new subscriber to an active Run first gets `phase` then `progress` (no replay, `Last-Event-ID` ignored). A subscriber to a finished Run gets `done` and is closed. `phase` is pushed within 1 s of a change; `progress` is throttled to at most 2 per second per client and sent only when Progress changed; `heartbeat` every 15 s of silence. After `done`, close every connection within 5 s and send nothing else. Client disconnect releases resources and does not cancel the Run. Limits: `SSE_MAX_CONNECTIONS` and `SSE_MAX_PER_IP`, with the `RATE_LIMITED` (`scope: "sse"`) answer for an excess connection. Headers: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-store`, `X-Accel-Buffering: no`.
    - Only aggregated Progress and the final report go on the stream.
    - _Requirements: 9.1, 9.3, 9.4, 9.5, 9.6, 9.7, 9.8, 9.9, 9.10, 9.11, 9.12, 9.13, 9.14, 9.15, 9.16, 9.19_

  - [ ]* 19.2 Write Property 7 test: SSE stream is well-formed and ends in exactly one `done`
    - **Property 7: SSE stream is well-formed and ends in exactly one `done`**
    - `worker/test/sse.property.test.ts`: for generated lifecycles (phase changes, progress updates, terminal outcomes, late subscribers), parse the written bytes as SSE; every `data` parses as JSON, ids increase by 1, the last event is `done`, nothing follows it, and its `status` equals the Run's status. Add unit tests for the heartbeat interval (fake timers) and the connection limits.
    - **Validates: Requirements 9.14, 9.17, 9.18**

- [x] 20. Rate limiter
  - [x] 20.1 Implement `worker/src/rate-limit.ts`
    - `RateLimiter` per the design: sliding windows per Client_IP for `ip-requests` (120 per 60 s, every route except `/healthz`) and `ip-starts` (5 per 3,600 s, counting only requests that created a Run), a global `global-daily` counter reset at the UTC day change, in memory only. The per-IP maps are bounded to 10,000 tracked IPs with least-recently-seen eviction (delete and re-insert). Scope precedence `ip-requests`, `ip-starts`, `global-daily`. `Retry-After` is at least 1 second. A busy rejection does not count toward `ip-starts` or `global-daily`.
    - Client_IP comes from `Fly-Client-IP` only when `TRUST_FLY_CLIENT_IP` is `true`, otherwise from the socket address.
    - _Requirements: 12.1, 12.2, 12.3, 12.4, 12.5, 12.6, 12.7, 12.8, 12.10_

  - [ ]* 20.2 Write Property 3 test: the limiter never exceeds its limit and stays bounded
    - **Property 3: Rate limiter never exceeds its configured limit and evicts bounded**
    - `worker/test/rate-limit.property.test.ts`: with an injected clock, for any request sequence from one IP in one window the number allowed never exceeds the limit for each scope; for more than 10,000 distinct IPs the tracked size never exceeds the cap and the least-recently-seen IP is evicted first; the daily counter resets at the UTC day change; precedence of scopes holds.
    - **Validates: Requirements 12.10, 12.11**

- [x] 21. CORS
  - [x] 21.1 Implement `worker/src/cors.ts`
    - Exact string match of `Origin` against the configured list. Match: `Access-Control-Allow-Origin: <origin>`, `Vary: Origin`, `Access-Control-Expose-Headers: Retry-After`. Preflight for `GET` or `POST`: 204 with `Access-Control-Allow-Methods: GET, POST, OPTIONS`, `Access-Control-Allow-Headers: Content-Type, Last-Event-ID`, `Access-Control-Max-Age: 600`. No match: 403 `CORS_ORIGIN_NOT_ALLOWED` with no `Access-Control-*` header. No `Origin` header: proceed without CORS headers. Never `*`, never `Access-Control-Allow-Credentials`.
    - _Requirements: 13.3, 13.4, 13.5, 13.6, 13.7, 13.8_

  - [ ]* 21.2 Write Property 10 test: CORS echoes only a configured origin
    - **Property 10: CORS echoes only the configured origin**
    - `worker/test/cors.property.test.ts`: for arbitrary `Origin` strings (including near-matches with extra characters, subdomains, other schemes and ports) and arbitrary configured lists, `Access-Control-Allow-Origin` is present and equal to `Origin` only for an exact member; otherwise the result is 403 with no `Access-Control-*` header.
    - **Validates: Requirements 13.3, 13.5**

- [x] 22. HTTP server and routes
  - [x] 22.1 Router, server core, and read-only routes
    - `worker/src/router.ts` (method and path table with named groups; unknown path `NOT_FOUND` 404; known path with another method `METHOD_NOT_ALLOWED` 405 with `Allow`), `worker/src/server.ts` (`createServer(deps)` on `node:http`; header limit 8 KiB (431), 10 s header and body timeouts, `Cache-Control: no-store` on every response, query strings ignored, path parameters validated before lookup, an unexpected exception gives `INTERNAL` 500 and is logged; access log line per request).
    - `worker/src/routes/entries.ts`: `GET /entries` (the `lastReport` and `busy` fields, no process started) and `GET /entries/:entryId/report` (`UNKNOWN_ENTRY` 404, `NO_CACHED_REPORT` 404). `worker/src/routes/health.ts` and `worker/src/readiness.ts`: `GET /healthz` is a synchronous handler returning `status`, `uptimeSeconds`, `version`, `busy`; `GET /readyz` returns the cached startup results of the checks `config`, `forge` (a single `forge --version` at boot, must report 1.5.1), `solc`, `forgeStd`, `graveyard`, `dataDir`, `runTmpRoot`, `reports`, 503 `NOT_READY` with `details.checks` when any fails or during shutdown. Requests before readiness get 503 `NOT_READY` with `Retry-After`. The CORS and request-limit checks run first in the order of Requirement 12.9.
    - _Requirements: 1.2, 1.10, 7.1, 7.2, 7.3, 7.4, 7.6, 7.7, 10.1, 10.3, 10.10, 11.3, 11.4, 11.5, 11.6, 11.7, 12.9, 17.1, 17.2, 17.3, 17.4, 17.5, 17.6, 17.7, 21.7_

  - [x] 22.2 Seance routes
    - `worker/src/routes/seances.ts` registered in `server.ts`: `POST /seances` evaluates in the fixed order CORS, `ip-requests`, method, content type (415), body size (413, stop reading at `MAX_BODY_BYTES`), body validation (`INVALID_REQUEST` 400 with `details.fields`, `UNKNOWN_ENTRY` 400 with `details.validEntryIds`, exactly one property `entryId`), `ip-starts`, `global-daily`, busy, start; 202 with the body and `Location` header of Requirement 3.2. The busy answer is 429 `BUSY` with `busy` (Active_Run fields and Progress), `cachedReport` of the requested entry (or null), and `Retry-After` until the Deadline; the rate-limit answer is 429 `RATE_LIMITED` with `details.scope` and no cached report. `GET /seances/:id` returns the Run status object (404 `RUN_NOT_FOUND` for a bad or unknown id). `GET /seances/:id/events` is the SSE route of the design (exact path), 404 `RUN_NOT_FOUND` as JSON for a bad id.
    - _Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 4.2, 4.10, 5.2, 5.3, 5.4, 5.5, 5.6, 5.10, 9.1, 9.2, 11.1, 11.2, 11.8, 12.5, 12.6, 12.9_

  - [x] 22.3 Graceful shutdown and the entrypoint `main.ts`
    - `worker/src/main.ts`: `loadConfig(process.env)` (exit non-zero printing only the variable name on `ConfigError`), startup sweep, create directories, load or seed every cached report, run the startup checks (including the single `forge --version`), log the `startup` line, listen on `PORT`. `SIGTERM` and `SIGINT`: stop accepting connections, `/readyz` 503, `runManager.shutdown()`, close SSE streams, exit 0 within `SHUTDOWN_GRACE_SECONDS` through a hard exit timer. An uncaught exception terminates the Active_Run's process groups, removes its directory, and exits non-zero.
    - _Requirements: 6.11, 6.12, 16.8, 16.9, 16.10, 17.5, 19.2, 20.11, 21.4_

  - [x] 22.4 Write HTTP-level tests with a fake engine
    - `worker/test/http.test.ts` (starts `createServer` on an ephemeral port with a scripted `runSeance` and a fake runner, no forge): `GET /entries` shape and order; cached report endpoint including 404 codes; `POST /seances` 202 then `GET /seances/:id` shows `running` then `succeeded`; a second start gives 429 `BUSY` with a validating `cachedReport` and `Retry-After`; the sixth start in an hour gives 429 `RATE_LIMITED` with `scope` `ip-starts` and no cached report; each error code and status of the error table (400, 404, 405, 413, 415, 431 or close, 503); a disallowed `Origin` gives 403 with no `Access-Control-*`; preflight gives 204; every error body validates against the Error_Body schema; the check order of Requirement 12.9 (a bad body does not consume a start slot).
    - _Requirements: 3.2, 5.2, 5.5, 7.1, 10.12, 11.1, 11.2, 12.5, 12.6, 12.9, 13.4, 13.5_

- [x] 23. Checkpoint - Worker unit tests pass
  - Run `pnpm --filter @exhume/worker exec tsc --noEmit`, `pnpm --filter @exhume/worker exec vitest --run`, and the full engine suite. All must pass.
  - Ensure all tests pass, ask the user if questions arise.

- [x] 24. Runtime image and Fly configuration
  - [x] 24.1 Bundle script and `runtime` target
    - Add the `bundle` script to `worker/package.json`: esbuild of `src/main.ts` to `dist/server.js` (ESM, `--platform=node --target=node24`, `createRequire` banner) and `../engine/src/seance/cli.ts` to `dist/cli.js`, then copy `../engine/src/seance/templates/.` to `dist/templates/`. Complete the `bundle` stage of `worker/Dockerfile`: run it, run the template and bundle checks, run `pnpm exec vitest --run test/seeds.test.ts` (build fails on an invalid seed), and make the `runtime` stage as in the design: `/data` and `/tmp/exhume-runs` owned by uid 10001 with mode `0700`, `/app/dist/server.js`, `/app/dist/templates/`, `/app/seeds/`, `/app/graveyard/bec/` root-owned and not writable, checks that no `.git` or `.env*` exists in `/app`, `ENV GRAVEYARD_DIR=/app/graveyard`, numeric `USER exhume`, `EXPOSE 8080`, `ENTRYPOINT ["node", "/app/dist/server.js"]`. No `tsx` or other TypeScript loader is present.
    - _Requirements: 6.17, 20.1, 20.2, 20.3, 20.4, 20.12, 20.13, 20.14, 20.16, 20.17_

  - [x] 24.2 Write `worker/fly.toml`
    - As in the design: `primary_region = "iad"`, top-level `swap_size_mb = 512`, `[build]` with `dockerfile = "Dockerfile"` (no `build-target`) and `ignorefile = "Dockerfile.dockerignore"` (Fly resolves both relative to the folder of `worker/fly.toml`; the build context is the repository root, and the deploy command is `fly deploy . --config worker/fly.toml --ha=false --build-arg WORKER_VERSION=$(git rev-parse --short HEAD)`), `[http_service]` with `internal_port = 8080`, `force_https = true`, `auto_stop_machines = "off"`, `auto_start_machines = true`, `min_machines_running = 1`, a check on `/healthz` with `grace_period = "90s"`, `[[vm]]` `shared-cpu-1x` with `memory = "512mb"`, and the non-secret `[env]` values. The `app` name is a placeholder the user confirms in task 28.1. No volume, no secrets, no dedicated IPv4.
    - _Requirements: 20.5, 20.6, 20.8, 20.10, 21.1, 22.2, 22.10_

  - [x] 24.3 Build and verify the runtime image locally
    - `docker build --platform linux/amd64 -f worker/Dockerfile -t exhume-worker .`. Run the container, wait for `/readyz` 200, check `GET /entries` shows both entries available (seeds), and run `docker exec` as uid 10001 to confirm that writing under `/app`, `/opt`, `/usr`, and `/home/exhume` fails and that `/data` and `/tmp/exhume-runs` are writable. Run `worker/test/process-runner.test.ts` inside the image (`docker run --entrypoint` with the repository's test files, or a dedicated `test` target) so the `oom_score_adj` and ulimit assertions of task 16.2 execute on Linux. This is a local emulated run, not a measurement.
    - _Requirements: 14.2, 14.3, 14.12, 14.13, 20.3, 20.11, 20.12_

- [x] 25. Integration tests with the real engine
  - These tests run inside the exhume image (Foundry 1.5.1, solc 0.4.19 and 0.8.28) through `worker/scripts/run-integration-docker.sh`, which starts the Worker image's server and runs `pnpm exec vitest --run --config vitest.integration.config.ts`. They are excluded from the default `vitest` run and use real `forge`.
  - [x] 25.1 BEC end to end through the HTTP API
    - `worker/test/integration/bec.docker.test.ts` and the harness (`worker/vitest.integration.config.ts`, `worker/test/integration/harness.ts` which starts the server with the real engine on an ephemeral port and a temporary `DATA_DIR`): `POST /seances` with `{ "entryId": "bec" }` returns 202; follow `GET /seances/:id/events` and require the phases in the order `building`, `discovery`, `witness`, `replay`, at least one `progress` event, and a `done` event with `status` `succeeded` within `SEANCE_TIMEOUT_SECONDS` + 30; the report passes `checkBecAcceptance` (with the sender balance derived from the Record_File), validates against the Report_Schema, and is then served by `GET /entries/bec/report` with `source: "run"`; the Run_Directory is gone afterwards and no `forge` process remains.
    - _Requirements: 4.4, 4.7, 6.3, 6.4, 8.16, 9.4, 9.9, 16.11, 16.12, 24.5, 24.6, 24.8, 26.4, 26.5_

  - [x] 25.2 Planted entry end to end
    - `worker/test/integration/planted.docker.test.ts`: `POST /seances` with `{ "entryId": "bec-planted" }` ends `succeeded` with a report that satisfies `checkPlantedBugAcceptance`, containing a shrunk `transferFrom` port bug with at most 3 preceding calls; the graveyard directory is unchanged (compare hashes before and after); `GET /entries/bec-planted/report` shows `source: "run"`.
    - _Requirements: 2.1, 2.4, 6.4, 24.7_

  - [x] 25.3 Busy response while a Run is active
    - `worker/test/integration/busy.docker.test.ts`: start a `bec` Run, immediately `POST /seances` again and require 429 `BUSY`, a `Retry-After` header, `busy.runId` equal to the first Run_Id, and a `cachedReport.report` that validates; during the Run `GET /healthz`, `GET /entries`, and `GET /entries/bec/report` answer within 1,000 ms; after `done` the next start is accepted at once.
    - _Requirements: 5.2, 5.3, 5.4, 5.5, 5.6, 5.9, 5.10, 7.4, 17.7, 24.9_

- [x] 26. Smoke test and availability probe
  - [x] 26.1 Write `worker/smoke-test.sh`
    - A bash script (`curl`, `jq`) taking the base URL, with a `--full` flag. Read-only mode: `/healthz`, `/readyz`, `GET /entries` with both entries available, `GET /entries/:id/report` validated for shape. Full mode: the `bec` and `bec-planted` Runs through SSE with the phase order, the busy check with a second `POST`, the three bad-body checks (`UNKNOWN_ENTRY`, `INVALID_REQUEST`, a 2,000-byte body giving 413), the CORS checks (disallowed origin 403 without `Access-Control-Allow-Origin`, preflight 204), and a check that no `forge` process remains when run locally. One result line per step, exit 0 only if every step passes, total time within `2 × SEANCE_TIMEOUT_SECONDS + 120` seconds. It must run against a locally started image.
    - _Requirements: 24.1, 24.2, 24.3, 24.4, 24.5, 24.6, 24.7, 24.8, 24.9, 24.10, 24.11, 24.12, 24.13, 24.15_

  - [x] 26.2 Write the GitHub Actions probe `.github/workflows/probe.yml`
    - `schedule` every 6 hours (`0 */6 * * *`) plus `workflow_dispatch`, running the read-only subset of `worker/smoke-test.sh` against the deployed URL taken from a repository variable `WORKER_URL`. Fail the job on any failed step, so the run history records each result. Add a comment with the 60-day inactivity rule and the 15 Jan 2027 commit date.
    - _Requirements: 23.6, 23.7, 23.8_

- [x] 27. Documentation and release procedure
  - [x] 27.1 Write `worker/README.md`
    - Document every route (method, path, request body, status codes, response fields, Error_Codes), `curl` examples for `GET /entries`, `GET /entries/bec/report`, `POST /seances`, `GET /seances/:id`, `GET /seances/:id/events` (`curl -N`) and a Busy_Response, an `EventSource` example handling `phase`, `progress`, `heartbeat`, `done`, a side-by-side Busy and Rate_Limit_Response table distinguished by `error.code`, the Sandbox and the allow-list design (no user-supplied Solidity, cheatcode risk), the configuration table with defaults and ranges, the offline seed procedure (`worker/scripts/make-planted-seed.sh`), the always-on Machine and the burst behaviour (the first séance after a restart or deploy may be throttled), and the statement that this is a demonstration service with no authentication and no guarantee after 29 Jan 2027.
    - _Requirements: 19.4, 21.6, 25.1, 25.2, 25.3, 25.4, 25.5, 25.6, 25.7_

  - [x] 27.2 Write `worker/RELEASE.md` (release procedure)
    - Commands to build, deploy from the repository root (`fly deploy . --config worker/fly.toml --ha=false --build-arg WORKER_VERSION=$(git rev-parse --short HEAD)`, build context is the repository root), verify (`fly config show`, `fly machine status`, `GET /healthz` version), wait 30 minutes after ready before the full smoke test (a séance costs about 30 CPU-seconds and 15 idle minutes earn about 56 s of burst balance, so two back-to-back séances need about 30 minutes), a stalled-push rule (if the image push stays at "pushing layer" for more than 10 minutes, cancel the deploy and rerun it; the first full deploy hung for over 30 minutes after "pushing layer", and a retry with the builder cache took about a minute), roll back (`fly releases`, `fly deploy --image <previous> --ha=false`). The weekly billing check on the Fly Billing page, the expected fixed accrual ($3.69 × elapsed days ÷ 30) and the action when the month-to-date bill exceeds it by more than $0.50 (investigate outbound transfer, set `DAILY_RUN_BUDGET` to 0 and deploy, or stop the Machine), the Free plan consequence above $5, the cost table ($3.69 Machine, $0.10 transfer, total $3.79 under the $4.00 ceiling), the dated step that a commit must be pushed by 15 Jan 2027 so the probe schedule stays enabled, the rule for two failed probes in a row (check `fly status` and `fly logs`, redeploy or roll back within 24 hours), and the production Vercel origin added to `ALLOWED_ORIGIN` by configuration with no preview origins and no wildcard.
    - _Requirements: 13.9, 20.7, 20.8, 20.9, 21.2, 21.6, 22.1, 22.3, 22.4, 22.5, 22.7, 22.8, 22.9, 23.7, 23.8_

- [ ] 28. Deploy to Fly (needs the user's Fly account)
  - The automation harness blocks `fly` commands. In tasks 28.1 and 28.2 the **user runs every `fly` command** (create app, deploy, ssh, status, destroy, and secrets if any). The automation does only the file work (edit `worker/fly.toml`, write findings files) and reads the output the user pastes back. For each step the automation gives the user the exact command, the expected output to look for, and what to paste back. These steps need `flyctl` logged in, the app name for the Worker, the organisation, and the payment-card status (Assumption A6). If any of these is missing, or the pasted output differs from the expected output, **stop and ask the user**. Do not invent an app name and do not change billing.
  - [ ] 28.1 Create the app and deploy
    - Ask the user for the app name and organisation, then edit `app` in `worker/fly.toml` (file work, done by the automation). Give the user these commands, to run from the repository root, one at a time:
      1. `fly auth whoami`. Expect the user's email. Paste it back.
      2. `fly apps create <app> --org <org>`. Expect a line confirming the app was created. Paste it back.
      3. `fly deploy . --config worker/fly.toml --ha=false --build-arg WORKER_VERSION=$(git rev-parse --short HEAD)`. Expect the build to finish, the image to push, and one Machine to reach `started` with a passing health check. If the push stays at "pushing layer" for more than 10 minutes, cancel with Ctrl-C and run the same command again (a retry with the builder cache takes about a minute). Paste the last 30 lines back.
      4. `fly config show --app <app>`. Expect `auto_stop_machines` to be `off` (paste the `http_service` block).
      5. `fly machine list --app <app>`. Expect exactly one Machine, `shared-cpu-1x`, 512 MB, state `started` (paste the table).
      6. `fly ips list --app <app>`. Expect no dedicated IPv4 address (paste the output).
    - The automation checks each pasted output against the expectation, then (with the user's confirmation of the URL) checks `GET https://<app>.fly.dev/healthz` and `GET /readyz` through the user's pasted `curl` output. Do not allocate a dedicated IPv4 address.
    - _Requirements: 20.5, 20.6, 20.7, 20.8, 20.10, 21.1, 21.2, 22.2_

  - [ ] 28.2 Post-deploy verification and timing record
    - Tell the user to wait 30 minutes after the Machine reports ready before the full smoke test. A séance is about 30 CPU-seconds and 15 idle minutes earn about 56 s of burst balance, so two back-to-back séances need about 30 minutes.
    - The user then runs the smoke test (not a `fly` command, so it may also be run by the automation if the harness allows): `worker/smoke-test.sh https://<app>.fly.dev --full`. Expect one result line per step and exit 0. Ask the user to paste the output back. The automation records the result and the version in `worker/findings/deploy.md`.
    - Restart timing: the user runs `fly machine restart <machine-id> --app <app>` five times (get the id from `fly machine list --app <app>`). After each restart the user runs `curl -s -o /dev/null -w '%{http_code} %{time_total}\n' https://<app>.fly.dev/readyz` in a loop until it prints `200`, and pastes the seconds from restart to the first 200. The automation computes the median and maximum against the 60 s bound.
    - Latency: the user runs 100 sequential `GET /entries` and `GET /entries/bec/report` requests idle and during a Run (a script in `worker/scripts/` that the automation writes and the user runs), and pastes the output. The automation computes the 95th percentile against 500 ms and 1,000 ms.
    - With the user's confirmation, tell the user to set the repository variable for the probe workflow (`gh variable set WORKER_URL --body https://<app>.fly.dev`, or the GitHub settings page). The automation commits the findings file.
    - _Requirements: 20.9, 20.11, 21.4, 23.2, 23.3, 23.4, 23.5, 24.15_

- [ ] 29. Final checkpoint
  - Ensure all tests pass, ask the user if questions arise. Confirm that the engine suite, the Worker unit suite, the Docker integration tests, and the deployed full smoke test have passed.

## Notes

- Tasks marked with `*` are optional and can be skipped for a faster MVP. Required property tests: Property 1 (task 17.2), Property 2 (18.3), Property 5 (15.2), and Property 11 (17.4). Optional property tests: Properties 3, 4, 6, 7, 8, 9, and 10.
- Test sub-tasks for engine changes, configuration, errors, the process runner, and HTTP routes are required (no `*`), because they guard refactors and the sandbox. Tests of logging, catalogue extras, and the properties listed above as optional are skippable.
- Part A, B, and C must run in this order. No file under `worker/src` is written before checkpoint 11. Tasks that run `fly` commands (10.1, 10.2, 28.1, 28.2) need the user's Fly account and stop and ask when something is missing.
- A failed measurement stops the plan until the user decides. The throwaway app `exhume-measure` is destroyed only after the findings file is committed.
- The Worker runs the engine in-process and never starts a child Node process.
- Each task references requirements by their numbers in `requirements.md`, and property tests reference the property numbers in `design.md`.
- Tasks that write to the same file are in different waves: `engine/src/seance/index.ts` (3.2 only), `worker/Dockerfile` (8.2, then 24.1), `worker/src/progress.ts` (17.1, then 17.3), `worker/src/server.ts` (22.1, 22.2, 22.3).

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1", "2.1", "3.1", "4.1", "5.1"] },
    { "id": 1, "tasks": ["1.2", "2.2", "3.2", "4.2"] },
    { "id": 2, "tasks": ["6"] },
    { "id": 3, "tasks": ["7.1", "8.1", "9.1", "9.2"] },
    { "id": 4, "tasks": ["8.2", "9.3"] },
    { "id": 5, "tasks": ["8.3"] },
    { "id": 6, "tasks": ["10.1"] },
    { "id": 7, "tasks": ["10.2"] },
    { "id": 8, "tasks": ["11"] },
    { "id": 9, "tasks": ["12.1", "12.3", "13.1", "13.3", "16.1", "17.1", "18.1", "19.1", "20.1", "21.1"] },
    { "id": 10, "tasks": ["12.2", "12.4", "13.2", "13.4", "16.2", "17.2", "17.3", "19.2", "20.2", "21.2"] },
    { "id": 11, "tasks": ["13.5", "14.1", "17.4", "17.5"] },
    { "id": 12, "tasks": ["14.2"] },
    { "id": 13, "tasks": ["15.1"] },
    { "id": 14, "tasks": ["15.2", "15.3", "18.2"] },
    { "id": 15, "tasks": ["18.3", "18.4", "18.5", "18.6", "22.1"] },
    { "id": 16, "tasks": ["22.2"] },
    { "id": 17, "tasks": ["22.3"] },
    { "id": 18, "tasks": ["22.4"] },
    { "id": 19, "tasks": ["23"] },
    { "id": 20, "tasks": ["24.1", "24.2", "26.1", "26.2"] },
    { "id": 21, "tasks": ["24.3", "27.1", "27.2"] },
    { "id": 22, "tasks": ["25.1"] },
    { "id": 23, "tasks": ["25.2", "25.3"] },
    { "id": 24, "tasks": ["28.1"] },
    { "id": 25, "tasks": ["28.2"] },
    { "id": 26, "tasks": ["29"] }
  ]
}
```
