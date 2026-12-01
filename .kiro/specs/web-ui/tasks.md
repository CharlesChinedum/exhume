# Implementation Plan: Web UI

## Overview

The plan builds a deployable static-only site first, then adds the live séance features, then releases. The order is mandatory.

- **Task 1** is a build spike. No UI work starts before it passes.
- **Tasks 2 to 4** build the data loader, the shell and graveyard page, and the entry page (autopsy and resurrection steps). **Task 5** is a checkpoint at which a static-only site is deployable. **Task 6** creates the Vercel project and does the first deploy (user).
- **Tasks 7 to 11** add the report view, the worker client, the run-state reducer, the séance panel with the live wiring, and the accessibility pass. **Task 12** is a checkpoint.
- **Tasks 13 to 15** are the release tasks (user). **Task 16** is the final checkpoint.

Owner labels used in every task:

- **Owner: automation (spec-task-execution)**: the Kiro automation does the work.
- **Owner: User (Claude Code)**: the user runs the commands by hand. The Kiro automation never runs `vercel` or `fly` commands. It only prepares files and gives the exact commands.

Implementation language is TypeScript (strict, Node 24, pnpm workspace, vitest, fast-check). The package name is `web`, so `pnpm --filter web ...` works.

## Tasks

- [x] 1. Build spike: prove `next build` accepts the out-of-root engine import
  - Owner: automation (spec-task-execution)
  - **Time box: 20 minutes.** If the build cannot be made to pass within 20 minutes, STOP and report to the user. Do not continue to task 2.
  - **Fallback (needs the user's go-ahead, do not start it on your own):** reimplement the one-line deletion of `plantAllowanceBug` inside `web/` with a test that its output equals the engine's output for `graveyard/bec/port.golden.sol`. Requirements 3.7 and 3.8 would then need new wording. The user decides that wording. Do not pre-apply the fallback or edit those requirements.
  - [x] 1.1 Create the minimal `web/` package
    - Add `- web` to `pnpm-workspace.yaml`.
    - Create `web/package.json` with `"name": "web"`, `"private": true`, `"type": "module"`, scripts `dev`, `build`, `typecheck` (`tsc --noEmit`), and `test` (`vitest --run`). Dependencies: `next`, `react`, `react-dom`, `ajv`, `diff`. Dev dependencies: `typescript`, `vitest`, `fast-check`, `@types/node`, `@types/react`, `@types/react-dom`, `@types/diff`. Use the same versions as `engine` and `worker` where a package is shared. Set `engines.node` to `>=24 <25`.
    - Create `web/tsconfig.json`: `strict: true`, `verbatimModuleSyntax: true`, `noUncheckedIndexedAccess: true`, `jsx: "preserve"`, the Next.js plugin, standalone (extends nothing shared).
    - Create `web/next.config.ts` with `outputFileTracingRoot: path.resolve(process.cwd(), "..")`. Add `experimental.externalDir` or `turbopack.root` only if the build requires it (task 1.2).
    - Create one page `web/src/app/page.tsx` (server component) with a single `<h1>`, and a minimal `web/src/app/layout.tsx`.
    - Create `web/src/data/spike-loader.ts`: it reads `graveyard/bec/BecToken.sol` with `node:fs`, resolving the path as `path.resolve(process.cwd(), "..", "graveyard", "bec", "BecToken.sol")` (never `import.meta.dirname` or `__dirname`), imports `plantAllowanceBug` from `../../../engine/src/seance/planting.ts`, calls it on the text of `graveyard/bec/port.golden.sol`, and returns the number of lines removed. The page renders that number at build time.
    - Run `pnpm install` at the repository root.
    - _Requirements: 3.7, 3.8, 9.1, 9.12, 10.7_
    - _Design: Components and Interfaces (Package layout, next.config.ts, Loader path resolution)_

  - [x] 1.2 Run the clean build, fix `next.config.ts` if needed, and record the result in `design.md`
    - Delete `web/.next` and `web/node_modules/.cache` first. Then run `NEXT_PUBLIC_WORKER_URL=https://exhume-worker.fly.dev pnpm --filter web build` from the repository root and show the passing output.
    - If Next.js refuses the out-of-root TypeScript import, fix it in `web/next.config.ts` (`experimental.externalDir`, `turbopack.root`, `outputFileTracingRoot`, as needed). Re-run from a clean state after every change.
    - **Update `.kiro/specs/web-ui/design.md`: fill in the "Build spike result" subsection** (Next.js version, options needed, bundler used, result of the out-of-root import, result of the clean build, fallback needed yes or no). Update the `next.config.ts` code block in the design so it shows exactly the options the build needed and no more.
    - If the 20-minute time box is exceeded, stop, record what was tried in the "Build spike result" subsection, and report. Wait for the user's decision about the fallback.
    - Run `validate_spec_format` on `design.md` after the edit.
    - _Requirements: 3.7, 3.8, 9.1, 9.7, 9.9_
    - _Design: Build spike result_

- [x] 2. Data loader and planted port
  - Owner: automation (spec-task-execution)
  - [x] 2.1 Implement `static-data.ts` and `planted-port.ts`, and remove the spike loader
    - Create `web/src/data/static-data.ts` with `loadStaticData(cwd = process.cwd())` and `repoPath(cwd, ...segments)` = `path.resolve(cwd, "..", ...segments)`, exactly as in "Loader path resolution". No use of `import.meta.dirname`, `__dirname`, or `import.meta.url` anywhere in `web/`.
    - Read `graveyard/bec/BecToken.sol`, `port.golden.sol`, `autopsy.json`, `seance-report.json`, `worker/seeds/bec-planted.json`, and `engine/src/seance/schemas/seance-report.schema.json`. Decode as UTF-8 with `TextDecoder("utf-8", { fatal: true })`.
    - Validate both reports against the Report_Schema with `ajv` (`Ajv2020`). Check that every Autopsy_File site `location.line` exists in the Legacy_Source (split on `\r\n|\n`).
    - Every error message has the form `<absolute path> (cwd: <cwd>): <reason>` and names the file and the cwd.
    - Create `web/src/data/planted-port.ts`, the only module in `web/` with a value import from `engine/` (`plantAllowanceBug`). The loader calls it to compute `planted`.
    - Delete `web/src/data/spike-loader.ts` and change `web/src/app/page.tsx` so it no longer imports it (the page keeps one `<h1>`).
    - Engine types are imported with `import type` only.
    - _Requirements: 3.5, 3.6, 3.7, 9.1, 9.3, 9.4, 9.5, 9.6, 9.8, 9.9, 9.11, 9.12, 9.13, 10.2_
    - _Design: Data Loader, Loader path resolution_

  - [x] 2.2 Write loader tests in `web/src/data/static-data.test.ts`
    - Real files, cwd `web/` (the vitest cwd under `pnpm --filter web exec vitest`): the loader returns all six inputs. Assert counts 8081/56/184/0, `totalCalls` 8321, `firstExorcismFuzzOrdinal` 82, one `batchTransfer` exorcism with site line 257 for `bec`. Assert counts 7792/52/191/35, `totalCalls` 8070, `firstExorcismFuzzOrdinal` 7, one `batchTransfer` exorcism and one `transferFrom` port bug for `bec-planted`.
    - cwd test: `loadStaticData()` with `process.cwd()` equal to `web/` finds all files. Assert `process.cwd()` ends with `/web` first so the test cannot pass from a wrong directory by accident.
    - Wrong-cwd test: `loadStaticData(<unrelated temp dir>)` throws an error whose message contains the first missing file path and `cwd: <that temp dir>`.
    - Missing-file test: copy the inputs into a temp tree (`<tmp>/web`, `<tmp>/graveyard/...`, `<tmp>/worker/seeds`, `<tmp>/engine/src/seance/schemas`), delete one file at a time (each of the six), and assert the error names that file.
    - Invalid UTF-8, invalid JSON, and schema-invalid report cases, each naming the file. A site line that does not exist in the Legacy_Source fails.
    - Schema validation test: both real reports validate against the Report_Schema (Requirement 12.8).
    - Source-text test: no file under `web/src` or `web/next.config.ts` contains `import.meta.dirname`, `__dirname`, or `import.meta.url`.
    - _Requirements: 9.3, 9.4, 9.5, 9.6, 9.12, 9.13, 12.4, 12.5, 12.6, 12.8, 12.12_
    - _Design: Testing Strategy, Loader path resolution_

  - [x] 2.3 Write planted-port and import-guard tests
    - `web/src/data/planted-port.test.ts`: the Planted_Port equals the Golden_Port with exactly line 85 (`allowed[_from][msg.sender] = allowed[_from][msg.sender] - _value;`) removed, and no other line changed. Line 85 is checked by reading the real `graveyard/bec/port.golden.sol`. A Golden_Port text without the statement, and one with it twice, make the loader fail (Requirement 3.6).
    - `web/src/data/engine-import-guard.test.ts`: scan every `.ts` and `.tsx` file under `web/src` and `web/next.config.ts`. Every import whose path contains `engine/` is `import type`, except in `src/data/planted-port.ts`. The test reports the file and line of an offender.
    - _Requirements: 3.6, 3.7, 9.9, 12.7, 12.10_
    - _Design: Data Loader, Testing Strategy_

- [x] 3. Theme, layout shell, and graveyard page (static-only)
  - Owner: automation (spec-task-execution)
  - [x] 3.1 Add the worker URL check, theme, and layout shell
    - Create `web/config/worker-url.ts` exporting `assertWorkerUrl(raw: string | undefined, isBuild: boolean): void` (throws an error naming `NEXT_PUBLIC_WORKER_URL` when `isBuild` is true and the value is unset, empty, or not `https://`; does nothing otherwise). Call it from `web/next.config.ts` with `process.env.NEXT_PHASE === "phase-production-build"`. If Next.js cannot load the relative import from `next.config.ts`, inline the function in `next.config.ts` and test it through a copy exported from a module under `web/config/`; record the choice in the "Build spike result" subsection.
    - Create `web/src/app/globals.css` with the theme tokens (`--bg`, `--fg`, `--accent`, `--border`, `--mono-font-stack`, `--focus-ring`), a global `:focus-visible` outline, monospace code styles, and `overflow-x: auto` for code containers. Use `#e8e6f0` on `#15111c` or values with at least 4.5:1 contrast.
    - Create `web/src/app/layout.tsx` with `<html lang="en">`, the default page title, and the global stylesheet. It sets no cookie and loads no script.
    - Read `process.env.NEXT_PUBLIC_WORKER_URL` once and expose it through `web/src/config/worker-base-url.ts` (`undefined` when unset).
    - _Requirements: 10.1, 10.2, 10.4, 10.7, 10.8, 11.1, 11.2, 11.5, 11.6, 11.7_
    - _Design: next.config.ts, Configuration, Accessibility, Theme tokens_

  - [x] 3.2 Build `ClassBadge` and the graveyard page with Static_Data content
    - Create `web/src/components/ClassBadge.tsx` with the `CLASS_LABEL` and `CLASS_SYMBOL` maps (display label `port bug` for the key `port-bug`).
    - Create `web/src/components/GraveyardList.tsx`, a pure component that takes a list of entry summaries and a `note` and renders `name`, `causeOfDeath`, `address`, `solcVersion`, a link to `/graveyard/<id>`, the four counts with their class labels (or "no cached report" when `lastReport.available` is `false`), and the "planted-bug demonstration" label.
    - Rewrite `web/src/app/page.tsx` as a server component (single `<h1>`, page title) that calls `loadStaticData()` and renders `GraveyardList` with the two static entries (`bec` with the Bec_Report counts, `bec-planted` with the Planted_Report counts, and the metadata from `graveyard/bec/metadata.json` and `worker/seeds/bec-planted.json` fields already present in the loaded data) and the note that live séances are unavailable.
    - If entry metadata (address, solc version, cause of death) is not in the loaded data, add `graveyard/bec/metadata.json` to the loader and its tests (task 2.2) instead of copying values into `web/`.
    - _Requirements: 1.4, 1.5, 1.6, 1.7, 4.3, 9.2, 11.7, 13.4_
    - _Design: Architecture, Report view (ClassBadge)_

  - [x] 3.3 Write tests for the shell and the graveyard page
    - `web/config/worker-url.test.ts`: unset, empty, `http://x`, and `https://x` at build; unset is accepted outside build (Static_Only_Mode).
    - `web/src/components/GraveyardList.test.tsx`: render with `renderToStaticMarkup` from `react-dom/server` (no jsdom, no testing-library). Assert both entries, the links `/graveyard/bec` and `/graveyard/bec-planted`, the counts 8081/56/184/0 and 7792/52/191/35, the planted label, the unavailable note, and the "no cached report" text for an entry with `available: false`.
    - _Requirements: 1.4, 1.5, 1.6, 1.7, 10.7, 10.8_
    - _Design: Testing Strategy_

- [x] 4. Entry page: Autopsy step and Resurrection step
  - Owner: automation (spec-task-execution)
  - [x] 4.1 Implement `lineDiff` and `DiffView`
    - Create `web/src/diff/line-diff.ts` with `lineDiff(oldText, newText): DiffLine[]` using the `diff` package, stripping one trailing `\r` from every line before the comparison (Requirement 3.9).
    - Create `web/src/components/DiffView.tsx`: one unified column, a text marker (`+`, `-`, or a space) in its own `<span>` for each line, CSS classes for colour, the code in a container that scrolls inside itself.
    - _Requirements: 3.1, 3.2, 3.3, 3.9, 11.2, 11.3_
    - _Design: Diff rendering_

  - [x] 4.2 Write the diff reconstruction property test
    - `web/src/diff/line-diff.test.ts`, fast-check, 100 runs or more, tagged `// Feature: web-ui, Property 1: Diff reconstruction`. Generator: arrays of short ASCII lines, each optionally suffixed with `\r`. The `same` and `remove` lines reproduce the normalised old lines in order. The `same` and `add` lines reproduce the normalised new lines in order.
    - Add example tests: the real `BecToken.sol` (CRLF) against `port.golden.sol` (LF) gives no line that differs only by `\r`; identical texts give only `same` lines.
    - **Property 1: Diff reconstruction**
    - **Validates: Requirements 3.2, 3.9**

  - [x] 4.3 Implement `AutopsyView` and `HonestyStatement`
    - Create `web/src/components/AutopsyView.tsx`: for each site, `function`, `operator`, each operand's `name` and `type`, and each precondition `hint`; next to it a line-numbered `<pre>` of the Legacy_Source with the Flagged_Line marked by `data-flagged="true"` and a visible `▶` text marker. Line 257 shows as `uint256 amount = uint256(cnt) * _value;`.
    - Create `web/src/components/HonestyStatement.tsx` with three fixed sentences: the BEC autopsy and the BEC port are hand-checked golden files; the worker runs no autopsy and no codemod on request; only the séance runs live.
    - _Requirements: 2.3, 2.4, 2.5, 2.6, 5.2, 5.3, 5.4_
    - _Design: Autopsy view, Honesty statement placement_

  - [x] 4.4 Implement the entry page route
    - Create `web/src/app/graveyard/[id]/page.tsx` (server component): `generateStaticParams` returns `bec` and `bec-planted`; `dynamicParams = false`; any other id calls `notFound()` (HTTP 404). Single `<h1>`, a title per entry.
    - Three steps in order: Autopsy, Resurrection, Séance. The Séance step holds a static placeholder section (heading plus the note that live séances are unavailable) until task 10 replaces it.
    - Autopsy step: `AutopsyView` and `HonestyStatement`. For `bec-planted`, add the sentence that the autopsy and legacy source shown are those of `bec`.
    - Resurrection step: for `bec`, `DiffView` of Legacy_Source against Golden_Port; for `bec-planted`, `DiffView` of Golden_Port against Planted_Port, the planted-bug demonstration label, and the sentence that the séance is expected to report a port bug. `HonestyStatement` appears here too. All diffs are computed at build time from the loader result.
    - _Requirements: 2.1, 2.2, 2.7, 3.1, 3.3, 3.4, 3.5, 5.1, 9.2, 11.7, 13.4_
    - _Design: Architecture, Autopsy view, Diff rendering_

  - [x] 4.5 Write entry page tests
    - `web/src/app/graveyard/entry-page.test.tsx` (render the page function output with `renderToStaticMarkup`): `generateStaticParams` returns exactly the two ids; an unknown id triggers `notFound`; the three steps appear in the order Autopsy, Resurrection, Séance; the flagged line 257 carries the marker and the text `uint256 amount = uint256(cnt) * _value;`; for `bec-planted` the diff has exactly one removed line, its text is `allowed[_from][msg.sender] = allowed[_from][msg.sender] - _value;`, the planted label and the expected-port-bug sentence are present, and the "autopsy and legacy source are those of `bec`" sentence is present; the Honesty_Statement appears in both the Autopsy and Resurrection steps; the markers `+`, `-`, and a space are present in the diff text.
    - _Requirements: 2.1, 2.2, 2.5, 2.6, 2.7, 3.1, 3.3, 3.4, 5.1, 5.2, 5.3, 5.4_
    - _Design: Testing Strategy_

  - [x] 4.6 Write the client-bundle leak check
    - `web/src/bundle-check/no-engine-leak.build.ts` (not matched by the default vitest include, so `pnpm --filter web test` never needs a build): read every `.js` file under `web/.next/static` via the scanner in `scanner.ts`, assert that none contains `plantAllowanceBug` or `expected exactly one allowance decrement`. If `web/.next/static` does not exist the test fails with a message that says to run `pnpm --filter web build` first (a missing build must not pass silently). It runs through the script `pnpm --filter web check:bundle` (`vitest --run --config vitest.bundle.config.ts`), in checkpoints 5, 12 and 16 after the build. Scanner unit tests on synthetic directories live in `no-engine-leak.test.ts` and stay in the default run.
    - _Requirements: 3.8, 9.7, 9.10, 12.9_
    - _Design: Testing Strategy_

- [x] 5. Checkpoint - Static-only site is deployable
  - Owner: automation (spec-task-execution)
  - From a clean state (delete `web/.next` and `web/node_modules/.cache`), run `NEXT_PUBLIC_WORKER_URL=https://exhume-worker.fly.dev pnpm --filter web build`. It must pass.
  - Run `pnpm --filter web typecheck` and `pnpm --filter web test` (all tests pass; they do not need `.next`).
  - Then, after the build, run `pnpm --filter web check:bundle`. Confirm the client-bundle check found no `plantAllowanceBug` in `.next/static`.
  - Confirm `pnpm --filter web build` fails with a message naming `NEXT_PUBLIC_WORKER_URL` when the variable is unset.
  - Report that a static-only site is deployable.
  - Ensure all tests pass, ask the user if questions arise.

- [x] 6. Vercel project creation and first deploy (static-only)
  - [x] 6.1 Prepare the release file and the exact settings
    - Owner: automation (spec-task-execution)
    - Create `web/RELEASE.md` with the Vercel project settings (name `exhume`, root directory `web/`, "Include files outside of the root directory in the Build Step" on, Node.js 24.x, framework Next.js, environment variable `NEXT_PUBLIC_WORKER_URL=https://exhume-worker.fly.dev` for Production), the deploy steps, and the release order of Requirement 14.4 to 14.7. State in the file that the automation never runs `vercel` or `fly`.
    - The build fails when `NEXT_PUBLIC_WORKER_URL` is unset (Requirement 10.7), so the variable is set at project creation and the first deploy is static-only only because the worker's `ALLOWED_ORIGIN` does not yet contain the production host (Requirement 14.8).
    - _Requirements: 14.1, 14.2, 14.3, 14.4, 14.7, 14.8_
    - _Design: Vercel project settings and release order_

  - [x] 6.2 Create the Vercel project and deploy the static-only site
    - **Owner: User (Claude Code).** The Kiro automation does not run this.
    - Commit (locally; no push is needed) the work of tasks 1 to 5. Create the Vercel project `exhume` with the settings of `web/RELEASE.md` and deploy to production with the Vercel CLI only, from the repository root: `vercel link` (root directory `web`), `vercel env add NEXT_PUBLIC_WORKER_URL --environment production`, dashboard settings for Node 24.x, Install Command and include-outside-root, then `vercel --prod`. There is no Git connection and no preview deployment.
    - Note the Production_Host (the stable `exhume...vercel.app` domain from the `Aliased:` line of the `vercel --prod` output, not the per-deployment `Production:` URL) and give it to the automation for tasks 14 and 15.
    - Check in a browser: `/` lists both entries with the unavailable note; `/graveyard/bec` and `/graveyard/bec-planted` show the autopsy and diff; `/graveyard/nope` shows 404.
    - _Requirements: 14.1, 14.2, 14.3, 14.4, 14.8_
    - _Design: Vercel project settings and release order_

- [x] 7. Report view component
  - Owner: automation (spec-task-execution)
  - [x] 7.1 Implement `ReportView`
    - Create `web/src/components/ReportView.tsx` with `ReportViewProps { report: SeanceReport }` (type-only engine import). It shows the four counts with `ClassBadge` and the Class_Explanations of Requirement 4.2, `totalCalls`, `firstExorcismFuzzOrdinal` or "no exorcism was found", each exorcism (function, Shrunk_Sequence with each call's function, sender, value, calldata, and the site `id` and `location.line` or "unattributed"), each port bug (function, `differingFields`, Shrunk_Sequence), the "not shrunk" mark with `unshrunkReason`, and the "no findings" text for empty lists.
    - Read only fields that are in the Report_Schema. Calldata and code use the monospace stack and scroll inside their container.
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.9, 4.11, 11.2, 11.3_
    - _Design: Report view_

  - [x] 7.2 Write `ReportView` tests against both real reports
    - `web/src/components/ReportView.test.tsx` with `renderToStaticMarkup`. `bec` report: counts 8081, 56, 184, 0; `totalCalls` 8321; `firstExorcismFuzzOrdinal` 82; one `batchTransfer` exorcism whose site line is 257. `bec-planted` report: counts 7792, 52, 191, 35; `totalCalls` 8070; `firstExorcismFuzzOrdinal` 7; one `batchTransfer` exorcism and one `transferFrom` port bug. Also: an empty-findings report, an `unshrunk` finding, a `null` `firstExorcismFuzzOrdinal`, and an "unattributed" site. Each class has a text label and a symbol.
    - _Requirements: 4.1, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 4.9, 12.4, 12.5_
    - _Design: Testing Strategy_

  - [x] 7.3 Write the property test for `ReportView`
    - In `web/src/components/ReportView.property.test.tsx`, fast-check, 100 runs or more, tagged `// Feature: web-ui, Property 2: Report_View renders any schema-valid report without error`. Generator: a hand-written `fc.record` builder for `SeanceReport`, using the real reports as a structural template, varying counts, `totalCalls`, `firstExorcismFuzzOrdinal` (including `null`), list lengths, shrunk and unshrunk findings, and site present, absent, or unattributed. Check with `ajv` that generated reports validate against the Report_Schema, then that rendering does not throw and the four rendered counts equal the report's counts.
    - **Property 2: Report_View renders any schema-valid report without error**
    - **Validates: Requirements 4.10**

- [x] 8. Worker client and fixed message table
  - Owner: automation (spec-task-execution)
  - [x] 8.1 Implement `web/src/worker/errors.ts` (Fixed_Message_Table)
    - A table keyed by the codes `TIMEOUT`, `HANDLER_FAULT`, `BUILD_FAILED`, `BYTECODE_MISMATCH`, `SOLC_MISSING`, `REPORT_WRITE_FAILED`, `ACCEPTANCE_FAILED`, `SEANCE_FAILED`, `MISSING_INPUT`, `INVALID_INPUT`, `AUTOPSY_REJECTED`, `SHUTTING_DOWN`, `INTERNAL`, with sentences equal to `fixedMessage(code)` of `worker/src/errors.ts`. `messageFor(code)` falls back to the `INTERNAL` sentence for any other code. `TIMEOUT` also yields the sentence "The worker is warming up, try again in a few minutes."
    - The table is a literal in `web/` (the browser bundle must not import `worker/src`). The test in 8.3 pins it to the worker.
    - _Requirements: 8.1, 8.2, 8.3, 8.4, 7.9_
    - _Design: Worker client, Error Handling_

  - [x] 8.2 Implement `web/src/worker/client.ts`
    - `getEntries`, `getEntryReport`, `startSeance`, `getRun`, `openSeanceEvents`, with `WorkerResult<T>` and `WorkerClientError` as in the design. Hand-written type guards validate every body; a shape mismatch becomes `{ kind: "parse" }`. `Retry-After` is parsed with `Number.parseInt` and clamped to 0 or more; `NOT_READY` falls back to 5 s when the header is missing or invalid. Only `error.code`, `error.details.scope`, `retryAfterSeconds`, `busy`, and `cachedReport` cross out of the module. Only the five allowed requests are sent, with no cookie (`credentials: "omit"`). `POST /seances` sends `{ "entryId": "<id>" }` and `Content-Type: application/json`.
    - _Requirements: 1.1, 6.2, 6.5, 7.9, 10.3, 10.4, 10.5, 10.6_
    - _Design: Worker client_

  - [x] 8.3 Write client and message table tests
    - `web/src/worker/client.test.ts` with a mocked `fetch`: 200 for each of the four calls, `BUSY` with and without `busy.runId`, `RATE_LIMITED` for `ip-requests`, `ip-starts`, `global-daily`, and another scope, `NOT_READY` with and without a valid `Retry-After`, network failure, and a malformed body. Assert that no `message`, status line, or raw body appears in the returned error, that every request goes to one of the five allowed paths, that `POST /seances` has the exact body and header, and that `credentials` is `omit`.
    - `web/src/worker/errors.test.ts`: the table equals `fixedMessage(code)` imported from `../../../worker/src/errors.ts` for each of the 13 codes; an unknown code returns the `INTERNAL` sentence; `TIMEOUT` returns the warm-up text.
    - _Requirements: 7.9, 8.2, 8.3, 8.4, 10.5, 12.11_
    - _Design: Testing Strategy_

- [x] 9. Run-state reducer
  - Owner: automation (spec-task-execution)
  - [x] 9.1 Implement `web/src/run-tracker/reducer.ts`
    - Pure `runTrackerReducer(state, event)` with the states `idle`, `starting`, `busy`, `rateLimited`, `notReady`, `running`, `reconnecting`, `polling`, `terminal`, `unavailable` and the events of the design's transition table. Reconnect delays 2000, 4000, 8000 ms; after 3 failed Reconnect_Attempts the state is `polling` with a 3000 ms poll interval; `RECONNECT_OPENED` resets the count; `terminal` and `unavailable` are absorbing. A `NOT_READY` response repeats the request once, and a second failure gives `unavailable`. The reducer has a closed union with an exhaustive `never` check.
    - Export constants `RECONNECT_DELAYS_MS = [2000, 4000, 8000]` and `POLL_INTERVAL_MS = 3000`.
    - _Requirements: 6.5, 6.6, 6.7, 6.8, 6.9, 6.10, 6.11, 6.13, 7.1, 7.2, 7.3, 7.4, 7.5, 7.6, 7.7, 7.8, 7.10, 7.11, 7.12, 7.13, 7.14, 8.5, 8.6_
    - _Design: Run_Tracker reducer_

  - [x] 9.2 Write the reducer example tests
    - `web/src/run-tracker/reducer.test.ts`: a terminal state for each of `succeeded`, `failed`, `timed-out`; busy with and without `busy.runId` (the watch action only works with a run id); rate limit for `ip-requests`, `ip-starts`, `global-daily`, and another scope; `NOT_READY` then success, and `NOT_READY` then a second failure (one repeat only); a stream drop recovered by `GET /seances/:id` (terminal); a stream drop then `RUN_NOT_FOUND`, and then a network error (both give `unavailable`); the delays 2 s, 4 s, 8 s in order; the switch to polling at 3 s after 3 failed attempts; reset of the failure count on `RECONNECT_OPENED`; `heartbeat` leaves the state unchanged; a failed or timed-out run enables the button again.
    - _Requirements: 6.13, 7.1, 7.2, 7.3, 7.4, 7.6, 7.7, 7.8, 7.10, 7.11, 7.12, 7.13, 7.14, 8.6, 12.1, 12.2_
    - _Design: Testing Strategy_

  - [x] 9.3 Write the reducer property tests
    - `web/src/run-tracker/reducer.property.test.ts`, fast-check, 100 runs or more each. Property 3 (tag `// Feature: web-ui, Property 3: Run_Tracker reconnect/backoff/poll-fallback invariants`): over arbitrary event sequences from `running`, the reducer never throws, the failure count resets only on `RECONNECT_OPENED`, each stream error while reconnecting adds exactly 1 to the count and gives delays 2000, 4000, 8000, the count above 3 gives `polling`, and `terminal` and `unavailable` never change. Property 4 (tag `// Feature: web-ui, Property 4: Reconnect equivalence`): any sequence of non-terminal events followed by `STREAM_DONE` with data D ends in the same state as a single `STREAM_DONE` with D from `running`.
    - **Property 3: Run_Tracker reconnect/backoff/poll-fallback invariants**
    - **Validates: Requirements 7.6, 7.7, 7.8, 7.10, 7.11, 7.13**
    - **Property 4: Reconnect equivalence (model-based)**
    - **Validates: Requirements 12.3**

- [x] 10. Run hook, séance panel, and live wiring
  - Owner: automation (spec-task-execution)
  - [x] 10.1 Implement `web/src/run-tracker/use-run-tracker.ts`
    - A thin hook that wires the reducer to `client.ts`, an injected `EventSource` factory, and injected `setTimeout` and `clearTimeout` (defaults are the globals). It contains no decision logic of its own: it turns callbacks into events and runs the timers and requests that the reducer's state asks for. It closes the event stream on every terminal state and on error, and cleans up on unmount.
    - _Requirements: 6.5, 6.6, 7.6, 7.10, 7.11, 7.12, 10.5, 10.6_
    - _Design: use-run-tracker.ts_

  - [x] 10.2 Write hook tests with fakes
    - `web/src/run-tracker/use-run-tracker.test.ts`: drive the hook's exported controller (a plain function the hook wraps, so no jsdom is needed) with a fake `EventSource`, a fake `fetch`, and fake timers. Check: `POST /seances` is sent only after `holdSeance()`, plus exactly one automatic repeat after `NOT_READY`; a stream drop requests `GET /seances/:id`, then reconnects after 2 s, 4 s, 8 s, then polls every 3 s; the stream is closed on terminal states.
    - _Requirements: 7.6, 7.10, 7.11, 7.12, 10.6, 12.2_
    - _Design: use-run-tracker.ts, Testing Strategy_

  - [x] 10.3 Implement `SeancePanel` (client component)
    - Create `web/src/components/SeancePanel.tsx` with `"use client"`. It shows the Static_Data Report of the entry at once (Requirement 6.1), requests `GET /entries/<id>/report` on mount and shows the returned Cached_Report with `generatedAt` and `source` (6.2, 6.3), has the "Hold séance" button (disabled while the run is `running`; enabled again after `failed` or `timed-out`), shows the phase labels building, discovery, witness, replay, the `calls`, `fuzzCalls`, and four `counts` values of each progress event, `ReportView` for a succeeded run, the Fixed_Message_Table sentence (plus the warm-up text for `TIMEOUT`) for failed and timed-out runs together with the last Cached_Report or Static_Data Report, the busy state with the `Retry-After` seconds, the cached report or Static_Data Report, and the watch action when `busy.runId` exists, the rate-limit sentences of Requirement 7.4 and 7.14 with the `Retry-After` seconds, the text "The worker is starting", and the unavailable note with the last report. A polite `aria-live` region announces each phase change and each terminal status, not progress ticks.
    - When `baseUrl` is `undefined` (Static_Only_Mode), it renders the Static_Data Report and the unavailable note and sends no request.
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.7, 6.8, 6.9, 6.10, 6.11, 6.12, 6.13, 7.1, 7.2, 7.3, 7.4, 7.5, 7.9, 7.12, 7.14, 8.1, 8.4, 8.5, 8.6, 10.8_
    - _Design: Components and Interfaces, Accessibility_

  - [x] 10.4 Wire the panel and the live entries list into the pages
    - In `web/src/app/graveyard/[id]/page.tsx`, replace the placeholder Séance step with `SeancePanel`, passing the entry id, the Static_Data Report (the Bec_Report for `bec`, the Planted_Report for `bec-planted`), and the worker base URL. The page stays a server component.
    - Create `web/src/components/LiveGraveyard.tsx` (client component) that requests `GET /entries` once, renders `GraveyardList` with the returned entries in the order returned (including `lastReport.counts` when available), and falls back to the static entries and the unavailable note on a `NOT_READY` response, a network failure, a non-200 response, or an unparsable body. `web/src/app/page.tsx` renders `LiveGraveyard` with the static entries as the initial and fallback data.
    - _Requirements: 1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 6.1, 6.2, 9.2, 10.3, 10.5_
    - _Design: Architecture, Configuration_

  - [x] 10.5 Write panel and live-list tests
    - `web/src/components/SeancePanel.test.tsx` with `renderToStaticMarkup` of a presentational `SeancePanelView` that takes a Run_State and static props (the hook is not needed): Static_Data Report visible at once; button disabled in `running`; phase label and progress values; succeeded shows the report counts; failed and timed-out show the fixed sentence and the report; `TIMEOUT` shows the warm-up text; busy with a `runId` shows the watch action and without it does not; each rate-limit scope sentence; "The worker is starting"; unavailable note; no `error.message` text, status line, or stack trace in any state; live region text for a phase change and a terminal status.
    - `web/src/components/LiveGraveyard.test.tsx`: the presentational view shows server entries in the returned order with counts or "no cached report"; the fallback shows the two static entries and the note.
    - _Requirements: 1.2, 1.3, 1.4, 1.5, 6.1, 6.7, 6.8, 6.9, 6.12, 7.1, 7.2, 7.4, 7.9, 7.12, 7.14, 8.1, 8.4, 8.5, 8.6_
    - _Design: Testing Strategy_

- [x] 11. Accessibility and 375 px pass
  - Owner: automation (spec-task-execution)
  - [x] 11.1 Run the checks and fix only what fails (no redesign)
    - Add `web/src/a11y/a11y.test.ts` that checks the rendered markup of both pages for: exactly one `<h1>` and a non-empty `<title>` per page; every interactive element is a native `<a>` or `<button>`; no element with `onClick` and no role; a text marker and a symbol for each class; the contrast ratio of `--fg` on `--bg` and of badge text on badge background is at least 4.5:1 (computed from the token values in `globals.css`); `globals.css` has a `:focus-visible` rule and `overflow-x: auto` for code containers; no `position: fixed` or fixed widths above 375 px on the page container.
    - Fix any failure in the CSS or markup. Do not change the layout or the visual design beyond the fix.
    - The real-browser 375 px and keyboard check is part of task 15.
    - _Requirements: 11.2, 11.3, 11.4, 11.5, 11.6, 11.7_
    - _Design: Accessibility, Theme tokens_

- [x] 12. Checkpoint - Web app complete before release
  - Owner: automation (spec-task-execution)
  - From a clean state, run `NEXT_PUBLIC_WORKER_URL=https://exhume-worker.fly.dev pnpm --filter web build`, then `pnpm --filter web check:bundle` (`plantAllowanceBug` not in client chunks), then `pnpm --filter web typecheck` and `pnpm --filter web test`. All must pass, including the import guard.
  - Confirm `web/` has no copy of Static_Data or the Report_Schema, no API route, no cookie, and no script tag other than Next.js's own.
  - Report to the user that the code is ready for the release tasks.
  - Ensure all tests pass, ask the user if questions arise.

- [ ] 13. Release: set the worker URL in Vercel and deploy the full site
  - [~] 13.1 Prepare the release steps
    - Owner: automation (spec-task-execution)
    - Update `web/RELEASE.md` with the exact steps for this release: confirm `NEXT_PUBLIC_WORKER_URL=https://exhume-worker.fly.dev` for Production (set at project creation in task 6.2; set it now if it is missing), commit and push, deploy to production, and the check that `/` still shows the unavailable note until the worker is redeployed.
    - _Requirements: 14.3, 14.4_
    - _Design: Vercel project settings and release order_

  - [~] 13.2 Set the variable and deploy
    - **Owner: User (Claude Code).** The Kiro automation does not run this.
    - In the Vercel project `exhume`, confirm or set `NEXT_PUBLIC_WORKER_URL = https://exhume-worker.fly.dev` for Production. Push the commit of task 12 and deploy to production. Confirm the Production_Host is unchanged from task 6.2.
    - _Requirements: 14.3, 14.4, 14.8_

- [ ] 14. Release: redeploy the worker with the production origin
  - [x] 14.1 Prepare the worker config change and the command
    - Owner: automation (spec-task-execution)
    - Edit `worker/fly.toml` `[env] ALLOWED_ORIGIN` to `"https://exhume-ecru.vercel.app,http://localhost:3000"`. The Production_Host `https://exhume-ecru.vercel.app` was given by the user in task 6.2 (`exhume.vercel.app` was taken); it is the stable production domain: no per-deployment URL, no preview URL, no wildcard. Use that exact value; never guess another.
    - Add the exact command to `web/RELEASE.md` and give it to the user in the report:
      `fly deploy . --config worker/fly.toml --ha=false --build-arg WORKER_VERSION=$(git rev-parse --short HEAD)`
    - State in the report that the working tree must be clean and committed before the deploy (`git status --short` prints nothing), because the version argument is the short commit SHA that `/healthz` reports (see `worker/RELEASE.md`). The `fly.toml` change must therefore be committed first.
    - The automation does not run `fly`.
    - _Requirements: 14.5, 14.6, 14.7_
    - _Design: Vercel project settings and release order_

  - [~] 14.2 Commit and redeploy the worker
    - **Owner: User (Claude Code).** The user runs the `fly` commands.
    - Commit the `worker/fly.toml` change, check `git status --short` prints nothing, then run from the repository root:
      `fly deploy . --config worker/fly.toml --ha=false --build-arg WORKER_VERSION=$(git rev-parse --short HEAD)`
    - Verify as in `worker/RELEASE.md` section 2: `fly config show -a exhume-worker`, and `curl https://exhume-worker.fly.dev/healthz` shows `version` equal to `git rev-parse --short HEAD`. Wait 30 minutes after the Machine is ready before holding a full séance (`worker/RELEASE.md` section 3).
    - _Requirements: 14.5, 14.6, 14.7_

- [ ] 15. Release: end-to-end check in the browser against the live worker
  - Owner: User (Claude Code). The Kiro automation does not run this.
  - [~] 15.1 Walk through the checklist at the Production_Host
    - Graveyard page `/`: both entries are listed from the worker with counts, the planted-bug label is on `bec-planted`, and no unavailable note is shown.
    - Entry page `/graveyard/bec`: Autopsy shows line 257 marked; Resurrection shows the diff with `+`, `-` markers; the Honesty_Statement appears twice; the cached report shows counts 8081/56/184/0 at once.
    - Entry page `/graveyard/bec-planted`: the planted diff has one removed line (line 85), and the planted label is shown.
    - Hold séance: press "Hold séance", see the phases and progress, and get a report. The button is disabled while the run is `running`.
    - Busy state: with two tabs, start a séance in one and press "Hold séance" in the other; the second tab shows the busy message, the wait, and a watch action.
    - Unavailable fallback: block `https://exhume-worker.fly.dev` in the browser devtools (request blocking), reload; the pages show the static content and the "live séances are unavailable" note.
    - 375 px and keyboard: at 375 px width there is no page-level horizontal scroll, and Tab reaches every link and button with a visible focus ring.
    - Browser console: no CORS error (`CORS_ORIGIN_NOT_ALLOWED`) at the Production_Host.
    - Report each failed item to the automation as a bug to fix.
    - _Requirements: 1.2, 1.3, 1.5, 2.5, 3.3, 6.1, 6.7, 6.8, 6.9, 6.10, 7.1, 7.2, 7.5, 11.3, 11.4, 11.5, 14.8_

- [~] 16. Final checkpoint
  - Owner: automation (spec-task-execution)
  - Confirm with the user that every item of task 15.1 passed and the Production_Host is final. Re-run `pnpm --filter web build`, then `pnpm --filter web check:bundle`, then `pnpm --filter web typecheck` and `pnpm --filter web test`.
  - Ensure all tests pass, ask the user if questions arise.

## Notes

- **Owners.** Tasks marked "Owner: automation (spec-task-execution)" are done by the Kiro automation. Tasks marked "Owner: User (Claude Code)" (6.2, 13.2, 14.2, 15.1) are done by the user: the Vercel project creation, every deploy, the worker redeploy with `ALLOWED_ORIGIN`, and the browser check. The Kiro automation never runs `vercel` or `fly` commands. It only prepares files and gives exact commands.
- **Schedule.** Build, deploy, and test everything by the end of 2 Dec 2026. The Kiroween 2026 submission deadline is 3 Dec 2026. Task 1 has a 20-minute time box. If the spike or any other task exceeds its time box or the remaining schedule, stop and report to the user instead of continuing.
- **Fallback for task 1.** If the out-of-root engine import cannot be made to build, the fallback is a reimplementation of the one-line deletion in `web/` plus a test that it matches the engine's output. It needs the user's go-ahead, and the user decides the new wording of Requirements 3.7 and 3.8.
- **First deploy and the worker URL.** `next build` fails when `NEXT_PUBLIC_WORKER_URL` is unset or not `https://` (Requirement 10.7), so the variable is set at project creation in task 6.2, and task 13 confirms it. Local builds in tasks 1, 5, and 12 pass `NEXT_PUBLIC_WORKER_URL=https://exhume-worker.fly.dev` on the command line.
- **Numbering.** The checkpoint after the entry page is task 5, so the series from the report view onward starts at task 7 (report view 7, worker client 8, reducer 9, hook and panel 10, accessibility pass 11, checkpoint 12).
- **Tests.** There are no optional tasks. Tests are required sub-tasks. Component tests use `renderToStaticMarkup` from `react-dom/server`, with no jsdom and no testing-library. Engine imports use relative paths (no `exports` field change in `engine/package.json`).
- **Loader path rule.** No file in `web/` resolves repository files from `import.meta.dirname`, `__dirname`, or `import.meta.url`. The loader resolves from `process.cwd()` (which is `web/`) with `path.resolve(process.cwd(), "..", ...)`.
- Tasks that write to the same file are in different waves: `web/next.config.ts` (1.1, 1.2, 3.1), `web/src/app/page.tsx` (1.1, 2.1, 3.2, 10.4), `web/src/app/graveyard/[id]/page.tsx` (4.4, 10.4), `web/src/app/layout.tsx` (1.1, 3.1), `web/src/data/static-data.ts` (2.1, then 3.2 only if metadata is added), `web/RELEASE.md` (6.1, 13.1, 14.1), `design.md` (1.2 only), `worker/fly.toml` (14.1 only).
- Each task references requirements by their numbers in `requirements.md` and design sections by name. Property tests reference the property numbers in `design.md`.

## Task Dependency Graph

```json
{
  "waves": [
    { "id": 0, "tasks": ["1.1"] },
    { "id": 1, "tasks": ["1.2"] },
    { "id": 2, "tasks": ["2.1"] },
    { "id": 3, "tasks": ["2.2", "2.3", "3.1", "4.1", "4.3"] },
    { "id": 4, "tasks": ["3.2", "4.2", "4.4"] },
    { "id": 5, "tasks": ["3.3", "4.5", "4.6"] },
    { "id": 6, "tasks": ["5"] },
    { "id": 7, "tasks": ["6.1"] },
    { "id": 8, "tasks": ["6.2"] },
    { "id": 9, "tasks": ["7.1", "8.1", "8.2", "9.1"] },
    { "id": 10, "tasks": ["7.2", "7.3", "8.3", "9.2", "9.3", "10.1"] },
    { "id": 11, "tasks": ["10.2", "10.3"] },
    { "id": 12, "tasks": ["10.4"] },
    { "id": 13, "tasks": ["10.5", "11.1"] },
    { "id": 14, "tasks": ["12"] },
    { "id": 15, "tasks": ["13.1"] },
    { "id": 16, "tasks": ["13.2"] },
    { "id": 17, "tasks": ["14.1"] },
    { "id": 18, "tasks": ["14.2"] },
    { "id": 19, "tasks": ["15.1"] },
    { "id": 20, "tasks": ["16"] }
  ]
}
```
