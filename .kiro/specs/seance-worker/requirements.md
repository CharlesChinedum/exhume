# Requirements Document

## Introduction

The Worker is the `worker/` HTTP service of Exhume. It runs séances (the fourth stage of the Exhume flow) for the web app and returns the Séance_Report, live aggregated progress, and a cached last good report for each curated graveyard entry. It wraps `runSeance` from `engine/src/seance/index.ts` (the Entry_Point of the seance-engine spec) inside the Worker process and runs inside the existing `exhume-seance` Docker image (linux/amd64, Node 24.22.3, pnpm 11.25.0, Foundry 1.5.1, solc 0.4.19 and 0.8.28, forge-std at `/opt/forge-std`), deployed to Fly.io in region `iad`.

Forge tests can call cheatcodes, so any Solidity that reaches `forge` can run code on the server. For that reason the Worker runs only curated graveyard entries. No request field carries Solidity source, a path, a solc version, or any other engine input. The only request input that selects work is an Entry_Id, which is looked up in a fixed allow-list. Two entries exist: `bec`, and `bec-planted`, a demonstration in which the golden BEC port has the `transferFrom` allowance decrement removed by a string edit applied on the server.

The Worker runs one séance at a time and has no queue. While a Run is active, a new start request receives HTTP 429 with the Cached_Report of the requested entry, so the demo never waits. Each entry also serves its last good report instantly. There is no Fly volume: the Cached_Report written by a Run lives on the ephemeral root file system, survives until the next restart or deploy, and is then replaced by the Seed_Report.

The Machine is a `shared-cpu-1x` with 512 MB of RAM and 512 MB of swap, and it is always on (`auto_stop_machines = "off"`, `min_machines_running = 1`, auto start on). The reason is the shared CPU model: a new or restarted Machine starts with a Burst_Balance of about 5 seconds and is then throttled to 6.25% of a core, and the balance accrues only while the Machine is idle, up to a maximum of 500 seconds. A BEC séance measured about 15 seconds of CPU on an Apple M4 and was measured at 30.4 CPU seconds (40.1 seconds wall time) on the Fly Machine in the Measurement_Run. A séance that runs on an exhausted balance would run at one sixteenth of the speed and time out. Peak memory of a native BEC séance was measured on a Mac at about 400 MB (solc 0.8.28 about 190 MB, Node tooling about 150 MB, forge about 80 MB). The Measurement_Run on the Fly Machine (PASS) measured a peak of 308 MB of 462 MB usable memory with no swap used. An always-on 512 MB Machine costs $3.69 per 30 days (Pricing Facts), under the Monthly_Cost_Ceiling of $4.00. Because 512 MB with swap is the tightest size that can hold a séance, the first task of the design is the Measurement_Run of Requirement 27, before any Worker code is written.

Restarts (deploys, crashes, host migration) are tolerated: after a restart the Seed_Reports serve again, and the first séance after a restart may be throttled because the Burst_Balance has reset.

## Glossary

- **Worker**: The `worker/` HTTP service specified in this document, a TypeScript package on Node 24, bundled to plain JavaScript at image build.
- **Séance_Engine**: The `engine/` component specified in the seance-engine spec, consumed through its public exports in `engine/src/seance/index.ts`.
- **Entry_Point**: The Séance_Engine function `runSeance` (alias of `runSeanceEntry`), which returns a `Result` and never rejects.
- **Séance_Report, Classification, Finding, Deadline, firstExorcismFuzzOrdinal, Unshrunk_Reason, Witness_Phase, Replay_Phase, Discovery_Phase, Fuzz_Ordinal, Setup_Record**: Terms with the meaning given in the seance-engine spec.
- **Report_Schema**: The JSON schema exported by the Séance_Engine as `seanceReportSchema` (`engine/src/seance/schemas/seance-report.schema.json`).
- **Entry**: One curated graveyard entry that the Worker can run, identified by an Entry_Id.
- **Entry_Id**: The identifier of an Entry. The allowed values are `bec` and `bec-planted`.
- **Entry_Catalogue**: The fixed, code-defined list of Entries, with their descriptive fields and the acceptance rule of each.
- **Planted_Entry**: The Entry `bec-planted`.
- **Planted_Port_Source**: The port source of the Planted_Entry, produced by deleting the single `transferFrom` allowance decrement statement from `graveyard/bec/port.golden.sol` by a string-level edit on the server.
- **Run**: One execution of the Entry_Point for one Entry, started by `POST /seances`.
- **Run_Id**: The identifier of a Run, a string of 32 lowercase hexadecimal characters generated from 128 random bits of a cryptographically secure random source.
- **Run_Status**: One of `running`, `succeeded`, `failed`, or `timed-out`.
- **Terminal_Status**: A Run_Status other than `running`.
- **Run_Phase**: One of `building`, `discovery`, `witness`, or `replay`, the stage of a running Run. Phases occur in this order and a Run may skip `witness` and `replay`.
- **Active_Run**: The Run whose Run_Status is `running`. At most one Active_Run exists.
- **Run_Directory**: The per-Run temporary directory under `RUN_TMP_ROOT`, passed to the Entry_Point as `tmpRoot`, containing the generated Foundry project and all other files of the Run.
- **Process_Runner**: The Worker's implementation of the `ProcessRunner` interface of the Séance_Engine, passed to the Entry_Point as `opts.runner`. It spawns every `forge` process of a Run, tracks each process and its process group, and reports the argv of each invocation to the Worker.
- **Record_File**: The file `seance-out/records.jsonl` inside the generated Foundry project, appended once per call during the Discovery_Phase.
- **Progress**: The aggregated JSON object defined in Requirement 8, derived from the Record_File while a Run is active. Progress contains counts and ordinals only, never a raw record line or calldata.
- **Cached_Report**: The last good Séance_Report of an Entry, with metadata, stored by the Worker.
- **Good_Report**: A Séance_Report that validates against the Report_Schema and satisfies the Acceptance_Check of its Entry.
- **Acceptance_Check**: The entry-specific check applied to a Séance_Report. For `bec`, it is `checkBecAcceptance` (a shrunk, replay-confirmed `batchTransfer` exorcism, `firstExorcismFuzzOrdinal` of at most 2,000, zero port bugs). For `bec-planted`, it is `checkPlantedBugAcceptance` (a shrunk `transferFrom` port bug with an allowance difference and at most 3 preceding calls).
- **Seed_Report**: A Séance_Report file shipped inside the Docker image, from which the Cached_Report of an Entry is initialised. For `bec` it is `graveyard/bec/seance-report.json` copied into the image. For `bec-planted` it is `worker/seeds/bec-planted.json`, kept in the repository.
- **Busy_Response**: The HTTP 429 response with error code `BUSY` defined in Requirement 5.
- **Rate_Limit_Response**: The HTTP 429 response with error code `RATE_LIMITED` defined in Requirement 12.
- **Error_Body**: The JSON error document defined in Requirement 10.
- **Error_Code**: A stable upper-snake-case string in an Error_Body. Codes from the Séance_Engine (`TIMEOUT`, `HANDLER_FAULT`, `BUILD_FAILED`, `BYTECODE_MISMATCH`, `SOLC_MISSING`, `REPORT_WRITE_FAILED`, `ACCEPTANCE_FAILED`, `SEANCE_FAILED`, `MISSING_INPUT`, `INVALID_INPUT`, `AUTOPSY_REJECTED`) keep their engine meaning.
- **Event_Stream**: The Server-Sent Events response of `GET /seances/:id/events`.
- **Client_IP**: The address used to identify a client for rate limiting, defined in Requirement 12.
- **Allowed_Origin**: The browser origin, or comma-separated origins, set in the environment variable `ALLOWED_ORIGIN`. The default is `http://localhost:3000`.
- **Sandbox**: The set of operating-system restrictions applied to the Worker process and to every `forge` process, defined in Requirement 14.
- **Fly_App**: The Fly.io application that hosts the Worker.
- **Machine**: The Fly.io Machine of the Fly_App, a `shared-cpu-1x` with 512 MB of RAM and `swap_size_mb` = 512.
- **Burst_Balance**: The CPU credit of a Fly.io shared-CPU Machine. A new or restarted Machine starts with about 5 seconds, the Machine is throttled to 6.25% of a core when the balance is empty, and the balance accrues while the Machine is idle, up to 500 seconds.
- **Monthly_Cost_Ceiling**: The maximum estimated Fly.io charge per month for the Fly_App, set to $4.00 USD in Requirement 22.
- **Service_End_Date**: 29 Jan 2027, the date until which the Worker must stay deployed and free to use.
- **Smoke_Test**: The executable check against a deployed Worker defined in Requirement 24.
- **Daily_Run_Budget**: The maximum number of Runs that the Worker starts per UTC day, defined in Requirement 12.
- **Measurement_Run**: The one-time run of the BEC séance with the engine CLI through `fly ssh console` on the deployed `measure` build target of `worker/Dockerfile`, defined in Requirement 27.
- **Findings_File**: The file `worker/findings/fly-512mb-measurement.md` that records the result of the Measurement_Run.

## Requirements

### Requirement 1: Entry catalogue

**User Story:** As a smart contract auditor using the web app, I want to list the contracts that can be put through a séance, so that I can choose one and see what each entry is.

#### Acceptance Criteria

1. THE Entry_Catalogue SHALL contain exactly the two Entries `bec` and `bec-planted`, defined in code and not read from request data.
2. WHEN a client sends `GET /entries`, THE Worker SHALL respond with HTTP 200 and a JSON object `{ "entries": [...] }` that contains one element per Entry, in the fixed order `bec`, `bec-planted`.
3. THE Worker SHALL include in each Entry element the fields `id`, `name`, `description`, `contract`, `address`, `network`, `solcVersion`, `optimizer`, `causeOfDeath`, `plantedBugDemonstration`, `lastReport`, and `busy`.
4. THE Worker SHALL return for `bec` the values `contract` = `BecToken`, `address` = `0xC5d105E63711398aF9bbff092d4B6769C82F793D`, `network` = `ethereum-mainnet`, `solcVersion` = `0.4.19`, `optimizer` = `false`, and `causeOfDeath` = `batchOverflow, 2018`.
5. THE Worker SHALL return `plantedBugDemonstration` = `false` for `bec` and `plantedBugDemonstration` = `true` for `bec-planted`.
6. THE Worker SHALL include in the `description` of `bec-planted` a statement that the port is the golden BEC port with the `transferFrom` allowance decrement removed on purpose and that the séance is expected to report a port bug.
7. THE Worker SHALL set `lastReport` of each Entry to an object with the fields `available` (boolean), `generatedAt` (ISO 8601 UTC string or null), `source` (`seed`, `run`, or null), `runId` (string or null), `firstExorcismFuzzOrdinal` (integer or null), and `counts` (the four Classification counts, or null).
8. WHEN no Cached_Report exists for an Entry, THE Worker SHALL set `lastReport.available` to `false` and the other `lastReport` fields to null.
9. THE Worker SHALL set `busy` of an Entry to `true` WHILE the Active_Run is a Run of that Entry, and to `false` otherwise.
10. THE Worker SHALL respond to `GET /entries` without starting any `forge` process and without reading any file other than the Cached_Report metadata held in memory or on disk.
11. FOR ALL Entries in the Entry_Catalogue, the `id` SHALL match the pattern `^[a-z0-9]+(-[a-z0-9]+)*$` and have a length of 1 to 32 characters.

### Requirement 2: Planted entry source

**User Story:** As the Exhume maintainer, I want the planted-bug demonstration to be derived on the server from the golden port, so that visitors can see the séance catch a real port bug without submitting any source.

#### Acceptance Criteria

1. WHEN a Run of `bec-planted` starts, THE Worker SHALL load the graveyard input with `loadGraveyardInput` for the graveyard directory `bec`, and SHALL replace the `portSource` field with the Planted_Port_Source before calling the Entry_Point.
2. THE Worker SHALL produce the Planted_Port_Source by removing the statement `allowed[_from][msg.sender] = allowed[_from][msg.sender] - _value;` and the line it sits on from the content of `graveyard/bec/port.golden.sol`, and SHALL change no other character of the port source.
3. IF the statement of criterion 2 does not occur exactly once in `graveyard/bec/port.golden.sol`, THEN THE Worker SHALL start no Run of `bec-planted`, SHALL respond with HTTP 500 and the Error_Code `INTERNAL`, and SHALL log the failure.
4. THE Worker SHALL read `graveyard/bec/port.golden.sol` and write no file in the graveyard directory.
5. FOR ALL runs of the planting function, applying the function to the same input SHALL produce an identical output (determinism property).
6. FOR ALL outputs of the planting function, the output SHALL be shorter than the input by the length of the removed line, and SHALL contain zero occurrences of the removed statement.
7. THE Worker SHALL contain no code path through which any request field, header, query parameter, or environment variable modifies the legacy source, the port source, the autopsy report, the solc version, the optimizer setting, the runtime code, the fuzz seed, or the constructor arguments passed to the Entry_Point.

### Requirement 3: Start a run

**User Story:** As a user of the web app, I want to start a séance for an entry and receive an identifier, so that I can follow it live.

#### Acceptance Criteria

1. WHEN a client sends `POST /seances` with a valid body and no Run is active, THE Worker SHALL create a Run with a new Run_Id, set its Run_Status to `running` and its Run_Phase to `building`, and respond with HTTP 202.
2. THE Worker SHALL return in the HTTP 202 body the fields `id`, `entryId`, `status`, `phase`, `startedAt`, `timeoutSeconds`, `links.self` (`/seances/<id>`), and `links.events` (`/seances/<id>/events`), and SHALL set the `Location` header to the value of `links.self`.
3. THE Worker SHALL accept a request body that is a JSON object with exactly one property, `entryId`, whose value is a string equal to an Entry_Id in the Entry_Catalogue.
4. IF the `entryId` property is missing, is not a string, or does not match the pattern `^[a-z0-9]+(-[a-z0-9]+)*$` with a length of 1 to 32 characters, THEN THE Worker SHALL respond with HTTP 400, the Error_Code `INVALID_REQUEST`, and the name of the offending property in `error.details.fields`, and SHALL start no Run.
5. IF the `entryId` value matches the pattern of criterion 4 but is not an Entry_Id in the Entry_Catalogue, THEN THE Worker SHALL respond with HTTP 400 and the Error_Code `UNKNOWN_ENTRY`, SHALL include the list of valid Entry_Ids in `error.details.validEntryIds`, and SHALL start no Run.
6. IF the request body contains any property other than `entryId`, THEN THE Worker SHALL respond with HTTP 400, the Error_Code `INVALID_REQUEST`, and the names of the unknown properties in `error.details.fields`, and SHALL start no Run.
7. IF the request body is empty, is not valid JSON, or is not a JSON object, THEN THE Worker SHALL respond with HTTP 400 and the Error_Code `INVALID_REQUEST`, and SHALL start no Run.
8. THE Worker SHALL use the Entry_Id only as a key into the Entry_Catalogue and SHALL NOT interpolate the Entry_Id, or any other request data, into a file path, a shell command, a command-line argument, or an environment variable value.
9. THE Worker SHALL pass the timeout in seconds defined by `SEANCE_TIMEOUT_SECONDS` (default 300) as `timeoutSeconds` to the Entry_Point.
10. WHEN a Run starts, THE Worker SHALL create a new Run_Directory and SHALL pass it to the Entry_Point as `tmpRoot`.
11. IF loading the graveyard input for the Entry fails, THEN THE Worker SHALL respond with HTTP 500 and the Error_Code `INTERNAL`, SHALL start no Run, and SHALL log the Séance_Engine error code and message.
12. THE Worker SHALL start a Run without waiting for the Run to finish, so that the response of `POST /seances` is sent before the first `forge` process finishes.

### Requirement 4: Run lifecycle and status

**User Story:** As a user of the web app, I want to poll a run by its id, so that I can see its status, live progress, and final report.

#### Acceptance Criteria

1. THE Worker SHALL use exactly the Run_Status values `running`, `succeeded`, `failed`, and `timed-out`, and SHALL hold no queued state.
2. WHEN a client sends `GET /seances/:id` for a known Run, THE Worker SHALL respond with HTTP 200 and a JSON object containing `id`, `entryId`, `status`, `phase`, `startedAt`, `finishedAt`, `elapsedMs`, `timeoutSeconds`, `progress`, `report`, `error`, and `cachedReportUpdated`.
3. WHILE a Run has the Run_Status `running`, THE Worker SHALL set `phase` to the current Run_Phase, `finishedAt`, `report` and `error` to null, and `progress` to the current Progress.
4. WHEN a Run has the Run_Status `succeeded`, THE Worker SHALL set `phase` to null, `report` to the Séance_Report of the Run, `error` to null, and `finishedAt` to the completion time.
5. WHEN a Run has the Run_Status `failed` or `timed-out`, THE Worker SHALL set `phase` to null, `report` to null, `error` to an Error_Body `error` object, and `finishedAt` to the completion time.
6. WHEN a Run reaches a Terminal_Status, THE Worker SHALL keep that Run_Status unchanged for the remaining lifetime of the Run record.
7. THE Worker SHALL set `cachedReportUpdated` to `true` only WHEN the Run is `succeeded`, the Séance_Report is a Good_Report, and the Cached_Report of the Entry was replaced by that report.
8. THE Worker SHALL generate each Run_Id from at least 128 bits of output of a cryptographically secure random number generator and SHALL NOT derive a Run_Id from a counter, a timestamp, an Entry_Id, or a client attribute.
9. FOR ALL pairs of Runs created by one Worker process, the Run_Ids SHALL be distinct.
10. IF a client sends `GET /seances/:id` and `:id` does not match the pattern `^[0-9a-f]{32}$`, or no Run record with that Run_Id exists, THEN THE Worker SHALL respond with HTTP 404 and the Error_Code `RUN_NOT_FOUND`.
11. THE Worker SHALL retain the record of a finished Run in memory for `RUN_RETENTION_MINUTES` minutes (default 60) after `finishedAt`, and SHALL retain at most `MAX_RETAINED_RUNS` finished Run records (default 20), discarding the oldest first.
12. THE Worker SHALL retain the record of the Active_Run until the Run reaches a Terminal_Status, independent of the limits of criterion 11.
13. THE Worker SHALL keep Run records in memory only, so that a Worker restart discards every Run record.

### Requirement 5: Single-run concurrency and busy response

**User Story:** As a visitor of the demo, I want an instant answer when a séance is already running, so that I never wait in a queue and can still see a report.

#### Acceptance Criteria

1. THE Worker SHALL allow at most one Run with the Run_Status `running` at any time, across all Entries.
2. IF a client sends a valid `POST /seances` WHILE a Run is active, THEN THE Worker SHALL respond with HTTP 429 and the Busy_Response defined in criteria 3 to 5, and SHALL start no Run.
3. THE Worker SHALL set `error.code` of the Busy_Response to `BUSY` and `error.message` to a sentence stating that a séance is already running.
4. THE Worker SHALL include in the Busy_Response the object `busy` with the fields `runId`, `entryId`, `status`, `phase`, `startedAt`, `elapsedMs`, `timeoutSeconds`, and `progress` of the Active_Run, using the same Progress shape as Requirement 8.
5. THE Worker SHALL include in the Busy_Response the field `cachedReport` with the Cached_Report of the Entry named by the request `entryId` (the metadata fields of Requirement 7 and the `report`), or null WHEN that Entry has no Cached_Report.
6. THE Worker SHALL set the `Retry-After` header of the Busy_Response to the number of whole seconds, rounded up and at least 1, until the Deadline of the Active_Run.
7. WHEN two valid `POST /seances` requests arrive at the same time and no Run is active, THE Worker SHALL start exactly one Run and SHALL answer the other request with the Busy_Response.
8. FOR ALL sequences of N concurrent valid `POST /seances` requests with N between 2 and 50 and no Run active at the start, exactly one response SHALL have HTTP 202 and N - 1 responses SHALL have HTTP 429 with `error.code` equal to `BUSY` (concurrency property).
9. WHEN the Active_Run reaches a Terminal_Status, THE Worker SHALL accept the next valid `POST /seances` immediately, with no cool-down period.
10. THE Worker SHALL send the Busy_Response without starting a `forge` process and without waiting for the Active_Run.

### Requirement 6: Cached report policy

**User Story:** As the Exhume maintainer, I want every entry to keep its last good report, so that the web app always has something correct to show.

#### Acceptance Criteria

1. THE Worker SHALL keep, for each Entry, at most one Cached_Report, consisting of the fields `entryId`, `generatedAt`, `source` (`seed` or `run`), `runId` (a Run_Id when `source` is `run`, otherwise null), and `report`.
2. THE Worker SHALL accept a Séance_Report as a Good_Report only WHEN the report passes `validateReport` (schema and semantic validation of the Séance_Engine) and the Acceptance_Check of the Entry returns success.
3. WHEN a Run completes with a Séance_Report, THE Worker SHALL apply the Acceptance_Check of the Entry to the report. For `bec`, the Worker SHALL supply the sender balance input that `checkBecAcceptance` requires, derived from the Record_File of the Run with `deriveSenderLegacyBalance`.
4. WHEN a Run completes with a Good_Report, THE Worker SHALL replace the Cached_Report of the Entry with the new report in one atomic operation.
5. THE Worker SHALL perform the replacement of criterion 4 by writing the complete new document to a temporary file in the same directory and file system as the Cached_Report file, flushing it to storage, and renaming it over the Cached_Report file.
6. FOR ALL interleavings of a replacement and a read of the Cached_Report file, the read SHALL return either the complete previous document or the complete new document, and never a partial document (atomicity property).
7. IF a Run fails, times out, produces a Séance_Report that fails validation, or fails the Acceptance_Check, THEN THE Worker SHALL leave the Cached_Report of the Entry unchanged.
8. IF a Run fails the Acceptance_Check, THEN THE Worker SHALL set the Run_Status to `failed`, the `error.code` to `ACCEPTANCE_FAILED`, and include the failed condition names in `error.details.failed`.
9. THE Worker SHALL store each Cached_Report as the file `<DATA_DIR>/reports/<entryId>.json`, where `<entryId>` is an Entry_Id from the Entry_Catalogue, on the root file system of the Machine (no Fly volume).
10. THE Worker image SHALL ship one Seed_Report per Entry: for `bec`, the file `graveyard/bec/seance-report.json` copied into the image, and for `bec-planted`, the file `worker/seeds/bec-planted.json`, which is kept in the repository and was produced by one offline run of `runPlantedBugAcceptance` in the `exhume-seance` Docker image.
11. WHEN the Worker starts and the file of the Cached_Report of an Entry does not exist or does not validate, THE Worker SHALL initialise the Cached_Report of that Entry from the Seed_Report of the Entry, with `source` = `seed`, using the atomic replacement of criterion 5.
12. WHEN the Worker starts and the file of the Cached_Report of an Entry validates, THE Worker SHALL keep that Cached_Report and SHALL NOT replace it with the Seed_Report.
13. THE Worker SHALL validate each Seed_Report at startup with `validateReport` and with the report-based conditions of the Entry's Acceptance_Check (all conditions except the sender balance condition, which needs the Record_File, and which is evaluated only for Runs). For `bec-planted`, the report-based conditions are all conditions of `checkPlantedBugAcceptance`.
14. IF a Seed_Report fails the validation of criterion 13 and no valid Cached_Report exists for the Entry, THEN THE Worker SHALL log the Entry_Id and the failed conditions, SHALL report `ready` = `false` on `/readyz`, and SHALL set `lastReport.available` to `false` for the Entry.
15. WHERE `DATA_DIR` is empty at start, for example after a restart or a deploy because the root file system is ephemeral, THE Worker SHALL operate with the Seed_Reports as the Cached_Reports.
16. THE Worker SHALL NOT delete a Cached_Report, except by replacement under criterion 4.
17. THE build of the Worker image SHALL fail, and an automated vitest test SHALL fail, WHEN a Seed_Report does not validate against the Report_Schema or does not satisfy the report-based conditions of criterion 13.

### Requirement 7: Cached report endpoint

**User Story:** As a user of the web app, I want each entry's last good report served instantly, so that the page is useful before, during, and after a séance.

#### Acceptance Criteria

1. WHEN a client sends `GET /entries/:entryId/report` for an Entry that has a Cached_Report, THE Worker SHALL respond with HTTP 200 and a JSON object containing `entryId`, `generatedAt`, `source`, `runId`, and `report`.
2. IF `:entryId` is not an Entry_Id in the Entry_Catalogue, THEN THE Worker SHALL respond with HTTP 404 and the Error_Code `UNKNOWN_ENTRY`.
3. IF the Entry has no Cached_Report, THEN THE Worker SHALL respond with HTTP 404 and the Error_Code `NO_CACHED_REPORT`.
4. WHILE a Run is active, THE Worker SHALL answer `GET /entries`, `GET /entries/:entryId/report`, `GET /seances/:id`, and `GET /healthz` without waiting for the Run.
5. WHEN a Cached_Report is read after the Machine has restarted or a new release has been deployed, THE Worker SHALL serve the Seed_Report of the Entry, because `DATA_DIR` is on the ephemeral root file system, and WHEN a Cached_Report is read after a Run replaced it and before the next restart or deploy, THE Worker SHALL serve the report of that Run.
6. THE Worker SHALL set the header `Cache-Control: no-store` on every response of the Worker.
7. THE Worker SHALL serve `GET /entries/:entryId/report` from memory or from one file read, without starting any process.
8. FOR ALL Cached_Reports served by the Worker, the `report` property SHALL validate against the Report_Schema (invariant property).
9. FOR ALL Séance_Reports, serializing the report, parsing the output, and serializing again SHALL produce byte-identical documents, so that the Worker stores and serves a report without altering its content (round-trip property).

### Requirement 8: Progress derivation

**User Story:** As a user of the web app, I want live aggregated counts while a séance runs, so that I can watch the first exorcism appear.

#### Acceptance Criteria

1. THE Worker SHALL represent Progress as a JSON object with exactly the fields `phase`, `elapsedMs`, `calls`, `fuzzCalls`, `counts`, `firstExorcismFuzzOrdinal`, and `updatedAt`.
2. THE Worker SHALL set `counts` to an object with the four integer keys `match`, `reason-modernised`, `exorcised`, and `port-bug`, each at least 0, including keys with the value 0.
3. WHILE a Run is in the Run_Phase `discovery`, THE Worker SHALL derive `calls`, `fuzzCalls`, `counts`, and `firstExorcismFuzzOrdinal` from the complete lines (lines terminated by a newline) of the Record_File of the Run, and SHALL ignore a trailing incomplete line.
4. THE Worker SHALL set `calls` to the number of complete record lines, `fuzzCalls` to the number of those lines with `idx` of at least 0, and each `counts` entry to the number of those lines with the matching `classification`.
5. THE Worker SHALL set `firstExorcismFuzzOrdinal` to the 1-based position, among the lines with `idx` of at least 0, of the first line with `classification` equal to `exorcised`, or to null WHEN no such line exists.
6. WHEN a Record_File line is not valid JSON or has no valid `classification`, THE Worker SHALL skip that line, count it in no field of Progress, and continue.
7. WHILE a Run is in the Run_Phase `building` or before the Record_File exists, THE Worker SHALL report `calls` = 0, `fuzzCalls` = 0, all `counts` = 0, and `firstExorcismFuzzOrdinal` = null.
8. THE Worker SHALL read the Record_File at an interval of at most 500 ms WHILE a Run is in the Run_Phase `discovery`, and SHALL NOT read the Record_File after the Run reaches a Terminal_Status.
9. THE Worker SHALL set `phase` of Progress to the current Run_Phase, and SHALL change it only in the order `building`, `discovery`, `witness`, `replay`, skipping phases that the Run does not enter.
10. THE Worker SHALL set `elapsedMs` to the integer number of milliseconds since the start of the Run, measured with a monotonic clock, and `updatedAt` to the ISO 8601 UTC time of the last Progress computation.
11. WHEN a Run reaches the Run_Status `succeeded`, THE Worker SHALL set `calls` to the `totalCalls` of the Séance_Report, `counts` to the `counts` of the Séance_Report, and `firstExorcismFuzzOrdinal` to the `firstExorcismFuzzOrdinal` of the Séance_Report, so that the final Progress equals the final report.
12. WHEN a Run reaches the Run_Status `failed` or `timed-out`, THE Worker SHALL keep the last computed Progress in the Run record, and SHALL replace it with `partialCounts` of the engine error WHERE the error contains `partialCounts`.
13. FOR ALL prefixes of a Record_File consisting of complete lines, the sum of the four `counts` values SHALL equal `calls` (invariant property).
14. FOR ALL pairs of Record_File prefixes where the first is a prefix of the second, every `counts` value, `calls`, and `fuzzCalls` of the second SHALL be at least that of the first, and a non-null `firstExorcismFuzzOrdinal` of the first SHALL be equal in the second (monotonicity property).
15. THE Worker SHALL derive Progress without modifying, truncating, or locking the Record_File.
16. THE Worker SHALL determine the current Run_Phase from the argv of each `forge` invocation that the Process_Runner receives, and not from watching the Run_Directory, so that the Run_Phase is `building` WHEN the Process_Runner starts the `forge build` invocation, `discovery` WHEN it starts the Discovery_Phase test invocation, `witness` WHEN it starts the Witness_Phase test invocation, and `replay` WHEN it starts the Replay_Phase test invocation (Assumption A3).
17. THE Worker SHALL place in Progress, in the Event_Stream, in the Busy_Response, and in every log line only aggregated values (counts, ordinals, phase, times), and SHALL NOT expose a raw Record_File line, the calldata of an individual call, or any per-call record, with the exception of the content of the Séance_Report itself.
18. THE Worker SHALL count in Progress every complete Record_File line before the Foundry replay tail, that is, every line before the 257th line with `idx` equal to 0, including the setup lines with `idx` equal to -1, and SHALL determine that boundary with the same Séance_Engine helper that `parseRecords` uses, so that the Worker holds no second implementation of the boundary.
19. FOR ALL Record_Files, the Progress derived over the full file SHALL equal the counts of the lines that `parseRecords` keeps (live-progress boundary property), verified by an automated test.

### Requirement 9: Progress stream (SSE)

**User Story:** As a user of the web app, I want a live progress stream, so that the page updates while the séance runs and ends with the report.

#### Acceptance Criteria

1. WHEN a client sends `GET /seances/:id/events` for a known Run, THE Worker SHALL respond with HTTP 200 and the headers `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-store`, and `X-Accel-Buffering: no`, and SHALL keep the connection open until the `done` event is sent.
2. IF the Run_Id of the request is malformed or unknown, THEN THE Worker SHALL respond with a JSON Error_Body, HTTP 404, and the Error_Code `RUN_NOT_FOUND`, and SHALL NOT open an Event_Stream.
3. THE Worker SHALL send Server-Sent Events of exactly four types: `progress` (data: the Progress object), `phase` (data: `{ "phase": <Run_Phase>, "at": <ISO 8601 UTC time> }`), `done`, and `heartbeat` (data: `{ "t": <ISO 8601 UTC time> }`), each with a single-line JSON `data` field.
4. THE Worker SHALL set the `data` of the `done` event to an object with the fields `runId`, `status` (a Terminal_Status), `report` (the Séance_Report WHEN the status is `succeeded`, otherwise null), `error` (the Error_Body `error` object WHEN the status is `failed` or `timed-out`, otherwise null), and `cachedReportUpdated`.
5. WHEN a client connects to the Event_Stream of an active Run, THE Worker SHALL send first a `phase` event with the current Run_Phase and then a `progress` event with the current Progress, so that a client that connects late receives the current state without replay of earlier events.
6. WHEN the Run_Phase of an active Run changes, THE Worker SHALL send a `phase` event to every connected client within 1 second.
7. WHILE a Run is in the Run_Phase `discovery`, THE Worker SHALL send a `progress` event to each connected client WHEN Progress has changed, at most 2 times per second per client.
8. WHILE an Event_Stream is open, THE Worker SHALL send a `heartbeat` event every 15 seconds if no other event was sent in that interval.
9. WHEN the Run reaches a Terminal_Status, THE Worker SHALL send the `done` event to every connected client and then close each connection.
10. WHEN a client connects to the Event_Stream of a Run that already has a Terminal_Status, THE Worker SHALL send the `done` event and then close the connection.
11. THE Worker SHALL assign each event on an Event_Stream an `id` field with a positive integer that increases by 1 per event of the Run, and SHALL send a `retry: 3000` field once at the start of each Event_Stream.
12. WHEN a client reconnects with the header `Last-Event-ID`, THE Worker SHALL treat the connection like a new connection under criterion 5 or criterion 10, and SHALL NOT replay events that were sent before.
13. WHEN a client disconnects from an Event_Stream, THE Worker SHALL release the resources of that connection and SHALL NOT cancel the Run.
14. THE Worker SHALL close an Event_Stream within 5 seconds after sending the `done` event, and SHALL send no event after the `done` event.
15. THE Worker SHALL allow at most `SSE_MAX_CONNECTIONS` (default 20) open Event_Streams in total and `SSE_MAX_PER_IP` (default 3) per Client_IP.
16. IF opening an Event_Stream would exceed a limit of criterion 15, THEN THE Worker SHALL respond with HTTP 429 and the Rate_Limit_Response with `error.details.scope` = `sse`.
17. FOR ALL Event_Streams, parsing the sent bytes as Server-Sent Events SHALL yield events whose `data` parses as JSON and whose last event is of type `done` (well-formedness property).
18. FOR ALL Runs, the `status` of the `done` event SHALL equal the `status` returned by `GET /seances/:id` for the same Run (consistency property).
19. THE Worker SHALL send on the Event_Stream only the four event types of criterion 3, whose data contains aggregated Progress values and, in the `done` event, the Séance_Report, and SHALL send no raw record line and no calldata of an individual call.

### Requirement 10: Error model

**User Story:** As a developer of the web app, I want every error in one stable shape, so that I can handle failures with one code path.

#### Acceptance Criteria

1. THE Worker SHALL return every error response as a JSON object `{ "error": { "code": <Error_Code>, "message": <string>, "details": <object, optional> } }` with the header `Content-Type: application/json; charset=utf-8`.
2. THE Worker SHALL limit each `error.message` to printable ASCII characters and 500 characters, and SHALL NOT include stack traces, file system paths, environment variable values, or compiler output in `error.message` or `error.details`.
3. THE Worker SHALL use the following Error_Codes and HTTP statuses for request errors: `INVALID_REQUEST` (400), `UNKNOWN_ENTRY` (400 for `POST /seances`, 404 for `GET /entries/:entryId/report`), `RUN_NOT_FOUND` (404), `NO_CACHED_REPORT` (404), `NOT_FOUND` (404, unknown route), `METHOD_NOT_ALLOWED` (405, with an `Allow` header), `PAYLOAD_TOO_LARGE` (413), `UNSUPPORTED_MEDIA_TYPE` (415), `BUSY` (429), `RATE_LIMITED` (429), `CORS_ORIGIN_NOT_ALLOWED` (403), `NOT_READY` (503), and `INTERNAL` (500).
4. THE Worker SHALL report a failed or timed-out Run as an HTTP 200 response of `GET /seances/:id` with the Error_Body `error` object in the `error` field of the Run, because the failure belongs to the Run and not to the HTTP request.
5. WHEN a Run ends with the Séance_Engine error code `TIMEOUT`, THE Worker SHALL set the Run_Status to `timed-out`, `error.code` to `TIMEOUT`, and `error.details.phase` to the engine `phase` (`build` or `discovery`), including `error.details.partialCounts` WHERE the engine error contains it.
6. WHEN a Run ends with any other Séance_Engine error code (`HANDLER_FAULT`, `BUILD_FAILED`, `BYTECODE_MISMATCH`, `SOLC_MISSING`, `REPORT_WRITE_FAILED`, `SEANCE_FAILED`, `MISSING_INPUT`, `INVALID_INPUT`, `AUTOPSY_REJECTED`, `ACCEPTANCE_FAILED`), THE Worker SHALL set the Run_Status to `failed` and `error.code` to that engine code.
7. WHERE the engine error is `HANDLER_FAULT` or contains `partialCounts`, THE Worker SHALL include `partialCounts` in `error.details`.
8. WHEN the Séance_Report of a Run has `shrinking.deadlineReached` equal to `true`, THE Worker SHALL treat the Run as completed by the engine, SHALL apply the Acceptance_Check, and SHALL NOT use the Run_Status `timed-out`.
9. THE Worker SHALL replace the engine `message` of `BUILD_FAILED` and `SEANCE_FAILED` with a fixed message, and SHALL NOT forward the compiler output or the engine `details` (which can contain `tempDir` and output text), keeping them in the log only.
10. IF an unexpected exception occurs while handling a request, THEN THE Worker SHALL respond with HTTP 500 and the Error_Code `INTERNAL`, SHALL log the exception, and SHALL continue to serve other requests.
11. IF an unexpected exception occurs inside a Run, THEN THE Worker SHALL set the Run_Status to `failed`, the `error.code` to `SEANCE_FAILED`, SHALL clean up the Run_Directory, and SHALL accept new Runs.
12. FOR ALL error responses of the Worker, the body SHALL validate against one JSON schema for the Error_Body, and `error.code` SHALL be a member of the documented Error_Code set (error-shape property).

### Requirement 11: Request limits and validation

**User Story:** As the Exhume maintainer, I want strict limits on what the server reads, so that a public endpoint cannot be used to exhaust it.

#### Acceptance Criteria

1. IF the `Content-Type` of a `POST /seances` request is not `application/json` (parameters such as `charset=utf-8` allowed), THEN THE Worker SHALL respond with HTTP 415 and the Error_Code `UNSUPPORTED_MEDIA_TYPE`.
2. IF the request body of any request exceeds `MAX_BODY_BYTES` (default 1,024), THEN THE Worker SHALL stop reading the body, respond with HTTP 413 and the Error_Code `PAYLOAD_TOO_LARGE`, and start no Run.
3. IF the total size of the request headers exceeds 8 KiB, THEN THE Worker SHALL reject the request with HTTP 431 or close the connection, and start no Run.
4. THE Worker SHALL close a connection that has not completed its request headers within 10 seconds and a request body within 10 seconds of the headers.
5. THE Worker SHALL respond to `GET /entries`, `GET /entries/:entryId/report`, `GET /seances/:id`, `GET /seances/:id/events`, `GET /healthz`, and `GET /readyz` only for the method `GET` (and `OPTIONS` for preflight where Requirement 13 applies), and for `POST /seances` only for the method `POST`.
6. THE Worker SHALL ignore the query string of every route and SHALL NOT use any query parameter as an input of a Run.
7. THE Worker SHALL validate every path parameter against its pattern (Entry_Id `^[a-z0-9]+(-[a-z0-9]+)*$`, Run_Id `^[0-9a-f]{32}$`) before using it in a lookup.
8. FOR ALL request bodies up to `MAX_BODY_BYTES`, the Worker SHALL either start a Run for exactly one Entry in the Entry_Catalogue or return an Error_Body, and SHALL NOT throw an unhandled exception (robustness property).

### Requirement 12: Rate limiting and daily budget

**User Story:** As the Exhume maintainer, I want per-client limits and a daily cap on runs, so that the demo cannot be abused and the shared CPU is not exhausted.

#### Acceptance Criteria

1. THE Worker SHALL identify the Client_IP from the `Fly-Client-IP` header WHERE `TRUST_FLY_CLIENT_IP` is `true` (default `true` in the Fly deployment), and from the remote socket address otherwise.
2. THE Worker SHALL apply a request limit of `RATE_LIMIT_REQUESTS_PER_MINUTE` (default 120) requests per Client_IP per rolling 60 seconds to every route except `GET /healthz`.
3. THE Worker SHALL apply a start limit of `RATE_LIMIT_STARTS_PER_HOUR` (default 5) Runs per Client_IP per rolling 3,600 seconds, counting only requests that created a Run.
4. THE Worker SHALL apply a global limit of `DAILY_RUN_BUDGET` (default 24) started Runs per UTC day, across all clients.
5. IF a request exceeds a limit of criteria 2 to 4, THEN THE Worker SHALL respond with HTTP 429, the Error_Code `RATE_LIMITED`, `error.details.scope` set to `ip-requests`, `ip-starts`, or `global-daily` as applicable, and a `Retry-After` header of at least 1 second naming the seconds until the limit allows the request.
6. THE Worker SHALL distinguish the Busy_Response from the Rate_Limit_Response by `error.code` (`BUSY` versus `RATE_LIMITED`), and SHALL NOT include the Cached_Report in a Rate_Limit_Response.
7. WHEN a request exceeds more than one limit, THE Worker SHALL report the scope in this order of precedence: `ip-requests`, `ip-starts`, `global-daily`.
8. WHEN a valid `POST /seances` request meets the Busy_Response condition and no rate limit is exceeded, THE Worker SHALL respond with the Busy_Response and SHALL NOT count the request toward `ip-starts` or `global-daily`.
9. THE Worker SHALL evaluate the checks of a `POST /seances` request in this order: CORS, `ip-requests` limit, method, content type, body size and validation, `ip-starts` limit, `global-daily` budget, busy check, start.
10. THE Worker SHALL hold rate-limit counters in memory only, so that a restart resets them, and SHALL bound the memory used by the counters to a fixed number of tracked Client_IPs (default 10,000), discarding the least recently seen first.
11. FOR ALL sequences of requests from one Client_IP within one window, the number of requests that receive a response other than `RATE_LIMITED` for the same scope SHALL NOT exceed the configured limit (rate-limit invariant).

### Requirement 13: CORS

**User Story:** As the maintainer of the web app, I want only the web app's origin to call the API from a browser, so that other sites cannot embed the demo.

#### Acceptance Criteria

1. THE Worker SHALL read the allowed origins from the environment variable `ALLOWED_ORIGIN`, as one origin or a comma-separated list of origins, each in the form `scheme://host[:port]` without a path, and SHALL use `http://localhost:3000` WHEN `ALLOWED_ORIGIN` is missing or empty (the default for development and the initial deployment).
2. IF `ALLOWED_ORIGIN` contains `*` or contains an entry that is not a valid origin, THEN THE Worker SHALL exit with a non-zero status at startup and print the name of the invalid variable.
3. WHEN a request carries an `Origin` header that equals one of the allowed origins by exact string comparison, THE Worker SHALL set `Access-Control-Allow-Origin` to that origin and `Vary: Origin` on the response.
4. WHEN an `OPTIONS` preflight request carries an allowed `Origin` and `Access-Control-Request-Method` of `GET` or `POST`, THE Worker SHALL respond with HTTP 204, `Access-Control-Allow-Methods: GET, POST, OPTIONS`, `Access-Control-Allow-Headers: Content-Type, Last-Event-ID`, and `Access-Control-Max-Age: 600`.
5. IF a request carries an `Origin` header that is not an allowed origin, THEN THE Worker SHALL respond with HTTP 403 and the Error_Code `CORS_ORIGIN_NOT_ALLOWED`, SHALL set no `Access-Control-*` header, and SHALL start no Run.
6. THE Worker SHALL NOT set `Access-Control-Allow-Credentials` and SHALL NOT use the value `*` in any `Access-Control-Allow-*` header.
7. THE Worker SHALL set `Access-Control-Expose-Headers: Retry-After` on responses to allowed origins.
8. WHEN a request carries no `Origin` header, THE Worker SHALL process the request without CORS headers, because CORS limits browsers only and every other protection of this document applies to such requests.
9. THE release procedure SHALL add the production Vercel origin to `ALLOWED_ORIGIN` by configuration when the web app is deployed, and SHALL add no preview-deployment origin and no wildcard.

### Requirement 14: Sandbox and process isolation

**User Story:** As the Exhume maintainer, I want the process that runs forge to be locked down, so that a defect in a generated test or a cheatcode cannot damage the server or leak anything.

#### Acceptance Criteria

1. THE Worker process and every `forge`, `solc`, and shell descendant of a Run SHALL run as a user with a non-zero user id and a non-zero group id.
2. THE Sandbox SHALL deny write access, for the user of criterion 1, to every path except `DATA_DIR`, `RUN_TMP_ROOT`, and the temporary directories that the runtime requires, so that an attempt to create a file under `/app`, `/opt`, or `/usr` fails with an error (read-only file system or permission denied).
3. THE Worker image SHALL enforce criterion 2 through the non-root user and through file ownership and permissions (every path of the image owned by root and without write permission for others, and only `DATA_DIR` and `RUN_TMP_ROOT` owned by the non-root user), because a Fly Machine has a writable root file system backed by an ephemeral overlay, and SHALL additionally mount the root file system read-only WHERE the Fly runtime supports it.
4. THE design SHALL decide whether `DATA_DIR` and `RUN_TMP_ROOT` are tmpfs mounts or writable directories on the root file system, and SHALL account for the memory use of tmpfs against the 512 MB of RAM WHERE tmpfs is chosen.
5. THE Worker SHALL create each Run_Directory with the permission mode `0700`, under `RUN_TMP_ROOT`, with a name that contains no request data.
6. THE Worker SHALL limit the size of each Run_Directory to `RUN_DISK_LIMIT_MB` (default 256, Assumption A5).
7. THE Process_Runner SHALL start every `forge` process with an environment built from an allow-list of variable names (at least `PATH`, `HOME`, `SEANCE_FORGE_STD_DIR`, and `LANG`) and with no other variable, so that no variable of the Worker environment other than the allow-list reaches the processes of a Run.
8. THE Fly_App SHALL be deployed with zero Fly secrets, and THE Worker SHALL read no credential, token, or key from the environment or from a file.
9. THE Worker SHALL NOT write the value of any environment variable to a log, an HTTP response, or the Run_Directory.
10. THE Worker SHALL launch `forge` only through the Séance_Engine and the Process_Runner, the Séance_Engine passes `--offline`, and THE Worker SHALL NOT configure any RPC URL, fork URL, or Etherscan key for a Run.
11. WHERE the Fly runtime permits an unprivileged process to create a network namespace without interfaces, THE Process_Runner SHALL start every `forge` process of a Run in such a namespace, so that an outbound connection attempt from a `forge` descendant fails.
12. THE Process_Runner SHALL start each `forge` process with `oom_score_adj` set to 1000, so that the kernel out-of-memory killer ends `forge` before the Worker process, and SHALL apply no memory or address-space ceiling to a `forge` process. This criterion is verifiable by a test that starts a process through the Process_Runner and reads `/proc/<pid>/oom_score_adj`, which must contain 1000.
13. THE Process_Runner SHALL limit each Run to a process count of `RUN_MAX_PIDS` (default 512) and an open file count of `RUN_MAX_FILES` (default 1,024), because RLIMIT_NPROC counts every thread of the user (uid 10001), including the Node threads of the Worker itself and the thread pools of `forge`, so that a lower ceiling would end a healthy Run, and THE Worker SHALL terminate the Run with the Error_Code `SEANCE_FAILED` WHEN one of these ceilings is exceeded.
14. THE Worker SHALL keep the Worker process alive and responsive for cached-report requests WHILE a `forge` process of a Run is terminated by the kernel out-of-memory killer or for exceeding a ceiling of criterion 13, and SHALL end that Run with `failed` and the Error_Code `SEANCE_FAILED` or the Séance_Engine error code of the failure.
15. THE Process_Runner SHALL start every `forge` process through a fixed `bash -c` wrapper script (spawned as `/bin/bash`, constant script text, no interpolation of request data) that sets `oom_score_adj` to 1000, sets the process-count and open-file ulimits of criterion 13, and then replaces itself with `forge` by `exec`, and SHALL pass the `forge` subcommand and its arguments to the wrapper as discrete positional parameters and never concatenate them into a command string.
16. THE Process_Runner SHALL accept as the `forge` subcommand of the wrapper only `build` or `test`, generated by the Séance_Engine, and SHALL reject any other subcommand without starting a process.
17. THE Worker SHALL pass no request-derived value to the wrapper, to the positional parameters of the wrapper, or to the environment of the wrapper, and SHALL start every other child process with an argument array and no shell.

### Requirement 15: Foundry configuration safety

**User Story:** As the Exhume maintainer, I want the generated Foundry project to forbid shell access and wide file access explicitly, so that the cheatcode risk is closed by configuration and not by default.

#### Acceptance Criteria

1. THE Séance_Engine foundry.toml renderer SHALL write `ffi = false` explicitly in the generated `foundry.toml` (a dependency on the seance-engine spec, accepted by the maintainer: the renderer currently writes `fs_permissions` and no `ffi` key).
2. THE generated `foundry.toml` SHALL keep `fs_permissions = [{ access = "read", path = "./out" }, { access = "read-write", path = "./seance-out" }]` and SHALL add no other path or broader access.
3. THE Worker SHALL fail a Run with the Error_Code `SEANCE_FAILED` before launching `forge test` WHEN the generated `foundry.toml` of the Run does not contain `ffi = false` or contains an `fs_permissions` value other than that of criterion 2.
4. THE Worker SHALL NOT pass the `--ffi` option, and SHALL NOT set the environment variable `FOUNDRY_FFI`, for any `forge` process.
5. THE Worker SHALL run the Séance_Engine with `graveyardRoot` unset, so that the Séance_Engine writes no report into the graveyard directory.
6. THE Worker SHALL set `keepTempOnFailure` to `false` for every Run, so that no failed Run keeps its Run_Directory.

### Requirement 16: Timeout, termination, and cleanup

**User Story:** As the Exhume maintainer, I want every run to end and leave nothing behind, so that the one-run-at-a-time service cannot get stuck or fill the disk.

#### Acceptance Criteria

1. THE Worker SHALL set the per-Run timeout to `SEANCE_TIMEOUT_SECONDS` (default 300) and SHALL pass it to the Entry_Point as the Deadline that covers `forge build`, the Discovery_Phase, the Witness_Phase, and the Replay_Phase.
2. IF the value of `SEANCE_TIMEOUT_SECONDS` is not an integer from 30 to 600, THEN THE Worker SHALL exit with a non-zero status at startup and print the name of the variable.
3. IF a Run has not reached a Terminal_Status within `SEANCE_TIMEOUT_SECONDS` + 10 seconds, THEN THE Worker SHALL, through the Process_Runner, send SIGTERM to the process group of every `forge` process of the Run, SHALL send SIGKILL to each such process group that still exists 3 seconds later, SHALL set the Run_Status to `failed` with the Error_Code `SEANCE_FAILED`, and SHALL remove the Run_Directory.
4. WHEN the Deadline is reached during `forge build` or the Discovery_Phase, THE Worker SHALL report the Run as `timed-out` with the Error_Code `TIMEOUT` as defined in Requirement 10, and SHALL accept new Runs within 15 seconds after the Deadline.
5. THE Process_Runner SHALL start every `forge` process of a Run in its own process group, so that terminating the group terminates every descendant.
6. THE Worker SHALL remove the Run_Directory of a Run WHEN the Run reaches any Terminal_Status, including the Run_Statuses `failed` and `timed-out`.
7. IF the removal of a Run_Directory fails, THEN THE Worker SHALL log the failure, retry the removal at most 3 times with an interval of 1 second, and remove the directory during the startup sweep of criterion 9 WHEN it still exists.
8. WHEN the Worker receives SIGTERM or SIGINT, THE Worker SHALL stop accepting new connections, send SIGTERM and then, after 3 seconds, SIGKILL to the process group of every `forge` process of the Active_Run, mark the Active_Run as `failed` with the Error_Code `SHUTTING_DOWN`, send the `done` event to connected clients, remove every Run_Directory, and exit within `SHUTDOWN_GRACE_SECONDS` (default 10).
9. WHEN the Worker starts, THE Worker SHALL remove every entry under `RUN_TMP_ROOT` that was not created by the current process, and SHALL log the number of removed entries.
10. WHEN the Worker process exits through an uncaught exception, THE Worker SHALL attempt to terminate the process groups of the Active_Run and remove its Run_Directory before exiting with a non-zero status.
11. FOR ALL Runs that reach a Terminal_Status, the Run_Directory of the Run SHALL NOT exist 30 seconds after the Terminal_Status (cleanup property).
12. THE Worker SHALL keep no `forge` process running WHILE no Run is active, verified by a process listing after every Run in the Smoke_Test.

### Requirement 17: Health, readiness, and shutdown signals

**User Story:** As an operator, I want health and readiness endpoints, so that Fly.io can check the service and I can see why it is not ready.

#### Acceptance Criteria

1. WHEN a client sends `GET /healthz`, THE Worker SHALL respond with HTTP 200 and a JSON object with the fields `status` (`ok`), `uptimeSeconds`, `version` (the release identifier of the image), and `busy` (boolean), as long as the Worker process can accept connections.
2. WHEN a client sends `GET /readyz` and every readiness check passes, THE Worker SHALL respond with HTTP 200 and `{ "ready": true, "checks": { ... } }`.
3. IF any readiness check fails, THEN THE Worker SHALL respond to `GET /readyz` with HTTP 503, the Error_Code `NOT_READY`, and in `error.details.checks` the name and result of each check, without file paths or output of external processes.
4. THE Worker SHALL define the readiness checks `config` (environment valid), `forge` (`forge --version` reports 1.5.1), `solc` (versions 0.4.19 and 0.8.28 installed), `forgeStd` (the forge-std directory exists), `graveyard` (the inputs of every Entry load), `dataDir` (writable), `runTmpRoot` (writable), and `reports` (every Entry has a valid Cached_Report).
5. WHEN the Worker has received SIGTERM or SIGINT, THE Worker SHALL respond to `GET /readyz` with HTTP 503 until the process exits.
6. THE Worker SHALL answer `GET /healthz` and `GET /readyz` without starting a `forge` process other than the single `forge --version` check that runs at startup.
7. THE Worker SHALL answer `GET /healthz` within 1 second WHILE a Run is active.

### Requirement 18: Logging

**User Story:** As an operator, I want one log line per run and per request, so that I can see what the service did without reading request bodies or secrets.

#### Acceptance Criteria

1. THE Worker SHALL write logs to standard output as one JSON object per line, with the fields `ts` (ISO 8601 UTC), `level`, and `msg`.
2. WHEN a Run reaches a Terminal_Status, THE Worker SHALL write exactly one log line with `msg` = `run` and the fields `runId`, `entryId`, `durationMs`, `outcome` (`succeeded`, `failed`, or `timed-out`), `errorCode` (or null), `calls`, `counts`, `firstExorcismFuzzOrdinal`, `acceptance` (`passed`, `failed`, or `not-evaluated`), and `cachedReportUpdated`.
3. WHEN a request completes, THE Worker SHALL write one access log line with `msg` = `request` and the fields `method`, `route` (the route pattern, such as `/seances/:id`, not the concrete path), `status`, and `durationMs`.
4. THE Worker SHALL NOT write a request body, a response body, a request header value other than `Origin` and `User-Agent` length, a query string, or an environment variable value to any log line.
5. WHERE `LOG_CLIENT_IP` is `true` (default `false`), THE Worker SHALL add the field `ip` to the access log line, and WHEN `LOG_CLIENT_IP` is `false`, THE Worker SHALL write no Client_IP to any log line.
6. WHEN the Séance_Engine returns an error, THE Worker SHALL write one log line at level `error` with the Run_Id, the engine Error_Code, and the engine message truncated to 2,000 ASCII characters, and SHALL write the engine `details` only WHEN they contain no `tempDir` value.
7. THE Worker SHALL write a log line with `msg` = `startup` that lists the values of the non-secret configuration variables, the version of the image, and the result of each readiness check.
8. THE Worker SHALL write a log line for each of these events: `busy-rejected`, `rate-limited` (with scope), `acceptance-failed` (with failed condition names), `run-killed` (reason: `deadline-backstop`, `memory` for a `forge` process that ended by SIGKILL not sent by the Worker, `pids`, `shutdown`), `cleanup-failed`, `startup-sweep` (count), `seed-invalid` (Entry_Id and failed conditions), and `cached-report-updated` (Entry_Id and Run_Id).
9. THE Worker SHALL write the log lines of this requirement to standard output and standard error only, and SHALL write no log file to the Machine file system.

### Requirement 19: Configuration

**User Story:** As an operator, I want all settings in environment variables with documented defaults, so that I can deploy and tune the service without code changes.

#### Acceptance Criteria

1. THE Worker SHALL read these environment variables: `PORT` (default 8080), `ALLOWED_ORIGIN` (default `http://localhost:3000`), `GRAVEYARD_DIR` (default `/app/graveyard`), `DATA_DIR` (default `/data`), `RUN_TMP_ROOT` (default `/tmp/exhume-runs`), `SEANCE_TIMEOUT_SECONDS` (default 300), `SHUTDOWN_GRACE_SECONDS` (default 10), `MAX_BODY_BYTES` (default 1,024), `RATE_LIMIT_REQUESTS_PER_MINUTE` (default 120), `RATE_LIMIT_STARTS_PER_HOUR` (default 5), `DAILY_RUN_BUDGET` (default 24), `SSE_MAX_CONNECTIONS` (default 20), `SSE_MAX_PER_IP` (default 3), `RUN_RETENTION_MINUTES` (default 60), `MAX_RETAINED_RUNS` (default 20), `RUN_DISK_LIMIT_MB` (default 256), `RUN_MAX_PIDS` (default 512), `RUN_MAX_FILES` (default 1,024), `TRUST_FLY_CLIENT_IP` (default `true` in the Fly deployment), and `LOG_CLIENT_IP` (default `false`).
2. WHEN the Worker starts, THE Worker SHALL validate every variable of criterion 1 against its type and range, and SHALL exit with a non-zero status and a message that names the invalid variable WHEN a value is invalid.
3. THE Worker SHALL NOT print the value of `ALLOWED_ORIGIN` or any other variable in an error message other than the variable name and the expected format.
4. THE Worker SHALL document each variable, its default, its range, and the Requirement it serves in the README of `worker/`.
5. THE Worker SHALL treat a missing optional variable as the documented default and SHALL treat an empty string as missing.
6. THE Worker SHALL NOT read any configuration from the request.

### Requirement 20: Image and Fly.io deployment

**User Story:** As the Exhume maintainer, I want one reproducible image and one Fly.io configuration, so that I can deploy and roll back the service with documented commands.

#### Acceptance Criteria

1. THE Worker image SHALL be built for linux/amd64 from the Dockerfile of the `exhume-seance` image (`engine/test/docker/Dockerfile.seance`) or a derived Dockerfile in `worker/`, and SHALL contain Node 24, pnpm 11.25.0, Foundry 1.5.1, solc 0.4.19 and 0.8.28 installed, and forge-std at `/opt/forge-std`.
2. THE Worker image SHALL use the Worker server as its entrypoint and SHALL NOT use the CLI of the Séance_Engine as its entrypoint.
3. THE Worker image SHALL set a non-root `USER` with a numeric user id, and SHALL make `forge`, the installed solc binaries, and forge-std readable and executable for that user.
4. THE Worker image SHALL contain the directory `graveyard/bec/` and the Seed_Reports, and SHALL NOT contain the `.git` directory, `.env` files, or credentials.
5. THE Fly_App SHALL have a `fly.toml` in `worker/` that defines the application name, `primary_region = "iad"`, an HTTP service with `internal_port` equal to `PORT`, `force_https = true`, `auto_start_machines = true`, `auto_stop_machines = "off"`, and `min_machines_running = 1`, an HTTP health check on `/healthz` with a `grace_period` of at least 90 seconds, the Machine size `shared-cpu-1x` with 512 MB of memory, and `swap_size_mb = 512`.
6. THE Fly_App SHALL run exactly one Machine in one region, because the single-run state of Requirement 5 is held in the memory of one process.
7. THE release procedure SHALL deploy with `fly deploy --ha=false`, so that `fly deploy` does not create a second Machine.
8. THE release procedure SHALL document the commands to build, deploy, set the environment variables (non-secret, in `fly.toml`), check the deployed version through `GET /healthz`, run the Smoke_Test, and roll back to the previous release.
9. WHEN a release is deployed, THE release procedure SHALL wait 30 minutes after the Machine reports ready, so that the Burst_Balance builds up for two back-to-back séances (about 30 CPU seconds each, and 15 minutes of idle earns about 56 seconds of balance), SHALL then run the full Smoke_Test of Requirement 24 against the deployed URL, and SHALL record the result with the version.
10. THE Fly_App SHALL expose the Worker only over HTTPS on the Fly-provided hostname, and SHALL NOT allocate a dedicated IPv4 address.
11. THE Worker image SHALL start, and report `ready` on `/readyz`, within 60 seconds of the start of the Machine, including a start on an exhausted Burst_Balance (Assumption A4).
12. THE Worker image SHALL contain the Worker, together with the Séance_Engine code it imports, as plain JavaScript produced at image build (by esbuild or the TypeScript compiler) and started with `node`, SHALL include the Solidity templates and JSON schemas that the Séance_Engine reads at run time, and SHALL contain no `tsx` or other TypeScript loader at run time, so that startup is cheap on a throttled CPU.
13. THE Worker runtime image SHALL install `forge`, the solc binaries (installed with svm), and forge-std so that the non-root user (uid 10001) can read and execute them and cannot write them.
14. THE Worker runtime image SHALL set `HOME=/home/exhume`, and THE Process_Runner environment allow-list of Requirement 14 criterion 7 SHALL pass that same `HOME` value, so that `forge` finds the svm solc binaries installed for the non-root user.
15. THE image build SHALL fail WHEN `forge build` or `forge test` fails when run as uid 10001 on a fixture project in the runtime image.
16. THE image build SHALL fail WHEN `dist/templates/Handler.sol` or any other Solidity template that the Séance_Engine reads at run time is missing from the bundle output.
17. THE image build SHALL bundle the JSON schemas that the Séance_Engine reads (the Report_Schema and the autopsy schema) into the JavaScript bundle and SHALL NOT copy the schema files into the image as separate files.
18. THE `[build]` section of `worker/fly.toml` SHALL set `dockerfile = "Dockerfile"` and `ignorefile = "Dockerfile.dockerignore"`, because Fly Machine builds resolve `dockerfile` and `ignorefile` relative to the folder of the TOML file.
19. THE release procedure SHALL run every deploy from the repository root as `fly deploy . --config worker/fly.toml --ha=false --build-arg WORKER_VERSION=$(git rev-parse --short HEAD)`, so that the build context contains `graveyard/` and `engine/`.
20. IF the image push of a deploy shows no progress for more than 10 minutes, THEN THE release procedure SHALL instruct the maintainer to cancel the deploy and run the same command again, because a retry with the builder cache finished in about 1 minute after a first deploy hung for over 30 minutes after the message `pushing layer`.
21. THE maintainer SHALL run every `fly` command (create app, deploy, ssh, destroy, and any other), and THE automation harness SHALL NOT run `fly`, and THE release procedure SHALL give the exact command line for each `fly` step.

### Requirement 21: Always-on Machine and restarts

**User Story:** As the Exhume maintainer, I want the Machine to stay on and to recover cleanly from restarts, so that séances run at full CPU speed and the cached report is never corrupted.

#### Acceptance Criteria

1. THE Fly_App SHALL keep the Machine started at all times, by `auto_stop_machines = "off"` and `min_machines_running = 1`, so that no Fly Proxy auto-stop ends an Active_Run or resets the Burst_Balance.
2. THE release procedure SHALL verify after each deploy, with `fly config show` and `fly machine status`, that auto-stop is off, that one Machine runs, and that the Machine size is `shared-cpu-1x` with 512 MB.
3. IF the Machine restarts (deploy, crash, or host migration) while a Run is active, THEN THE Worker SHALL leave every Cached_Report on disk unchanged, SHALL lose the Run record, answer `GET /seances/:id` for that Run with HTTP 404 and `RUN_NOT_FOUND`, and SHALL remove the orphaned Run_Directory at the next startup under Requirement 16 criterion 9.
4. WHEN the Machine has restarted, THE Worker SHALL serve the Seed_Reports through `GET /entries` and `GET /entries/:entryId/report` as soon as `/readyz` reports ready.
5. WHEN a Run starts within the first minutes after a Machine start, THE Worker SHALL run it on the Burst_Balance that is available and SHALL NOT treat throttling as an error, so that such a Run may end with `timed-out` and the Error_Code `TIMEOUT`, and the Cached_Report remains unchanged.
6. THE README and the release procedure SHALL state that the first séance after a restart or deploy may be throttled because the Burst_Balance resets, and that the full Smoke_Test follows the 30-minute wait of Requirement 20 criterion 9.
7. THE Worker SHALL answer a request that arrives during startup, before readiness, with HTTP 503 and the Error_Code `NOT_READY` and a `Retry-After` header, and SHALL NOT start a Run before readiness.

### Requirement 22: Cost constraint

**User Story:** As the Exhume maintainer, I want the service to cost nothing beyond Fly.io's free allowance until 29 Jan 2027, so that the demo stays free to use without a paid plan.

#### Acceptance Criteria

1. THE Fly_App SHALL be deployed in an organization that is assumed to be on the Fly.io Free plan with a payment card on file (Assumption A6), and THE release procedure SHALL record which free mechanism applies, because the fixed Machine price of Requirement 20 criterion 5 fits both the Free plan and the existing-organization waiver.
2. THE Fly_App SHALL use no Fly.io resource that adds a fixed charge beyond the Machine, specifically no volume, no dedicated IPv4 address, no static egress IP, no Managed Postgres, no extension, and no more than one Machine.
3. THE design document SHALL contain a monthly cost estimate for the Fly_App computed from the Fly.io published prices at the date of the design, with a line for each of Machine compute (fixed price of the 512 MB `shared-cpu-1x` Machine in `iad`), outbound data transfer, and total, and SHALL contain no auto-stop scenario.
4. THE total of the estimate of criterion 3 SHALL NOT exceed the Monthly_Cost_Ceiling of $4.00, so that a margin of at least $1.00 remains below the $5 limit of the Free plan.
5. THE estimate of criterion 3 SHALL assume the Machine runs for 30 days without stopping and 5 GB of outbound data transfer, and SHALL use a report size of about 4 KB per response.
6. THE Worker SHALL enforce the `DAILY_RUN_BUDGET` of Requirement 12, which bounds the CPU load of the Machine and does not change the bill, because the Machine compute price is fixed.
7. THE release procedure SHALL document how to check the month-to-date bill on the Fly.io Billing page, and SHALL require that check at least once per week until the Service_End_Date, because Fly.io states that it does not support billing alerts, and the Free plan emails the owner only when $1 or less of the monthly $5 is left.
8. THE release procedure SHALL document the action to take WHEN the month-to-date bill exceeds the expected fixed accrual ($3.69 multiplied by the elapsed days of the month divided by 30) by more than $0.50: investigate outbound data transfer, set `DAILY_RUN_BUDGET` to 0 (serving cached reports only) and deploy, or stop the Machine.
9. IF the usage of the organization exceeds $5 in a month, THEN THE operator SHALL expect that Fly.io moves the organization to Pay As You Go and bills the whole month, and THE release procedure SHALL state that consequence.
10. THE Fly_App SHALL use the 512 MB `shared-cpu-1x` Machine only, and SHALL NOT use a 1 GB Machine (about $6.70 per 30 days, above the Monthly_Cost_Ceiling) without an explicit decision of the maintainer.

### Requirement 23: Availability constraint

**User Story:** As a hackathon judge or visitor, I want the demo to answer whenever I open it until 29 Jan 2027, so that the project can be evaluated after the 3 Dec 2026 submission deadline.

#### Acceptance Criteria

1. THE Fly_App SHALL remain deployed and reachable on its Fly-provided hostname from the release of the Worker until the Service_End_Date, with no scheduled shutdown.
2. WHILE the Machine is started and no Run is active, THE Worker SHALL answer `GET /entries` and `GET /entries/:entryId/report` with HTTP 200 within 500 ms for at least 95 percent of 100 sequential requests from a client in the same Fly region (Assumption A4).
3. WHEN the Machine has restarted, THE Worker SHALL answer `GET /entries` and `GET /entries/:entryId/report` with HTTP 200 within 60 seconds of the start of the Machine (Assumption A4).
4. WHILE a Run is active, THE Worker SHALL answer `GET /entries` and `GET /entries/:entryId/report` within 1,000 ms for at least 95 percent of 100 sequential requests (Assumption A4).
5. THE design document SHALL state the time from Machine start to `ready` measured on the deployed Machine, as the median and maximum of 5 restarts with `fly machine restart`, and SHALL state whether the time meets criterion 3.
6. THE operator SHALL run the Smoke_Test read-only subset (Requirement 24 criteria 1 to 4) against the deployed URL every 6 hours until the Service_End_Date, using a GitHub Actions `schedule` workflow in this repository (outside the Fly_App), and SHALL record each result in the workflow run history.
7. THE release procedure SHALL document, as a step with a date, that GitHub disables scheduled workflows after 60 days without repository activity, that 3 Dec 2026 to 29 Jan 2027 is 57 days, and that a commit must be pushed to the repository by 15 Jan 2027 so that the schedule stays enabled until the Service_End_Date.
8. IF a scheduled read-only probe fails twice in a row, THEN THE release procedure SHALL require the operator to check `fly status` and `fly logs`, and to redeploy or roll back within 24 hours.
9. THE Worker SHALL keep serving Cached_Reports WHEN the Séance_Engine, `forge`, or any Run fails, so that the cached-report endpoints do not depend on a successful Run.

### Requirement 24: Smoke and acceptance test of the deployment

**User Story:** As the Exhume maintainer, I want an executable test of the deployed service, so that I know the live demo shows the BEC exorcism and the planted bug before I submit.

#### Acceptance Criteria

1. THE Smoke_Test SHALL be an executable script in `worker/` that takes the base URL of a deployed Worker as its only required argument, prints one result line per step, and exits with status 0 only WHEN every step passes.
2. WHEN the Smoke_Test runs, THE Smoke_Test SHALL send `GET /healthz` and `GET /readyz` and require HTTP 200 on both.
3. WHEN the Smoke_Test runs, THE Smoke_Test SHALL send `GET /entries` and require both Entry_Ids with `lastReport.available` = `true`.
4. WHEN the Smoke_Test runs, THE Smoke_Test SHALL send `GET /entries/:entryId/report` for each Entry and require that each `report` validates against the Report_Schema.
5. WHEN the Smoke_Test runs the full mode, THE Smoke_Test SHALL send `POST /seances` with `{ "entryId": "bec" }`, require HTTP 202, open the Event_Stream of the Run, and require a `done` event with `status` = `succeeded` within `SEANCE_TIMEOUT_SECONDS` + 30 seconds.
6. WHEN the `done` event of the `bec` Run arrives, THE Smoke_Test SHALL require that the `report` satisfies the BEC acceptance conditions: `firstExorcismFuzzOrdinal` not null and at most 2,000, `counts["port-bug"]` equal to 0, and a shrunk (no `unshrunk` field) `exorcised` finding for `batchTransfer`.
7. WHEN the Smoke_Test runs the full mode, THE Smoke_Test SHALL then send `POST /seances` with `{ "entryId": "bec-planted" }`, follow the Event_Stream to `done`, and require `status` = `succeeded` and a `report` with at least one `port-bug` finding for `transferFrom` that is shrunk and has at most 3 preceding calls.
8. WHILE the Event_Stream of a Smoke_Test Run is open, THE Smoke_Test SHALL require at least one `phase` event, at least one `progress` event, and that the sequence of `phase` values follows the order `building`, `discovery`, `witness`, `replay`.
9. WHEN the Smoke_Test runs the full mode, THE Smoke_Test SHALL send a second `POST /seances` while the first Run is active, and SHALL require HTTP 429, `error.code` = `BUSY`, a `Retry-After` header, a `busy.runId` equal to the first Run_Id, and a `cachedReport.report` that validates against the Report_Schema.
10. WHEN the Smoke_Test runs the full mode, THE Smoke_Test SHALL send `POST /seances` with the body `{ "entryId": "does-not-exist" }`, with the body `{ "entryId": "bec", "legacySource": "x" }`, and with a body of 2,000 bytes, and SHALL require HTTP 400 `UNKNOWN_ENTRY`, HTTP 400 `INVALID_REQUEST`, and HTTP 413 `PAYLOAD_TOO_LARGE` respectively.
11. WHEN the Smoke_Test sends a request with the `Origin` header set to an origin that is not allowed, THE Smoke_Test SHALL require HTTP 403 and no `Access-Control-Allow-Origin` header, and WHEN it sends a preflight with the allowed origin, THE Smoke_Test SHALL require HTTP 204 and `Access-Control-Allow-Origin` equal to that origin.
12. THE Smoke_Test full mode SHALL stay within 2 × `SEANCE_TIMEOUT_SECONDS` + 120 seconds in total, and SHALL consume 2 Runs of the Daily_Run_Budget and 2 of the `RATE_LIMIT_STARTS_PER_HOUR` starts of its Client_IP.
13. THE Smoke_Test SHALL be runnable against a Worker started locally from the same image, so that it can be tested before deployment.
14. THE automated tests of the `worker/` package (vitest, with fast-check for the property criteria of this document) SHALL cover the pure logic of Run_Id generation, Progress derivation, rate limiting, Error_Body shape, SSE formatting, Cached_Report replacement, planting, Seed_Report validation, the mapping from `forge` argv to Run_Phase, and configuration parsing, without starting `forge`.
15. WHEN the release procedure runs the full mode after a deploy or a restart, THE release procedure SHALL start it no earlier than 30 minutes after the Machine reports ready, and WHEN the read-only subset runs (criteria 1 to 4), it MAY run at any time.

### Requirement 25: Documentation

**User Story:** As a developer of the web app and as an auditor, I want an API description with working examples, so that I can use the service without reading the source.

#### Acceptance Criteria

1. THE Worker package SHALL include a `worker/README.md` that documents every route of this document with its method, path, request body, response status codes, response body fields, and the Error_Codes that the route can return.
2. THE README SHALL include a `curl` example for each of these calls: `GET /entries`, `GET /entries/bec/report`, `POST /seances` for `bec`, `GET /seances/:id`, `GET /seances/:id/events` (with `curl -N`), and a Busy_Response.
3. THE README SHALL include a browser example that opens the Event_Stream with `EventSource` and handles the events `phase`, `progress`, `heartbeat`, and `done`.
4. THE README SHALL document the Busy_Response and the Rate_Limit_Response side by side, and SHALL state how a client distinguishes them by `error.code`.
5. THE README SHALL document the Sandbox (Requirement 14), the allow-list design (no user-supplied Solidity), and the reason for it (forge cheatcodes).
6. THE README SHALL document the configuration variables of Requirement 19, the deployment and rollback commands of Requirement 20, the always-on Machine and burst behaviour of Requirement 21, the cost estimate and billing procedure of Requirement 22, and the availability probe of Requirement 23.
7. THE README SHALL state that the Worker is a demonstration service with no authentication and no guarantee after the Service_End_Date.

### Requirement 26: Dependencies on the Séance_Engine

**User Story:** As the Exhume maintainer, I want the Worker's assumptions about the engine written down, so that an engine change cannot break the Worker unnoticed.

#### Acceptance Criteria

1. THE Worker SHALL call the Séance_Engine only through exports of `engine/src/seance/index.ts` (`runSeance`, `loadGraveyardInput`, `validateReport`, `parseReport`, `serializeReport`, `seanceReportSchema`, `checkBecAcceptance`, `SEANCE_ERROR_CODES`, and the types, including `ProcessRunner`), and SHALL NOT import from other engine files.
2. THE Séance_Engine SHALL export from `engine/src/seance/index.ts`, for the Worker, the functions `checkPlantedBugAcceptance`, `deriveSenderLegacyBalance`, `parseRecords`, and a planting function equal to `plantAllowanceBug`, because the first three are not exported from `index.ts` and `plantAllowanceBug` lives in `engine/test/seance/planted-bug.ts`.
3. THE Séance_Engine SHALL give `runBecAcceptance` an output root option that is separate from the graveyard input location, so that `runBecAcceptance` writes no file into the input graveyard (it currently writes to `<graveyardRoot>/bec`), and THE Worker SHALL pass a writable output root under `RUN_TMP_ROOT` WHERE it calls `runBecAcceptance`.
4. THE Worker SHALL treat the path `seance-out/records.jsonl` (`RECORDS_FILE`), the line format `RecordLine`, and the argv of the `forge build` and `forge test` invocations as an interface of the Séance_Engine, and the automated tests SHALL include a contract test that generates a project and checks that the Record_File exists at that path and parses under Requirement 8, and that the argv of each invocation maps to the Run_Phase of Requirement 8 criterion 16.
5. THE Worker SHALL locate the Run project directory as the single `exhume-seance-*` directory that the Entry_Point creates inside the Run_Directory passed as `tmpRoot`, because the Entry_Point does not return the project directory before completion.
6. THE Worker SHALL stop the `forge` processes of a Run through the Process_Runner that the Worker passes as `opts.runner` to the Entry_Point, inside the Worker process, because the Entry_Point accepts no AbortSignal, and SHALL NOT run the Séance_Engine in a child Node process, because that process would take about 100 MB of the 512 MB of RAM (Assumption A3).
7. THE Séance_Engine foundry.toml renderer SHALL write `ffi = false` as stated in Requirement 15 criterion 1.
8. THE automated tests SHALL assert that the Séance_Engine error codes in `SEANCE_ERROR_CODES` are a subset of the Error_Codes that the Worker maps in Requirement 10 (mapping completeness property).
9. THE Séance_Engine SHALL export from `engine/src/seance/index.ts` one helper that determines the Foundry replay tail boundary of a Record_File, SHALL use that helper inside `parseRecords`, and THE Worker SHALL use that same helper for Progress under Requirement 8 criterion 18.

### Requirement 27: Measurement-first deployment check

**User Story:** As the Exhume maintainer, I want the 512 MB always-on Machine proven to hold a BEC séance before any Worker code is written, so that I do not build on a size that cannot work.

#### Acceptance Criteria

1. THE Measurement_Run SHALL be the first task of the design phase and SHALL be completed before any Worker code is written.
2. WHEN the Measurement_Run starts, THE maintainer SHALL deploy the `measure` build target of criterion 9 to the throwaway Fly_App as a `shared-cpu-1x` Machine with 512 MB of memory and `swap_size_mb = 512` in region `iad`, as specified in criterion 10.
3. WHEN the Machine is deployed, THE maintainer SHALL wait at least 15 minutes, and SHALL then run the BEC séance once with the CLI of the Séance_Engine through `fly ssh console`.
4. THE Findings_File SHALL record, for the Measurement_Run, the wall time in seconds, the CPU seconds (user plus system, summed over the processes), the peak memory in MB, and the swap use in MB, together with the Machine uptime at the start of the run.
5. THE Findings_File SHALL record a time result of pass WHEN the wall time is at most 300 seconds and fail otherwise, and a memory result of pass WHEN no process was ended by the kernel out-of-memory killer and the peak memory plus the swap use is at most 1,024 MB, and fail otherwise.
6. IF the Findings_File records a fail result for time or memory, THEN THE maintainer SHALL stop the work, SHALL ask the user for a decision, and SHALL NOT select a 1 GB Machine or any other size on their own.
7. THE Measurement_Run SHALL be verifiable by the existence of the Findings_File with the four numbers of criterion 4 and the two results of criterion 5.
8. THE Fly_App used for the Measurement_Run SHALL be a throwaway app, and THE maintainer SHALL destroy it with `fly apps destroy` after the Findings_File is committed.
9. THE Measurement_Run SHALL use the `measure` build target of `worker/Dockerfile`, which contains the toolchain stage, `graveyard/bec`, and the Séance_Engine CLI bundled as `dist/cli.js` with the templates at `dist/templates/`, sets `USER exhume`, and defines no `ENTRYPOINT`.
10. THE Measurement_Run SHALL deploy that target with a throwaway `worker/fly.measure.toml` that defines no `http_service`, runs `sleep infinity`, and sets `swap_size_mb = 512`, the `shared-cpu-1x` size with 512 MB, and the region `iad`, and SHALL deploy with `fly deploy --ha=false`.
11. THE Measurement_Run SHALL run the BEC séance as uid 10001 (the non-root user) after the wait of 15 minutes of criterion 3.
12. THE Measurement_Run SHALL take the wall time and the user plus system CPU seconds from the bash `time` keyword, including child processes.
13. THE Measurement_Run SHALL take the memory figures from a sampling loop with an interval of 0.5 seconds that records the minimum of `MemAvailable` and the minimum of `SwapFree` from `/proc/meminfo`, together with the `VmHWM` of each `forge`, `solc`, and `node` process, and SHALL check `dmesg` for out-of-memory kills.
14. THE Measurement_Run SHALL NOT depend on `/sys/fs/cgroup/memory.peak`.
15. THE Measurement_Run SHALL verify, as uid 10001, that `forge`, the solc binaries, and forge-std are readable and executable and not writable, and that the templates exist at `dist/templates/`, and SHALL record the result in the Findings_File.

## Assumptions

- **A1**: The web app is not deployed yet. The initial `ALLOWED_ORIGIN` is `http://localhost:3000`. The production Vercel origin is added later by configuration. No preview deployment origin and no wildcard is allowed.
- **A2**: The Worker uses the Fly.io `Fly-Client-IP` header as Client_IP only behind the Fly Proxy, which sets that header.
- **A3**: The Séance_Engine has no progress callback and no cancellation. The Worker derives the Run_Phase from the argv of each `forge` invocation that its Process_Runner receives, reads aggregated counts from the Record_File, and terminates `forge` through the Process_Runner, in the Worker process.
- **A4**: The numeric availability thresholds (500 ms warm, 1,000 ms during a Run, 60 s from Machine start to ready) are proposals for review. The 6-hour probe interval is a decision (D12). The thresholds during a Run depend on the CPU share left to the Worker while `forge` runs, which the design must check.
- **A5**: The Run_Directory limit of 256 MB is a proposal that the design phase must check against the disk usage of a BEC séance and, if the directory is a memory-backed file system, against the 512 MB of RAM.
- **A6**: The Fly.io organization is new (Free plan: $5 of usage per month with a card on file, whole-month billing above $5). The always-on 512 MB price of $3.69 fits the Free plan and the existing-organization waiver alike. Which mechanism applies is not verified.
- **A7**: A BEC séance needs about 15 seconds of CPU on an Apple M4. The Measurement_Run (Requirement 27, result PASS) measured it on a Fly `shared-cpu-1x` (512 MB, 512 MB swap, `iad`, 1 vCPU, run at Machine uptime 953 s as uid 10001) at 30.4 CPU seconds and 40.1 seconds wall time, replacing the earlier estimate of 25 to 40 CPU seconds. Peak memory was 308 MB of 462 MB usable, swap was not used, `dmesg` showed no out-of-memory lines, and the report was valid (7,466 calls, 203 exorcised, 0 port bugs, `firstExorcismFuzzOrdinal` 50). The Burst_Balance of a new or restarted Machine is about 5 seconds, so a séance right after a start is throttled to 6.25% of a core once the balance is empty. Idle time of 15 minutes earns about 56 seconds of balance, so two back-to-back séances of the full Smoke_Test need about 30 minutes of idle time after a deploy or restart.

## Decisions

Answers of the maintainer to the open questions of the previous revision. Numbers follow the original question numbers. Questions 4 (keeping a run alive on a sleeping Machine) and 14 (health checks and auto-stop) no longer apply because the Machine is always on, and they are removed.

- **D1 Region**: `iad`.
- **D2 Machine**: `shared-cpu-1x`, 512 MB, `swap_size_mb = 512`, always on (`auto_stop_machines = "off"`, `min_machines_running = 1`, auto start on). Cost $3.69 per 30 days. Measurement-first check in Requirement 27, and no automatic fallback to 1 GB.
- **D3 Fly organization**: assumed new (Free plan), recorded as Assumption A6.
- **D5 Volume**: none. `DATA_DIR` is on the ephemeral root file system, and a Run's report survives until the next restart or deploy. Writable paths are limited to `DATA_DIR` and `RUN_TMP_ROOT`.
- **D6 Web app origin**: `ALLOWED_ORIGIN=http://localhost:3000` as default for development and the initial deployment. The Vercel production origin is added later by configuration. No preview deployments and no wildcard.
- **D7 SSE content**: aggregated only. No raw per-call record and no calldata is exposed.
- **D8 Run retention**: 60 minutes in memory, at most 20 finished Runs.
- **D9 Planted entry report**: the Seed_Report of `bec-planted` comes from one offline run in the `exhume-seance` Docker image, is stored in `worker/seeds/bec-planted.json`, and is validated at build and at startup. The `bec` Seed_Report is `graveyard/bec/seance-report.json` copied into the image.
- **D10 IP logging**: none by default. `LOG_CLIENT_IP` defaults to `false`.
- **D11 Rate limits**: 120 requests per minute per IP, 5 Run starts per hour per IP, a global Daily_Run_Budget of 24, and an external probe every 6 hours.
- **D12 Probe scheduler**: a GitHub Actions schedule in this repository, with the 60-day inactivity note of Requirement 23 criterion 7.
- **D13 Engine changes**: accepted. `ffi = false` in the foundry.toml renderer, the missing exports from `index.ts` (`checkPlantedBugAcceptance`, `deriveSenderLegacyBalance`, `parseRecords`, the planting function), and a separate output root for `runBecAcceptance`. The Worker uses a custom Process_Runner in its own process, with no child Node process.

Drafting choices made while applying the decisions (open to correction): the memory pass rule of Requirement 27 criterion 5 (no OOM kill and peak memory plus swap at most 1,024 MB); the health-check `grace_period` of at least 90 seconds and the 60-second readiness bound; the SIGTERM-then-SIGKILL gap of 3 seconds; the date 15 Jan 2027 for the repository commit; and the billing action threshold of $0.50 above the expected fixed accrual (a fixed $3.00 threshold would trigger in normal operation on an always-on Machine).

## Open questions

None.

## Pricing Facts

Checked against the Fly.io documentation on the date of the previous revision. Content was rephrased for compliance with licensing restrictions. The shared-CPU burst figures and the measured memory figures come from the maintainer and were not re-verified in this revision.

- [Free plan](https://docs.fly.io/about/free-plan.md): a new account gets $1 of credit without a card, valid for 7 days. With a card on file the personal organization gets $5 of usage every month. If usage exceeds $5, the organization moves to Pay As You Go and the whole month is billed at standard rates. Fly.io emails when $1 or less of the monthly $5 is left. `fly deploy` creates 2 Machines by default, and `--ha=false` creates 1.
- [Free waiver](https://docs.fly.io/about/free-waiver): bills under $5 are waived, but the waiver applies to existing personal organizations on Pay As You Go with a card. New organizations do not get the waiver.
- [Pricing](https://docs.fly.io/about/pricing.md): no monthly platform fee. `shared-cpu-1x` 512 MB is $3.69 per 30 days always on (Ashburn or Secaucus), 256 MB is $2.19, 1 GB is $6.70. Outbound data is $0.02 per GB in North America and Europe. Prices differ by region.
- Shared CPU (maintainer-reported): a new or restarted Machine has an initial Burst_Balance of about 5 seconds, is throttled to 6.25% of a core when the balance is empty, and accrues balance while idle up to 500 seconds.
- [Cost management](https://docs.fly.io/about/cost-management.md): Fly.io does not support billing alerts, and recommends budgeting for the always-on cost.
- Measured peak memory of a native BEC séance (maintainer-reported): solc 0.8.28 about 190 MB, Node tooling about 150 MB, forge about 80 MB, about 400 MB in total.
- Measured on the Fly Machine (Measurement_Run, maintainer-reported): peak memory 308 MB of 462 MB usable, swap not used, 30.4 CPU seconds, 40.1 seconds wall time.
