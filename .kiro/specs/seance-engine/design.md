# Design Document

## Overview

The Séance_Engine lives in `engine/` and is the fourth stage of Exhume. For one legacy pre-0.8 contract and its deterministic 0.8 port, it generates a Foundry project, runs `forge`, and produces a JSON Séance_Report under `graveyard/<name>/`.

The design splits the work into two halves.

- **TypeScript half (pure, property-testable).** Autopsy input validation, targeted input generation, Foundry project generation, classification, taint computation, report building, finding selection, deadline arithmetic, and entry-point input validation. All of this is deterministic and runs in-process under vitest and fast-check.
- **Solidity half (generated, run by Foundry).** A generated `DifferentialHandler` deploys both bytecodes, sends identical calls, captures Call_Records, and appends one JSON line per call to a record file. A small `Classifier.sol` library mirrors the TypeScript classifier.

Key design decisions:

1. **Records, not invariant failures, drive counting.** Foundry stops an invariant campaign at the first failing invariant, which would truncate call counts. The discovery phase therefore has exactly one invariant function that can never fail on a correct handler, and runs with `invariant.shrink_run_limit = 0`. The handler writes one JSONL record per call via `vm.writeLine`. The engine derives counts, findings, and the BEC "within 2,000 calls" measurement from those records, after removing Foundry's post-campaign replay tail (decision 13).
2. **Three phases, one deadline.** Phase 1 (discovery) collects records. Phase 2 (witness shrinking) runs one invariant campaign per selected (function, Classification) pair and reads the shrunk handler-call sequence from `forge test --json`. Phase 3 (replay) re-executes each shrunk sequence in its own `SeanceReplay<k>` contract on a fresh `setUp` with recording on, and the engine builds the finding from the replay records. One overall deadline, set when the Entry_Point starts, is shared by `forge build` and all three phases. Only a deadline reached during `forge build` or discovery fails the run (`TIMEOUT` with `phase: "build"` or `phase: "discovery"`, no report). A deadline reached during witness or replay never fails the run: every pair not yet shrunk is reported with its original sequence, `unshrunk: true` and `unshrunkReason: "deadline"`, and the report is written.
3. **The handler is the only fuzz target.** The generated invariant test calls `targetContract(address(handler))` in `setUp` and excludes the two deployments, so Foundry never fuzzes the legacy or port contract directly (which would break the "identical calldata, sender in the Actor_Set" guarantee).
4. **Fresh state per sequence comes from Foundry.** Foundry reverts to the post-`setUp` state at the start of every invariant run, so each sequence starts with the same deployments (Requirement 5.4). Handler storage (`idx`, `stopped`, `diverged`) reverts with it. A record with `idx == 0` marks a new sequence. Records with `idx == -1` come from `setUp` and are written once per forge process.
5. **Classification has one specification and two implementations.** `classify` in TypeScript is the oracle and the report-side validator. `Classifier.sol` is the on-chain copy. A shared table of vectors in `engine/test/vectors/classification.json` runs against both (vitest and `forge test`). Each vector has a `scope` of `"both"` or `"ts-only"`; the Solidity parity test runs only the `"both"` vectors (see Classifier).
6. **Event logs are compared at log level** with the emitter normalised to a `SELF` sentinel, so `emit` versus a legacy bare event call is irrelevant, and a dropped `emit` is a port bug.
7. **Divergence taint.** After the first `port-bug` in a sequence the handler keeps comparing and counting, but every later record carries `afterDivergence = true`. Tainted records count toward the Classification counts and never become findings (Requirements 5.5, 8.4).
8. **The handler cannot be starved or crashed by the deployments.** Every call into a deployment is a low-level call with a fixed gas cap (`GAS_CAP = 10_000_000`), and every state read is a capped `staticcall`. Neither can revert the handler.
9. **Both bytecodes load by artifact name.** `vm.deployCode("Legacy<Name>.sol:<Name>", ctorArgs)` and `vm.deployCode("Port<Name>.sol:<Name>", ctorArgs)` deploy with identical constructor arguments. Contract names inside the files are unchanged; only file names differ, so the two artifacts do not collide.

10. **Setup findings are reported as-is.** A finding whose first untainted record is a setup record (`idx == -1`) skips phases 2 and 3 and is reported with `unshrunk: true` and `unshrunkReason: "setup"`. Setup runs once per forge process and has no call sequence to shrink. The Dropped_Emit_Mutation is expected to surface this way: the token-share `transfer` in setup emits `Transfer` on the legacy side and not on the port side, so the `port-bug` finding is a setup finding. A `port-bug` in setup also taints every later record in every fuzz sequence (see Taint), because the two deployments have already diverged before the first fuzz call.
11. **forge-std is vendored, not fetched.** The Docker image contains one pinned forge-std checkout at `/opt/forge-std`, at the version recorded in `FORGE_STD_PIN` (`engine/src/seance/forge-std-pin.ts`, for example `v1.9.4`). The checkout directory is a generator parameter, `<FORGE_STD_DIR>` (`GeneratorOptions.forgeStdDir`, default `/opt/forge-std`), so generated files never contain a local checkout path. The Project_Generator writes `remappings.txt` containing `forge-std/=<FORGE_STD_DIR>/src/`, sets `allow_paths = ["<FORGE_STD_DIR>"]` in `foundry.toml`, and adds two explicit restrictions, `{ paths = "<FORGE_STD_DIR>/src/**", version = "=0.8.28" }` and `{ paths = "test/**", version = "=0.8.28" }`, so forge-std and the generated tests compile with the port's solc and not with whichever 0.8.x forge's grouping would choose (task 1.7 observed 0.8.28 natively, but only by grouping, which the generator does not control). Task 1.7 found that natively `allow_paths` was not strictly required (the negative check without it still built), so it is emitted as a harmless safeguard and the `remappings.txt` line is what makes the import resolve. The generated project has no `lib/` directory, no git submodule, and no network access at build time: forge runs with `--offline` (available on `forge build` and `forge test` in forge 1.5.1), and the two needed solc versions are pre-installed in the image. The absence of network access cannot be proven at the OS level from inside the process, so the design relies on `--offline` and the pre-installed compilers, not on a proof. The pin value, `<FORGE_STD_DIR>`, and the exact `remappings.txt`, `allow_paths`, and restriction text are generator inputs, so a change to either changes the generated files (Property 2). The alternative, a minimal generated `StdInvariant` and `Vm` interface, was rejected because the handler and tests also need `Test`, `FuzzSelector`, and the `vm` cheatcode interface from the maintained library, and a hand-written copy would drift from the pinned Foundry version.

12. **Solc versions are pinned exactly.** Task 1.1 found that in Foundry 1.5.1 a bare version in `compilation_restrictions` (for example `version = "0.4.19"`) is read as the caret range `^0.4.19`, and forge then picks 0.4.26. The generator therefore writes `version = "=<legacy version>"` on the legacy restriction and `version = "=0.8.28"` on the port's own restriction (`PORT_SOLC_VERSION`). Task 1.5 found that a top-level `solc = "0.8.28"` breaks the build when a legacy restriction exists (`No solc version exists that matches the version requirement: ^0.4.19, =0.4.19`), so the generator emits no top-level `solc`.

    The legacy optimizer is applied by a scheme verified on forge 1.5.1 (task 1.5, native):

    - When the legacy optimizer is enabled with runs `R`, the generator emits `additional_compiler_profiles = [{ name = "legacy_opt", optimizer = true, optimizer_runs = R }]` and adds `min_optimizer_runs = R` and `max_optimizer_runs = R` to the legacy restriction. Forge selects the profile by the runs range, so the two keys together match only a profile whose `optimizer_runs` is exactly `R`. `min_optimizer_runs` alone is not enough: with `R = 0` the restriction `min_optimizer_runs = 0` is also satisfied by the default profile (`optimizer = false`, `optimizer_runs = 1`), and forge then picked the default, so the legacy artifact was compiled with `enabled = false, runs = 1` (found building the rendered config natively with forge 1.5.1). With both keys, verified natively, the legacy artifact gets `enabled = true` with runs 0, 1, and 200 for `R` = 0, 1, and 200.
    - The restriction keys `profile`, `settings`, and `optimizer` are accepted by forge but silently ignored (the legacy optimizer stayed `{"enabled":false,"runs":1}`), so the generator never emits them.
    - The default profile sets `optimizer = false` and `optimizer_runs = r0`, where `r0 != R`, so that the default profile is never inside the range `[R, R]` and the restriction can be satisfied only by `legacy_opt`. `min_optimizer_runs = R` and `max_optimizer_runs = R` together pin the legacy profile exactly, and the `R = 0` case is why `max_optimizer_runs` is needed. The rule is exact: `r0 = 1`, except `r0 = 2` when the optimizer is enabled and `R = 1`. When the optimizer is disabled, `r0 = 1`.
    - When the legacy optimizer is disabled, the generator emits no `additional_compiler_profiles` entry, no `min_optimizer_runs`, and no `max_optimizer_runs`, and the legacy file compiles with the default profile (optimizer off).
    - A port that shares the legacy optimizer setting (a generator option, `GeneratorOptions.portSharesLegacyOptimizer`, default false, and only meaningful when the optimizer is enabled) is expressed by adding the same `min_optimizer_runs = R` and `max_optimizer_runs = R` to the port restriction. Task 1.5 showed that this leaves the legacy bytecode unchanged and changes only the port's. When it is not set, the port stays `enabled = false` (verified natively).

13. **The record file ends with a replay tail, which the Report_Builder strips and verifies.** Task 1.2 found that Foundry 1.5.1 replays the final invariant run's calls once after the campaign. With `runs = 256` and `depth = 64` the record file therefore holds `runs * depth + depth` fuzz lines (16,448, plus the setup lines), and the last `depth` lines are an exact copy of the `depth` lines before them (probe: `runs = 10`, `depth = 5` gave 55). The Report_Builder keeps the first `INVARIANT_RUNS` sequences, counted by `idx == 0` starts, and treats every line after them as the replay tail. It verifies that the tail is an exact copy of the last kept sequence and fails with `SEANCE_FAILED` naming the first difference if not. The tail is never counted. The buffered `vm.writeFile` fallback was rejected: handler storage resets at the start of every run, so an in-memory buffer would be lost between runs, and buffering would not remove the duplicate run anyway. `vm.writeLine` and the scoped `fs_permissions` work as designed, and writes outside `./seance-out` are rejected.

14. **The witness result is read from `counterexample.Sequence[1]`.** Task 1.4 found the `forge test --json` shape: the top-level object is keyed by `"<file>:<contract>"`, each entry has `test_results`, and a failed invariant's `counterexample` is an object whose `Sequence` is a two-element array. `Sequence[0]` is the sequence length before shrinking, and `Sequence[1]` is the list of shrunk handler calls. A passing campaign has `counterexample: null`. `parseCounterexample(json, opts?)` iterates the sorted top-level keys and each entry's `test_results` rather than assuming a fixed file or contract key, keeps `Sequence[0]` as `originalLength`, and treats `null` as "no counterexample" (`{ kind: "none" }`; the pair is reported `unshrunk` with `unshrunkReason: "witness-not-failed"`). The Runner passes `opts = { contract: "Witness<k>", test: "invariant_witness" }` (discovery uses `testStatus` with `SeanceDiscovery` and `invariant_discovery`), so exactly one result is selected. With no `opts.test`, the selection takes every test whose name starts with `invariant`. Zero matches, or more than one, is `SEANCE_FAILED` naming the keys or the matching `<file>:<contract>:<test>` paths.

15. **A project directory is never reused between séances.** Forge saves failing invariant sequences under `cache/invariant` and replays a saved failure on the next run instead of running a fresh campaign. A reused directory would therefore return a stale counterexample. Every séance generates its Foundry_Project in a fresh temporary directory. The discovery, witness, and replay phases share that directory only within the one séance. The directory is removed on success and kept on failure for debugging (see Error Handling), and is never reused by a later run, including a rerun of a failed séance. The Worker (a later spec) must follow the same rule.

16. **The fuzz seed is best effort, and the stored sequences are the reproducible artifact.** Task 1.11 found that in forge 1.5.1 a fixed `--fuzz-seed` does not make an invariant campaign reproducible (see Known risks). Five same-seed (42) discovery runs in fresh directories gave five different record-file hashes and slightly different Classification counts. The design therefore makes no determinism claim about forge:

    - The seed is passed to Foundry unchanged (`--fuzz-seed`) and recorded in the report as `seed`. It is a best-effort input, not a guarantee. Two séances with the same seed may give different `counts`, different findings, and different shrunk sequences. The same applies between a native run and a run in the Docker image, so the Docker comparison is shape-only (record-file shape, `totalCalls`, `runs`, and that the counts sum to `totalCalls`), never equality of counts, hashes, or sequences.
    - **Reproducibility comes from the stored sequences, not from the seed.** Every finding pair stores a call sequence (calldata, sender, value, and the preceding calls) with the Classification recorded for it, and that sequence is replayed against the two bytecodes without any seed, because the handler derives block time from `idx` and its state resets with `setUp` (see Phase 3).
      - For a **shrunk** finding, Phase 3 (`SeanceReplay<k>`, Requirement 8.3) has already re-executed the sequence on a fresh `setUp` and confirmed that its Classification equals the original. That check is the reproducibility evidence.
      - For an **unshrunk** finding (reasons `setup`, `witness-cap`, `witness-not-failed`, `replay-mismatch`, `deadline`), the stored original sequence is reported with its recorded Classification and is **not replay-verified**. A reader must treat it as an observation from one campaign.

17. **Witness contracts are generated after discovery, from the selected pairs.** The (function, Classification) pairs are known only after the Report_Builder has selected them from the discovery records, so `test/Witness.t.sol` cannot be final when the project is first written. `generateProject` and `generateTestProject` take an optional `witnessPairs` list (default empty; `Witness.t.sol` then holds only its pragma and imports and no contract). After discovery, the Runner calls `regenerateWitness(project, abi, pairs)`, which returns the project with only `test/Witness.t.sol` replaced, writes that one file, and runs the witness campaigns. No other file changes, so forge recompiles only the rewritten test file. Both functions are pure.

18. **The ABI comes from forge, so project generation has two stages.** `SeanceInput` carries no ABI. The Runner obtains it in three steps (see Runner): (a) write `src/`, `foundry.toml`, and `remappings.txt` (`generateSrcProject`) and run `forge build`; (b) read the legacy ABI from `out/Legacy<Name>.sol/<Name>.json`, run the on-chain bytecode check from the same build, and check that the port's ABI (`out/Port<Name>.sol/<Name>.json`) matches the legacy ABI; (c) write `test/` (`generateTestProject`, which needs the ABI and the TargetPlan) and run `forge test`, which reuses the cached `src/` build. `generateProject` remains as the composition of the two stages, used by tests. The ABI helpers live in two modules: `abi.ts` holds `loadAbi(raw)` (normalises a solc ABI array, deriving `stateMutability` from the legacy `payable`/`constant` flags when absent), and `abi-compat.ts` holds `compareAbis` and `readPortArtifact`. The artifact and bytecode helpers are in `bytecode.ts` (see Runner).

    The ABI match compares **function entries only**: each entry's key is its name plus the ordered list of canonical input types (tuples expanded, for example `(uint256,address)[]`), and the two sides are compared as multisets of keys, so overloads are handled. `stateMutability` (and the legacy `constant` flag), output types, parameter names, events, errors, the constructor, and the presence of `fallback` or `receive` are ignored. Constructor input differences surface as a constructor outcome in setup (both deployments get identical `ctorArgs`), and a fallback or receive difference surfaces as a classified divergence, so neither needs a pre-check. A mismatch is an `INVALID_INPUT` error naming the signatures present on only one side.

19. **Handlers that would overflow the stack are skipped, not compiled with `via_ir`.** A handler with many compound parameters can fail to compile with "Stack too deep". `via_ir` is not used, because it slows every build and build time is inside the 300 s deadline. The generator instead calls `estimateHandlerStack(fn)` for each `nonpayable` or `payable` ABI function and skips any function whose estimate exceeds the named constant `MAX_HANDLER_STACK`. For a skipped function no handler is generated, every Arithmetic_Site in it is `unreachable`, and the Séance_Report lists it in `skippedFunctions` with `reason: "stack"`. The constants come from a compile experiment on native forge 1.5.1 (task 8.5, `engine/test/docker/findings/8.5.stack-limit.native.md`): `MAX_HANDLER_STACK = 16`, and `estimateHandlerStack(fn) = 7 + (payable ? 1 : 0) + sum(cost)`, where `cost` is 1 for a scalar (`uintN`, `intN`, `bool`, `bytesN`) or `address`, 2 for `bytes` or `string`, and 3 for `address[]` or any other dynamic array. These are the exported `STACK_COST` weights (`fixed: 7`, `payable: 1`, `scalar: 1`, `address: 1`, `array: 3`, `bytes: 2`). The homogeneous maxima that build are 9 scalars, 4 `bytes`/`string` parameters, and 3 dynamic arrays, and the estimate was exact on about 1,300 compiled signatures. Only `uint256`, `uint16`, `address`, `bool`, `bytes32`, `bytes`, `string`, `address[]`, and `uint16[]` were compiled, and the other integer and fixed-bytes widths map to the same handler slot, so they take the scalar cost. `GeneratorOptions.maxHandlerStack` overrides the threshold for calibration and tests only. Skipping replaces any earlier idea of failing the run on such a function.

Research notes (Foundry behaviour this design relies on, from Foundry docs): `compilation_restrictions` in `foundry.toml` pins a file path to a solc version, `vm.deployCode("File.sol:Contract", args)` deploys an artifact by name, `vm.recordLogs`/`vm.getRecordedLogs` capture logs per call, `vm.writeLine` requires `fs_permissions`, `targetContract`/`excludeContract`/`targetSelector` restrict invariant targets, invariant failures are shrunk by default bounded by `shrink_run_limit`, and `forge test --json` reports a `counterexample` call list for a failed invariant. These are the assumptions the Docker integration tests verify (see Known risks).

## Architecture

```mermaid
flowchart TD
    CLI[Entry_Point CLI / library] --> V[Input validation]
    SG[generateSrcProject: src/, foundry.toml, remappings.txt]
    SG --> FP[(Foundry_Project on disk, fresh temp dir)]
    FP --> BC[forge build, src only]
    SC[checkSolcPresent, before any directory exists] --> SG
    V --> SC
    BC --> ABI[Read legacy ABI, bytecode check, port ABI match]
    ABI --> AC[Autopsy contract: schema + ABI check]
    AC --> IG[Input_Generator]
    IG --> TG[generateTestProject: test/ files]
    TG --> D1[Phase 1: discovery forge test, reuses src build]
    D1 --> REC[(seance-out/records.jsonl)]
    REC --> SEL[Report_Builder: order, taint check, select pairs]
    SEL --> SU[Setup findings: reported as-is, reason setup]
    SU --> RB
    SEL --> RW[regenerateWitness: rewrite test/Witness.t.sol for the selected pairs]
    RW --> W[Phase 2: witness forge test --json, at most 10 non-setup pairs]
    W --> RP[Phase 3: replay SeanceReplay k, one forge run per pair]
    RP --> RREC[(seance-out/replay-N.jsonl)]
    RREC --> RB[Report_Builder: build findings]
    REC --> RB
    RB --> OUT[(graveyard/name/seance-report.json)]
    DL{{One overall deadline}} -.->|TIMEOUT phase build, no report, no counts| BC
    DL -.->|TIMEOUT phase discovery, no report, partial counts| D1
    DL -.->|pairs not yet witnessed stay unshrunk, reason deadline; a passed witness keeps witness-not-failed| W
    DL -.->|pairs not yet replayed stay unshrunk, reason deadline| RP
```

```mermaid
sequenceDiagram
    participant F as Foundry fuzzer
    participant H as DifferentialHandler
    participant L as Legacy_Deployment
    participant P as Port_Deployment
    F->>H: handler_fn(pick, actorIdx, args)
    alt stopped (after exorcism or setup end)
        H-->>F: return, no calls, no record
    else
        opt payable call
            H->>H: vm.deal(actor, ACTOR_WEI)
        end
        H->>L: prank(actor), call{gas: GAS_CAP}(calldata, value)
        opt payable call
            H->>H: vm.deal(actor, ACTOR_WEI)
        end
        H->>P: prank(actor), call{gas: GAS_CAP}(calldata, value)
        H->>H: capture Call_Records, logs, Observable_State (capped staticcalls)
        H->>H: classify
        H->>H: append JSONL record (idx, afterDivergence)
        opt exorcised
            H->>H: stopped = true
        end
        opt port-bug and not yet diverged
            H->>H: diverged = true
        end
    end
```

Repository placement:

```
engine/src/seance/
  index.ts            # public exports; `runSeance` here is the entry (runSeanceEntry, returns Result), plus runSeanceOrThrow and runSeanceWithDeps (the runner's runSeance)
  entry.ts            # Entry_Point CLI (not shipped yet; wraps the entry exported from index.ts)
  types.ts            # shared types, error codes, Result helpers (ok, err, seanceError)
  inputs.ts           # validateInput
  autopsy-contract.ts # schema validation, ABI cross-check
  input-generator.ts  # Targeted_Values
  project-generator.ts  # generateSrcProject, generateTestProject, generateProject, regenerateWitness, regenerateReplay, writeProjectFiles, estimateHandlerStack
  foundry-config.ts   # foundry.toml rendering
  abi.ts              # loadAbi
  abi-compat.ts       # compareAbis, readPortArtifact
  bytecode.ts         # stripMetadataSuffix, hashRuntimeCode, compareRuntimeCode, checkSolcPresent, listInstalledSolc, readLegacyArtifact
  templates/          # Handler.sol, Classifier.sol, Seance.t.sol, Witness.t.sol, Replay.t.sol
  classify.ts
  taint.ts            # afterDivergence computation and cross-check
  report.ts           # build, select findings, validate, canonical serialize
  runner.ts           # runSeance(input, deps) (exported from index.ts as runSeanceWithDeps), shared deadline, buildForgeArgs
  process-runner.ts   # ProcessRunner interface, createProcessRunner
  forge-std-pin.ts    # FORGE_STD_PIN, DEFAULT_FORGE_STD_DIR, PORT_SOLC_VERSION, INVARIANT_RUNS, INVARIANT_DEPTH
  foundry-json.ts     # parser for `forge test --json` counterexamples
  schemas/            # engine/src/seance/schemas/autopsy-v1.schema.json, engine/src/seance/schemas/seance-report.schema.json
engine/test/seance/   # vitest + fast-check, forge tests for templates
graveyard/<name>/     # source, metadata, ABI, on-chain runtime code, seance-report.json (graveyard/bec/: BecToken.sol, metadata.json, abi.json, runtime.hex, SOURCE.md)
```

## Components and Interfaces

### Entry_Point (`entry.ts`)

```ts
export interface SeanceInput {
  contractName: string;            // 1..128 chars
  legacySource: string;            // non-empty, <= 1 MiB
  portSource: string;              // non-empty, <= 1 MiB
  autopsyReport: string;           // raw JSON text, <= 10 MB
  legacySolcVersion: string;       // 0.x.y, < 0.8.0
  legacyOptimizer: boolean;
  legacyOptimizerRuns?: number;    // 0..4294967295, required only when optimizer enabled
  onChainRuntimeCode: string;      // 0x hex
  constructorArgs?: string;        // ABI-encoded hex, default "0x"
  fuzzSeed?: string;
  timeoutSeconds?: number;         // default 300, one deadline for forge build and all three phases
}

export type SeanceError = { code: string; message: string; details?: unknown;
  phase?: "build" | "discovery";   // set on TIMEOUT only; TIMEOUT is raised only for these two phases
  partialCounts?: ClassificationCounts };  // TIMEOUT with phase "discovery" and HANDLER_FAULT only; never with phase "build"

// runner.ts. Failures are returned, not thrown.
export function runSeance(input: unknown, deps: RunnerDeps): Promise<Result<SeanceRunResult, SeanceError>>;
export interface SeanceRunResult { report: SeanceReport; reportPath?: string; tempDir?: string }
export interface RunnerDeps {
  runner: ProcessRunner;           // createProcessRunner() in production, a script in tests
  now: () => number;               // the only clock; the shared deadline is computed from it
  tmpRoot: string;                 // parent of the fresh per-séance project directories; must exist
  solcInstalled?: string[] | (() => string[] | Promise<string[]>);  // default: scan the svm directories
  forgeStdDir?: string;            // default "/opt/forge-std"
  graveyardRoot?: string;          // when set, the report is written to <graveyardRoot>/<graveyardName>/seance-report.json
  graveyardName?: string;          // default: the contract name
  keepTempOnFailure?: boolean;     // default true
  keepTempOnSuccess?: boolean;     // default false
  forgeBin?: string;               // default "forge"
  generatorOptions?: Omit<GeneratorOptions, "forgeStdDir" | "witnessPairs">;
}
```

The Entry_Point CLI (`entry.ts`) is not shipped yet. It will wrap the entry exported from `engine/src/seance/index.ts`, print the report or the structured error as JSON, and exit 0 on success and non-zero on any error. The future Worker imports from `engine/src/seance/index.ts`: `runSeance` there is the entry (`runSeanceEntry`, which returns a Result), and `runSeanceOrThrow` is the throwing variant. The runner's `runSeance(input, deps)` shown above is exported from `index.ts` as `runSeanceWithDeps`. A Worker that needs custom dependencies uses `runSeanceWithDeps` (or imports `runner.ts` directly). On failure the Runner adds `tempDir` to the error's `details` when the project directory was kept.

Error codes: `MISSING_INPUT`, `INVALID_INPUT`, `AUTOPSY_REJECTED`, `SOLC_MISSING`, `BUILD_FAILED`, `BYTECODE_MISMATCH`, `TIMEOUT`, `HANDLER_FAULT`, `REPORT_WRITE_FAILED`, `ACCEPTANCE_FAILED`, `SEANCE_FAILED`.

### Input validation (`inputs.ts`)

`validateInput(raw): Result<SeanceInput, SeanceError>` is pure and returns a fresh, normalised input. Its rules:

- **Order.** Every missing field is reported together in one `MISSING_INPUT` error, with `details: { fields }`. Only when nothing is missing does it report every invalid field together in one `INVALID_INPUT` error, with `details: { fields, reasons }` (`reasons` maps each field name to its reason). `MISSING_INPUT` therefore wins when both kinds exist. Fields are listed in the order of `SeanceInput`. A `raw` that is not an object is `INVALID_INPUT` with the field `input`.
- **Required fields.** `contractName`, `legacySource`, `portSource`, `autopsyReport`, `legacySolcVersion`, `legacyOptimizer`, `onChainRuntimeCode`, and `legacyOptimizerRuns` when `legacyOptimizer` is true. `null` counts as missing.
- **Field rules.** `contractName` is a Solidity identifier (`[A-Za-z_][A-Za-z0-9_]*`) of 1 to 128 characters, because it appears in file names and `foundry.toml`. Sources are non-empty and at most 1 MiB of UTF-8. `legacySolcVersion` matches `0.x.y` with minor 0 to 7. `legacyOptimizerRuns` is an integer from 0 to 4,294,967,295. `onChainRuntimeCode` is `0x` hex of even length and not just `0x`. `constructorArgs` is `0x` hex of even length. `fuzzSeed` is a decimal integer or a `0x` hex string, at most 2^256 - 1. `timeoutSeconds` is a positive integer. The autopsy text is only checked to be a string here, because emptiness, JSON syntax, and the 10 MB cap belong to `AUTOPSY_REJECTED`.
- **Normalisation.** `legacyOptimizerRuns` is dropped when `legacyOptimizer` is false (a supplied value is neither checked nor kept). `constructorArgs` defaults to `0x`, and `timeoutSeconds` defaults to 300.

The Project_Generator reuses `validateInput` so it never writes files for invalid inputs.

### Autopsy contract (`autopsy-contract.ts`)

```ts
export function parseAutopsyReport(text: string, legacyAbi: AbiFunction[]): Result<AutopsyReport, SeanceError>;
export function serializeAutopsyReport(r: AutopsyReport): string; // canonical key order
```

Check order, matching Requirement 11: size/empty/JSON parse, then `schemaVersion` present, then supported, then JSON-schema validation (all violations listed with JSON pointers, via Ajv with `allErrors`), then ABI function cross-check (all unknown function names listed). Supported versions: `["1"]`.

Sites that name the constructor, the fallback or receive are rejected with the message `site <id> is in the <constructor|fallback>, which takes no fuzzable arguments; only ABI functions can be targeted`, because only ABI functions can be targeted by fuzz input.

The schema is loaded with a JSON import attribute (`import schema from "./schemas/autopsy-v1.schema.json" with { type: "json" }`) and not by a filesystem read, so it works after a build and in the worker image.

### Input_Generator (`input-generator.ts`)

Pure, `bigint` based.

```ts
export function generateTargets(report: AutopsyReport, abi: AbiFunction[], skipped: ReadonlySet<string>): TargetPlan;
// `skipped` holds the names from computeSkippedFunctions(abi); every site in such a function is unreachable

export interface TargetPlan {
  sites: SiteTargets[];          // one entry per Arithmetic_Site
  seedSequences: SeedCall[][];   // each at most 10 calls
}
export interface SiteTargets {
  siteId: string;
  functionName: string;
  entries: TargetEntry[];        // 1..64
  unreachable: boolean;          // true when no seed is resolvable, when every entry has an empty assignments list, or when the site's function is skipped (stack)
}
// One call of a seed sequence. It runs through the same differential path as a fuzz call.
export interface SeedCall {
  function: string;              // ABI function name
  actorIdx: number;              // sender: an index into ACTORS (0..3); 0 is the deployer
  value?: string;                // decimal wei, payable functions only
  args: string[];                // one decimal string per ABI parameter, see below
}
// One entry is one atomic choice: all of its assignments are applied together.
export interface TargetEntry {
  assignments: { slot: ParamSlot; value: bigint }[];   // 1 for single, 2 for pair or array-length-times-value
}
export type ParamSlot =
  | { encoding: "static"; paramIndex: number; headOffset: number }
  | { encoding: "dynamicArrayLength"; paramIndex: number; headOffset: number };
```

**ParamSlot and dynamic arrays.** `headOffset` is `4 + 32 * (sum of head words of the preceding parameters)`, which is `4 + 32 * paramIndex` when every preceding parameter occupies one head word (all scalars and all dynamic types do). For a `static` slot, the value sits in the head word at `headOffset`. For a dynamic array parameter, the head word at `headOffset` holds an offset `o` relative to byte 4 of the calldata, the length is the word at `4 + o`, and the elements start at `4 + o + 32`. A `dynamicArrayLength` slot therefore targets the length word, not the head word. The slot is used for two things: (a) the handler maps each slot to a typed handler parameter (below), and (b) the Report_Builder reads the calldata value at the slot (following the offset for `dynamicArrayLength`) to attribute an exorcism to a site.

**Handler parameter mapping.** The handler does not take raw calldata. It takes typed parameters and builds the calldata with `abi.encodeWithSelector`, so the ABI encoder lays out heads and tails.

| ABI parameter | Handler parameters | Slot kind that targets it |
|---|---|---|
| `uintN`, `intN`, `bool`, `bytesN` | one `uint256` (cast and masked to the type) | `static` |
| `address` | `uint8 actorIdx`, resolved through `_addr` (Actor_Set plus `address(0)`) | none (not targeted) |
| `address[]` | `uint8 len` (bounded to 0..24) and `uint256 idxPack` (byte `j` is the actor index of element `j`) | `dynamicArrayLength` maps to `len` |
| other dynamic arrays | `uint8 len` and `uint256 seed`, element `j` is derived from `keccak256(seed, j)` | `dynamicArrayLength` maps to `len` |
| `bytes`, `string` | one `bytes` parameter | none |

**Paired targets.** A pair entry (`x * y`, `x ** y`) and an `arrayLenTimesValue` entry hold two assignments and are applied from a single pick, so both values are set together. For BEC's `cnt * _value`, one entry assigns `n` to the `dynamicArrayLength` slot of `_receivers` (handler `len`) and `ceil(M/n)` to the `static` slot of `_value`.

Rules (`M = 2^N`, `N` = bit width of the narrowest operand type):

| Site form | Entries produced |
|---|---|
| `x * k`, known `k > 1` | `x` in `[ceil(M/k)-2, ceil(M/k)+2]`, clamped to `[0, M-1]`, at most 5 |
| `a + b`, known `a` | `b` in `[M-1-a-2, M-1-a+2]`, clamped |
| `a - b`, known `a` | `b` in `[a-2, a+2]`, clamped |
| `x * y`, both unknown | pairs `(2^i, 2^(N-i))` with `i` chosen deterministically, always including `(2^(N/2), 2^(N/2))`, at most 64 |
| `x ** y` | pairs `(b, e)` with `b^e >= M` such as `(2, N)`, `(2, N+1)`, `(3, ceil(N/log2 3))`, at most 64 |
| array length `n` times value | for `n` in 2..24, `(n, ceil(M/n))` |

Seed sequences come from the Autopsy site's precondition hints (constructor-set balance, `approve`, prior `transfer`). A site with no resolvable seed is flagged `unreachable: true` and still gets entries (Requirements 6.10 to 6.12).

**SeedCall arguments.** Every entry of `SeedCall.args` is a decimal string. An `address` argument is an Actor_Set index written as a decimal string, never a raw address. The valid range is `"0"` to `"4"`: `"0"` to `"3"` select `ACTORS[0..3]` (`[DEPLOYER, A1, A2, A3]`) and `"4"` selects `address(0)`, the same range the handler's `_addr(uint8 i)` accepts (`ACTORS[i % (ACTORS.length + 1)]`, with the extra index mapping to `address(0)`). In the TargetPlan the arguments stay decimal strings. The Project_Generator (`project-generator.ts`) converts them when it writes `Targets.sol`: each argument becomes a `uint256` value in the `Targets.Seed` struct, and the generated `_seedCalldata` decodes an address argument with `_addr(uint8(arg))`. `SeedCall.actorIdx` is a TypeScript `number` in `types.ts` and a `uint8` in `Targets.sol`. It is the sender and uses the sender range 0 to 3 (`_sender(i)`, `ACTORS[i % ACTORS.length]`, never `address(0)`). Non-address arguments are decimal integers, and `bool` is `"0"` or `"1"`. Seed calls hold no address literals, so the generated files stay free of machine-specific data.

**Empty-assignment entries.** When no operand of a site could be mapped to a handler parameter (for example the operand is a state variable or a local, and not a parameter or an array length), the generator produces a single entry with an empty `assignments` list, so the 1..64 floor still holds. When every entry of a site has an empty `assignments` list, the generator sets `unreachable: true` for that site, in addition to the no-resolvable-seed rule above. The handler ignores an entry with no assignments: if `_pickTarget` selects such an entry, the call uses fuzzed values for every parameter. The Report_Builder fills `SeanceReport.unreachableSites` with the `siteId` of every `SiteTargets` whose `unreachable` is true, whatever the reason, in the order of the Autopsy_Report's sites and without duplicates.

**Skipped functions.** A site in a function that the Project_Generator skips for stack depth (decision 19) is `unreachable: true`, and still receives its entries so the 1..64 floor holds. The entries are never used, because no handler exists for that function.

### Project_Generator (`project-generator.ts`)

```ts
export interface GeneratorOptions {
  forgeStdDir?: string;               // <FORGE_STD_DIR>, absolute path, default "/opt/forge-std"; no trailing slash
  portSharesLegacyOptimizer?: boolean; // default false; adds min_optimizer_runs = R and max_optimizer_runs = R to the port restriction
  fundingWei?: bigint | number | string; // default 0; the source of FUNDING_WEI in Targets.sol (SeanceInput has no funding field)
  witnessPairs?: WitnessPair[];       // default none; written into Witness.t.sol, k = index + 1, at most 10
  maxHandlerStack?: number;           // calibration and test override of MAX_HANDLER_STACK; regenerateWitness and regenerateReplay ignore it
}
export interface WitnessPair { function: string; classification: "exorcised" | "port-bug" }
export interface ShrunkSequence { k: number; calls: { func_name: string; calldata: string; sender?: string }[] }  // k in 1..10 selects SeanceReplay<k>
export interface GeneratedProject { files: ProjectFiles; skippedFunctions: SkippedFunction[] }

// Every generator function returns Result<..., SeanceError> and never throws.
// Stage 1: needs only the input. Writes src/, foundry.toml, remappings.txt. Independent of the ABI and the plan.
export function generateSrcProject(input: SeanceInput, opts?: GeneratorOptions): Result<ProjectFiles>;
// Stage 2: needs the ABI (read from forge) and the plan. Writes every file under test/. Witness pairs come from opts.witnessPairs.
export function generateTestProject(input: SeanceInput, plan: TargetPlan, abi: AbiFunction[],
  opts?: GeneratorOptions): Result<GeneratedProject>;
// Composition of the two stages: union of both file lists, sorted by path; skippedFunctions comes from stage 2.
export function generateProject(input: SeanceInput, plan: TargetPlan, abi: AbiFunction[],
  opts?: GeneratorOptions): Result<GeneratedProject>;
// Return `project` with only one file replaced.
export function regenerateWitness(project: ProjectFiles, abi: AbiFunction[], pairs: WitnessPair[]): Result<ProjectFiles>;   // test/Witness.t.sol
export function regenerateReplay(project: ProjectFiles, abi: AbiFunction[], sequences: ShrunkSequence[]): Result<ProjectFiles>; // test/Replay.t.sol

// Stack-depth skip rule (decision 19).
export const MAX_HANDLER_STACK = 16;
export const STACK_COST: { fixed: 7; payable: 1; scalar: 1; address: 1; array: 3; bytes: 2 };
export function estimateHandlerStack(fn: AbiFunction): number; // 7 + (payable ? 1 : 0) + sum of the parameter costs; pure and monotone
export function computeSkippedFunctions(abi: AbiFunction[], max?: number): SkippedFunction[]; // estimate > max (default MAX_HANDLER_STACK), sorted by name, no duplicates
export interface SkippedFunction { name: string; reason: "stack" }

// ProjectFiles = Array<{ path: string; contents: string }> sorted by path, unique, LF newlines, no timestamps, no lib/
export function validateProjectFiles(project: ProjectFiles): Result<void>;   // relative paths, no "." or ".." segments
export function writeProjectFiles(dir: string, files: ProjectFiles, opts: { mode: "fresh" | "add" }): Result<void>;
export function writeProject(dir: string, files: ProjectFiles): Result<void>;  // writeProjectFiles with mode "fresh"
```

`writeProjectFiles` validates the list first and writes nothing when it is invalid. In `fresh` mode, `dir` must not exist or must be empty, the files go to a sibling staging directory, and a rename puts them in place, so a failure leaves no partial project. In `add` mode, `dir` must already exist, the call refuses (and writes nothing) if any target file already exists, paths that resolve outside `dir` through a symlink are rejected, and files and directories created by a failed call are removed again. The Runner uses `fresh` for stage 1 and `add` for stage 2. Because `add` never overwrites, the Runner removes `test/Witness.t.sol` or `test/Replay.t.sol` before writing its regenerated version.

The Runner writes the stage 1 files, builds, and only then generates and writes the stage 2 files (see Runner). `generateTestProject` and the Runner compute the skipped set with `computeSkippedFunctions(abi)`, so the generator, the Input_Generator, and the report agree. `regenerateWitness` returns an error for more than 10 pairs; the Runner never passes more, because the witness cap limits the selected list.

The generator functions are pure, with no clocks, randomness, or environment reads, so identical inputs give byte-identical files (Requirement 1.13). Output layout (`<Name>` is the contract name; the contract identifiers inside the files are unchanged):

```
foundry.toml                     # stage 1 (generateSrcProject)
remappings.txt                   # stage 1; forge-std/=<FORGE_STD_DIR>/src/ (pinned, vendored in the image)
src/legacy/Legacy<Name>.sol      # restriction: version = "=<legacy version>" (+ min_optimizer_runs = R, max_optimizer_runs = R when optimizer on)
src/port/Port<Name>.sol          # restriction: version = "=0.8.28" (its own entry, no top-level solc)
test/handler/DifferentialHandler.sol
test/handler/Classifier.sol
test/handler/Targets.sol         # target entries as constants
test/Seance.t.sol                # contract SeanceDiscovery: one invariant_discovery function
test/Witness.t.sol               # contracts Witness1..Witness<n>, n <= 10, one invariant_witness each (phase 2); one per entry of
                                 # witnessPairs, none when the list is empty; replaced by regenerateWitness after discovery
                                 # (everything under test/ is stage 2, generateTestProject)
test/Replay.t.sol                # contracts SeanceReplay1..SeanceReplay10, one per shrunk sequence (phase 3),
                                 # each with its own setUp, output path, and test_replay
```

`foundry.toml` carries:

- **no top-level `solc`**. A top-level `solc` conflicts with the legacy restriction and fails the build (decision 12). The port is pinned only by its own restriction;
- the default profile settings `optimizer = false` and `optimizer_runs = r0` (`r0 = 1`, or `2` when the legacy optimizer is enabled with `R = 1`, so that `r0 != R`);
- `compilation_restrictions`, in this order, with `<L>` the legacy version and `R` the legacy optimizer runs:
  1. `{ paths = "src/legacy/Legacy<Name>.sol", version = "=<L>", min_optimizer_runs = R, max_optimizer_runs = R }`, where `min_optimizer_runs = R` and `max_optimizer_runs = R` are present only when the legacy optimizer is enabled, and always together (with `R = 0`, `min_optimizer_runs` alone also matches the default profile). The version always has the leading `=`, because Foundry 1.5.1 reads a bare version as a caret range (decision 12). The keys `profile`, `settings`, and `optimizer` are never written, because forge silently ignores them;
  2. `{ paths = "src/port/Port<Name>.sol", version = "=0.8.28" }` (`PORT_SOLC_VERSION`, never a range), with `min_optimizer_runs = R` and `max_optimizer_runs = R` added only when `portSharesLegacyOptimizer` is set (Requirement 1.5: the port then selects `legacy_opt` too, leaving the legacy bytecode unchanged and changing only the port's);
  3. `{ paths = "<FORGE_STD_DIR>/src/**", version = "=0.8.28" }` and `{ paths = "test/**", version = "=0.8.28" }`, so forge-std and the generated test files compile with the port's solc deterministically (task 1.7), rather than by forge's own grouping of unrestricted 0.8.x files;
- `additional_compiler_profiles = [{ name = "legacy_opt", optimizer = true, optimizer_runs = R }]`, present only when the legacy optimizer is enabled, and omitted entirely (no profile, no `min_optimizer_runs`, no `max_optimizer_runs`) when it is disabled;
- `fs_permissions = [{ access = "read", path = "./out" }, { access = "read-write", path = "./seance-out" }]`, which is enough for `vm.deployCode` to read artifacts and for `vm.writeLine` to write records, and nothing else;
- `gas_limit` set high enough (1,000,000,000) that two capped calls of 10,000,000 gas each, plus the handler's own work, never hit the block limit;
- `[invariant]` settings: `runs = 256` and `depth = 64` (the constants `INVARIANT_RUNS` and `INVARIANT_DEPTH` in `forge-std-pin.ts`, so a discovery campaign makes `INVARIANT_RUNS * INVARIANT_DEPTH` = 16,384 counted handler calls, and Foundry then replays the final run once, which writes `INVARIANT_DEPTH` further lines that are not counted, see decision 13), `fail_on_revert = true` (a handler revert is an engine fault, see Error Handling), and `shrink_run_limit = 0` for discovery. Witness campaigns set the environment variable `FOUNDRY_INVARIANT_SHRINK_RUN_LIMIT=5000` (forge's default, read in task 1.9), which was checked to override the file's `shrink_run_limit = 0`. `report.runs` is `INVARIANT_RUNS`, the same constant the generator writes to `foundry.toml`, and `report.depth` is `INVARIANT_DEPTH`.
- `remappings.txt` with `forge-std/=<FORGE_STD_DIR>/src/` and `allow_paths = ["<FORGE_STD_DIR>"]`, so the project compiles against the pinned forge-std vendored in the Docker image (decision 11), with `<FORGE_STD_DIR>` the generator's `forgeStdDir` option.
- no `via_ir` key anywhere, and no `optimizer` setting that depends on it (decision 19).

**Targets.sol constants.** `FUNDING_WEI` is `GeneratorOptions.fundingWei` (default 0). `HAS_TOKEN_SHARES` is true if and only if the ABI has both `transfer(address,uint256)` and `balanceOf(address)`.

**Stack-depth skip.** For every `nonpayable` or `payable` ABI function, `estimateHandlerStack(fn)` estimates the stack slots the handler function needs from its mapped parameters (the table under Input_Generator and the weights in decision 19: a scalar or `address` costs 1, `bytes` and `string` cost 2, `address[]` and other dynamic arrays cost 3, plus a fixed 7 for the return label, `pick`, `actorIdx`, locals and encoder temporaries, and 1 more for `weiValue` on a payable function). A function whose estimate is greater than `MAX_HANDLER_STACK` (16) is skipped:

- no handler function is generated for it, and it is absent from `handlerSelectors()`;
- seed calls that name it are dropped from the seed sequences, and a site whose seed becomes unresolvable is `unreachable` by the existing rule;
- every Arithmetic_Site whose `function` is the skipped function is `unreachable` (the Input_Generator receives the skipped set);
- its name appears once in `SeanceReport.skippedFunctions` (overloads share a name, so any skipped overload lists the name once).

The rule skips and never fails. If the estimate under-counts and `forge test` still reports "Stack too deep", the run ends in `BUILD_FAILED` with the compiler output, so the threshold sits at the largest signature that built in the experiment, and `GeneratorOptions.maxHandlerStack` exists to recalibrate it. `fallback` handlers take no mapped parameters and are never skipped.

### Discovery invariant test (generated `Seance.t.sol`)

```solidity
contract SeanceDiscovery is Test {
    DifferentialHandler handler;
    function setUp() public {
        handler = new DifferentialHandler();
        handler.setOutputPath("seance-out/records.jsonl"); // before init; creates ./seance-out and truncates the file when recording is on
        handler.init();                                   // deploys both, seeds, token shares
        targetContract(address(handler));                 // the only fuzz target
        excludeContract(address(handler.legacy()));       // never fuzz the deployments directly
        excludeContract(address(handler.port()));
        excludeSender(address(handler.legacy()));
        excludeSender(address(handler.port()));
        targetSelector(FuzzSelector({ addr: address(handler), selectors: handlerSelectors() }));
    }
    function invariant_discovery() public view {}         // the only invariant_ function
}
```

`handlerSelectors()` lists only the `handler_*` external functions. The handler's helpers are `internal` or `private`, so no other selector is reachable. Because `invariant_discovery` is the only function whose name starts with `invariant_`, and the engine passes `--match-contract SeanceDiscovery --match-test invariant_discovery`, no other campaign runs and no second invariant can fail and truncate the run. Foundry's senders for handler calls are irrelevant, because the handler pranks an Actor_Set address itself for every deployment call.

### DifferentialHandler (generated Solidity)

**Actor_Set.** `ACTORS = [DEPLOYER, A1, A2, A3]`, so the deployer/owner is an actor. `_addr(uint8 i)` returns `ACTORS[i % (ACTORS.length + 1)]`, with the extra index mapping to `address(0)`. Every `address` parameter and every `address[]` element is drawn this way, so address arguments come from the Actor_Set plus `address(0)` and nothing else. Senders come from `ACTORS[actorIdx % ACTORS.length]`, never `address(0)`.

**Setup (`init`).**

1. Under `vm.startPrank(DEPLOYER)`, deploy legacy with `vm.deployCode("Legacy<Name>.sol:<Name>", ctorArgs)` and port with `vm.deployCode("Port<Name>.sol:<Name>", ctorArgs)`, with byte-identical `ctorArgs`. After both deployments succeed, fund both with the same wei (`Targets.FUNDING_WEI`, from `GeneratorOptions.fundingWei`, default 0; no `vm.deal` is made when it is 0) using `vm.deal`. forge-std v1.9.4 (the pinned version) has no `deployCode(path, args, value)` overload, so the constructors run with `msg.value = 0`. A contract whose constructor needs `msg.value` is not supported (see Known risks).
2. If the constructors differ in outcome, or both revert, write a record with `idx = -1` and set `stopped`. Otherwise continue.
3. **Token shares.** When `Targets.HAS_TOKEN_SHARES` is true (the ABI has both `transfer(address,uint256)` and `balanceOf(address)`; skipping a function for stack depth does not change it), read the deployer's balance on the legacy deployment, set `share = balance / ACTORS.length`, and for each actor other than the deployer send `transfer(actor, share)` from the deployer through the normal differential path (same calldata and sender to both deployments, compared and classified). When the ABI lacks either function, this step is skipped.
4. Run the Input_Generator's seed sequences through the same differential path.

**Setup records are counted.** Every setup call (constructor, token share transfer, seed call) writes a record with `idx = -1`, is classified, and is included in `counts` and `totalCalls`. This happens once per forge process, not once per sequence (Foundry reverts to the post-`setUp` state), so it adds 1 constructor record, plus `ACTORS.length - 1` token share transfers, plus the seed calls (at most a few dozen) to the totals, which is the value of `setupCalls`. Setup records are excluded from the budget ordinal: the "within 2,000 fuzz calls" measure for BEC counts only records with `idx >= 0`, so setup never consumes the call budget. Handler calls made while `stopped` produce no record and do not consume the budget either. A `port-bug` or `exorcised` setup record sets `stopped` in `setUp`, which Foundry preserves in the snapshot, so the séance ends with zero fuzz calls, consistent with Requirements 2.6 and 5.1. A setup `port-bug` taints the remaining setup records in the same way as a fuzz sequence. Because `diverged` is handler storage written during `setUp`, it is part of the snapshot that every fuzz sequence starts from, so after a setup `port-bug` every fuzz record carries `afterDivergence = true`. Findings whose first untainted record is a setup record skip phases 2 and 3 and are reported as-is with `unshrunkReason: "setup"` (decision 10). Their `precedingCalls` list is empty, because every generated contract re-runs the same setup in `setUp`, so setup calls are never preceding calls of any finding.

**Output path.** `setOutputPath(path)` must be called before `init`. `vm.writeFile` and `vm.writeLine` do not create directories, so when recording is on (`SEANCE_RECORD != 0`) it calls `vm.createDir("seance-out", true)` and then truncates the file with `vm.writeFile(path, "")`. It works only for paths under `seance-out/`, the one writable `fs_permissions` entry. With `SEANCE_RECORD=0` it creates nothing.

**Handler functions.** One handler function per `nonpayable`/`payable` non-constructor ABI function that is not skipped for stack depth (decision 19), plus `handler_fallback_empty` and `handler_fallback_unknown` when the ABI has a `fallback`. Each takes `(uint256 pick, uint8 actorIdx, <mapped params from the table above>)`; payable functions add a `uint256 weiValue` that is bounded to `ACTOR_WEI` (a constant, `10_000 ether`).

**Target selection is deterministic in `pick`.**

```solidity
function _pickTarget(uint256 pick, uint256 n) internal pure returns (bool use, uint256 index) {
    uint256 h = uint256(keccak256(abi.encode(pick)));
    use = (n > 0) && (h % 2 == 0);        // even hash parity and targets exist: use a target
    index = n == 0 ? 0 : (h >> 1) % n;    // which entry
}
```

When `use` is true, the handler applies the whole entry (one or two assignments) to the typed parameters and ignores the fuzzed values for those slots. When `use` is false, all parameters come from fuzz input. Foundry does not draw `pick` uniformly (it biases toward small values and edge values such as 0, 1, and `type(uint256).max`), so the decision uses the parity of `keccak256(abi.encode(pick))`, which is balanced whatever the draw distribution. Targets are therefore chosen with probability 1/2 per draw in expectation, not as a hard per-draw guarantee. The selection function is deterministic and tested with fixed inputs.

**Differential call.** `_differential(selector, calldata, value)`:

1. If `stopped`, return without calls or records.
2. Set `vm.warp`/`vm.roll` to values computed only from `idx`, so replay reproduces them. Apply the same values to both calls.
3. For a payable call, `vm.deal(actor, ACTOR_WEI)`. Then `vm.prank(actor); vm.recordLogs();` and `(ok, ret) = legacy.call{value: value, gas: GAS_CAP}(calldata)`, and collect logs. For a payable call, `vm.deal(actor, ACTOR_WEI)` again before the port call, because the legacy call may have spent the sender's ether. Then repeat the prank, `recordLogs`, and call for the port with the same sender, value, calldata, and block context. Both sides therefore see the same sender balance. `vm.deal` is a cheatcode and does not consume the pending prank.
4. Read the Observable_State of each deployment with `staticcall{gas: GAS_CAP}`. A failed state read is encoded as a fixed sentinel value in that field and never reverts.
5. Classify with `Classifier.classify`. Compute `afterDivergence = diverged`. If the classification is `port-bug`, set `diverged = true` after computing the flag. If `exorcised`, set `stopped = true`.
6. When `SEANCE_RECORD != 0`, append the JSONL record containing `idx` and `afterDivergence` (the handler writes no ordinal), increment `idx`.

**Gas cap and handler faults.** Both deployment calls use `{gas: GAS_CAP}` with `GAS_CAP = 10_000_000`. A legacy `assert` (invalid opcode consumes all gas forwarded) therefore burns at most 10,000,000 gas and returns `ok = false` with empty return data, leaving the handler with enough gas to finish. Low-level `call` and `staticcall` never revert the caller, so the handler has no revert path of its own by design. A call that exhausts the cap on one side only is an ordinary divergence by the table (for example success versus empty revert is a `port-bug`), so the cap must stay large relative to legitimate gas use; this is a documented limitation. If the handler nevertheless reverts (an internal error, or the transaction running out of gas), `fail_on_revert = true` makes the discovery invariant campaign fail. The Runner classifies that as `HANDLER_FAULT`, discards the in-progress (last) sequence from the partial counts, writes no report, and returns the error to the caller. This is an engine error, never a classification.

**Observable_State** = `balance`, return data, normalised logs, all no-argument `view`/`pure` returns, and every one-address and two-address public mapping getter over the Actor_Set (so `allowed(owner, spender)` is covered, Requirement 10.4). Reverted calls get an empty log list (Requirement 3.11).

### Classifier (`classify.ts`, `Classifier.sol`)

```ts
export type Classification = "match" | "reason-modernised" | "exorcised" | "port-bug";
export interface CallRecord { success: boolean; data: string; logs: NormLog[]; state: ObservableState }
export function classify(legacy: CallRecord | undefined, port: CallRecord | undefined):
  { classification: Classification; invalidRecord: boolean; differingFields: string[] };
export function classifyConstructors(l: CtorOutcome, p: CtorOutcome): Classification;
```

Decision table:

| Legacy | Port | Condition | Result |
|---|---|---|---|
| missing or malformed | any | | `port-bug`, `invalidRecord` |
| revert | revert | data identical | `match` |
| revert | revert | data differs (including empty vs non-empty) | `reason-modernised` |
| success | revert | data equals `Panic(0x11)` encoding exactly | `exorcised` |
| success | revert | other data | `port-bug` |
| revert | success | | `port-bug` |
| success | success | return data, logs, and state all equal | `match` |
| success | success | any difference | `port-bug`, with `differingFields` |

`Panic(0x11)` encoding is `0x4e487b71` followed by the 32-byte word `0x11`, 36 bytes in total.

**Strict hex.** Every hex value in a Call_Record (return or revert data, log topics and data, state values) must be `0x`-prefixed and have an even number of hex digits. A value without the prefix, or with an odd number of digits, makes the record malformed, and the pair is classified `port-bug` with `invalidRecord` set (the same path as a missing or malformed record in the first table row).

**State key presence.** A state key present on only one side counts as differing and is reported as `state.<name>` in `differingFields`, because both sides read the same getters and a missing key can only come from a handler fault.

**State value length.** State values may be any even-length `0x`-prefixed hex, including `0x` and values longer than 32 bytes, because getters like `name()` and `symbol()` return ABI-encoded strings.

**`differingFields` rules.** `differingFields` is filled for every `port-bug` that is not an invalid record, and is empty in every other case:

| Case | `differingFields` |
|---|---|
| both succeed, `port-bug` | `returnData` when the return data differs, `logs` when the normalised logs differ, and `state.<key>` for each Observable_State key whose value differs, as applicable |
| legacy succeeds, port reverts with data other than `Panic(0x11)` | `success`, plus `returnData` when the revert data differs from the legacy return data |
| legacy reverts, port succeeds | `success`, plus `returnData` when the port's return data differs from the legacy revert data |
| malformed or missing record (`invalidRecord` true) | empty |
| `match`, `reason-modernised`, `exorcised` | empty |

State keys are prefixed `state.<name>`, so they cannot collide with the fixed names `success`, `returnData`, and `logs`. The prefix applies only to `differingFields` entries. The state field names in the JSONL record (`stateFields`, see Data Models) stay unprefixed, and `<name>` is the `stateFields` key. The list is sorted in UTF-16 code unit order (the default JavaScript string sort) and has no duplicates. `Classifier.sol` reports the same list in the record's `differingFields`, with the same prefix, order, and rules, and the shared vectors in `engine/test/vectors/classification.json` check the list on both sides. State field names are ASCII, so UTF-16 code unit order equals byte order and `Classifier.sol` can sort `differingFields` by bytes.

**Shared vector scope.** Each vector in `engine/test/vectors/classification.json` has a `scope` of `"both"` or `"ts-only"`. The 27 malformed-record vectors (those with `invalidRecord` true) are `"ts-only"`: in Solidity a Call_Record is built from typed EVM values and cannot be malformed, so the forge parity test for `Classifier.sol` skips `"ts-only"` vectors and does not depend on how `vm.parseJson` handles bad input. The vitest suite checks that every vector with `invalidRecord` true has `scope` `"ts-only"`, and that every decision-table row above appears among the `"both"` vectors.

A `"both"` vector's log topics are exactly 32 bytes and its non-`SELF` emitters are exactly 20 bytes, because EVM topics are always 32 bytes and `Classifier.sol` takes `bytes32` topics and `address` emitters. The TypeScript vector test enforces this. `"ts-only"` vectors are exempt, because they may use malformed widths on purpose.

### Taint (`taint.ts`)

```ts
export function computeTaint(sequence: { classification: Classification }[], setupDiverged: boolean): boolean[];
// result[i] is true when setupDiverged, or when some j < i has sequence[j].classification === "port-bug"
// For the setup sequence itself, setupDiverged is false.
export function verifyTaint(records: OrderedRecord[]): Result<void, SeanceError>;
```

`verifyTaint` computes `setupDiverged` from the setup records (true when any setup record is a `port-bug`), recomputes the flag for every sequence, and compares it with the handler's `afterDivergence`. A mismatch means the handler and the engine disagree about the specification, and the run fails with `SEANCE_FAILED` naming the first mismatching record. `reason-modernised` and `exorcised` do not taint. `match` does not taint.

### Report_Builder (`report.ts`)

```ts
export function parseRecords(jsonl: string, runs: number): Result<ParsedRecords, SeanceError>;
// ParsedRecords = { records, setupRecords, sequences, exorcisedAtIndex, counts, totalCalls, setupCalls, taintedCalls, sequenceResults }
// assigns ordinal from line order to the kept records only; strips and verifies the replay tail; error is SEANCE_FAILED

export const WITNESS_CAP = 10;
export interface Pair {
  function: string; classification: "exorcised" | "port-bug";
  first: OrderedRecord;            // first untainted record of the pair, by ordinal
  setup: boolean;                  // first.idx === -1
  preceding: OrderedRecord[];      // earlier records of first's own fuzz sequence; empty for a setup pair
}
export function pairKey(p: { function: string; classification: string }): string;   // "<function>|<classification>"
export function selectFindingPairs(parsed: ParsedRecords): Pair[];
// one flat list: setup pairs first, then exorcised, then port-bug, each group by first ordinal

export interface ShrinkOutcome {
  witness: "failed" | "not-failed"; originalLength?: number;   // Sequence[0], for a failed witness
  replay?: { record?: RecordLine; preceding: RecordLine[] };   // record: last replay record with the pair's function and afterDivergence false
}
export interface PairProgress { witnessDone: Set<string>; replayDone: Set<string>; deadlineReached: boolean;
  outcomes: Map<string, ShrinkOutcome> }                        // keyed by pairKey
export type DispositionKind = "setup" | "over-cap" | "shrink" | "shrunk-confirmed" | "witness-not-failed" | "replay-mismatch" | "deadline";
export interface PairDisposition { pair: Pair; disposition: DispositionKind;
  outcome: "shrunk" | "unshrunk" | "pending"; unshrunkReason?: UnshrunkReason; shrink?: ShrinkOutcome }
export function assignDispositions(pairs: Pair[], progress?: PairProgress):
  { dispositions: PairDisposition[]; shrinking: SeanceReport["shrinking"] };
export function chooseReported(d: PairDisposition): Finding;    // throws on a "shrink" (pending) disposition

export interface BuildReportArgs {
  contract: string; seed: string; runs?: number; depth?: number;   // runs and depth default to INVARIANT_RUNS and INVARIANT_DEPTH
  parsed: ParsedRecords; dispositions: ReturnType<typeof assignDispositions>;
  autopsy: AutopsyReport; abi: AbiFunction[]; plan: TargetPlan;
  skippedFunctions: readonly { name: string; reason: "stack" }[];
}
export function attributeSite(fnName: string, calldata: string, autopsy: AutopsyReport, abi: AbiFunction[], plan: TargetPlan):
  { id: string; location: SourceLocation } | "unattributed";
export function buildReport(args: BuildReportArgs): SeanceReport;
export function validateReport(r: unknown): Result<SeanceReport>;      // SEANCE_FAILED, violations in details
export function serializeReport(r: SeanceReport): string;              // canonical key order, 2-space indent, trailing LF
export function parseReport(text: string): Result<SeanceReport>;
export const REPORT_FILE_NAME = "seance-report.json";
export function writeReportAtomic(graveyardRoot: string, name: string, report: SeanceReport): Promise<Result<{ path: string }>>;
// writes <graveyardRoot>/<name>/seance-report.json through a temp file in the same directory and a rename
```


Behaviour:

- **Replay tail (decision 13).** `parseRecords(jsonl, runs)` is called with `runs = INVARIANT_RUNS` and works in this order:
  1. Discard a truncated last line. Split the lines into setup lines (every line before the first `idx == 0` line, which have `idx == -1`) and fuzz lines (from the first `idx == 0` line on). Number the sequences by `idx == 0` starts.
  2. If there are more than `runs` sequences, the tail is every line from the start of sequence `runs + 1` to the end of the file, and the kept lines are the setup lines plus the first `runs` sequences. Otherwise there is no tail and every line is kept.
  3. Validate the idx continuity of the kept lines, in file order. Setup records (`idx == -1`) are exempt. Every other kept line must have `idx == 0` (a new sequence) or `idx` equal to the `idx` of the previous non-setup kept line plus 1, and the first non-setup line must have `idx == 0`. The first kept line that breaks this rule makes `parseRecords` fail with `SEANCE_FAILED`, naming its 1-based line number in `records.jsonl`, its `idx`, and the `idx` that was expected (`0`, or the previous `idx + 1`). This catches a dropped line (the next line skips an `idx`, or a sequence loses its `idx == 0` line), a skipped `idx`, and a sequence that starts at `idx > 0`. `verifyTaint` stays tolerant of such streams and does not re-check continuity, because `parseRecords` has already rejected them before any record reaches it.
  4. Verify the tail against the last kept sequence (sequence number `runs`) line by line. The tail passes only if it has exactly the same number of lines and, for each position, equal `idx`, `function`, `selector`, `calldata`, `sender`, `value`, both Call_Records (`success`, `data`, `logs`, `stateHash`, and `stateFields` where present), `classification`, `differingFields`, `invalidRecord`, and `afterDivergence`. The comparison is by position, not by sequence structure, so an extra `idx == 0` line inside the tail shows up as an `idx` difference. The first failing position gives a `SEANCE_FAILED` error whose message names the tail line's 1-based line number in `records.jsonl`, the field that differs (or `missing line` / `extra line` when the tail is shorter or longer than the copied sequence), and the expected and actual values.
  5. After a pass, the tail lines are dropped. They get no ordinal and no `fuzzOrdinal`, and they are not part of `counts`, `totalCalls`, `taintedCalls`, `sequenceResults`, `exorcisedAtIndex`, `verifyTaint`, finding selection, or the 2,000-call measure. The kept stream is identical to what a campaign without a replay would have written, so `totalCalls` is at most `setupCalls + INVARIANT_RUNS * INVARIANT_DEPTH`.
  - **Fewer than `runs` sequences, or exactly `runs`.** No tail check is applicable and nothing is stripped: every sequence is kept and counted, and `sequenceResults.total` is the number of sequences actually present. This covers a séance that ends in `setUp` (no fuzz lines at all), and a campaign that ended early. A campaign that fails early (handler fault, discovery timeout) never reaches the Report_Builder, because it ends in `HANDLER_FAULT` or `TIMEOUT` and no report is built. Those errors report `partialCounts` from the complete lines as described in the Runner section, with no replay stripping, because an interrupted discovery has no replay. If Foundry did replay a failed run in the `HANDLER_FAULT` case, the existing rule already drops the last (in-progress) sequence from those counts.
  - A kept `runs`-th sequence that is itself followed by a shorter or longer tail is not an exception: any line after sequence `runs` is a tail line and must match.
- `ordinal` is assigned here, 1-based, from the line order of the kept lines of `records.jsonl` (after the tail is removed). Setup records (`idx == -1`) receive ordinals like any other line but are excluded from the budget ordinal (`fuzzOrdinal`, counting only `idx >= 0`).
- Groups records by sequence (an `idx == 0` record starts a sequence; `idx == -1` records form the setup sequence) and ignores any record after an `exorcised` record in the same sequence (Requirement 5.3), recording `exorcisedAtIndex`.
- Counts every Classification, tainted or not, with zero for absent ones.
- **Findings come only from records with `afterDivergence = false`.** `selectFindingPairs` takes the first untainted record by ordinal for each (function, Classification) pair with Classification `exorcised` or `port-bug`, so a pair seen only after a divergence gives no finding (Requirement 8.4). Setup records have the lowest ordinals, so a pair whose first untainted record is a setup record (`idx = -1`) is a setup pair: it is reported as-is with `unshrunkReason: "setup"`, skips phases 2 and 3, and does not count toward the cap. `selectFindingPairs` returns one flat list, setup pairs first, then `exorcised` pairs, then `port-bug` pairs, each group by first ordinal. `assignDispositions` applies the cap in that order: the first `WITNESS_CAP` (10) fuzz pairs are selected for witness shrinking, and the rest are `over-cap`. The cap therefore applies to fuzz pairs only, and setup findings never displace a fuzz pair.
- **Dispositions.** `assignDispositions(pairs, progress?)` gives each pair exactly one disposition and returns the `shrinking` counts with it. The disposition kinds are `setup`, `over-cap`, `shrink`, `shrunk-confirmed`, `witness-not-failed`, `replay-mismatch`, and `deadline`. `setup` pairs are `unshrunk/setup`, and `over-cap` pairs are `unshrunk/witness-cap`. For selected pairs, in this order: a pair whose witness completed and did not fail is `unshrunk/witness-not-failed`, whatever the deadline did later; a pair whose witness failed and whose replay completed is `shrunk-confirmed` when the replay record's Classification equals the pair's, and `unshrunk/replay-mismatch` otherwise (a replay with no matching record is a mismatch); any other selected pair is `unshrunk/deadline` when `deadlineReached` is true. A selected pair that is unfinished with no deadline is `shrink`, with `outcome: "pending"`. This is the state before phases 2 and 3 run, which is how the Runner learns which pairs to shrink. Pending pairs are not counted in `shrinking`, so `pairsFound` equals the number of pairs only when nothing is pending, and `buildReport` requires that no disposition is pending.
- `chooseReported(disposition)` returns the `Finding`. For `shrunk-confirmed` it is built from the replay record and the replay's preceding records, with `originalLength` (the witness `Sequence[0]`). For every other disposition it is the original sequence from the discovery records, with `unshrunk: true`, the reason, and the original Classification. A port-bug finding also carries both Call_Records and `differingFields` from the reported record. `site` is not set here.
- **Site attribution.** `buildReport` sets `site` on every Exorcism through `attributeSite`. It picks the first site, in Autopsy_Report order, among the sites of the finding's function whose arithmetic actually overflows on the finding's calldata. It decodes each operand from the calldata: a `known` operand is its value, a `param` operand is the head word at its `static` slot (masked to the operand's width), and an `arrayLength` operand is the length word reached through the head offset of its `dynamicArrayLength` slot. It then evaluates the operator with unchecked `2^N` semantics, where `N` is the width of the narrowest operand type (`+` overflows when `a + b >= 2^N`, `-` when `a < b`, `*` when `a * b >= 2^N`, `**` when `a^b >= 2^N`). A site is skipped when an operand is `unknown` or signed, has no slot in the TargetPlan, or cannot be decoded from the calldata. When no site overflows, `site` is `"unattributed"`. This replaces the earlier rule that required exactly one site whose Targeted_Value appears in the calldata, which could not tell apart two sites that share a value and could attribute a site that does not overflow.
- `writeReportAtomic(graveyardRoot, name, report)` writes `<graveyardRoot>/<name>/seance-report.json` through a temp file in the same directory and a rename, so a write failure leaves any existing report unchanged and removes the temp file (Requirement 7.2). `name` must match `^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$` (no dots and no separators, so no path escape), or the call returns `INVALID_INPUT`. The report is validated first and nothing is written for an invalid report. An I/O failure is `REPORT_WRITE_FAILED`.
- `validateReport` checks the JSON Schema first (every violation listed, sorted) and then the rules the schema cannot express: the four counts sum to `totalCalls`, `taintedCalls` and `setupCalls` do not exceed `totalCalls`, `firstExorcismFuzzOrdinal` follows four rules (the schema requires the field and allows an integer with `minimum: 1` or null, via `anyOf`; the other three are checked by `validateReport`): a non-null value is rejected when `counts.exorcised` is 0; a non-null value must be at most `totalCalls - setupCalls`; null is rejected when `exorcisms` holds a finding that is not unshrunk with reason `setup` (a fuzz exorcism exists, so the ordinal cannot be null); and null is otherwise accepted, because `counts.exorcised` includes setup records, so a setup-only exorcism has `counts.exorcised >= 1` and a null ordinal, `pairsFound` equals `pairsSetup + pairsShrunk + pairsUnshrunk + pairsOverCap`, `skippedFunctions` is sorted by name without duplicates, there is at most one finding per (function, Classification) pair and each list holds only its own Classification, and every Exorcism has a `site`. Any violation is `SEANCE_FAILED` with the list in `details.violations`. `parseReport` is `JSON.parse` followed by `validateReport`.
- `skippedFunctions` is passed in `BuildReportArgs` (the generator's `skippedFunctions` result, which the Runner takes from `generateTestProject`), sorted by name with duplicates removed. The field is always present, and `seance-report.schema.json` requires it. A site in a skipped function is added to `unreachableSites` even if the plan did not flag it.

### Runner (`runner.ts`) and shared deadline

```ts
export interface Deadline { readonly at: number }                     // absolute ms timestamp
export function makeDeadline(startMs: number, timeoutSeconds: number): Deadline;
export function remainingMs(d: Deadline, nowMs: number): number;     // max(0, d.at - nowMs)
export function phaseBudgetMs(d: Deadline, nowMs: number): number;   // same as remainingMs; the process timeout for the next run
export function isExpired(d: Deadline, nowMs: number): boolean;      // phaseBudgetMs(d, nowMs) === 0
export type Phase = { kind: "build" } | { kind: "discovery" } | { kind: "witness"; k: number } | { kind: "replay"; k: number };
export interface ForgeOpts { fuzzSeed?: string }
export interface ForgeInvocation { args: string[]; env: Record<string, string> }
export function buildForgeArgs(phase: Phase, opts?: ForgeOpts): Result<ForgeInvocation>;   // INVALID_INPUT when k is not an integer in 1..10
```

`process-runner.ts` defines the `ProcessRunner` interface the Runner spawns through:

```ts
export interface ProcessRunOptions { cwd: string; env: Record<string, string>; timeoutMs: number; signal?: AbortSignal }
export interface ProcessResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }
export interface ProcessRunner { run(cmd: string, args: string[], opts: ProcessRunOptions): Promise<ProcessResult> }
export const KILL_GRACE_MS = 5_000;
export function createProcessRunner(config?: { killGraceMs?: number }): ProcessRunner;
```

`createProcessRunner` spawns with no shell, in its own process group (`detached: true`), so forge's own children (solc, any helper process) die with it. On the process timeout, and on `signal` aborting, it sends `SIGTERM` to the group, then `SIGKILL` after `killGraceMs` (default `KILL_GRACE_MS`, 5,000 ms) if the group has not exited. `timedOut` is set only for the timeout case, not for an external abort.

**Run orchestration.** After `validateInput`, the Runner works in this order:

1. **Check that the legacy solc binary exists (`SOLC_MISSING`), before any temporary directory is created.** This is a deliberate departure from a strict reading of the design text ("create the directory, then check solc"): checking first means a missing compiler leaves nothing on disk to clean up, and the check needs no project directory to run. No budget is spent on it (it runs before the deadline's `startMs` is fixed by the first budget read).
2. Create a fresh temporary project directory (never reused, decision 15).
3. Step (a): write `generateSrcProject` files (`src/legacy`, `src/port`, `foundry.toml`, `remappings.txt`) and run `forge build --offline`. The deadline rule for build applies (below).
4. Step (b): read the legacy ABI from `out/Legacy<Name>.sol/<Name>.json` and the port ABI from `out/Port<Name>.sol/<Name>.json`. Run the bytecode check on the legacy runtime code from the same build (`BYTECODE_MISMATCH`). Compare the two ABIs with `compareAbis` (function entries only, decision 18); a mismatch is `INVALID_INPUT` naming the differing signatures. Then run `parseAutopsyReport(text, legacyAbi)` (`AUTOPSY_REJECTED`), compute `computeSkippedFunctions(abi)`, and run `generateTargets`.
5. Step (c): write the `generateTestProject` files (`test/`, with no witness pairs) and run discovery with `forge test`. If discovery exits non-zero without printing a parseable JSON result, the Runner treats it as a compilation failure (for example "Stack too deep" in a generated test file) and returns `BUILD_FAILED` with the compiler output, the same code as a failed `forge build`; this is how a test-file compile error surfaces, distinct from a `Failure` status inside valid JSON (which is `HANDLER_FAULT`, see below). Compiling the test files is inside the discovery budget.
6. Select finding pairs with `selectFindingPairs` and `assignDispositions` (no `progress`, so every selected pair is `shrink`/pending), call `regenerateWitness` with the pending pairs, write `test/Witness.t.sol`, and run the witness campaigns one at a time in pair order. Then, for every pair whose witness failed, call `regenerateReplay` with the shrunk sequences, write `test/Replay.t.sol`, and run the replays one at a time. **Ordering consequence:** because witnesses run before replays, a deadline reached during witness shrinking leaves every pair that has not yet completed its witness campaign as `unshrunk/deadline`, while a pair whose witness had already completed (pass or fail) before the deadline keeps its `witness-not-failed` outcome or proceeds to replay once the replay phase starts; a deadline reached during replay leaves every not-yet-replayed pair `unshrunk/deadline` even though its witness failed.
7. Re-run `assignDispositions` with the completed `PairProgress`, build and validate the report, write it when `graveyardRoot` is given, and remove the directory.

The directory is removed on success and kept on failure (`keepTempOnFailure`, default true), and is never reused (decision 15). Every error leaves the directory in place for diagnosis, including the ABI-mismatch and autopsy errors, which can occur after `src/` has been written. No `test/` file is written before step 4, so a rejected autopsy report or ABI never produces séance inputs. On a kept failure, the Runner adds `tempDir` to the error's `details`.

The Entry_Point creates one `Deadline` when it starts (timeout default 300 s). `forge build`, discovery, every witness campaign, and every replay run each receive `phaseBudgetMs(deadline, now())` as their individual process timeout, so the total never exceeds the configured timeout. Time spent in `forge build` is therefore not available to later phases. The deadline has three different effects.

- **Build.** If the budget is 0 before `forge build` launches, or `forge build` exceeds its budget, the Runner sends SIGTERM and then SIGKILL so that `forge` stops within 5 seconds, and returns a `TIMEOUT` error carrying `phase: "build"`. The error has no `partialCounts`, because no séance records exist yet. No report is written, and the discovery phase is not started. The legacy solc check and the bytecode check are not subject to a separate budget. The bytecode check is a synchronous comparison that runs after a successful build, and if the deadline has passed by then, the Runner re-checks the budget before launching discovery and applies the discovery rule below.
- **Discovery.** If the budget is 0 before discovery launches, or discovery exceeds its budget, the Runner sends SIGTERM and then SIGKILL so that `forge` stops within 5 seconds, counts the complete lines of `records.jsonl` (discarding a truncated last line), and returns a `TIMEOUT` error carrying `phase: "discovery"` and `partialCounts`. Partial counts include every complete record written by discovery, including tainted ones. No report is written. `TIMEOUT` is raised only for build and discovery.
- **Witness and replay.** If the budget is 0 before a witness or replay run launches, the run is not launched. If a witness or replay run exceeds its budget, the Runner kills it the same way. In both cases the Runner stops launching further runs and sets `deadlineReached`. Because witnesses run before replays (step 5), a pair whose witness campaign had already completed before the deadline keeps that outcome (`witness-not-failed`, or moves on to await its replay); every pair that has not completed is `unshrunk/deadline`. The report is written from the discovery records as usual, with `shrinking.deadlineReached = true`, and the run succeeds with exit status 0 (no `TIMEOUT` error for this case).

**Partial counts.** `partialCountsFromJsonl(text, opts?)` computes the Classification counts used in `TIMEOUT` (`phase: "discovery"`) and `HANDLER_FAULT` errors. It is lenient: it splits on newlines, drops the final (possibly incomplete) segment, and for each remaining line parses it as JSON and counts it only when it has a numeric `idx` and a valid `classification`; a line that is not a record is skipped rather than failing the read. With `{ dropLastSequence: true }` (used for `HANDLER_FAULT`) it additionally drops every record from the last `idx == 0` line onward, discarding the in-progress sequence. No replay-tail stripping is applied, because an interrupted discovery has no replay tail.

Replay records live in separate files (`seance-out/replay-<k>.jsonl`, one per `SeanceReplay<k>` contract) and never enter the counts.

`buildForgeArgs` produces, for each phase (`--offline` is on every `build` and `test` invocation, so the generated project never attempts network access and never spends the deadline on a download):

| Phase | Arguments |
|---|---|
| Build | `build --offline` |
| Discovery | `test --offline --json --match-contract '^SeanceDiscovery$' --match-test invariant_discovery [--fuzz-seed <seed>]` with `SEANCE_RECORD=1` |
| Witness k | `test --offline --json --match-contract '^Witness<k>$' --match-test invariant_witness [--fuzz-seed <seed>]` with `SEANCE_RECORD=0` and `FOUNDRY_INVARIANT_SHRINK_RUN_LIMIT=5000` |
| Replay k | `test --offline --json --match-contract '^SeanceReplay<k>$' [--fuzz-seed <seed>]` with `SEANCE_RECORD=1`; no `--match-test` (the contract has one `test_replay`), and the output path is set inside the contract's `setUp` |

`--fuzz-seed` is omitted entirely when `fuzzSeed` is not given, rather than passed empty.

The Runner passes the seed to forge unchanged and the Report_Builder copies it into `report.seed`, but forge 1.5.1 does not reproduce an invariant campaign from a seed (decision 16), so the seed is best effort. Nothing in the Runner or Report_Builder assumes that two runs with the same seed agree; the reproducible artifact is each finding's stored sequence.

`--match-contract` takes a regex, so the patterns are anchored: an unanchored `Witness1` would also match `Witness10`, and `SeanceReplay1` would match `SeanceReplay10`. Witness and replay runs execute one at a time, in pair order, each with the remaining budget. The Runner always works in a fresh temporary project directory created for this séance and never reuses one, because forge replays saved failures from `cache/invariant` and a stale cache would return an old counterexample (decision 15).

The Runner also checks that the legacy solc binary exists before `forge build` (a missing version yields `SOLC_MISSING` without building). The bytecode check strips the Metadata_Suffix (the CBOR section whose length is given by the last two bytes) from the runtime code of `out/Legacy<Name>.sol/<Name>.json` and from the On_Chain_Runtime_Code, and compares the rest.

### Phase 2: witness shrinking (`foundry-json.ts`)

After discovery, the Runner calls `regenerateWitness(project, abi, pairs)` with the selected pairs (decision 17) and writes the resulting `test/Witness.t.sol`. For each selected (function, Classification) pair, that file holds `Witness<k>` (k is the 1-based position in the selected list), whose `setUp` is the same as discovery and additionally calls `handler.setWitness(string fn, Classifier.Class cls)`, where `fn` is the function name (the same string the handler writes as `function` in the record) and not a selector. The handler stores `keccak256(bytes(fn))` and sets `witnessHit = true` when it records a fuzz call (`idx >= 0`) with that function name and Classification and `afterDivergence == false`. `invariant_witness()` asserts `!handler.witnessHit()`. The witness campaign runs with `SEANCE_RECORD=0` and Foundry's default shrinking.

The engine reads the result from `forge test --json` and never parses text output. `parseCounterexample(json, { contract: "Witness<k>", test: "invariant_witness" })` selects that one result and finds its counterexample. For a failed campaign, `counterexample.Sequence[1]` is the shrunk list of handler calls (each with the handler `calldata` in hex, the `sender`, and the other `HandlerCall` fields below), and `counterexample.Sequence[0]` is the sequence length before shrinking. `counterexample: null` means the campaign did not fail (`{ kind: "none" }`).

```ts
// foundry-json.ts
export interface HandlerCall {
  funcName: string;        // forge's func_name
  signature: string;       // "" when absent
  args: string[];          // forge's args: a bare string becomes a one-element array, "" becomes []
  rawArgs: string;         // forge's raw_args, "" when absent
  calldata: string;        // 0x hex, even length
  sender: string;          // 0x + 40 hex
  addr: string;            // handler address as forge gives it, "" when absent
  contractName: string;    // "" when absent
}
export type CounterexampleResult =
  | { kind: "none" }
  | { kind: "found"; originalLength: number; calls: HandlerCall[] };   // calls from Sequence[1], in order
export interface ParseOptions { contract?: string; test?: string }     // test matched with or without a trailing "()"
export type TestStatus = "Success" | "Failure" | "Skipped";
export function parseCounterexample(json: unknown, opts?: ParseOptions): Result<CounterexampleResult, SeanceError>;
export function testStatus(json: unknown, opts?: ParseOptions): Result<TestStatus, SeanceError>;
```

Both functions select one `test_results` entry the same way: iterate the top-level `"<file>:<contract>"` keys in sorted order, optionally restricted to `opts.contract` (matched against the full key or just the contract part after the last `:`), and within each matching entry's `test_results`, the tests whose bare name (with any trailing `()` stripped for the comparison) equals `opts.test`, or, with no `opts.test`, every test whose name starts with `invariant`. Zero matches or more than one match is `SEANCE_FAILED` naming the candidate keys (zero matches) or the matching `<file>:<contract>:<test>` paths (more than one). Once a result is selected, a shape that is not `{ status, counterexample }` with `counterexample` either `null` or `{ Sequence: [number, array] }` is `SEANCE_FAILED` naming the missing or malformed part. `originalLength` is carried into the finding (see Data Models).

Outcomes per pair:

| Outcome | Result for the pair |
|---|---|
| Campaign fails with a counterexample | The shrunk handler calls (`Sequence[1]`) go to phase 3, and `Sequence[0]` is kept as `originalLength`. |
| Campaign passes (`counterexample: null`, the witness was not found again) | The original sequence from the discovery records is reported with `unshrunk: true`, `unshrunkReason: "witness-not-failed"`. |
| Pair is beyond the cap of 10 | No campaign runs. The original sequence is reported with `unshrunk: true`, `unshrunkReason: "witness-cap"`, and the report's `shrinking` block counts it as skipped. |
| Deadline reached (before launch, or the campaign is killed) | This pair and every later pair are reported with the original sequence, `unshrunk: true`, `unshrunkReason: "deadline"`. The run does not fail. |
| Pair is a setup finding | No campaign runs. Reported as-is with `unshrunkReason: "setup"`. |

The original (unshrunk) sequence is the untainted prefix of the discovery sequence up to and including the selected record, expressed as deployment calls (calldata, sender, value) taken straight from the records.

### Phase 3: replay

The generator emits one contract per shrunk sequence, `SeanceReplay<k>` (k = 1..10, matching the witness index), so no two replays share a record file. Each contract's `setUp` calls `handler.setOutputPath("seance-out/replay-<k>.jsonl")` before `handler.init()`, then runs the same setup as discovery (fresh deployments, recording on). Its single `test_replay` calls the handler with each shrunk handler calldata in order. The Runner executes the contracts one at a time (`--match-contract '^SeanceReplay<k>$'`), so a deadline kill affects only the replay in progress. Because the handler derives block time from `idx` and its state resets with `setUp`, the replay is deterministic. The shrunk handler calldata is baked into the generated contract after phase 2, so the generator runs once more for `Replay.t.sol` and writes only that file. A non-zero exit from the replay run, or a replay file that `parseRecords` cannot parse, is `SEANCE_FAILED` naming the pair and the exit code or parse error; this is an engine-level failure, not an unshrunk disposition, because a replay the Runner cannot read gives no evidence either way. On a successful run, the engine reads the replay file's last fuzz sequence, takes the last untainted record (`afterDivergence = false`) with the pair's function, and compares its Classification with the pair's. If they are equal, the finding is built from that record: the failing call's calldata, sender, and value, and the preceding calls as the earlier records of the same replay sequence. If they differ, or no such record exists, `chooseReported` falls back to the original sequence with `unshrunk: true`, `unshrunkReason: "replay-mismatch"`.

### BEC acceptance runner

`engine/src/seance/acceptance.ts` (not shipped yet) will wrap `runSeanceWithDeps` and checks Requirement 9 and 10 conditions: an exorcism in `batchTransfer`, zero port bugs, `report.firstExorcismFuzzOrdinal` at most 2,000 (the acceptance reads this report field and does not re-read the record file), `_receivers` length 2..20, and replay confirmation. The `batchTransfer` finding must be shrunk and replay-confirmed (not `unshrunk`), which phase ordering supports because exorcised pairs are selected before port-bug pairs and always within the cap of 10 for BEC (setup pairs do not count toward the cap). Every check is a threshold on one campaign (exorcism present, `fuzzOrdinal` at most 2,000, zero port bugs, array length in range), never an exact count, hash, or sequence, because forge 1.5.1 campaigns are not reproducible from a seed (decision 16). The runner does not retry; a flaky result is a Known risk to investigate. A BEC acceptance run whose `batchTransfer` finding is `unshrunk` for any reason, including `deadline`, fails with `ACCEPTANCE_FAILED` naming the reason. It never overwrites `graveyard/bec/seance-report.json` on failure and returns the failing condition. The mutation variants (Planted_Port_Bug, Dropped_Emit_Mutation) are test-only ports produced by string-level edits in test fixtures, and must produce at least one `port-bug`. The BEC run reads the on-chain runtime code input from `graveyard/bec/runtime.hex`; the compiled legacy runtime code (from `out/LegacyBecToken.sol/BecToken.json`) equals that file once the 43-byte metadata suffix (the CBOR section solc 0.4.19 appends) is stripped from the compiled side, which the person who captured `runtime.hex` has verified by hand. The graveyard entry's contract is `BecToken` (`graveyard/bec/BecToken.sol`, `graveyard/bec/metadata.json`, `graveyard/bec/abi.json`, `graveyard/bec/runtime.hex`, `graveyard/bec/SOURCE.md`), not a contract literally named `Token`.

- **Planted_Port_Bug** (`transferFrom` allowance not decremented) is not reached by setup, which only calls `transfer`. The finding comes from fuzzing, is shrunk and replay-confirmed, and has at most 3 preceding calls.
- **Dropped_Emit_Mutation** removes the `Transfer` emit from the port's `transfer` path. It is expected to surface in setup, at the token-share `transfer`. The acceptance check expects a `port-bug` finding for `transfer` with `unshrunkReason: "setup"`, whose `differingFields` include `logs`, and it reports both Event_Logs lists. It does not expect a shrunk finding. Because the setup `port-bug` taints every fuzz record, the report holds no fuzz findings for this mutation, and the check does not require any.

## Data Models

### Autopsy_Report (schema v1)

```ts
interface AutopsyReport {
  schemaVersion: "1";
  contract: string;
  sites: ArithmeticSite[];
}
interface ArithmeticSite {
  id: string;
  function: string;
  operator: "+" | "-" | "*" | "**";
  operands: [Operand, Operand];
  location: SourceLocation;
  precondition?: { kind: "constructor-balance" | "approve" | "transfer"; hint?: string }[];
}
interface SourceLocation { file: string; line: number /* 1-based, minimum 1 */; column: number /* 1-based, minimum 1 */ }
type Operand =
  | { kind: "known"; value: string /* decimal */; type: string }
  | { kind: "param"; name: string; type: string }
  | { kind: "arrayLength"; name: string; type: string }
  | { kind: "unknown"; type: string };
```

`SourceLocation.line` and `SourceLocation.column` are 1-based, and both schemas set `minimum: 1` for them. A report with `line` or `column` equal to 0 is rejected by schema validation. The same `SourceLocation` shape is used by `Finding.site.location` in the Séance_Report.

The schema files are `engine/src/seance/schemas/autopsy-v1.schema.json` and `engine/src/seance/schemas/seance-report.schema.json`. Both schemas are loaded with a JSON import attribute (for example `import schema from "./schemas/autopsy-v1.schema.json" with { type: "json" }`) and not by a filesystem read, so schema validation in the autopsy contract and the report builder works after a build and in the worker image. Each schema's `$id` is `https://github.com/CharlesChinedum/exhume/blob/main/engine/src/seance/schemas/<file>`, where `<file>` is the schema's file name.

### Record line (JSONL, one per call, written by the handler)

```ts
interface RecordLine {
  idx: number;                   // position in sequence, 0-based; -1 for setup records
  function: string;
  selector: string;
  calldata: string;
  sender: string;
  value: string;                 // decimal wei
  legacy: CallRecordWire;
  port: CallRecordWire;
  classification: Classification;
  differingFields: string[];     // per the Classifier rules: `success`, `returnData`, `logs`, `state.<key>`; sorted, no duplicates; empty unless port-bug and not invalidRecord
  invalidRecord: boolean;
  afterDivergence: boolean;      // true on every record after the first port-bug in the same sequence
}
// Parsed by the engine. The handler never writes `ordinal`.
interface OrderedRecord extends RecordLine {
  ordinal: number;               // 1-based, assigned from line order of the JSONL file
  fuzzOrdinal?: number;          // 1-based among records with idx >= 0; absent for setup records
}
interface CallRecordWire { success: boolean; data: string; logs: NormLog[]; stateHash: string; stateFields?: Record<string,string> }
interface NormLog { emitter: "SELF" | string; topics: string[]; data: string }
```

`stateFields` is written only for records classified `port-bug`, to keep the file small. Its keys are the Observable_State field names as the handler writes them, without a prefix. Only the entries of `differingFields` carry the `state.` prefix (`state.<key>` for `stateFields[<key>]`). All hex values in a record must be `0x`-prefixed with an even number of digits, or the record is malformed.

### Séance_Report

```ts
interface SeanceReport {
  schemaVersion: "1";
  contract: string;
  seed: string;                   // passed to forge unchanged; best effort, does not make a campaign reproducible
  runs: number;                   // INVARIANT_RUNS, the value written to foundry.toml (256)
  depth: number;                  // INVARIANT_DEPTH (64)
  totalCalls: number;             // includes setup records
  counts: { match: number; "reason-modernised": number; exorcised: number; "port-bug": number };
  taintedCalls: number;           // records with afterDivergence = true; already inside counts
  setupCalls: number;             // records with idx = -1; already inside counts; 1 constructor record + (actors - 1) share transfers + seed calls
  firstExorcismFuzzOrdinal: number | null; // 1-based among records with idx >= 0 (fuzz records only; setup records and the replay tail excluded); null when there is no exorcised fuzz record (idx >= 0), which includes a setup-only exorcism, where counts.exorcised >= 1; computed by buildReport from the parsed records
  exorcisms: Finding[];
  portBugs: Finding[];
  sequenceResults: { total: number; endedExorcised: number; exorcisedAtIndex: number[] };
  shrinking: { witnessCap: 10; pairsFound: number; pairsSetup: number; pairsShrunk: number;
    pairsUnshrunk: number; pairsOverCap: number; deadlineReached: boolean };
  // pairsFound = pairsSetup + pairsShrunk + pairsUnshrunk + pairsOverCap
  // pairsUnshrunk counts witness-not-failed, replay-mismatch, and deadline
  unreachableSites: string[];     // includes every site in a skipped function
  skippedFunctions: { name: string; reason: "stack" }[];  // handler skipped for stack depth; sorted by name, no duplicates, [] when none
}
interface Finding {
  function: string;
  classification: "exorcised" | "port-bug";
  calldata: string;              // shrunk, hex (deployment calldata)
  sender: string;
  value: string;                 // decimal wei
  precedingCalls: { function: string; calldata: string; sender: string; value: string }[];
  originalLength?: number;       // pre-shrink handler-call count (counterexample.Sequence[0]); present only on shrunk findings
  unshrunk?: true;
  unshrunkReason?: "witness-not-failed" | "replay-mismatch" | "witness-cap" | "deadline" | "setup";
  site?: { id: string; location: SourceLocation /* line and column 1-based */ } | "unattributed";
  legacy?: CallRecordWire;       // port bugs only
  port?: CallRecordWire;         // port bugs only
  differingFields?: string[];    // port bugs only; from the record: `success`, `returnData`, `logs`, `state.<key>`; sorted by UTF-16 code unit order, no duplicates, non-empty for every valid port-bug
}
```

Invariants: the four counts sum to `totalCalls`; `firstExorcismFuzzOrdinal` is the `fuzzOrdinal` of the first `exorcised` fuzz record (`idx >= 0`, tainted or not) and is null when there is none (a setup-only exorcism gives `counts.exorcised >= 1` and a null ordinal); it is read by the BEC acceptance (at most 2,000), the demo, and the web UI; keys are serialized in a fixed order; numbers that exceed 2^53 are decimal strings; no finding is derived from a record with `afterDivergence = true`; every pair beyond the cap of 10 is reported with `unshrunk: true` and `unshrunkReason: "witness-cap"`, every setup pair with `"setup"`, and every pair not completed before the deadline with `"deadline"`, so the report always states what happened to it.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system-essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Project generation is deterministic

*For any* valid séance input, target plan, and witness-pair list, running `generateSrcProject`, `generateTestProject`, `generateProject`, or `regenerateWitness` twice on the same arguments produces the same set of relative paths with byte-identical contents.

**Validates: Requirements 1.13**

### Property 2: Generated project layout, foundry.toml, and artifact names

*For any* valid séance input and any `GeneratorOptions`, the generated file set includes `foundry.toml`, `src/legacy/Legacy<Name>.sol`, `src/port/Port<Name>.sol`, the handler, and the discovery test. The `foundry.toml` has no top-level `solc` key. It contains a legacy Compilation_Restriction whose `paths` is exactly the legacy source file and whose `version` is exactly the string `=<legacy solc version>` (with the leading `=`, never a bare version), and a port Compilation_Restriction whose `paths` is exactly the port source file and whose `version` is exactly `=0.8.28` (no range operator). When the legacy optimizer is enabled with runs `R`, the legacy restriction carries both `min_optimizer_runs = R` and `max_optimizer_runs = R` (including when `R = 0`), `additional_compiler_profiles` contains exactly one entry named `legacy_opt` with `optimizer = true` and `optimizer_runs = R`, and the default profile's `optimizer_runs` (`r0`) is never equal to `R` (`r0 = 1`, or `2` when `R = 1`). `min_optimizer_runs` and `max_optimizer_runs` appear only alongside that additional profile, and never one without the other. When the legacy optimizer is disabled, no `min_optimizer_runs`, no `max_optimizer_runs`, and no `additional_compiler_profiles` entry are emitted, and the default profile has `optimizer = false`. The restriction entries never contain the keys `profile`, `settings`, or `optimizer`. When `portSharesLegacyOptimizer` is set and the legacy optimizer is enabled, the port restriction also carries `min_optimizer_runs = R` and `max_optimizer_runs = R`; otherwise it carries neither. The `foundry.toml` sets `fs_permissions` to read on `./out` and read-write on `./seance-out` only, sets `[invariant]` `runs = 256` and `depth = 64`, and contains the pinned forge-std wiring: a `remappings.txt` that is exactly `forge-std/=<FORGE_STD_DIR>/src/` for the given `FORGE_STD_PIN` version and `forgeStdDir` option, `allow_paths = ["<FORGE_STD_DIR>"]`, and two further restrictions pinning `<FORGE_STD_DIR>/src/**` and `test/**` to `=0.8.28`, so that changing `FORGE_STD_PIN` or `forgeStdDir` changes the generated files, no generated file contains a path other than `<FORGE_STD_DIR>` regardless of the machine's local forge-std checkout location, and the same inputs always give byte-identical files. The generated project contains no `lib/` directory. The handler deploys the legacy contract with `vm.deployCode("Legacy<Name>.sol:<Name>", ...)` and the port with `vm.deployCode("Port<Name>.sol:<Name>", ...)`. `foundry.toml` has no `via_ir` key. `generateProject` returns exactly the union of the `generateSrcProject` and `generateTestProject` files, and the stage 1 files do not depend on the ABI or the plan. `Targets.sol` sets `FUNDING_WEI` to `fundingWei` (0 when unset), and sets `HAS_TOKEN_SHARES` to true exactly when the ABI has both `transfer(address,uint256)` and `balanceOf(address)`. `regenerateWitness(project, abi, pairs)` returns a file list that differs from `project` only in `test/Witness.t.sol`, which holds exactly one `Witness<k>` contract per pair, k from 1 to the number of pairs, in order.

**Validates: Requirements 1.1, 1.2, 1.3, 1.4, 1.5, 1.7**

### Property 3: Input validation names every bad input and writes nothing

*For any* séance input in which a non-empty subset of fields is missing, or a non-empty subset is invalid (empty or over-length contract name, non-boolean optimizer, empty or over-1 MiB source, solc version not a 0.x.y below 0.8.0), validation returns an error whose message names exactly that subset, and the generator and Entry_Point start no run and write no files.

**Validates: Requirements 1.12, 12.4, 12.5**

### Property 4: Runtime bytecode comparison ignores only the metadata suffix

*For any* runtime code body and any two Metadata_Suffix values, the comparison reports equal, and *for any* two bodies that differ in at least one byte, it reports a mismatch.

**Validates: Requirements 1.8**

### Property 5: Handler coverage and parameter mapping match the ABI

*For any* ABI, the generated handler exposes exactly one handler function for each non-constructor function with `nonpayable` or `payable` mutability whose `estimateHandlerStack` does not exceed `MAX_HANDLER_STACK`, and no handler function for any such function that does. `computeSkippedFunctions(abi)` returns exactly the latter set as `{ name, reason: "stack" }` entries, sorted by name with no duplicates, and the report's `skippedFunctions` equals it (an empty list when none). The generated handler maps every `address` parameter to a `uint8` actor index resolved over the Actor_Set plus `address(0)`, maps every `address[]` parameter to a bounded length and an index pack, and the observable-state reader includes every no-argument `view`/`pure` function and every address-keyed public mapping getter for each ordered pair of Actor_Set addresses.

**Validates: Requirements 3.3, 10.4**

### Property 6: The discovery test targets only the handler

*For any* valid séance input and ABI, the generated discovery test calls `targetContract` with the handler in `setUp`, excludes both deployments as contracts and as senders, restricts selectors to the handler's `handler_` functions, contains exactly one function whose name starts with `invariant_`, and the handler's non-`handler_` functions are not externally callable. The Actor_Set contains the deployer.

**Validates: Requirements 2.4, 3.1**

### Property 7: Log normalisation and comparison

*For any* two lists of raw logs in which the emitters equal the respective deployment address where they correspond, are otherwise identical, and have equal topics, data, and order, the normalised lists are equal. *For any* pair that differs in count, order, topics, data, or in a non-self emitter, the normalised lists are unequal. *For any* reverted call, the normalised log list is empty.

**Validates: Requirements 3.9, 3.10, 3.11**

### Property 8: Classification follows the decision table

*For any* pair of well-formed Call_Records, `classify` returns exactly one Classification, equal to the table oracle: both revert with identical data gives `match`; both revert with any differing byte (including empty versus non-empty) gives `reason-modernised`; legacy success and port revert data exactly equal to the 36-byte `Panic(0x11)` encoding gives `exorcised`; legacy success and any other port revert gives `port-bug`; legacy revert and port success gives `port-bug`; both succeed with equal return data, logs, and Observable_State gives `match`; both succeed with any difference (including a single `allowed` value) gives `port-bug`. `differingFields` follows the Classifier rules: for both-succeed, `returnData`, `logs`, and `state.<key>` for exactly the parts that differ; for a one-sided outcome (legacy success with a non-Panic port revert, or legacy revert with port success), `success` plus `returnData` when the data also differs; empty for `match`, `reason-modernised`, and `exorcised`. The list is sorted in UTF-16 code unit order, has no duplicates, and state keys carry the `state.` prefix. A record with a hex value that is not `0x`-prefixed or has an odd number of digits is malformed (Property 9). The shared vectors cover every decision-table row with `scope` `"both"`, and the Solidity parity test runs them against `Classifier.sol`.

**Validates: Requirements 3.4, 3.8, 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 10.5**

### Property 9: Classification is pure and rejects malformed records

*For any* pair of Call_Records, calling `classify` twice returns equal results and leaves the inputs unmodified. *For any* pair in which a record is missing, malformed, or lacks a success or revert outcome, or contains a hex value that is not `0x`-prefixed or has an odd number of digits, the result is `port-bug` with `invalidRecord` set and an empty `differingFields`. This property is TypeScript-only: the malformed-record vectors have `scope` `"ts-only"` and are skipped by the `Classifier.sol` parity test, because a Solidity Call_Record is built from typed EVM values and cannot be malformed.

**Validates: Requirements 4.9, 4.10**

### Property 10: Constructor outcome classification

*For any* pair of constructor outcomes, `classifyConstructors` returns `port-bug` when exactly one reverts, `match` when both revert with identical data, `reason-modernised` when both revert with differing data, and the séance ends without further calls in each of these three cases.

**Validates: Requirements 2.6, 2.7**

### Property 11: Exorcism truncates a sequence

*For any* stream of record lines containing sequences, the Report_Builder ends each sequence at its first `exorcised` record, counts and reports nothing after it in that sequence, records the index of the exorcised call and the prefix up to and including it in call order, marks the sequence as ending in an exorcised result, and keeps counting after `port-bug` and `reason-modernised` records. Sequences that start after the exorcism are unaffected.

**Validates: Requirements 5.1, 5.2, 5.3, 5.5, 5.6**

### Property 12: Divergence taint flags later records and excludes them from findings

*For any* sequence of records with arbitrary Classifications and any `setupDiverged` flag, `computeTaint(sequence, setupDiverged)` is true at every position when `setupDiverged` is true. When `setupDiverged` is false, it is true for exactly those positions that follow the first `port-bug` of the sequence, false for the first `port-bug` itself and for every earlier position, and false everywhere when the sequence contains no `port-bug` (so `reason-modernised`, `exorcised`, and `match` alone never taint). `setupDiverged` is true exactly when some setup record is a `port-bug`. *For any* record stream, tainted records are included in the Classification counts and in `taintedCalls`, and `selectFindingPairs` never selects a tainted record: a (function, Classification) pair whose records are all tainted produces no finding, and a pair with both tainted and untainted records is selected from its first untainted record by ordinal.

**Validates: Requirements 5.5, 8.4**

### Property 13: Multiplication targets overflow and wrap

*For any* bit width `N` in {8, 16, ..., 256} and any known factor `k > 1` with `k < 2^N`, the values produced for `x * k` are the clamped integers in `[ceil(M/k)-2, ceil(M/k)+2]` (at most 5, with `M = 2^N`), include `floor(M/k)` and `ceil(M/k)`, and at least one of them satisfies `x * k >= M` with `(x * k) mod M < k`.

**Validates: Requirements 6.2, 6.6, 6.13**

### Property 14: Addition and subtraction targets are windows around the boundary

*For any* bit width `N` and known operand `a` in `[0, M-1]`, the values for `a + b` are exactly the clamped integers in `[M-1-a-2, M-1-a+2]`, and the values for `a - b` are exactly the clamped integers in `[a-2, a+2]`, all within `[0, M-1]`.

**Validates: Requirements 6.3, 6.4, 6.6**

### Property 15: Unknown-operand multiplication pairs overflow and wrap

*For any* bit width `N` (even), the pairs produced for `x * y` with both operands unknown number between 1 and 64, include `(2^(N/2), 2^(N/2))`, and each pair satisfies `x * y >= M` and `(x * y) mod M < min(x, y)`.

**Validates: Requirements 6.5, 6.6**

### Property 16: Array length times value pairs overflow and wrap

*For any* bit width `N` and any array length `n` from 2 to 24, the generator produces the pair `(n, ceil(M/n))`, and each produced pair satisfies `n * value >= M` and `(n * value) mod M < n`.

**Validates: Requirements 6.8, 6.14**

### Property 17: Every site gets bounded entries with correct slots, paired values stay together

*For any* valid Autopsy_Report and ABI, every Arithmetic_Site has between 1 and 64 target entries, each entry's slot `headOffset` equals `4 + 32 * (head words of the preceding parameters)` (which is `4 + 32 * paramIndex` for scalar and dynamic-type predecessors), a slot targeting the length of a dynamic array has encoding `dynamicArrayLength` and one targeting a scalar has encoding `static`, every pair or array-length-times-value entry carries both of its assignments in a single entry (so one pick sets both), every seed sequence has at most 10 calls, and a site is flagged `unreachable` when it has no resolvable seed, or when every one of its entries has an empty `assignments` list (no operand could be mapped to a handler parameter), or when its function is in the skipped set. No seed sequence contains a call to a skipped function. A site flagged for any of these reasons still receives its entries, and a site whose operands cannot be mapped receives exactly one entry with an empty `assignments` list, so the 1..64 bound holds. The `siteId` of every unreachable site appears in the report's `unreachableSites`. An empty report yields an empty plan.

**Validates: Requirements 6.1, 6.7, 6.8, 6.10, 6.11, 6.12**

### Property 18: Autopsy report round trip

*For any* valid Autopsy_Report, `parse(serialize(r))` deeply equals `r`, and serializing the parsed value yields a document equal to the first serialization.

**Validates: Requirements 11.9**

### Property 19: Autopsy rejection is ordered and exhaustive

*For any* Autopsy_Report text, the engine checks emptiness, size, and JSON syntax first, then `schemaVersion`. A missing or unsupported version produces an error naming it, and no schema errors are reported in that case. For a supported version it reports every schema violation with its location, then every function name absent from the ABI. A valid report yields every site available to the generator. In every rejection case, no séance inputs are generated.

**Validates: Requirements 11.2, 11.3, 11.4, 11.5, 11.6, 11.7, 11.8, 11.10**

### Property 20: Report round trip and schema validity

*For any* valid Séance_Report, including reports whose `firstExorcismFuzzOrdinal` is null and reports where it is an integer from 1 to `totalCalls - setupCalls` (with `counts.exorcised >= 1`), the serialized document validates against the report schema, and serialize, parse, serialize yields a byte-identical document with the same `firstExorcismFuzzOrdinal`. *For any* valid report altered so that `firstExorcismFuzzOrdinal` is missing, 0, negative, or a non-integer, schema validation fails. *For any* valid report altered so that `firstExorcismFuzzOrdinal` is non-null while `counts.exorcised` is 0, or is greater than `totalCalls - setupCalls`, or is null while `exorcisms` holds a finding that is not unshrunk with reason `setup`, `validateReport` fails with `SEANCE_FAILED` and the violation in `details.violations`. A null ordinal with only setup exorcism findings (`counts.exorcised >= 1`) stays valid.

**Validates: Requirements 7.8, 7.9, 7.13**

### Property 21: Report counts are complete and consistent, ordinals follow line order

*For any* stream of record lines, `parseRecords(jsonl, runs)` assigns ordinals 1..n in line order of the kept lines (discarding a truncated last line), the built report has all four Classification keys (zero when absent), the counts sum to `totalCalls`, every call has exactly one Classification, setup records (`idx = -1`) are inside the counts and inside `setupCalls`, and `fuzzOrdinal` is assigned only to records with `idx >= 0`. Each Exorcism or Port_Bug finding includes function name, calldata hex, sender, decimal `value`, and a preceding-call list (empty when none are needed). Each Port_Bug finding also includes both Call_Records with their logs. `verifyTaint` accepts a stream exactly when every `afterDivergence` flag equals the recomputed taint. *For any* stream of setup lines and exactly `runs` sequences, and *for any* generated replay tail that is an exact copy of the last of those sequences appended after it, the parsed records, ordinals, `fuzzOrdinal` values, `counts`, `totalCalls`, `taintedCalls`, `setupCalls`, `sequenceResults`, findings, and the `fuzzOrdinal` of the first exorcism (the 2,000-call measure) all equal those obtained from the same stream without the tail, and `totalCalls` is at most `setupCalls + runs * depth`. *For any* such stream with fewer than or exactly `runs` sequences and no tail, nothing is stripped and every sequence is counted. *For any* tampered tail (one field of one tail line changed, a tail line dropped, a line added, or an `idx == 0` line inserted in the tail), `parseRecords` returns a `SEANCE_FAILED` error whose message names the 1-based line number of the first differing tail line and the differing field (or `missing line` / `extra line`), and no report is built. *For any* record stream whose kept lines contain a fuzz sequence that does not start at `idx == 0`, or an `idx` that does not increase by exactly 1 within a sequence (setup records with `idx == -1` are exempt), `parseRecords` returns a `SEANCE_FAILED` error naming the 1-based line number of the first such line and no report is built. In particular, *for any* valid stream, each of these mutations is rejected with the offending line named: dropping one non-final line from a sequence, changing one `idx` so that it skips a value, and changing the first line of a sequence to `idx > 0`. `verifyTaint` is tolerant of such streams and is only ever called on streams that `parseRecords` has accepted. *For any* record stream, with or without a replay tail, the built report's `firstExorcismFuzzOrdinal` equals the `fuzzOrdinal` of the first `exorcised` fuzz record (`idx >= 0`, tainted or not) after the replay tail is removed and exorcism truncation is applied, and is null when no such record exists. In particular, a stream whose only `exorcised` records are setup records (`idx = -1`) gives null with `counts.exorcised >= 1`. Setup records and replay-tail lines never change the value: adding, removing, or altering setup records that are not exorcised fuzz records, or appending a valid tail, leaves it unchanged, and an `exorcised` line in the tail never produces a value.

**Validates: Requirements 7.3, 7.4, 7.7, 7.10, 7.13, 12.2**

### Property 22: One finding per function and class, cap, and unshrunk fallback

*For any* set of failing sequences, the report contains at most one finding per (function, Classification) pair for `exorcised` and `port-bug`. *For any* record stream, `selectFindingPairs` puts every pair whose first untainted record is a setup record (`idx = -1`) into `setup`, reported with `unshrunk: true` and `unshrunkReason: "setup"`, never sent to phases 2 and 3, and never counted toward the cap. Among the remaining pairs it selects at most 10 for witness shrinking, orders `exorcised` pairs before `port-bug` pairs (each by first ordinal), and reports every pair beyond the cap with `unshrunk: true` and `unshrunkReason: "witness-cap"`, with `pairsFound = pairsSetup + pairsShrunk + pairsUnshrunk + pairsOverCap`. *For any* original sequence, shrunk sequence, and replay Classification, `chooseReported` returns the shrunk sequence when the replay Classification equals the original, and otherwise the original sequence marked `unshrunk` with the original Classification. A pair whose witness campaign did not fail is reported unshrunk with its original sequence.

**Validates: Requirements 7.12, 8.1, 8.3, 8.4, 8.5, 8.6, 8.7**

### Property 23: Partial counts on discovery timeout and handler fault, none on build timeout

*For any* record stream, optionally ending in a truncated line, the partial counts after a discovery timeout equal the Classification counts of all complete lines, and the partial counts after a handler fault equal those of all complete lines with the records of the last (in-progress) sequence removed. In both cases the counts sum to the number of records included, and no replay-tail stripping is applied (an interrupted discovery has no replay). *For any* `TIMEOUT` error built for the phase `build`, the error has no `partialCounts` field, and *for any* `TIMEOUT` error built for the phase `discovery`, it has one.

**Validates: Requirements 12.8, 12.9, 12.10**

### Property 24: Fuzz seed is passed through unchanged

*For any* fuzz seed string and any phase (discovery, witness, replay), the forge command line built by the Runner contains that seed unchanged as its `--fuzz-seed` argument. The property says nothing about forge's output for that seed: forge 1.5.1 does not reproduce an invariant campaign from a fixed seed (decision 16), so no property or test compares the counts, hashes, or sequences of two runs with equal seeds.

**Validates: Requirements 12.12**

### Property 25: One shared deadline bounds build and all phases

*For any* timeout `T` seconds (default 300 when unset), any start time, and any ordered sequence of start times for the build, discovery, witness, and replay runs within the run, `phaseBudgetMs` returns `max(0, deadline - now)`, never exceeds `T` in milliseconds, never increases as time passes, and returns 0 once the deadline has passed, so the sum of time actually granted across the build, discovery, witness, and replay runs does not exceed `T`. The `forge build` run draws its budget from the same deadline as the later phases, so time spent building reduces what discovery receives.

**Validates: Requirements 12.7, 12.8, 12.9, 12.10, 12.11**

### Property 26: A deadline in witness or replay leaves pairs unshrunk and never fails the run

*For any* set of selected, setup, and over-cap pairs and any progress state (the set of pairs whose witness campaign and replay completed, and the `deadlineReached` flag), `assignDispositions` gives every pair exactly one disposition. Setup pairs are `unshrunk/setup`, over-cap pairs are `unshrunk/witness-cap`, and every selected pair that is not in both completed sets is `unshrunk/deadline` when `deadlineReached` is true. Pairs that completed keep their witness-not-failed, replay-mismatch, or shrunk outcome. When `deadlineReached` is false, no pair has the reason `deadline`. The resulting report counts satisfy `pairsFound = pairsSetup + pairsShrunk + pairsUnshrunk + pairsOverCap`, and `shrinking.deadlineReached` equals the flag. A `TIMEOUT` error is possible only when the deadline is reached during build or discovery.

**Validates: Requirements 7.12, 8.1, 8.3, 8.5, 8.6, 8.7, 12.11**

## Error Handling

| Condition | Code | Behaviour |
|---|---|---|
| Missing inputs | `MISSING_INPUT` | One error naming all missing inputs; no run, no files. |
| Invalid inputs | `INVALID_INPUT` | One error naming all invalid inputs; no run, no files. |
| Port ABI differs from legacy ABI (function name plus ordered input types; `stateMutability`, outputs, events, constructor, fallback and receive are ignored) | `INVALID_INPUT` | Raised after `forge build`, so `src/` has been written and the directory is kept. The message lists every signature present on only one side. No `test/` file is written and no séance runs. |
| Function over `MAX_HANDLER_STACK` | n/a | Not an error. No handler is generated, its sites are unreachable, and it is listed in `skippedFunctions`. If forge still reports "Stack too deep", the run ends in `BUILD_FAILED`. |
| Autopsy empty, non-JSON, over 10 MB | `AUTOPSY_REJECTED` | Message states which condition; no séance inputs. |
| Autopsy `schemaVersion` missing, unsupported, schema violations, unknown functions | `AUTOPSY_REJECTED` | Details list every violation or function. |
| Legacy solc absent | `SOLC_MISSING` | Names the version; checked before the temp directory is created, so `forge build` is not invoked and nothing is left on disk. |
| `forge build` non-zero | `BUILD_FAILED` | Full compiler output and each failing source file. |
| Runtime code mismatch | `BYTECODE_MISMATCH` | Reports both code hashes; séance not run. |
| Constructor outcome differs or both revert | n/a | Classified per Requirement 2; the handler is `stopped`, and the séance ends with the setup records only. |
| Deadline reached during `forge build` | `TIMEOUT` | One deadline for the whole run, started before the build. SIGTERM, then SIGKILL, so `forge` stops within 5 s. The error carries `phase: "build"` and no `partialCounts`. No report is written and discovery does not start. |
| Deadline reached during discovery | `TIMEOUT` | Same deadline. SIGTERM, then SIGKILL, so `forge` stops within 5 s. The error carries `phase: "discovery"` and `partialCounts` from the complete lines of `records.jsonl`. No report is written. `TIMEOUT` is raised only for build and discovery. |
| Deadline reached during witness or replay | n/a | Not an error. The running `forge` process is killed within 5 s, no further runs launch, and every selected pair that has not completed both its witness campaign and its replay is reported with its original sequence, `unshrunk: true`, `unshrunkReason: "deadline"` (a pair whose witness had already passed keeps `witness-not-failed` instead). The report is written with `shrinking.deadlineReached = true`, and the run exits 0. |
| `forge test` for discovery exits non-zero with no parseable JSON | `BUILD_FAILED` | Treated as a test-file compile failure (for example "Stack too deep" in a generated handler or test file); full compiler output and each failing source file, same as a failed `forge build`. |
| Replay run exits non-zero, or its record file cannot be parsed | `SEANCE_FAILED` | Names the pair and the exit code or parse error; an engine-level failure, not a disposition. |
| Finding from a setup record | n/a | Not an error. Phases 2 and 3 are skipped for it, and it is reported with `unshrunk: true`, `unshrunkReason: "setup"`. |
| Handler reverts (internal error, out of gas) | `HANDLER_FAULT` | `fail_on_revert = true` fails the discovery invariant. The error carries `partialCounts` with the in-progress sequence removed, and no report is written. Deployment reverts and gas exhaustion inside the capped calls are not faults; they are classified normally. |
| Handler/engine taint disagreement | `SEANCE_FAILED` | `verifyTaint` names the first mismatching record. |
| A fuzz sequence does not start at `idx == 0`, or `idx` within a sequence does not increase by exactly 1 (setup records, `idx == -1`, are exempt) | `SEANCE_FAILED` | Raised by `parseRecords`. The message names the 1-based line number in `records.jsonl` of the first offending line, its `idx`, and the expected `idx`. No report is written. `verifyTaint` does not re-check this. |
| Replay tail is not an exact copy of the last kept sequence | `SEANCE_FAILED` | Raised by `parseRecords`. The message names the 1-based line number in `records.jsonl` of the first differing tail line, the differing field (or `missing line` / `extra line`), and the expected and actual values. No report is written. Records with fewer than `INVARIANT_RUNS` sequences have no tail and never raise this error. |
| Witness campaign passes (no counterexample) | n/a | Not an error. The pair is reported with the original sequence, `unshrunk: true`, `unshrunkReason: "witness-not-failed"`. |
| Replay Classification differs from original | n/a | Not an error. The original sequence is reported with `unshrunk: true`, `unshrunkReason: "replay-mismatch"`. |
| More than 10 (function, Classification) pairs | n/a | Not an error. Pairs beyond the cap are reported with `unshrunk: true`, `unshrunkReason: "witness-cap"` and counted in `shrinking.pairsOverCap`. |
| Report write failure | `REPORT_WRITE_FAILED` | Atomic temp-and-rename; existing report unchanged. |
| BEC or mutation acceptance failure | `ACCEPTANCE_FAILED` | Names the failing condition; existing `graveyard/bec/` report unchanged; non-zero exit. |
| Any other failure | `SEANCE_FAILED` | Structured error with message; non-zero exit. |

If the Foundry run leaves a truncated last line in `records.jsonl` (for example after a kill), the Report_Builder discards that line and continues. The temporary project directory is removed on success and kept on failure for diagnosis. A kept directory is never reused by a later run, so each séance starts with an empty `cache/invariant`.

## Testing Strategy

**Dual approach.** vitest example tests cover specific cases and integration points. fast-check property tests (library: `fast-check`, not hand-rolled) cover Properties 1 to 26. Each property is implemented as one `fc.assert(fc.property(...), { numRuns: 100 })` test or more runs, with a comment in the form `Feature: seance-engine, Property <n>: <title>`. Generators use `bigint` arbitraries for the 2^N boundaries, and also bias toward boundary values (0, 1, `M-1`, `M/2`, `k` near powers of two). Record streams for Properties 11, 12, 21, 22, 23, and 26 (Property 21 also appends a generated replay tail, an exact copy of the last of `runs` sequences, and a tampered variant) (which also draw a random progress state and `deadlineReached` flag) are generated as arrays of sequences with arbitrary Classifications, function names, and optional truncated last lines.

**Property tests (vitest, no forge needed):** Properties 1 to 26 above. The classification oracle for Property 8 and the taint oracle for Property 12 are plain lookup or scan implementations that are independent of `classify` and `computeTaint`.

**Example and edge-case tests (vitest):**
- Generated handler uses `call{gas: GAS_CAP}` and `staticcall{gas: GAS_CAP}` for every deployment call and state read (item: gas cap), and contains no non-low-level call into a deployment.
- Fallback handlers exist when the ABI has a `fallback` (3.6).
- `compareAbis`: equal function entries with different `stateMutability`, parameter names, outputs, events, or constructor give no mismatch; a missing function, an extra function, or a changed input type gives `INVALID_INPUT` naming the signatures on one side only; overloads compare as multisets.
- `estimateHandlerStack` and `MAX_HANDLER_STACK`: a function at the limit is generated and one above it is skipped, using fixtures built from the constant, so the test does not hard-code a number. A separate forge build of the largest generated handler without `via_ir` checks the constant against the compiler.
- Runner order with a mock forge: `forge build` runs before any `test/` file is written, the ABI is read from the build output, and `forge test` for discovery runs after `generateTestProject`. `Witness.t.sol` is rewritten between discovery and the first witness campaign, and no other file is touched.
- Token-share setup is emitted only when the ABI has both `transfer(address,uint256)` and `balanceOf(address)`.
- `parseCounterexample` against fixtures captured from the pinned Foundry version (`engine/test/fixtures/forge-json/failing.json` and `passing.json`): the failing fixture gives `kind: "found"` with `calls` from `Sequence[1]` and `originalLength` from `Sequence[0]`, the passing fixture (`counterexample: null`) gives `kind: "none"`, a fixture with a different `"<file>:<contract>"` key still parses when it is the only match, a fixture with two matching results is `SEANCE_FAILED`, and a malformed `Sequence` gives `SEANCE_FAILED`.
- Two séances for the same input use two different project directories, and the Runner never starts forge in a directory that already contains `cache/invariant`.
- Mock-runner tests for `SOLC_MISSING` with no `forge build` call (1.10), `BUILD_FAILED` carrying output (1.11), `BYTECODE_MISMATCH` stopping before the séance (1.9), timeout default of 300 s (12.7), a deadline during `forge build` giving `TIMEOUT` with `phase: "build"`, no `partialCounts`, no report written, and no discovery process launched (12.8, 12.9), a zero budget before `forge build` launching no process and giving the same error, a build that consumes most of the budget leaving discovery only the remainder, a deadline during discovery giving `TIMEOUT` with `phase: "discovery"` and partial counts (12.8, 12.10), a deadline during witness and a deadline during replay each giving a written report, exit status 0, `shrinking.deadlineReached = true`, and `unshrunkReason: "deadline"` for every unfinished pair while finished pairs stay shrunk, a zero budget before the witness phase launching no `forge` process, `HANDLER_FAULT` on a failed discovery invariant, and structured errors for other failures (12.6).
- Witness-not-failed, replay-mismatch, over-cap, deadline, and setup each produce the documented `unshrunkReason` in the report. A setup finding launches no witness or replay run.
- `--match-contract` patterns are anchored, so `Witness1` and `SeanceReplay1` do not select `Witness10` and `SeanceReplay10`.
- The generated `Replay.t.sol` has one contract per shrunk sequence, each setting its own output path before `init`, and no two contracts share a path.
- `report.runs` and `report.depth` equal the `runs` and `depth` written to `foundry.toml`.
- Report write failure leaves an existing report intact (7.2), site attribution (including a `dynamicArrayLength` slot) and the `unattributed` marker (7.5, 7.6), CLI exit codes (12.3), failed acceptance returns a non-zero status (10.6, 10.8).
- Autopsy edge cases: empty text, invalid JSON, a document just over 10 MB (11.10).

**Forge tests (Solidity, in the Docker image):**
- `Classifier.sol` runs the vectors with `scope` `"both"` in `engine/test/vectors/classification.json` and matches the TypeScript classifier, including `differingFields` order. It skips `"ts-only"` vectors (the 27 malformed-record vectors with `invalidRecord` true), because a Solidity Call_Record cannot be malformed and the test must not depend on `vm.parseJson` handling of bad input. The vitest suite checks that every `invalidRecord` vector is `"ts-only"` and that every decision-table row appears among the `"both"` vectors.
- `_pickTarget` is tested deterministically with fixed inputs. The test computes `h = uint256(keccak256(abi.encode(pick)))` on its own side and uses it to choose inputs: for a fixed list of picks it asserts that `h` even with `n > 0` returns `use = true` and `index = (h >> 1) % n`, that `h` odd returns `use = false`, and that `n == 0` returns `use = false` for any `pick`. The list is checked to contain picks of both parities (including 0, 1, and `type(uint256).max`). The rate of about 1/2 follows from the hash parity and does not depend on Foundry's draw distribution, and no statistical test is used.
- A payable fixture whose legacy and port versions both consume the sender's ether: after the call, the `vm.deal` calls before each side give both the same pre-call sender balance, observed through a `msg.sender.balance` read inside the fixture.
- `_addr` resolves every index into the Actor_Set or `address(0)`, and the `address[]` builder produces the expected addresses from `(len, idxPack)`.
- Handler tests on small fixture contracts check identical constructor args, funding, deployer, sender in the Actor_Set, matching timestamp and block, one Call_Record per deployment, reverts recorded and the run continuing, no calls after `stopped`, a legacy `assert` (invalid opcode) fixture that returns control to the handler within the gas cap, the handler setting `afterDivergence` only after the first `port-bug`, and the equal token shares (2.1 to 2.5, 3.1, 3.2, 3.5, 3.7, 5.4, 5.5).

**Integration and acceptance tests (linux/amd64 Docker image with Foundry and solc 0.4.19; not run in CI by default):**
- Build with both compilers in a single `forge build` (1.6), including loading both artifacts by `File.sol:Contract` name.
- Record file shape: the raw `records.jsonl` of a discovery run holds `INVARIANT_RUNS * INVARIANT_DEPTH + INVARIANT_DEPTH` fuzz lines (16,448) and the last `INVARIANT_DEPTH` lines are identical to the previous `INVARIANT_DEPTH` lines. The report's `totalCalls` excludes the tail.
- Acceptance tests assert thresholds only and never exact counts, hashes, or sequences. A result that passes on one attempt and fails on another is flaky and is investigated, not retried (see Known risks).
- BEC: exorcism in `batchTransfer` with first-exorcism `fuzzOrdinal` at most 2,000 (a threshold; setup records and the replay tail are excluded from the budget), zero port bugs, shrunk calldata with `_receivers` length in 2..20, replay confirms, report stored in `graveyard/bec/` (Requirement 9). The token-share setup effect on BEC's counts is checked here: `setupCalls` equals 1 constructor record + (actors - 1) share transfers + seed calls, and `firstExorcismFuzzOrdinal` is at most 2,000.
- Planted_Port_Bug: at least one `port-bug` (a lower bound, not an exact count) attributed to `transferFrom` with at most 3 preceding calls (Requirement 10.1 to 10.3).
- Dropped_Emit_Mutation: a `port-bug` finding for `transfer` with `unshrunkReason: "setup"` (it surfaces at the token-share transfer in setup), whose `differingFields` include `logs`, with both Event_Logs lists reported (10.7). The check does not expect a shrunk finding.
- Two runs with the same seed are compared by shape only (7.11): both give `runs == INVARIANT_RUNS`, `totalCalls` at most `setupCalls + INVARIANT_RUNS * INVARIANT_DEPTH`, the same `seed` string in the report, and Classification counts that sum to `totalCalls`. The test never asserts equal Classification counts, record-file hashes, or finding sequences, because forge 1.5.1 does not reproduce a campaign from a seed (decision 16). Every shrunk finding in either run is replay-confirmed by Phase 3. A timeout during `forge build` stops `forge` within 5 s and returns `TIMEOUT` with `phase: "build"` and no partial counts (12.8, 12.9). A timeout during discovery stops `forge` within 5 s and returns `TIMEOUT` with `phase: "discovery"` and partial counts (12.8, 12.10). A deadline during witness or replay stops `forge` within 5 s and still writes a report with `unshrunkReason: "deadline"` for the unfinished pairs. Shrinking and replay behaviour (8.1, 8.2) are checked by the BEC run, and the witness campaign does not fail for an over-cap pair.

**Not covered by property tests, and why:** criteria that depend on real `forge`, solc, or the EVM (Requirements 1.6, 2, 3.1 to 3.7, 5.4, 7.11, 8.1, 8.2, 9, 10.1 to 10.3, 10.7, 12.8 to 12.11 for real process kills) are checked by the forge and integration tests above, because the behaviour is fixed by Foundry's runtime and 100 iterations would add cost without finding more bugs.

**Known risks.** The design assumes the following, and the first Docker integration test verifies each:

- `vm.writeLine` works inside invariant runs, with `fs_permissions` scoped to `./out` (read) and `./seance-out` (read-write) (verified in task 1.2, and writes outside `./seance-out` are rejected). Observed in Foundry 1.5.1: after the campaign Foundry replays the final run's calls once, so the record file holds `runs * depth + depth` fuzz lines (16,448 for 256 and 64; probe `runs = 10`, `depth = 5` gave 55), and the last `depth` lines copy the `depth` lines before them. Decision: keep `vm.writeLine`, and have the Report_Builder keep the first `INVARIANT_RUNS` sequences and verify the rest as an exact replay tail (decision 13). If a Foundry version changes the replay behaviour (no replay, a replay of a different length, or a replay of a failed run), the tail check fails with `SEANCE_FAILED` or finds no tail, and the Docker record-file-shape test catches it.
- Handler storage (`idx`, `stopped`, `diverged`) reverts to its post-`setUp` value at the start of every invariant run, and `setUp` runs once per forge process.
- `forge test --json` exposes the failed invariant's `counterexample.Sequence` as `[originalLength, calls]` (null when the campaign passes), in the pinned Foundry version (decision 14). `foundry-json.ts` isolates this format so a version change breaks one parser and its fixtures.
- Forge replays saved failures from `cache/invariant`, so a reused project directory would return a stale counterexample. The Runner and the future Worker must use a fresh directory per séance (decision 15).
- **Forge 1.5.1 fuzzer non-determinism (task 1.11, native).** A fixed `--fuzz-seed` does not make an invariant campaign reproducible. Five same-seed (42) discovery runs in fresh directories gave five different record-file hashes and slightly different Classification counts. `--fuzz-seed` and `FOUNDRY_FUZZ_SEED` are accepted but not honoured reproducibly, and no invariant-specific seed setting exists. Two checks outside the repo localised the cause to forge's fuzzer, not the handler and not threading: with `--threads 1`, seeded runs still differ from line 19 of the record file; with `dictionary_weight = 0`, runs match for 97 lines and then differ at line 98, where only the fuzzed actor index differs. A rare witness (probability about 1e-4) failed at run 136 in most same-seed runs but at runs 124 and 109 in others. Consequences: sequences and counts are expected to differ between runs, the Docker comparison is shape-only, and the stored sequences (replay-verified for shrunk findings only) are the reproducible artifact (decision 16). The Foundry version is pinned at 1.5.1, so a later version may change this behaviour. The design does not depend on either outcome.
- **Acceptance thresholds are probabilistic.** Because the fuzzer is not reproducible, each acceptance check (BEC exorcism within 2,000 fuzz calls, zero port bugs, Planted_Port_Bug found) is a threshold on one campaign and not an exact value. The design has no retry logic, and none is added. For BEC the task 1.8 benchmark saw about 2,700 exorcised calls in 16,384 on every run, so the margin against the 2,000-call threshold is large. An acceptance run that passes on one attempt and fails on another is flaky and should be investigated, not retried until it passes. Check the call-budget measure first (`fuzzOrdinal` of the first exorcism, with setup records and the replay tail excluded), then the Targeted_Value coverage.
- **Deployment addresses differ, so `address(this)` in data gives false port bugs.** The legacy and port deployments have different addresses. Only the log emitter is normalised to `SELF`. A contract that puts `address(this)` into an event topic or data word, a return value, or an observable state value therefore produces a false `port-bug` on those calls. BEC is not affected. Graveyard contracts must avoid this pattern until it is handled. A future change could normalise the two deployment addresses wherever they appear in data.
- The per-file legacy optimizer profile is selected by `compilation_restrictions` together with `additional_compiler_profiles`, and `vm.deployCode("Legacy<Name>.sol:<Name>", ...)` resolves the right artifact when the port has the same contract name in a different file.
- Foundry 1.5.1 reads a bare `compilation_restrictions` version as a caret range (`0.4.19` becomes `^0.4.19` and forge picks 0.4.26), so the generator must write `=<legacy version>` and an exact `=0.8.28` port restriction, and no top-level `solc` (task 1.5 found a top-level `solc` conflicts with the legacy restriction and fails the build).
- The restriction keys `profile`, `settings`, and `optimizer` are silently ignored by forge 1.5.1 (task 1.5); the generator relies only on `additional_compiler_profiles` plus `min_optimizer_runs` and `max_optimizer_runs` together, with the default profile's `optimizer_runs` kept different from the legacy runs value so the restriction cannot also match the default profile. Task 1.5 originally used `min_optimizer_runs` alone, which was wrong for `R = 0`: the default profile (`optimizer = false`, `optimizer_runs = 1`) also satisfies `min_optimizer_runs = 0`, forge picked it, and the legacy artifact was compiled with `enabled = false, runs = 1`. Adding `max_optimizer_runs = R` fixed it, verified natively for `R` = 0, 1, and 200.
- **No constructor `msg.value`.** forge-std v1.9.4 (`FORGE_STD_PIN`) has no `deployCode(path, args, value)` overload, so both deployments are created with `msg.value = 0` and `FUNDING_WEI` is applied afterwards with `vm.deal`. A contract whose constructor requires `msg.value` (a payable constructor that reverts on zero value) is not supported, and its constructor outcome is classified as it happens (both revert, so the séance ends with the setup record). A later forge-std pin that adds the overload could lift this.
- If a Foundry version changes the artifact path layout, Property 2 will not catch it, but the BEC integration build will.
- The pinned forge-std at `<FORGE_STD_DIR>` must resolve through `remappings.txt` for files outside the project root; task 1.7 found natively that `allow_paths` was not strictly required for this (the negative check without it still built), so the design keeps emitting it as a safeguard rather than relying on that native observation. The explicit `<FORGE_STD_DIR>/src/**` and `test/**` restrictions were added because, with only the legacy and port files restricted, forge-std's solc choice follows forge's own grouping of installed 0.8.x versions rather than a rule the generator controls (task 1.7 observed 0.8.28 natively by grouping alone, not guaranteed). The Docker build test compiles a generated project to check this, and checks that the image's forge-std matches `FORGE_STD_PIN`.
- **Native-only verification.** Tasks 1.5 and 1.7, which this `foundry.toml` scheme (top-level-solc-free restrictions, `additional_compiler_profiles` plus `min_optimizer_runs` and `max_optimizer_runs`, the forge-std and test restrictions) is based on, ran natively (forge 1.5.1-stable on the host, not the séance worker's linux/amd64 Docker image). Docker verification of the same scheme, including `--offline` behaviour with only the image's two pinned solc versions installed, is pending.
- **Wall-clock time with recording on.** Discovery makes 256 x 64 = 16,384 counted handler calls, and Foundry's post-campaign replay of the final run adds 64 more recorded calls (16,448 lines in total, not counted in the report). Each call runs two deployment calls, a state read for each side, and one `vm.writeLine`, and every `vm.writeLine` goes through the `fs_permissions` check and a file append. Together with `vm.recordLogs` this may exceed the 300 s default timeout on slower machines, and a discovery timeout fails the run, and a slow first-time `forge build` (two solc versions, cold cache) also draws on the same deadline and leaves less time for discovery. The first Docker run measures the time per call and the total. Task 1.8 and task 8.3 measured full-scale (256 x 64) discovery natively: about 1.9 s on the token fixture (`batchTransfer` exorcised at fuzz call 2 and in all 257 sequences, 0 reverts) and about 20 s on the wallet fixture (13 s with `SEANCE_RECORD=0`; 25 state reads per side per call). State-read cost grows with the number of getters. The handler compares a keccak hash of each side's state first and runs the quadratic state diff only when the hashes differ. Mitigations, in order: (1) keep `runs = 256` and `depth = 64` and raise the default timeout for graveyard runs; (2) not available: buffering records in handler memory and writing them with `vm.writeFile` was rejected, because handler storage resets at the start of every run so the buffer would be lost, and it would not remove the duplicate replay run (decision 13); (3) write `stateFields` only for `port-bug` records (already the case) and drop the per-call state read when the call reverted on both sides; (4) lower `depth` while keeping `runs`, which must stay equal to the value reported in `report.runs` and `report.depth`.
- The first witness campaign also runs 256 x 64 handler calls with recording off, per pair, and up to 10 pairs, so the shared deadline is more likely to cut witness and replay than discovery. This is the reason a deadline there is a reported outcome (`unshrunkReason: "deadline"`) and not an error.
- **Handler stack limit (decision 19).** `MAX_HANDLER_STACK = 16` and the `STACK_COST` weights in `estimateHandlerStack` were set from a compile experiment on native forge 1.5.1 (task 8.5), exact on about 1,300 compiled signatures and `GeneratorOptions.maxHandlerStack` remains available to recalibrate if a later Foundry or solc version shifts the limit. Without `via_ir`, a function with many compound parameters (for example several dynamic arrays, `bytes`, or `string` parameters) can exceed the limit. Such functions are not fuzzed: they get no handler, their Arithmetic_Sites are reported as unreachable, and they appear in `skippedFunctions`. This is a known coverage limitation, and an unfuzzed function can hide a divergence. `via_ir` was rejected because it slows every build, and build time is inside the 300 s deadline. If the estimator under-counts, `forge test` fails with "Stack too deep" and the run ends in `BUILD_FAILED`.
- **ABI and ordering.** The ABI is read from forge output after `forge build`, so an autopsy rejection or an ABI mismatch is detected only after the `src/` build has used part of the deadline. The ABI match ignores constructor and fallback/receive differences on purpose (they surface as classified divergences), so a port that changes only those is not rejected up front.
