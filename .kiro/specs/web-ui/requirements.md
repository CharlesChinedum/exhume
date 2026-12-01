# Requirements Document

## Introduction

The Web_App is the `web/` package of Exhume: a small Next.js App Router site that shows the BEC (BeautyChain) entry and the planted-bug entry through the Exhume flow (graveyard, autopsy, resurrection, séance) and lets a visitor hold a live séance against the deployed séance worker at `https://exhume-worker.fly.dev`. The Web_App is a new pnpm workspace package. `web/` does not exist yet and `pnpm-workspace.yaml` lists only `engine` and `worker`.

**Deadline.** The Web_App must be built, deployed on Vercel, and tested by the end of 2 Dec 2026. The Kiroween 2026 submission deadline is 3 Dec 2026.

The page content comes from build-time files. The autopsy, the legacy source, the port, the diffs, and a first report are static data read from `graveyard/` and `worker/seeds/` at build time. The live parts (entry list, cached report refresh, séance run, progress) come from the worker API documented in `worker/README.md`, sections 3 to 6. The browser calls the worker directly.

The `bec-planted` Entry reuses the `bec` autopsy and `BecToken.sol` for its Autopsy step. Its Resurrection step shows the Golden_Port against the Planted_Port, which is the Golden_Port without the planted line.

The report view uses only fields of the engine report schema `engine/src/seance/schemas/seance-report.schema.json` (Report_Schema). The report counts classes under the keys `match`, `reason-modernised`, `exorcised`, and `port-bug`.

The worker is a demonstration service with no guarantee of availability after 29 Jan 2027, and its CORS allow-list must contain the Vercel production origin before the live features work from the browser. The Web_App therefore shows meaningful content when the worker is unreachable.

Out of scope: user-submitted contracts, accounts, any write to the worker other than `POST /seances`, a custom domain, Vercel preview origins, and running the autopsy or the codemod live.

## Glossary

- **Web_App**: The Next.js App Router application in `web/`, written in TypeScript strict mode, run on Node 24, tested with vitest, deployed on Vercel.
- **Worker**: The séance worker at the base URL in Worker_URL, specified in `.kiro/specs/seance-worker/requirements.md` and `worker/README.md`.
- **Worker_URL**: The value of the environment variable `NEXT_PUBLIC_WORKER_URL`.
- **Static_Only_Mode**: The mode of `next dev` when Worker_URL is unset: the Web_App sends no Worker request and shows the Static_Data content with the note that live séances are unavailable.
- **Entry**: One graveyard entry the Web_App shows. The Entry_Ids are `bec` and `bec-planted`.
- **Entry_Id**: The identifier of an Entry, as used in the Worker routes.
- **Planted_Entry**: The Entry `bec-planted`, a planted-bug demonstration.
- **Graveyard_Page**: The page at `/`.
- **Entry_Page**: The page at `/graveyard/[id]`.
- **Static_Data**: The build-time input files: `graveyard/bec/BecToken.sol` (Legacy_Source), `graveyard/bec/port.golden.sol` (Golden_Port), `graveyard/bec/autopsy.json` (Autopsy_File), `graveyard/bec/seance-report.json` (Bec_Report), and `worker/seeds/bec-planted.json` (Planted_Report).
- **Data_Loader**: The build-time code that reads and validates Static_Data and computes the Planted_Port.
- **Autopsy_File**: `graveyard/bec/autopsy.json`, a list of sites, each with `id`, `function`, `operator`, `operands` (each with `kind`, `name`, `type`), `location` (`file`, `line`, `column`), and `precondition` (each with `kind` and `hint`). Both Entries use this file.
- **Flagged_Line**: The `location.line` of an Autopsy_File site. For the single site `batchTransfer:cnt*_value` the value is 257, which is the line `uint256 amount = uint256(cnt) * _value;` of `BecToken.sol`.
- **Planted_Change**: The one-line change that the Worker applies to the Golden_Port for the Planted_Entry: the statement `allowed[_from][msg.sender] = allowed[_from][msg.sender] - _value;` (line 85 of `port.golden.sol`), the `transferFrom` allowance decrement, is removed together with its line.
- **Planted_Port**: The Golden_Port with the Planted_Change applied. The Data_Loader computes it with `plantAllowanceBug` from `engine/src/seance/planting.ts`.
- **Engine_Types**: The TypeScript types of the engine (for example the séance report type), imported into the Web_App with `import type` only.
- **Client_Bundle**: The JavaScript files that Next.js sends to the browser (`.next/static/**/*.js`).
- **Report_Schema**: `engine/src/seance/schemas/seance-report.schema.json`.
- **Report**: A séance report that validates against the Report_Schema.
- **Divergence_Class**: One of `match`, `reason-modernised`, `exorcised`, `port-bug`. The key is spelled as in the Report_Schema in all data. The display label of `port-bug` is `port bug`.
- **Finding**: One element of `exorcisms` or `portBugs` in a Report, with `function`, `classification`, `calldata`, `sender`, `value`, `precedingCalls`, optional `site`, and either `originalLength` (shrunk) or `unshrunk` with `unshrunkReason`.
- **Shrunk_Sequence**: For a Finding, the `precedingCalls` in order followed by the call described by the Finding itself.
- **Cached_Report**: The Report returned by `GET /entries/:id/report` in the field `report`, with `generatedAt` and `source`.
- **Run**: One séance started by `POST /seances`, identified by a Run_Id.
- **Run_Id**: The `id` of a 202 response of `POST /seances`, or the `busy.runId` of a Busy_Response.
- **Run_Status**: One of `running`, `succeeded`, `failed`, `timed-out`. The last three are terminal.
- **Run_Phase**: One of `building`, `discovery`, `witness`, `replay`.
- **Progress**: The `progress` object of `GET /seances/:id` and of the SSE event `progress` (`calls`, `fuzzCalls`, `counts`, `firstExorcismFuzzOrdinal`, and others).
- **Event_Stream**: The SSE response of `GET /seances/:id/events` with the events `phase`, `progress`, `heartbeat`, and `done`, read with the browser `EventSource`.
- **Run_State**: The pure state held by the Run_Tracker for one followed Run.
- **Run_Tracker**: The Web_App logic that maps Worker responses, Event_Stream events, and timer events to a Run_State, without any DOM or network access of its own.
- **Reconnect_Attempt**: One opening of a new Event_Stream after an Event_Stream error. A Reconnect_Attempt fails when the new Event_Stream raises an error before it opens. Reconnect delays are 2 s, 4 s, and 8 s for the first, second, and third Reconnect_Attempt.
- **Poll_Fallback**: The repeated `GET /seances/:id` request every 3 s that the Run_Tracker uses after 3 failed Reconnect_Attempts.
- **Busy_Response**: HTTP 429 with `error.code` `BUSY`, the object `busy`, the field `cachedReport`, and a `Retry-After` header.
- **Rate_Limit_Response**: HTTP 429 with `error.code` `RATE_LIMITED`, `error.details.scope`, and a `Retry-After` header. The scopes the Web_App words are `ip-requests`, `ip-starts`, and `global-daily`.
- **Not_Ready_Response**: HTTP 503 with `error.code` `NOT_READY` and a `Retry-After` header.
- **Live_Unavailable**: The condition in which a Worker request ends in a network failure (including a browser block caused by a missing CORS origin) or returns a response that does not parse as the documented shape, or in which a Not_Ready_Response persists after the one automatic repeat of Requirement 7.12, or in which a followed Run cannot be recovered under Requirement 7.8.
- **Fixed_Message_Table**: The Web_App table that maps each run error code to one fixed sentence, equal to `FIXED_MESSAGES` in `worker/src/errors.ts`.
- **Class_Explanation**: The one-line plain explanation of a Divergence_Class in Requirement 4.
- **Honesty_Statement**: The statement defined in Requirement 5.
- **Report_View**: The Web_App component that renders a Report, used by the Graveyard_Page fallback, the Entry_Page, and the live run result.
- **Séance step**: The third step of the Entry_Page, which holds the "Hold séance" button, the live Run display, and the Report_View.
- **Vercel_Project**: The Vercel project named `exhume` that hosts the Web_App.
- **Production_Host**: The stable production domain of the Vercel_Project. It is not a per-deployment URL and not a preview URL.
- **Release_Procedure**: The ordered deployment steps recorded in `.kiro/specs/web-ui/design.md`.

## Requirements

### Requirement 1: Graveyard page

**User Story:** As a smart contract developer, I want a list of the curated dead contracts with their key facts, so that I can pick one to inspect.

#### Acceptance Criteria

1. WHEN a visitor opens `/`, THE Graveyard_Page SHALL request `GET /entries` from the Worker.
2. WHEN `GET /entries` returns HTTP 200, THE Graveyard_Page SHALL list the entries in the order returned, each with `name`, `causeOfDeath`, `address`, `solcVersion`, and a link to `/graveyard/<id>`.
3. WHEN an entry of `GET /entries` has `lastReport.available` equal to `true`, THE Graveyard_Page SHALL show the four values of `lastReport.counts` labelled with their Divergence_Class labels.
4. WHEN an entry of `GET /entries` has `lastReport.available` equal to `false`, THE Graveyard_Page SHALL state that the entry has no cached report instead of showing counts.
5. IF the Worker answers 503 `NOT_READY`, a network failure occurs, or the response is not HTTP 200, THEN THE Graveyard_Page SHALL list the entries `bec` and `bec-planted` from Static_Data and SHALL show a note that live séances are unavailable.
6. WHILE the Graveyard_Page lists entries from Static_Data, THE Graveyard_Page SHALL show the counts of the Bec_Report for `bec` and the counts of the Planted_Report for `bec-planted`.
7. WHERE the entry has `plantedBugDemonstration` equal to `true`, THE Graveyard_Page SHALL label the entry as a planted-bug demonstration.

### Requirement 2: Entry page structure and Autopsy step

**User Story:** As a smart contract auditor, I want the autopsy finding shown next to the flagged source line, so that I can see what the autopsy found and where.

#### Acceptance Criteria

1. THE Entry_Page SHALL present three steps in this order: Autopsy, Resurrection, Séance.
2. WHEN an Entry_Page is requested for an Entry_Id other than `bec` or `bec-planted`, THE Web_App SHALL respond with HTTP 404.
3. THE Entry_Page for each Entry SHALL show, for each site of the Autopsy_File, the `function`, the `operator`, each operand with its `name` and `type`, and the `hint` of each `precondition`.
4. THE Entry_Page for each Entry SHALL show the Legacy_Source next to the Autopsy_File finding, with line numbers.
5. THE Entry_Page for each Entry SHALL highlight the Flagged_Line of each site of the Autopsy_File in the Legacy_Source, and SHALL mark the highlighted line with a visible text marker in addition to any colour.
6. THE Entry_Page for each Entry SHALL show the highlighted line 257 as the text `uint256 amount = uint256(cnt) * _value;`.
7. THE Entry_Page for `bec-planted` SHALL state in the Autopsy step that the autopsy and the legacy source shown are those of `bec`.

### Requirement 3: Resurrection step and planted change

**User Story:** As a smart contract auditor, I want to see exactly what the port changed, so that I can judge the resurrection for myself.

#### Acceptance Criteria

1. THE Entry_Page for `bec` SHALL show a diff of the Legacy_Source against the Golden_Port in which each added line, removed line, and unchanged line is identifiable by a text marker and not by colour alone.
2. FOR ALL pairs of texts (old, new), THE Web_App diff SHALL be such that the lines of old are exactly the unchanged lines plus the removed lines in order, and the lines of new are exactly the unchanged lines plus the added lines in order (diff reconstruction property).
3. THE Entry_Page for `bec-planted` SHALL show in the Resurrection step a diff of the Golden_Port against the Planted_Port, with the same line markers as Requirement 3.1, in which line 85 of the Golden_Port, `allowed[_from][msg.sender] = allowed[_from][msg.sender] - _value;` in `transferFrom`, is the only removed line.
4. THE Entry_Page for `bec-planted` SHALL label the entry as a planted-bug demonstration and SHALL state that the séance is expected to report a port bug.
5. THE Web_App SHALL compute the diffs and the Planted_Port at build time from Static_Data.
6. IF the Golden_Port does not contain the Planted_Change statement exactly once, THEN THE Data_Loader SHALL fail the build.
7. THE Data_Loader SHALL compute the Planted_Port by calling `plantAllowanceBug` from `engine/src/seance/planting.ts`.
8. THE Web_App SHALL NOT import `plantAllowanceBug` or any other engine value into code that runs in the browser.
9. THE Web_App diff SHALL compare lines after removing a trailing carriage return from each line, because the Legacy_Source has CRLF line endings and the Golden_Port has LF line endings.

### Requirement 4: Report view

**User Story:** As a smart contract auditor, I want a clear report of what the séance found, so that I can see which behaviours changed and which calls show it.

#### Acceptance Criteria

1. THE Report_View SHALL show for a Report the four values of `counts`, each labelled with the display label of its Divergence_Class (`match`, `reason-modernised`, `exorcised`, `port bug`) and the Class_Explanation of that class.
2. THE Report_View SHALL use these Class_Explanations: `match` is "Original and port behave the same."; `reason-modernised` is "Both revert, with different revert data."; `exorcised` is "The original succeeds; the 0.8 port reverts with Panic(0x11), an arithmetic overflow check."; `port-bug` is "Any other difference between original and port."
3. THE Report_View SHALL show a text label and a distinct symbol for each Divergence_Class, so that colour is never the only signal of a class.
4. THE Report_View SHALL show `totalCalls` and `firstExorcismFuzzOrdinal`.
5. WHEN `firstExorcismFuzzOrdinal` is `null`, THE Report_View SHALL state that no exorcism was found.
6. THE Report_View SHALL list each element of `exorcisms` with its `function`, its Shrunk_Sequence, and its `site`, where each call shows its `function`, `sender`, `value`, and `calldata`, and the `site` shows its `id` and `location.line` or, when `site` is `unattributed`, the text "unattributed".
7. THE Report_View SHALL list each element of `portBugs` with its `function`, its `differingFields`, and its Shrunk_Sequence.
8. WHERE a Finding has `unshrunk` equal to `true`, THE Report_View SHALL mark the Finding as not shrunk and SHALL show its `unshrunkReason`.
9. WHEN `exorcisms` or `portBugs` is empty, THE Report_View SHALL state that no findings of that kind exist.
10. FOR ALL Reports that validate against the Report_Schema, THE Report_View SHALL render without error and SHALL show each of the four `counts` values exactly as given in the Report.
11. THE Report_View SHALL read no field that is absent from the Report_Schema.

### Requirement 5: Honesty statement

**User Story:** As a smart contract auditor, I want to know which parts of the demo are hand-checked and which are live, so that I do not read a séance result as proof of an automated port.

#### Acceptance Criteria

1. THE Entry_Page SHALL show the Honesty_Statement within the Autopsy step and within the Resurrection step.
2. THE Honesty_Statement SHALL state that the BEC autopsy and the BEC port are hand-checked golden files.
3. THE Honesty_Statement SHALL state that the Worker runs no autopsy and no codemod on request.
4. THE Honesty_Statement SHALL state that only the séance runs live.

### Requirement 6: Séance step and live run

**User Story:** As a visitor, I want to hold a séance and watch it progress, so that I can see the original and the port compared live.

#### Acceptance Criteria

1. WHEN an Entry_Page opens, THE Séance step SHALL show the Static_Data Report of the Entry at once, with its counts, before any Worker response arrives.
2. WHEN an Entry_Page opens, THE Séance step SHALL request `GET /entries/<id>/report` from the Worker.
3. WHEN `GET /entries/<id>/report` returns HTTP 200, THE Séance step SHALL show the returned Cached_Report with its `generatedAt` and `source`.
4. THE Séance step SHALL provide a button labelled "Hold séance".
5. WHEN the visitor activates "Hold séance", THE Séance step SHALL send `POST /seances` with the body `{ "entryId": "<id>" }` and the header `Content-Type: application/json`.
6. WHEN `POST /seances` returns HTTP 202, THE Séance step SHALL open the Event_Stream of the returned Run_Id.
7. WHILE a séance is starting, the worker is starting (Requirement 7.12), or a Run has the Run_Status `running` (including while the Event_Stream reconnects or the Poll_Fallback runs), THE Séance step SHALL disable the "Hold séance" button.
8. WHEN a `phase` event arrives, THE Séance step SHALL show the Run_Phase of the event, using the labels building, discovery, witness, and replay.
9. WHEN a `progress` event arrives, THE Séance step SHALL show `calls`, `fuzzCalls`, and the four `counts` values of the event.
10. WHEN a `done` event with `status` `succeeded` arrives, THE Séance step SHALL close the Event_Stream and SHALL show the Report of the event with the Report_View.
11. WHEN a `done` event with `status` `failed` or `timed-out` arrives, THE Séance step SHALL close the Event_Stream and SHALL show the message of Requirement 8 for the `error.code` of the event.
12. THE Séance step SHALL announce each change of Run_Phase and each terminal Run_Status to assistive technology through a live region.
13. THE Séance step SHALL ignore `heartbeat` events without changing the shown state.
14. WHEN the first event of an Event_Stream is a `phase` or `progress` event of a Run_Phase other than building, THE Séance step SHALL show that Run_Phase as the current phase and SHALL NOT state that any earlier Run_Phase was seen.
15. WHILE a Run has the Run_Status `running`, THE Séance step SHALL show the text "A séance usually finishes in under 2 minutes, but it can take longer."

### Requirement 7: Busy, rate limit, not ready, and unavailable states

**User Story:** As a visitor, I want a specific, plain message when a séance cannot start or its stream drops, so that I know what to do next.

#### Acceptance Criteria

1. IF `POST /seances` returns a Busy_Response, THEN THE Séance step SHALL state that another séance is running, SHALL show the `Retry-After` wait in seconds, and SHALL show the `cachedReport` of the Busy_Response, or the Static_Data Report WHEN `cachedReport` is `null`.
2. WHERE a Busy_Response contains `busy.runId`, THE Séance step SHALL offer an action to watch the events of that Run_Id.
3. WHEN the visitor activates the watch action, THE Séance step SHALL open the Event_Stream of `busy.runId` and SHALL handle it as in Requirement 6.
4. IF `POST /seances` returns a Rate_Limit_Response with the scope `ip-requests`, `ip-starts`, or `global-daily`, THEN THE Séance step SHALL state the scope in plain words (`ip-requests`: too many requests from this connection; `ip-starts`: too many séances started from this connection this hour; `global-daily`: the daily séance budget of the demo is used up) and SHALL show the `Retry-After` wait in seconds.
5. IF a Worker request ends in Live_Unavailable, THEN THE Séance step SHALL show the Static_Data Report or the last Cached_Report and SHALL state that live séances are unavailable right now.
6. WHEN the Event_Stream raises an error, THE Run_Tracker SHALL close the Event_Stream and request `GET /seances/<runId>` and SHALL set the Run_State from the returned `status`, `phase`, and `progress`, because the Event_Stream does not replay missed events.
7. WHEN `GET /seances/<runId>` returns HTTP 200 with a terminal `status` after an Event_Stream error or during the Poll_Fallback, THE Séance step SHALL close the Event_Stream and SHALL show the Report or the error message of that response.
8. IF `GET /seances/<runId>` returns 404 `RUN_NOT_FOUND`, or 3 consecutive requests of `GET /seances/<runId>` fail (a network failure, a Not_Ready_Response, or a response that does not parse) with no successful response in between, after an Event_Stream error or during the Poll_Fallback, THEN THE Séance step SHALL close the Event_Stream, SHALL show the last Cached_Report or the Static_Data Report, and SHALL state that live séances are unavailable right now. A 404 is not tolerated, because it means the worker no longer knows the Run.
9. THE Séance step SHALL show no Worker `error.message` text that is absent from the Fixed_Message_Table, no HTTP status line, no stack trace, and no raw response body.
10. WHEN `GET /seances/<runId>` returns HTTP 200 with the `status` `running` after an Event_Stream error and fewer than 3 Reconnect_Attempts have failed, THE Run_Tracker SHALL open a new Event_Stream after the delay of the next Reconnect_Attempt (2 s, 4 s, then 8 s). A request of `GET /seances/<runId>` that fails under Requirement 7.8 without ending the live view (fewer than 3 in a row) SHALL NOT change that delay or skip the Reconnect_Attempt.
11. WHEN `GET /seances/<runId>` returns HTTP 200 with the `status` `running` after 3 failed Reconnect_Attempts, THE Run_Tracker SHALL request `GET /seances/<runId>` every 3 s until the returned `status` is terminal or a request ends under Requirement 7.8. A failed request that does not yet end under Requirement 7.8 SHALL NOT stop the 3 s requests, and any HTTP 200 response (`running` or terminal) SHALL reset the count of consecutive failed requests to 0.
12. IF a request of the Séance step returns a Not_Ready_Response, THEN THE Séance step SHALL show the text "The worker is starting", SHALL repeat the same request once after the `Retry-After` wait, and, IF the repeated request does not succeed, SHALL show the last Cached_Report or the Static_Data Report and SHALL state that live séances are unavailable right now.
13. WHEN an Event_Stream opens after a Reconnect_Attempt, THE Run_Tracker SHALL reset the count of failed Reconnect_Attempts to 0.
14. IF `POST /seances` returns a Rate_Limit_Response with any other scope, THEN THE Séance step SHALL state that too many requests were made and SHALL show the `Retry-After` wait in seconds.

### Requirement 8: Failed and timed-out runs

**User Story:** As a visitor, I want to know why a séance did not finish, so that I can decide whether to try again.

#### Acceptance Criteria

1. WHEN a Run ends with the Run_Status `failed` or `timed-out`, THE Séance step SHALL show the Fixed_Message_Table sentence for the `error.code` of the Run.
2. THE Fixed_Message_Table SHALL contain a sentence for each of the codes `TIMEOUT`, `HANDLER_FAULT`, `BUILD_FAILED`, `BYTECODE_MISMATCH`, `SOLC_MISSING`, `REPORT_WRITE_FAILED`, `ACCEPTANCE_FAILED`, `SEANCE_FAILED`, `MISSING_INPUT`, `INVALID_INPUT`, `AUTOPSY_REJECTED`, `SHUTTING_DOWN`, and `INTERNAL`, equal to the `FIXED_MESSAGES` entry of the same code in `worker/src/errors.ts`.
3. IF the `error.code` of a Run is not in the Fixed_Message_Table, THEN THE Séance step SHALL show the sentence for `INTERNAL`.
4. WHEN a Run ends with `error.code` `TIMEOUT`, THE Séance step SHALL show the text "The worker is warming up, try again in a few minutes." in addition to the Fixed_Message_Table sentence.
5. WHEN a Run ends with the Run_Status `failed` or `timed-out`, THE Séance step SHALL show the last Cached_Report or the Static_Data Report.
6. WHEN a Run ends with the Run_Status `failed` or `timed-out`, THE Séance step SHALL enable the "Hold séance" button.

### Requirement 9: Static data and build

**User Story:** As the Exhume maintainer, I want the page content fixed at build time from the graveyard files, so that the pages load without the Worker and cannot drift from the files.

#### Acceptance Criteria

1. THE Data_Loader SHALL read the Static_Data files from `graveyard/` and `worker/seeds/` at build time, and the Web_App SHALL make no read of these files at request time.
2. THE Web_App SHALL generate the Graveyard_Page and the Entry_Page of each Entry_Id statically at build time.
3. IF a Static_Data file is missing or is not valid UTF-8, THEN THE Data_Loader SHALL fail the build with an error that names the file.
4. IF `autopsy.json`, the Bec_Report, or the Planted_Report is not valid JSON, THEN THE Data_Loader SHALL fail the build with an error that names the file.
5. IF the Bec_Report or the Planted_Report does not validate against the Report_Schema, THEN THE Data_Loader SHALL fail the build with an error that names the file.
6. IF the line `location.line` of a site of the Autopsy_File does not exist in the Legacy_Source, THEN THE Data_Loader SHALL fail the build.
7. THE Client_Bundle SHALL contain no Node-only engine code.
8. THE Web_App SHALL read Static_Data and the Report_Schema from the repository files, and SHALL contain no second copy of these files committed under `web/`.
9. THE Web_App SHALL import Engine_Types with `import type` only, in every file except the Data_Loader module that imports `plantAllowanceBug`.
10. THE Client_Bundle SHALL contain neither the identifier `plantAllowanceBug` nor the text "expected exactly one allowance decrement".
11. THE Web_App SHALL treat `worker/seeds/bec-planted.json` as a build-time input read by the Data_Loader and SHALL NOT fetch it from the Worker as a replacement for it.
12. THE Data_Loader SHALL resolve `graveyard/`, `worker/seeds/`, and the Report_Schema from `process.cwd()` as `path.resolve(process.cwd(), "..", ...)`, and SHALL NOT resolve them from `import.meta.dirname`, `__dirname`, or `import.meta.url`.
13. IF a Static_Data file or the Report_Schema cannot be found at the path resolved from the current working directory, THEN THE Data_Loader SHALL fail with an error that names the missing file and the current working directory.

### Requirement 10: Configuration and privacy

**User Story:** As the Exhume maintainer, I want a single public setting and no tracking, so that the deployment holds no secret and collects no personal data.

#### Acceptance Criteria

1. THE Web_App SHALL read the Worker base URL only from the environment variable `NEXT_PUBLIC_WORKER_URL`.
2. THE Web_App SHALL use no other environment variable, no API key, and no secret.
3. THE Web_App SHALL call the Worker from the browser, with no server-side proxy route and no Next.js API route that forwards requests to the Worker.
4. THE Web_App SHALL send no cookie, SHALL set no cookie, and SHALL include no analytics or tracking script.
5. THE Web_App SHALL send to the Worker only the requests `GET /entries`, `GET /entries/:id/report`, `POST /seances`, `GET /seances/:id`, and `GET /seances/:id/events`.
6. THE Web_App SHALL send `POST /seances` only as a result of the visitor activating the "Hold séance" button, including the one automatic repeat of Requirement 7.12.
7. IF `NEXT_PUBLIC_WORKER_URL` is unset, empty, or not an `https://` URL, THEN `next build` SHALL fail with an error that names the variable.
8. WHILE `next dev` runs with `NEXT_PUBLIC_WORKER_URL` unset, THE Web_App SHALL run in Static_Only_Mode.

### Requirement 11: Presentation and accessibility

**User Story:** As a visitor on any device, I want a readable dark site that I can use with a keyboard, so that I can use the demo anywhere.

#### Acceptance Criteria

1. THE Web_App SHALL use a dark colour theme with a restrained Halloween style.
2. THE Web_App SHALL show source code and calldata in a monospace font.
3. WHILE the viewport width is 375 px, THE Web_App SHALL show each page without horizontal scrolling of the page, with code blocks scrolling inside their own container.
4. THE Web_App SHALL make every interactive element reachable and operable with the keyboard alone.
5. WHILE an interactive element has keyboard focus, THE Web_App SHALL show a visible focus indicator on the element.
6. THE Web_App SHALL give text a contrast ratio of at least 4.5:1 against its background.
7. THE Web_App SHALL set a page title and a single level-one heading on each page.

### Requirement 12: Tests

**User Story:** As the Exhume maintainer, I want the run logic and the report view tested against the real files, so that I can ship by the deadline with confidence.

#### Acceptance Criteria

1. THE Web_App test suite SHALL run with `vitest` and SHALL include unit tests of the Run_Tracker for each terminal Run_Status `succeeded`, `failed`, and `timed-out`.
2. THE Web_App test suite SHALL include Run_Tracker unit tests for a Busy_Response with and without `busy.runId`, a Rate_Limit_Response for each of the scopes `ip-requests`, `ip-starts`, and `global-daily`, a Not_Ready_Response followed by success and followed by a second Not_Ready_Response, an Event_Stream drop followed by recovery through `GET /seances/:id`, an Event_Stream drop followed by 404 `RUN_NOT_FOUND`, the reconnect delays 2 s, 4 s, and 8 s, and the switch to the Poll_Fallback after 3 failed Reconnect_Attempts.
3. FOR ALL sequences of Event_Stream events that end in a `done` event, THE Run_Tracker SHALL end in a terminal Run_State that equals the Run_State after a single `GET /seances/:id` response with the same terminal data (reconnect equivalence property).
4. THE Web_App test suite SHALL include a Report_View test against `graveyard/bec/seance-report.json` that checks the counts 8081, 56, 184, and 0, `totalCalls` 8321, `firstExorcismFuzzOrdinal` 82, and one `batchTransfer` exorcism whose site line is 257.
5. THE Web_App test suite SHALL include a Report_View test against `worker/seeds/bec-planted.json` that checks the counts 7792, 52, 191, and 35, `totalCalls` 8070, `firstExorcismFuzzOrdinal` 7, one `batchTransfer` exorcism, and one `transferFrom` port bug.
6. THE Web_App test suite SHALL include a test in which the Data_Loader fails when one Static_Data file is missing, and that checks the error names the file.
7. THE Web_App test suite SHALL include a test that the Planted_Change removes exactly line 85 of `graveyard/bec/port.golden.sol`.
8. THE Web_App test suite SHALL include a test that validates both `graveyard/bec/seance-report.json` and `worker/seeds/bec-planted.json` against the Report_Schema.
9. THE Web_App test suite or build SHALL include a check that the Client_Bundle contains neither the identifier `plantAllowanceBug` nor the text "expected exactly one allowance decrement".
10. THE Web_App test suite SHALL include a test that every import of the engine in `web/` outside the Data_Loader planting module is an `import type`.
11. THE Web_App test suite SHALL include a test that the Fixed_Message_Table equals the `FIXED_MESSAGES` entry of each code in Requirement 8.2 in `worker/src/errors.ts`, read as source text.
12. THE Web_App test suite SHALL include a test that the Data_Loader finds all Static_Data files when the working directory is `web/`, and a test that the Data_Loader fails with an error naming the missing file and the working directory when the working directory is another directory.

### Requirement 13: Scope boundary

**User Story:** As the Exhume maintainer, I want the scope fixed, so that the UI is finished by 2 Dec 2026.

#### Acceptance Criteria

1. THE Web_App SHALL provide no input through which a visitor supplies Solidity source, bytecode, or a contract address.
2. THE Web_App SHALL provide no sign-in, no account, and no stored visitor data.
3. THE Web_App SHALL run no autopsy and no codemod, in the browser or on the server.
4. THE Web_App SHALL deploy on the Vercel-assigned production domain, with no custom domain.

### Requirement 14: Vercel project and release order

**User Story:** As the Exhume maintainer, I want fixed Vercel settings and a fixed release order, so that the live séance works from the production origin on the first try.

#### Acceptance Criteria

1. THE Vercel_Project SHALL be named `exhume`.
2. THE Vercel_Project SHALL use the root directory `web/`, SHALL have "Include files outside of the root directory in the Build Step" enabled, and SHALL use the Node.js version 24.x.
3. THE Vercel_Project SHALL have the environment variable `NEXT_PUBLIC_WORKER_URL` set to `https://exhume-worker.fly.dev` for the Production environment, which is the only environment that builds (the Web_App is deployed with the Vercel CLI and `vercel --prod`, with no Git connection and no preview deployment).
4. THE Release_Procedure SHALL deploy the Web_App to the Vercel_Project before the Worker is redeployed.
5. THE Release_Procedure SHALL, after the first deployment, set `ALLOWED_ORIGIN` of the Worker to `https://<Production_Host>,http://localhost:3000` and redeploy the Worker once.
6. THE Release_Procedure SHALL use the Production_Host of the Vercel_Project in `ALLOWED_ORIGIN` and SHALL NOT use a per-deployment URL, a preview URL, or a wildcard.
7. THE Release_Procedure SHALL mark the Worker redeploy as an action of the maintainer with the `fly` command, and no step of the Web_App implementation SHALL run `fly`.
8. WHILE the `ALLOWED_ORIGIN` of the Worker does not contain the Production_Host, THE Web_App SHALL show the Static_Data content with the note that live séances are unavailable.
