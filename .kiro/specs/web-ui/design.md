# Design Document

## Overview

The Web_App is a new `web/` package: a statically generated Next.js App Router site with two pages (`/` and `/graveyard/[id]`) that present the BEC and BEC-planted entries through the Exhume flow, plus one client component that drives a live séance against the deployed worker. Every page is rendered at build time from files already in the repository (`graveyard/bec/*`, `worker/seeds/bec-planted.json`, `engine/src/seance/schemas/seance-report.schema.json`); no page handler reads these files at request time, and the Web_App has no server-side route of its own beyond what Next.js needs to serve static HTML and the client JS bundle.

The browser talks to the worker directly, exactly as documented in `worker/README.md` sections 3–6. The only Web_App logic with meaningful state is the séance run state machine (`Run_Tracker`), implemented as a pure reducer so its reconnect/backoff/poll-fallback behaviour (Requirement 7) can be tested without a real `EventSource`.

Two blocking findings surfaced during research, both resolved in the maintainer's answers and recorded here:

- **`ALLOWED_ORIGIN` accepts a comma-separated list.** `worker/src/config.ts`'s `origins()` (lines 103–113) splits on `,`, trims each part, and validates each with `parseOrigin`. The Requirement 14.5 value `https://<Production_Host>,http://localhost:3000` is accepted without a worker code change. Not blocking.
- **`plantAllowanceBug` has no imports.** `engine/src/seance/planting.ts` imports nothing (no `node:*`, no sibling module) and only does string search/replace with a built-in `RegExp`. Importing it into the one build-time loader module that never ships to the browser is safe, confirmed by reading the file (reproduced in "Data Loader" below).

## Architecture

```mermaid
flowchart TD
    subgraph BuildTime["Build time (next build)"]
        GF["graveyard/bec/*, worker/seeds/bec-planted.json, engine schema"] --> DL["Data Loader (web/src/data/*)"]
        DL --> SSG["generateStaticParams + page modules"]
        SSG --> HTML["Static HTML + RSC payload"]
    end
    subgraph Browser["Browser (client components only)"]
        SP["SeancePanel (client component)"] --> WC["Worker client (web/src/worker/*)"]
        WC -->|fetch| W["Séance worker (fly.dev)"]
        WC -->|EventSource| W
        SP --> RT["Run_Tracker reducer"]
    end
    HTML --> Browser
```

- **Static generation for everything except the séance panel.** `web/next.config.ts` and the two route modules (`app/page.tsx`, `app/graveyard/[id]/page.tsx`) are server components with no `"use client"` directive; `app/graveyard/[id]/page.tsx` exports `generateStaticParams` returning `[{ id: "bec" }, { id: "bec-planted" }]`. The only client component is `SeancePanel` (Requirement 6, 7, 8), rendered inside the Séance step of the otherwise-static `Entry_Page`. No state library is used: `SeancePanel` calls `useRunTracker` (a thin hook over `createRunTrackerController`, which owns the reducer state), and the small amount of surrounding UI state (the Cached_Report, its load status, and the restart counter) fits in a few `useState` calls, which is simpler than adding a dependency for a single component tree. `SeancePanelView` is the pure presentational half and takes the `RunState` as a prop.
- **No CSS framework.** Global styles and CSS Modules (`web/src/app/globals.css`, `*.module.css`), which Next.js supports with zero extra dependencies, are enough for the theme tokens, focus styles, and 375 px layout rules of Requirement 11. Pulling in Tailwind or similar would add a build dependency for a four-page, dark-theme-only site.
- **Type-only engine boundary.** Every Web_App module except the one Data Loader submodule that calls `plantAllowanceBug` imports engine values with `import type` only (`verbatimModuleSyntax` is already on in `engine/tsconfig.json`, so a value import that should have been type-only is a compile error in `engine`, but `web/`'s own `tsconfig.json` must set the same flag to get the same enforcement on its side of the import). `@exhume/engine`'s `package.json` has no `exports` field, so imports use the same relative path pattern the worker already uses (`"../../engine/src/seance/index.js"`), not a package subpath.

## Components and Interfaces

### Package layout

```
web/
  package.json            # name "web" (so `pnpm --filter web ...` works), private
  tsconfig.json            # strict, verbatimModuleSyntax, extends nothing shared (standalone, like engine/worker)
  next.config.ts            # NEXT_PUBLIC_WORKER_URL check, outputFileTracingRoot (see "Build spike result")
  vitest.config.ts
  src/
    app/
      layout.tsx            # theme tokens, page title default, html lang
      page.tsx               # Graveyard_Page (static)
      graveyard/[id]/page.tsx # Entry_Page (static, generateStaticParams, notFound() for other ids)
      globals.css
    data/
      static-data.ts         # Data_Loader: reads graveyard/ and worker/seeds/, validates, returns typed result
      static-data.test.ts
      planted-port.ts         # the ONE module that imports `plantAllowanceBug` as a value
      planted-port.test.ts
    diff/
      line-diff.ts            # wraps the `diff` package, CRLF normalisation, reconstruction-safe types
      line-diff.test.ts
    worker/
      client.ts               # typed fetch wrappers for the 5 allowed requests + response parsing
      client.test.ts
      errors.ts                # Fixed_Message_Table, a literal copy of the run-error entries of worker/src/errors.ts
      errors.test.ts
    run-tracker/
      reducer.ts               # pure Run_Tracker state machine
      reducer.test.ts
      use-run-tracker.ts        # thin hook: wires reducer to EventSource/fetch/timers (timers injectable)
    components/
      ReportView.tsx
      ReportView.test.tsx
      DiffView.tsx
      AutopsyView.tsx
      SeancePanel.tsx           # "use client"
      HonestyStatement.tsx
      ClassBadge.tsx
    bundle-check/
      scanner.ts                # findLeaks + markers (no vitest import)
      no-engine-leak.test.ts    # scanner self-check on synthetic directories (default test run)
      no-engine-leak.build.ts   # Requirement 9.9/9.10/12.9: greps the built client bundle; run by `pnpm --filter web check:bundle`
```

`web/package.json` adds `web` as a third pnpm-workspace member (`pnpm-workspace.yaml` already globs by directory name listed explicitly, so it needs the new line `- web`).

### `next.config.ts`: build-time file access and the Worker_URL check

```ts
import type { NextConfig } from "next";
import path from "node:path";
import { assertWorkerUrl } from "./config/worker-url.ts";
// Next.js sets process.env.NEXT_PHASE only after it has loaded this file during
// `next build`, so the phase argument is the reliable signal here.
export default function config(phase: string): NextConfig {
  assertWorkerUrl(
    process.env.NEXT_PUBLIC_WORKER_URL,
    phase === "phase-production-build" || process.env.NEXT_PHASE === "phase-production-build",
  );
  return {
    outputFileTracingRoot: path.resolve(process.cwd(), ".."),
  };
}
```

Deviation from the original design (task 3.1): `next.config.ts` exports a function `config(phase)` and detects the build with `phase === "phase-production-build"`. The earlier plan checked only `process.env.NEXT_PHASE`, but Next.js sets that variable after the config file has loaded, so a `NEXT_PHASE`-only check never fired and an unset `NEXT_PUBLIC_WORKER_URL` did not fail the build. `assertWorkerUrl` (in `web/config/worker-url.ts`) throws for an unset, empty, or non-`https://` value when the build flag is true. The `NEXT_PHASE` comparison is kept as a secondary condition. `next.config.ts` is evaluated with `process.cwd()` equal to `web/`, so `path.resolve(process.cwd(), "..")` is the repository root (so the build traces `../graveyard` and `../worker/seeds`). `outputFileTracingRoot` only affects what Next.js traces for the deployment output. `experimental.externalDir` and `turbopack.root` are not needed (see "Build spike result").

### Build spike result

Recorded by task 1.2 of `tasks.md`.

- Next.js version: 16.4.6.
- Options needed in `next.config.ts`: only `outputFileTracingRoot: path.resolve(process.cwd(), "..")`. `experimental.externalDir` and `turbopack.root` are not needed.
- Bundler used by `next build`: Turbopack (the default in Next.js 16; the build banner reads `Next.js 16.4.6 (Turbopack)`).
- Result of the out-of-root import `../../engine/src/seance/planting.ts` (value import of `plantAllowanceBug`): accepted. Compile and the TypeScript step both pass, and the prerendered page shows `1 line removed`.
- Result of `pnpm --filter web build` from a clean state (`web/.next` and `web/node_modules/.cache` deleted, `NEXT_PUBLIC_WORKER_URL=https://exhume-worker.fly.dev`): passes, with routes `/` and `/_not-found` prerendered as static. `cd web && pnpm build` from a clean state passes with the same output.
- Fallback needed (yes or no): no.

Observations that constrain the rest of the design:

- **`web/tsconfig.json` is rewritten by Next.js on build.** `jsx` becomes `react-jsx`, `allowJs` and `esModuleInterop` are added, and `.next/dev/types/**/*.ts` is added to `include`. The design therefore does not require `jsx: "preserve"`; `react-jsx` is the accepted value and the file is committed in the form Next.js writes.
- **`allowImportingTsExtensions` is required.** `planted-port.ts` imports `../../../engine/src/seance/planting.ts` with the `.ts` extension, which `tsc` rejects without this option (it is valid because `noEmit` is true).
- **`@types/diff` is dropped.** It is a deprecated stub, because `diff` 9 ships its own types. With it removed, `pnpm --filter web typecheck` passes on a module that imports `diffLines` from `diff`, and the clean build still passes. `web/package.json` therefore lists `diff` as a dependency and no `@types/diff`. The design has no dependency table and the requirements do not mention `@types/diff`, so nothing else changes.

### Loader path resolution

Page modules are bundled into `.next/server` during `next build`, so `import.meta.dirname` and `__dirname` of a loader module do not point at `web/src/data`. The Data_Loader therefore never uses `import.meta.dirname`, `__dirname`, or `import.meta.url` to find files. It resolves every input from `process.cwd()`, which is `web/` under `pnpm --filter web ...` and on Vercel with root directory `web/`:

```ts
import path from "node:path";

export function repoPath(cwd: string, ...segments: string[]): string {
  return path.resolve(cwd, "..", ...segments);
}
// loadStaticData(cwd = process.cwd()) reads, for example:
//   repoPath(cwd, "graveyard", "bec", "BecToken.sol")
//   repoPath(cwd, "graveyard", "bec", "port.golden.sol")
//   repoPath(cwd, "graveyard", "bec", "autopsy.json")
//   repoPath(cwd, "graveyard", "bec", "seance-report.json")
//   repoPath(cwd, "worker", "seeds", "bec-planted.json")
//   repoPath(cwd, "engine", "src", "seance", "schemas", "seance-report.schema.json")
```

`loadStaticData` takes an optional `cwd` argument (default `process.cwd()`) so tests can point it at a temporary directory. Every failure message names the missing or invalid file and the `cwd` used, for example `static-data: cannot read /tmp/graveyard/bec/BecToken.sol (cwd: /tmp/x): ENOENT`.

### Data Loader (`src/data/static-data.ts`, `src/data/planted-port.ts`)

Two modules split by import safety:

- `static-data.ts` resolves paths as described in "Loader path resolution", then reads and validates `BecToken.sol`, `port.golden.sol`, `autopsy.json`, `seance-report.json`, and `bec-planted.json`, and imports `seanceReportSchema` and `Ajv2020` (type- and value-level — `ajv` is a plain npm dependency already used by `engine` and `worker`, not an engine re-export) to validate the two reports. It imports engine **types only** (`import type { SeanceReport } from "../../../engine/src/seance/index.js"`).
- `planted-port.ts` is the only module in `web/` that imports `plantAllowanceBug` as a value: `import { plantAllowanceBug } from "../../../engine/src/seance/planting.ts"`. It takes the `port.golden.sol` text from `static-data.ts` and returns the Planted_Port text, or throws when the statement is not found exactly once (Requirement 3.6, delegated verbatim to the engine's own check — see Overview).

```ts
// src/data/static-data.ts (shape)
export interface StaticData {
  entries: EntrySummary[];    // built from worker/src/catalogue.ts plus the two reports (see "Entry data source")
  legacySource: string;      // BecToken.sol, as-is (CRLF)
  golden: string;             // port.golden.sol, as-is (LF)
  planted: string;             // output of plantAllowanceBug(golden)
  autopsy: AutopsyFile;         // validated against autopsy-v1.schema.json (reused from engine, type-only + ajv)
  becReport: SeanceReport;      // validated against seance-report.schema.json
  plantedReport: SeanceReport;   // validated against seance-report.schema.json
}
export function loadStaticData(cwd?: string): StaticData; // cwd defaults to process.cwd(); throws Error naming the file and the cwd
```

**Entry data source.** The Graveyard_Page entries and the Entry_Page facts come from `worker/src/catalogue.ts` (`catalogue()`, a server-side value import in `static-data.ts`, which never ships to the browser), combined with the two build-time reports. `graveyard/bec/metadata.json` lacks `address` and `causeOfDeath`, so it cannot be the source. `scanner.ts` checks the client bundle for the catalogue literal `ethereum-mainnet`.

Failure behaviour (Requirement 9.3–9.6): every read is wrapped so a missing file, invalid UTF-8, invalid JSON, or schema failure throws `new Error("<absolute path> (cwd: <cwd>): <reason>")`, which `next build` surfaces as a build failure (Next.js fails the build whenever a page module or `generateStaticParams` throws). The line-existence check (9.6) reads `legacySource.split(/\r\n|\n/)` and confirms `lines[site.location.line - 1]` exists for every Autopsy_File site.

A lint/test guard (Requirement 9.9, 12.10) scans every `.ts`/`.tsx` file under `src/` except `src/data/planted-port.ts` for a value import from `engine/`, failing if found; this is a `vitest` test (`src/data/engine-import-guard.test.ts`) using a regex over file text (`import\s+\{[^}]*\}\s+from\s+["'].*engine`) rejecting any such import line that lacks the word `type`.

### Diff rendering (`src/diff/line-diff.ts`, `src/components/DiffView.tsx`)

**Library:** the `diff` package (`Diff.diffLines(oldStr, newStr)`), per the maintainer's choice. It returns a list of `{ value, added?, removed?, count? }` line groups; `line-diff.ts` normalises each input by stripping a trailing `\r` from every line before calling `diffLines` (Requirement 3.9 — `BecToken.sol` is CRLF, `port.golden.sol`/the Planted_Port are LF) and flattens the result into one typed list:

```ts
export type DiffLine = { kind: "same" | "add" | "remove"; text: string };
export function lineDiff(oldText: string, newText: string): DiffLine[];
```

**Rendering choice: unified, not side-by-side.** At 375 px there is no room for two source columns next to line numbers without horizontal scrolling of the page (Requirement 11.3), so `DiffView` renders one column: each `DiffLine` as a `<div>` row with a leading marker character (`+`, `-`, or a space) in a dedicated `<span>` before the code text, plus a CSS class (`diff-add`/`diff-remove`/`diff-same`) for colour — the marker character satisfies "identifiable by a text marker and not by colour alone" (Requirement 3.1/3.3) independently of the CSS. Line 257 of `BecToken.sol` (Requirement 2.6) and line 85 of `port.golden.sol` get an additional `data-flagged="true"` attribute and a `▶` marker glyph placed in the Autopsy step's source view (a separate, non-diff, line-numbered `<pre>` rendering of `legacySource`), not inside `DiffView` itself, since the highlighted-line requirement (Requirement 2.5) applies to the Legacy_Source view, while the Planted_Change line (Requirement 3.3) is identified by being the diff's one `remove` row.

### Autopsy view (`src/components/AutopsyView.tsx`)

Renders, for each `autopsy.sites[]` entry: `function`, `operator`, each `operands[]` with `name`/`type`, and each `precondition[].hint` (Requirement 2.3), next to a line-numbered `<pre>` of `legacySource` with the `location.line` row marked (Requirement 2.4–2.6). `bec-planted`'s Entry_Page reuses the same `AutopsyView` fed with `staticData.autopsy` and `staticData.legacySource` (the `bec` files) and renders `HonestyStatement`'s sibling note from Requirement 2.7 ("the autopsy and legacy source shown are those of `bec`") directly above it.

### Report view (`src/components/ReportView.tsx`, `ClassBadge.tsx`)

Field-by-field mapping from `Report_Schema`, read only through a narrow `ReportViewProps { report: SeanceReport }` (type-only engine import):

| Report_Schema field | Rendered as |
|---|---|
| `counts.match`, `counts["reason-modernised"]`, `counts.exorcised`, `counts["port-bug"]` | Four `ClassBadge` cells: symbol + text label + count + `Class_Explanation` |
| `totalCalls` | "`N` calls" |
| `firstExorcismFuzzOrdinal` | ordinal, or "no exorcism was found" when `null` |
| `exorcisms[]` | one row per Finding: `function`, `site` (`id` + `location.line`, or "unattributed"), Shrunk_Sequence (`precedingCalls` then the Finding's own call), each call's `function`/`sender`/`value`/`calldata` |
| `portBugs[]` | same, plus `differingFields` |
| `unshrunk`/`unshrunkReason` | "not shrunk — `<reason>`" badge on the Finding row |

`ClassBadge` keeps the schema spelling (`port-bug`) as the value used for keys/data attributes and CSS class names, and only the human label says "port bug" (Requirement 4.1 uses the schema spelling in data, the display label differs — this is the one place the two spellings coexist, so the component takes a `classification: "match" | "reason-modernised" | "exorcised" | "port-bug"` prop and a co-located `const CLASS_LABEL: Record<Classification, string>` and `const CLASS_SYMBOL: Record<Classification, string>` map it to text + glyph, e.g. `match` → "●", `reason-modernised` → "◐", `exorcised` → "✕" (fully resolved, panic acknowledged), `port-bug` → "▲". `ReportView` never destructures a `Report` field outside this table (Requirement 4.11), enforced by keeping all field access inside one small set of typed accessor functions reviewed against the schema.

### Worker client (`src/worker/client.ts`)

Typed wrappers for exactly the five requests the worker documents for these use cases (`worker/README.md` §3–6):

```ts
export interface EntriesResponse { entries: EntrySummary[] }
export async function getEntries(baseUrl: string): Promise<WorkerResult<EntriesResponse>>;
export async function getEntryReport(baseUrl: string, entryId: string): Promise<WorkerResult<EntryReportResponse>>;
export async function startSeance(baseUrl: string, entryId: string): Promise<WorkerResult<StartResponse>>; // BUSY arrives as an error with code "BUSY"
export async function getRun(baseUrl: string, runId: string): Promise<WorkerResult<RunStatusResponse>>;
export function openSeanceEvents(baseUrl: string, runId: string): EventSource; // thin wrapper, no parsing here
```

`WorkerResult<T> = { ok: true; value: T } | { ok: false; error: WorkerClientError }`, where `WorkerClientError` is one of `{ kind: "http"; status: number; code: ErrorCode | "UNKNOWN"; retryAfterSeconds?: number; scope?: RateLimitScope; busy?: BusyPayload; cachedReport?: CachedReportPayload | null }` or `{ kind: "network" }` or `{ kind: "parse" }`. `scope` is set for `RATE_LIMITED`; `details.scope` values other than `ip-requests`, `ip-starts`, and `global-daily` (including `sse`) map to `"other"`. `busy` and `cachedReport` are set for `BUSY`, and a `BUSY` body with a malformed `busy` or `cachedReport` becomes `{ kind: "parse" }`. Every response body is run through a small runtime validator (hand-written type guards, not a schema library — the shapes are small and fixed) before any field is trusted; a response that doesn't match the documented shape becomes `{ kind: "parse" }`, which `SeancePanel` always treats as Live_Unavailable (Requirement 7.9: raw error text and raw bodies are never shown — `client.ts` is the only place that sees them, and only `error.code`, `scope`, `retryAfterSeconds`, `busy`, and `cachedReport` cross into `WorkerClientError`). The report guard checks only the fields the UI reads (`schemaVersion`, `contract`, `totalCalls`, `counts`, `firstExorcismFuzzOrdinal`, `exorcisms`, `portBugs`); the worker validates the full report against the schema. The `Retry-After` header is parsed with `Number.parseInt` and clamped to `>= 0`; a missing/invalid header falls back to the worker's documented default (5 s for `NOT_READY`; every other response uses its own `Retry-After`).

### Run_Tracker reducer (`src/run-tracker/reducer.ts`)

A pure function `runTrackerReducer(state: RunState, event: RunEvent): RunState`. States and events are closed unions so the reducer is exhaustive and the transition table below is directly checkable.

**States:**

| State | Fields |
|---|---|
| `idle` | — |
| `starting` | — (POST in flight) |
| `busy` | `activeRunId: string \| null`, `retryAfterSeconds`, `cachedReport: SeanceReport \| null` |
| `rateLimited` | `scope: "ip-requests" \| "ip-starts" \| "global-daily" \| "other"`, `retryAfterSeconds` |
| `notReady` | `retryAfterSeconds`, `retriedOnce: boolean` |
| `running` | `runId`, `phase: RunPhase \| null`, `progress: Progress \| null`, `streamState: "open"` |
| `reconnecting` | `runId`, `phase`, `progress`, `failedAttempts: 1 \| 2 \| 3`, `failedReads: 0 \| 1 \| 2`, `delayMs: 2000 \| 4000 \| 8000` |
| `polling` | `runId`, `phase`, `progress`, `failedReads: 0 \| 1 \| 2` |
| `terminal` | `runId`, `status: "succeeded" \| "failed" \| "timed-out"`, `report: SeanceReport \| null`, `errorCode: string \| null` |
| `unavailable` | `lastReport: SeanceReport \| null` (always `null` from the reducer; the panel supplies the report to show: Cached_Report, else Static_Data Report) |

**Events:** `START_REQUESTED`, `START_OK { runId }`, `START_BUSY { activeRunId, retryAfterSeconds, cachedReport }` (flat, no nested `busy`), `START_RATE_LIMITED { scope, retryAfterSeconds }`, `START_NOT_READY { retryAfterSeconds }`, `START_FAILED` (network/parse/any other error), `STREAM_PHASE { phase }`, `STREAM_PROGRESS { progress }`, `STREAM_HEARTBEAT`, `STREAM_DONE { status, report, errorCode }`, `STREAM_ERROR`, `RECONNECT_TIMER_FIRED`, `RECONNECT_OPENED`, `POLL_RESULT { run }` where `run` is `{ status: "running", phase, progress }` or `{ status: <terminal>, report, errorCode }`, `POLL_RUN_NOT_FOUND`, `POLL_NETWORK_ERROR`, `NOT_READY_RETRY_TIMER_FIRED`, `NOT_READY_RETRY_RESULT { result }` where `result` is a start outcome event, `WATCH_BUSY_RUN`.

**Reducer rules that the table does not show:**

- `failedAttempts` counts stream errors in a row since the last `RECONNECT_OPENED`. The first drop is 1. The reconnects after 2 s, 4 s, and 8 s that fail again are errors 2, 3, and 4. Error 4 moves the state to `polling`.
- `failedReads` counts failed `GET /seances/:id` reads (`POLL_NETWORK_ERROR`) in a row, in `reconnecting` and `polling`. It is separate from `failedAttempts`, which keeps its meaning (stream errors in a row). It starts at 0 on the first `STREAM_ERROR`, is carried unchanged across later `STREAM_ERROR` events (including the move to `polling`), and is reset to 0 by any `POLL_RESULT` that keeps the state live and by `RECONNECT_OPENED` (the state becomes `running`, which carries no count). The 3rd failed read in a row gives `unavailable`.
- A phase is never rejected for being out of order or missing. The reducer accepts any `RunPhase` as the first and as the next phase. A `progress` event also sets `phase` when none is known yet.
- `STREAM_PHASE`, `STREAM_PROGRESS`, `STREAM_HEARTBEAT`, and `STREAM_DONE` are accepted in `running`, `reconnecting`, and `polling`. `STREAM_HEARTBEAT` changes nothing and returns the same state object. An event that changes nothing returns the same state object.
- `unavailable.lastReport` is always `null`. The panel picks the report to show.

**Transition table (full; mirrors Requirement 6, 7, 8):**

| From | Event | To | Notes |
|---|---|---|---|
| `idle`, `busy`, `rateLimited` | `START_REQUESTED` | `starting` | Req 6.5; the visitor may retry from `busy` and `rateLimited` |
| `starting` | `START_OK` | `running` (phase `null`, progress `null`, streamState `open`) | Req 6.6 |
| `starting` | `START_BUSY` | `busy` | Req 7.1 |
| `busy` | `WATCH_BUSY_RUN` | `running` | only when `activeRunId` is not `null`, Req 7.2–7.3 |
| `starting` | `START_RATE_LIMITED` | `rateLimited` | Req 7.4, 7.14 |
| `starting` | `START_NOT_READY` | `notReady` (`retriedOnce: false`) | Req 7.12 |
| `starting` | `START_FAILED` | `unavailable` | Req 7.5 |
| `notReady` (`retriedOnce: false`) | `NOT_READY_RETRY_TIMER_FIRED` | `notReady` (`retriedOnce: true`) | the controller re-sends the POST |
| `notReady` (`retriedOnce: true`) | `NOT_READY_RETRY_RESULT { result }` | `running`/`busy`/`rateLimited` when `result` is `START_OK`/`START_BUSY`/`START_RATE_LIMITED`; `unavailable` for any other `result` (including a second `START_NOT_READY`) | Req 7.12 |
| `running`, `reconnecting`, `polling` | `STREAM_PHASE` / `STREAM_PROGRESS` | same kind, `phase`/`progress` updated | Req 6.8–6.9 |
| `running`, `reconnecting`, `polling` | `STREAM_HEARTBEAT` | unchanged (same object) | Req 6.13 |
| `running`, `reconnecting`, `polling` | `STREAM_DONE` | `terminal` | Req 6.10–6.11 |
| `running` | `STREAM_ERROR` | `reconnecting` (`failedAttempts: 1`, `delayMs: 2000`) | the controller closes the stream and sends `GET /seances/:id` (Req 7.6) |
| `reconnecting` | `STREAM_ERROR` | `reconnecting` (`failedAttempts` 2 with `delayMs` 4000, then 3 with 8000), or `polling` from `failedAttempts: 3` | Req 7.10–7.11 |
| `reconnecting`, `polling` | `POLL_RESULT { run: running }` | same kind, `phase`/`progress` updated from `run` when present, `failedReads: 0` | Req 7.8, 7.10–7.11 |
| `running` | `POLL_RESULT` | unchanged, except a terminal `run` gives `terminal` | |
| `reconnecting`, `polling`, `running` | `POLL_RESULT { run: terminal }` | `terminal` | Req 7.7 |
| `reconnecting` | `RECONNECT_TIMER_FIRED` | `reconnecting` (unchanged; the controller opens a new `EventSource`) | — |
| `reconnecting` | `RECONNECT_OPENED` | `running` (failure count reset) | Req 7.13 |
| `reconnecting`, `polling` | `POLL_NETWORK_ERROR` (network, parse, `NOT_READY`, any other failed read) | same kind with `failedReads` + 1 while `failedReads` is 0 or 1; `unavailable` when `failedReads` is 2 (the 3rd failure in a row) | Req 7.8 |
| `reconnecting`, `polling` | `POLL_RUN_NOT_FOUND` | `unavailable` at once. A 404 means the worker no longer knows the run (for example after a restart), so retrying cannot help | Req 7.8 |
| `terminal` | any event | `terminal` | absorbing: a terminal Run_State never leaves terminal (the panel remounts the tracker, see below) |
| `unavailable` | any event | `unavailable` | absorbing within one followed Run |

Any event not listed for the current state returns the same state.

### `use-run-tracker.ts`: the controller and the thin hook

```ts
export interface RunTrackerApi {
  startSeance: (baseUrl: string, entryId: string) => Promise<WorkerResult<StartResponse>>;
  getRun: (baseUrl: string, runId: string) => Promise<WorkerResult<RunStatusResponse>>;
}
export interface RunTrackerDeps {
  api: RunTrackerApi;                                  // default: client.ts (global fetch)
  openEventSource: (runId: string) => EventSource;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  now: () => number;                                   // reserved; the controller has no deadline and does not read it
}
export function createRunTrackerController(baseUrl: string, entryId: string, deps: RunTrackerDeps): RunTrackerController;
// RunTrackerController: getState, subscribe, holdSeance, watchBusyRun, dispose
export function useRunTracker(baseUrl: string, entryId: string, deps?: Partial<RunTrackerDeps>): {
  state: RunState;
  holdSeance: () => void;
  watchBusyRun: () => void;
};
```

`createRunTrackerController` is a plain function with no React and no DOM. It makes no decisions of its own: after each dispatch it looks at the new reducer state and runs what that state asks for (the POST, the NOT_READY repeat, the stream, the re-read-then-reconnect cycle, the 3 s poll). Every decision (which state to move to, when to stop) lives in `reducer.ts`. A side effect is replaced only when the state's effect key changes, and late async results of a replaced effect are dropped. `useRunTracker` is a thin wrapper that creates the controller in an effect, mirrors its state into `useState`, and disposes it on unmount. `deps` are injected, which lets `use-run-tracker.test.ts` run under `vitest` with a fake `api`, a fake `EventSource`, and fake timers instead of real network I/O.

Controller rules:

- `GET /seances/:id` results map to `POLL_RESULT { run }`, `POLL_RUN_NOT_FOUND` (404 `RUN_NOT_FOUND`), or `POLL_NETWORK_ERROR`. A `NOT_READY` on `GET /seances/:id` (and every other error) maps to `POLL_NETWORK_ERROR`: it counts as one failed read and is not repeated at once.
- `POST /seances` results map to start outcome events. When `Retry-After` is missing or invalid, the fallback wait is 5 s for `BUSY` and 60 s for `RATE_LIMITED` (`NOT_READY` uses the client's 5 s default).
- Before each reconnect the controller sends `GET /seances/:id` (SSE does not replay), then waits `delayMs`, then opens the new stream. A tolerated failed read (reducer stays in `reconnecting`) does not stall the cycle: the reconnect timer is still armed and the stream is opened after `delayMs`. In `polling`, a tolerated failed read leaves the 3 s timer running.
- There is no client-side deadline. Polling continues until the reducer reaches `terminal` or `unavailable`.
- `terminal` and `unavailable` are absorbing, so `SeancePanel` remounts the tracker (a React `key` bump) when the visitor presses "Hold séance" after either state, and starts the new run from the fresh `idle` state.

**Read-failure tolerance (specified behaviour).** While `reconnecting` or `polling`, a failed `GET /seances/:id` (a network error, `NOT_READY`, or an unparsable body) is tolerated. The state moves to `unavailable` only after 3 failed reads in a row, and any successful read (`POLL_RESULT`, running or terminal) resets the count. A 404 `RUN_NOT_FOUND` is the exception and moves to `unavailable` at once. The 3-in-a-row rule gives a blip of up to about 6 s during the poll fallback (two 3 s intervals) before live tracking ends.

### Live run timings and late-joined streams

Measured by the deployed worker's full smoke test on 30 Nov: `bec` takes about 40 s, `bec-planted` about 97 s, and the worker timeout is 300 s. A run emits about 60 `progress` events, at most 2 per second. The progress copy therefore never promises less than about 2 minutes: "A séance usually finishes in under 2 minutes, but it can take longer." (`DURATION_COPY`, one wording for every entry). The reducer keeps only the latest progress and returns the same state object for an event that changes nothing, so the event rate needs no throttling.

A stream may start mid-run with no `building` phase (the smoke test saw discovery, witness, replay). The reducer accepts any phase first. The panel shows the current phase on connect and marks other phases by position only ("current", "earlier phase"), and never claims that an earlier phase was seen.

### Honesty statement placement

`HonestyStatement.tsx` is one component rendered twice per `Entry_Page`: once inside the Autopsy step's wrapper and once inside the Resurrection step's wrapper (Requirement 5.1), each time with the same three fixed sentences (Requirement 5.2–5.4) as static JSX text, not data-driven — there is nothing to vary per entry.

### Configuration

Covered above under `next.config.ts`. `NEXT_PUBLIC_WORKER_URL` is read in exactly two places: `next.config.ts` (build-fail check) and `src/worker/client.ts`'s call sites get it passed in as `baseUrl` from `app/layout.tsx` reading `process.env.NEXT_PUBLIC_WORKER_URL` once (Next.js inlines `NEXT_PUBLIC_*` vars at build time for both server and client components). When unset in `next dev`, `baseUrl` is `undefined` and `SeancePanel` renders Static_Only_Mode (Static_Data content plus the unavailable note) without calling `client.ts` at all.

### Accessibility

- Focus styles: a global `:focus-visible` outline (2px, high-contrast against the dark theme) in `globals.css`, applied to links, the "Hold séance" button, and the watch-busy-run action (Requirement 11.5).
- Keyboard: all interactive elements are native `<a>`/`<button>`, so tab order and activation are free; no `onClick`-only `<div>`.
- 375 px: `DiffView`, `AutopsyView`'s source `<pre>`, and the calldata rows get `overflow-x: auto` inside a fixed-width container; the page body itself has no horizontal overflow.
- Heading levels: the entry page has one `<h1>` (entry name) and an `<h2>` per step ("1. Autopsy", "2. Resurrection", "3. Séance"). The panel's own heading "Séance" in `SeancePanelView` is an `<h3>` (`aria-labelledby="seance-heading"`) under "3. Séance"; report headings inside the panel are also `<h3>`. Headings never skip a level.
- `aria-live="polite"` region in `SeancePanelView` that announces phase changes and terminal statuses only (Requirement 6.12; also "The worker is starting" and the unavailable sentence). The phase, progress counts, and every other run text sit outside the live region, so repeated progress ticks do not spam it.
- The "Hold séance" button is disabled in the `starting`, `notReady`, `running`, `reconnecting`, and `polling` states (Requirement 6.7), and enabled otherwise. After `terminal` or `unavailable` it restarts the tracker (see "`use-run-tracker.ts`").
- Report shown under the run state (`pickReport`): the run's own report on `succeeded`; the `busy` state's `cachedReport`; otherwise the Cached_Report from `GET /entries/<id>/report`; otherwise the Static_Data Report. This is how the panel supplies the report for `unavailable`.

### Theme tokens

CSS custom properties in `:root` of `globals.css`: `--bg`, `--fg`, `--accent` (a restrained purple/orange), `--border`, `--mono-font-stack`, `--focus-ring`. Contrast of `--fg` on `--bg` and of badge text on badge background is checked against 4.5:1 by hand-picking values (e.g. `#e8e6f0` on `#15111c`) rather than a runtime check, since the palette is fixed and small (Requirement 11.6).

## Data Models

```ts
// Re-exported/narrowed from engine types (import type only outside planted-port.ts)
import type { SeanceReport, Finding, ClassificationCounts } from "../../../engine/src/seance/index.js";

export type Classification = "match" | "reason-modernised" | "exorcised" | "port-bug";

export interface AutopsySite {
  id: string;
  function: string;
  operator: string;
  operands: { kind: string; name: string; type: string }[];
  location: { file: string; line: number; column: number };
  precondition: { kind: string; hint: string }[];
}
export interface AutopsyFile { schemaVersion: string; contract: string; sites: AutopsySite[] }

export interface StaticData {
  legacySource: string;
  golden: string;
  planted: string;
  autopsy: AutopsyFile;
  becReport: SeanceReport;
  plantedReport: SeanceReport;
}

export type DiffLine = { kind: "same" | "add" | "remove"; text: string };

export type EntrySummary = {
  id: string; name: string; description: string; contract: string; address: string;
  network: string; solcVersion: string; optimizer: boolean; causeOfDeath: string;
  plantedBugDemonstration: boolean;
  lastReport: { available: boolean; generatedAt: string | null; source: "seed" | "run" | null;
    runId: string | null; firstExorcismFuzzOrdinal: number | null; counts: ClassificationCounts | null };
  busy: boolean;
};

export type RunPhase = "building" | "discovery" | "witness" | "replay";
export type RunStatus = "running" | "succeeded" | "failed" | "timed-out";
export type Progress = { phase: RunPhase; elapsedMs: number; calls: number; fuzzCalls: number;
  counts: ClassificationCounts; firstExorcismFuzzOrdinal: number | null; updatedAt: string };

// RunState / RunEvent unions: see "Run_Tracker reducer" above.
```

No Web_App type is a second definition of a wire shape the worker or engine already defines with authority; `SeanceReport`, `Finding`, and `ClassificationCounts` are imported as types from the engine, and `EntrySummary`/`Progress` mirror the worker's documented JSON shapes (worker/README.md §"GET /entries", §"GET /seances/:id") because the worker package exposes no shared type declaration file for its HTTP responses.

## Correctness Properties

*A property is a characteristic or behavior that should hold true across all valid executions of a system — essentially, a formal statement about what the system should do. Properties serve as the bridge between human-readable specifications and machine-verifiable correctness guarantees.*

### Property 1: Diff reconstruction

For any two line-based texts `oldText` and `newText` (lines may or may not carry a trailing carriage return), computing `lineDiff(oldText, newText)` and then concatenating the `same` and `remove` lines in order SHALL reproduce the CRLF-normalised lines of `oldText`, and concatenating the `same` and `add` lines in order SHALL reproduce the CRLF-normalised lines of `newText`.

**Validates: Requirements 3.2, 3.9**

### Property 2: Report_View renders any schema-valid report without error

For any `SeanceReport` value that satisfies the structural shape of the Report_Schema (varying `counts`, `totalCalls`, `firstExorcismFuzzOrdinal` including `null`, the length and contents of `exorcisms`/`portBugs`, and the shrunk/unshrunk and site-present/absent/unattributed variations of each `Finding`), rendering it with `ReportView` SHALL complete without throwing, and the four rendered count values SHALL equal `report.counts.match`, `report.counts["reason-modernised"]`, `report.counts.exorcised`, and `report.counts["port-bug"]`.

**Validates: Requirements 4.10**

### Property 3: Run_Tracker reconnect/backoff/poll-fallback invariants

For any sequence of `RunEvent`s applied to the reducer starting from `running`, (a) the reducer never throws, (b) the number of consecutive failed Reconnect_Attempts recorded in the state only resets to 0 on a `RECONNECT_OPENED` event, (b2) `failedReads` increases by exactly 1 on each `POLL_NETWORK_ERROR` while `reconnecting` or `polling`, the 3rd in a row gives `unavailable`, `POLL_RESULT` resets it to 0, and `STREAM_ERROR` leaves it unchanged, (c) each `STREAM_ERROR` while `reconnecting` increases `failedAttempts` by exactly 1 and doubles `delayMs` up to the sequence 2000, 4000, 8000, (d) once `failedAttempts` would exceed 3 the state becomes `polling` and no further `delayMs`-based reconnect is scheduled, and (e) once the state is `terminal` or `unavailable`, no subsequent event changes it.

**Validates: Requirements 7.6, 7.7, 7.8, 7.10, 7.11, 7.13**

### Property 4: Reconnect equivalence (model-based)

For any sequence of `STREAM_PHASE`/`STREAM_PROGRESS`/`STREAM_ERROR`/`POLL_RESULT` events that ends in a `STREAM_DONE` event with terminal data `D`, the `RunState` produced by folding the reducer over that sequence SHALL equal the `RunState` produced by applying a single `STREAM_DONE` event with the same data `D` to the `running` state.

**Validates: Requirements 12.3**

## Error Handling

| Condition | Web_App behaviour | Requirement |
|---|---|---|
| `GET /entries` non-200, network error, or unparsable body | Graveyard_Page falls back to Static_Data for `bec` and `bec-planted`, shows the unavailable note "Live séances are unavailable. The counts shown are from build-time data." | 1.5, 1.6 |
| `GET /entries` 200 | Graveyard_Page lists the worker's entries and shows the live-list note "Entries and counts are from the worker's cached reports." (`LIVE_NOTE` in `LiveGraveyard.tsx`) | 1.5 |
| `GET /entries/<id>/report` non-200/network/unparsable | Séance step keeps the Static_Data Report already shown; no Cached_Report replaces it | 6.1–6.3, 7.5 |
| `POST /seances` → `BUSY` | `busy` state; show `cachedReport` or Static_Data Report; offer watch action if `busy.runId` present | 7.1–7.3 |
| `POST /seances` → `RATE_LIMITED` (`ip-requests`/`ip-starts`/`global-daily`) | `rateLimited` state; scope sentence + `Retry-After` | 7.4 |
| `POST /seances` → `RATE_LIMITED` (any other scope, e.g. future codes) | `rateLimited` state with the generic "too many requests" sentence | 7.14 |
| `POST /seances` → `NOT_READY` | `notReady` state; "The worker is starting"; auto-repeat once after `Retry-After`; on second failure → `unavailable` | 7.12 |
| `GET /seances/:id` → `NOT_READY`, or any other failed GET while `reconnecting`/`polling` | treated as a poll network error: one failed read; the 3rd in a row → `unavailable` (see "`use-run-tracker.ts`") | 7.8 |
| Stream joined mid-run (first event is not `building`) | current phase shown on connect; no earlier phase claimed | 6.14 |
| `EventSource.onerror` | close stream, `GET /seances/:id`; terminal → show result; running + attempts < 3 → backoff reconnect (2/4/8 s); running + attempts == 3 → 3 s polling; 404 → `unavailable`; a failed read (network/parse/`NOT_READY`) is tolerated until 3 in a row → `unavailable` | 7.6–7.11 |
| Run ends `failed`/`timed-out` | Fixed_Message_Table sentence for `error.code` (fallback `INTERNAL` for unknown codes); `TIMEOUT` gets the extra warm-up sentence; last Cached_Report/Static_Data Report shown; button re-enabled | 8.1–8.6 |
| Any worker error body | Only `error.code`/`details.scope`/`Retry-After`/`busy`/`cachedReport` cross out of `client.ts`; raw `message`, status line, and body are never rendered | 7.9 |
| Static_Data file missing/invalid/non-schema-valid, or Planted_Change not found exactly once | Build fails with an error naming the file | 9.3–9.6, 3.6 |
| `NEXT_PUBLIC_WORKER_URL` unset/non-https at `next build` | Build fails naming the variable | 10.7 |
| `NEXT_PUBLIC_WORKER_URL` unset at `next dev` | Static_Only_Mode, no worker request attempted | 10.8 |

## Testing Strategy

**Unit and integration tests** (vitest):
- `reducer.test.ts`: one example per terminal `Run_Status` (`succeeded`/`failed`/`timed-out`), `BUSY` with and without `busy.runId`, `RATE_LIMITED` for each of `ip-requests`/`ip-starts`/`global-daily`, `NOT_READY` then success and `NOT_READY` then a second failure, a stream error recovered via polling, a stream error ending in 404, the 2 s/4 s/8 s backoff sequence, and the switch to 3 s polling after 3 failures (Requirement 12.1, 12.2).
- `static-data.test.ts`: loads the real files and asserts the two documented `ReportView`-relevant fixtures (counts 8081/56/184/0, `totalCalls` 8321, `firstExorcismFuzzOrdinal` 82, one `batchTransfer` exorcism at line 257 for `bec`; counts 7792/52/191/35, `totalCalls` 8070, `firstExorcismFuzzOrdinal` 7, one `batchTransfer` exorcism and one `transferFrom` port bug for `bec-planted`) (Requirement 12.4, 12.5); a cwd case (the loader finds all files when `cwd` is `web/`, the vitest cwd under `pnpm --filter web exec vitest`); a wrong-cwd case (`cwd` set to an unrelated temp directory) asserting the error names the missing file and the cwd (Requirements 9.12, 12.12); a missing-file case using a temp copy with one file deleted, asserting the thrown error names the file (Requirement 12.6); validates both real reports against `seance-report.schema.json` with `ajv` (Requirement 12.8).
- `planted-port.test.ts`: asserts the Planted_Port differs from the Golden_Port by exactly the removal of line 85 of the real `port.golden.sol` (Requirement 12.7).
- `errors.test.ts`: asserts the Web_App's `Fixed_Message_Table` equals, code for code, the `FIXED_MESSAGES` entries of `worker/src/errors.ts` for every code in Requirement 8.2 (Requirement 12.11). The test reads `worker/src/errors.ts` as text and parses the table, because importing it would pull engine runtime modules into web's `tsc` program. It is a plain equality unit test, not a property, since the mapping is a fixed finite table.
- `engine-import-guard.test.ts`: static source-text check that every engine import outside `src/data/planted-port.ts` is `import type` (Requirement 9.9, 12.10).
- `no-engine-leak.build.ts`: run by `pnpm --filter web check:bundle` (`vitest --run --config vitest.bundle.config.ts`) after `pnpm --filter web build`, and kept out of the default `pnpm --filter web test` so tests pass on a clean checkout with no `.next`. It greps the emitted client JS for the identifier `plantAllowanceBug` and the string `expected exactly one allowance decrement`, asserting neither appears (Requirement 9.10, 12.9). A missing `.next/static` fails with a message to run `pnpm --filter web build` first. The scanner itself is unit-tested on synthetic directories in `no-engine-leak.test.ts`, which does run in the default test run. This is a build-artifact check, not a property, because there is one build output to check, not a varying input space.
- `client.test.ts`: example tests with mocked `fetch` for each documented response shape (200, `BUSY`, `RATE_LIMITED` ×4 scopes, `NOT_READY`, malformed body → `parse` error), asserting only the documented fields cross into `WorkerClientError`.
- `ReportView.test.ts`: example tests against the two real report fixtures (same assertions as `static-data.test.ts`, rendered), plus an empty-findings case and an `unshrunk` case.

**Property-based tests** (fast-check, ≥100 iterations each, see Correctness Properties):
- Property 1 (diff reconstruction) — generator: arrays of short ASCII lines for `oldText`/`newText`, each line optionally suffixed with `\r`.
- Property 2 (Report_View renders any schema-valid report) — generator: a hand-written `fc.record` builder for `SeanceReport` covering the varying fields listed in the property, built from the real reports as a structural template rather than full JSON-Schema-driven generation.
- Property 3 (reducer invariants) — generator: `fc.array` of `RunEvent` values drawn from a weighted arbitrary that favours `STREAM_ERROR`/`POLL_RESULT`/timer-fired sequences.
- Property 4 (reconnect equivalence) — generator: `fc.array` of non-terminal events followed by one `STREAM_DONE`, compared against the direct single-event path.

Each property test is tagged `// Feature: web-ui, Property N: <title>` and configured with `{ numRuns: 100 }` or higher.

## Vercel project settings and release order

| Setting | Value |
|---|---|
| Project name | `exhume` |
| Root directory | `web/` |
| Include files outside the root directory in the Build Step | On |
| Node.js version | 24.x |
| Environment variable | `NEXT_PUBLIC_WORKER_URL = https://exhume-worker.fly.dev` (Production only. The release uses the Vercel CLI route, `vercel --prod` from the repository root with no Git connection, so no preview deployment is ever built; a Preview build would fail by design without the variable, and preview origins are not added to the worker's `ALLOWED_ORIGIN`) |
| Framework preset | Next.js (auto-detected) |

**Pre-release checks** (before step 1): `pnpm --filter web build`, then `pnpm --filter web check:bundle`; `pnpm --filter web typecheck` and `pnpm --filter web test` run separately and need no build.

**Release order** (Requirement 14.4–14.7):

1. Create the Vercel project `exhume` with the settings above using the Vercel CLI from the repository root (`vercel link` with root directory `web`, `vercel env add`, then `vercel --prod`; no Git connection, no push needed; steps in `web/RELEASE.md` section 3) and deploy `web/` (static-only is fine at this point; the worker's `ALLOWED_ORIGIN` does not yet include the production host, so `SeancePanel` runs in the unavailable-note fallback).
2. Note the project's Production_Host (the stable `exhume...vercel.app` domain Vercel assigns to the project, not a per-deployment URL; it is the `Aliased:` line of the `vercel --prod` output).
3. The maintainer updates `worker/fly.toml`'s `[env] ALLOWED_ORIGIN` to `"https://<Production_Host>,http://localhost:3000"` and runs, by hand, from the repository root:
   ```sh
   fly deploy . --config worker/fly.toml --ha=false --build-arg WORKER_VERSION=$(git rev-parse --short HEAD)
   ```
   This single redeploy is the only worker change; no Web_App task runs `fly`.
4. Verify from a browser at the Production_Host that `POST /seances` and the event stream succeed (no `CORS_ORIGIN_NOT_ALLOWED`).

## Notes on scope not covered by Correctness Properties

IaC/Vercel settings (this section's table), the theme/accessibility requirements, and the honesty-statement/autopsy-view literal text are example- or configuration-level requirements, not properties: they do not vary with input, so they are covered by the unit tests above rather than by property-based tests, per the PBT-applicability guidance.
