# Exhume séance worker

The worker is the HTTP service that runs séances for the Exhume web app. A séance fuzzes the original BEC (BeautyChain) runtime bytecode against the hand-checked Solidity 0.8 port and classifies every divergence. The worker runs the engine (`engine/src/seance`) inside its own Node process and calls `forge` through a locked-down process runner.

This is a **demonstration service. It has no authentication and no guarantee of availability after 29 Jan 2027.** Do not build anything that depends on it.

## Contents

1. [What the worker does and does not run](#1-what-the-worker-does-and-does-not-run)
2. [Entries](#2-entries)
3. [API reference](#3-api-reference)
4. [curl examples](#4-curl-examples)
5. [Browser example: EventSource](#5-browser-example-eventsource)
6. [Busy_Response and Rate_Limit_Response](#6-busy_response-and-rate_limit_response)
7. [Sandbox and allow-list design](#7-sandbox-and-allow-list-design)
8. [Configuration](#8-configuration)
9. [Seed reports and the offline seed procedure](#9-seed-reports-and-the-offline-seed-procedure)
10. [Always-on Machine and burst behaviour](#10-always-on-machine-and-burst-behaviour)
11. [Deployment, cost, and availability](#11-deployment-cost-and-availability)

## 1. What the worker does and does not run

**The BEC autopsy and the BEC port are hand-checked golden files. They are not produced by an automated codemod run when you call the API.**

- `graveyard/bec/port.golden.sol` is the Solidity 0.8 port of BEC. It was written by hand, applying the rewrite rules of the project (checked operators for SafeMath, `constructor`, `emit`, `calldata`, `view`, `fallback()`), with no logic change. The contract keeps the name `BecToken`.
- `graveyard/bec/autopsy.json` is the autopsy report. It lists the unchecked arithmetic sites of the legacy source (including `batchTransfer`'s `cnt * _value`), and it was written by hand against `engine/src/seance/schemas/autopsy-v1.schema.json`.
- The original side is `graveyard/bec/BecToken.sol` (solc 0.4.19, optimizer off), verified source from Sourcify. Before any fuzzing, the engine compiles it and compares the result with the mainnet runtime code in `graveyard/bec/runtime.hex`. A mismatch ends the Run with `BYTECODE_MISMATCH`.
- The séance then fuzzes the **original bytecode** against the **hand-checked port** (`port.golden.sol`).

The worker does not run an autopsy or a resurrection (codemod) on request. It reads these files from the graveyard directory and runs only the séance (the fourth stage of the Exhume flow). Do not read a séance result as proof that an automated port is correct. It shows how this one hand-checked port behaves against the original bytecode.

The `bec-planted` entry (section 2) edits the golden port text on the server. It never writes to the graveyard.

## 2. Entries

The catalogue is fixed in code and has two entries.

| `id` | What it is | `plantedBugDemonstration` |
|---|---|---|
| `bec` | BeautyChain `BecToken`, `0xC5d105E63711398aF9bbff092d4B6769C82F793D`, `ethereum-mainnet`, solc `0.4.19`, optimizer off, cause of death `batchOverflow, 2018`. Original bytecode against the hand-checked golden port. | `false` |
| `bec-planted` | The golden port with the `transferFrom` allowance decrement removed on purpose, by one fixed string edit on the server. The séance is expected to report a port bug. | `true` |

Entry ids match `^[a-z0-9]+(-[a-z0-9]+)*$` (1 to 32 characters). A request can only pick an id. It cannot supply any source.

## 3. API reference

All responses are JSON (`Content-Type: application/json`) except the event stream. Every error has one shape:

```json
{ "error": { "code": "RUN_NOT_FOUND", "message": "Run not found.", "details": {} } }
```

`message` is printable ASCII, at most 500 characters, and contains no path or stack trace. `details` is optional. Engine error text goes to the worker log only, never to the client.

### Order of checks

Every request goes through these steps in this order, and the first one that fails answers:

1. CORS (a disallowed `Origin` gets 403).
2. `ip-requests` rate limit (every route except `GET /healthz`).
3. CORS preflight (`OPTIONS`).
4. Readiness gate (503 `NOT_READY`, except `/healthz` and `/readyz`).
5. Route and method (404 or 405).
6. The route handler. For `POST /seances` the order is: content type (415), body size (413), body validation (400 `INVALID_REQUEST` or 400 `UNKNOWN_ENTRY`), `ip-starts` and `global-daily` limits (429 `RATE_LIMITED`), busy check (429 `BUSY`), start (202).

### Routes

| Method and path | Purpose | Success | Error codes it can return |
|---|---|---|---|
| `GET /entries` | List both entries with the summary of the cached report and a `busy` flag. | 200 | `RATE_LIMITED`, `NOT_READY`, `CORS_ORIGIN_NOT_ALLOWED` |
| `GET /entries/:entryId/report` | The cached report of an entry. | 200 | `UNKNOWN_ENTRY` (404), `NO_CACHED_REPORT` (404), plus the common codes |
| `POST /seances` | Start a séance for one entry. | 202 | `UNSUPPORTED_MEDIA_TYPE` (415), `PAYLOAD_TOO_LARGE` (413), `INVALID_REQUEST` (400), `UNKNOWN_ENTRY` (400), `RATE_LIMITED` (429), `BUSY` (429), `INTERNAL` (500), plus the common codes |
| `GET /seances/:id` | Poll a run. | 200 | `RUN_NOT_FOUND` (404), plus the common codes |
| `GET /seances/:id/events` | Server-Sent Events stream of a run. | 200 (stream) | `RUN_NOT_FOUND` (404), `RATE_LIMITED` (429, `details.scope` is `sse`), plus the common codes |
| `GET /healthz` | Liveness. Never waits for a run. Exempt from rate limiting and the readiness gate. | 200 | none |
| `GET /readyz` | Readiness from the checks cached at startup. | 200 | `NOT_READY` (503) |

Common codes on every route except the two health routes: `CORS_ORIGIN_NOT_ALLOWED` (403), `RATE_LIMITED` (429, scope `ip-requests`), `NOT_READY` (503, with `Retry-After: 5`), `NOT_FOUND` (404 for an unknown path), `METHOD_NOT_ALLOWED` (405, with an `Allow` header). `/readyz` is exempt from the readiness gate and answers 503 `NOT_READY` itself when a check fails.

### `GET /entries`

200 body:

```json
{
  "entries": [
    {
      "id": "bec",
      "name": "BeautyChain (BEC)",
      "description": "...",
      "contract": "BecToken",
      "address": "0xC5d105E63711398aF9bbff092d4B6769C82F793D",
      "network": "ethereum-mainnet",
      "solcVersion": "0.4.19",
      "optimizer": false,
      "causeOfDeath": "batchOverflow, 2018",
      "plantedBugDemonstration": false,
      "lastReport": {
        "available": true,
        "generatedAt": "2026-12-01T10:00:00.000Z",
        "source": "seed",
        "runId": null,
        "firstExorcismFuzzOrdinal": 50,
        "counts": { "match": 0, "reason-modernised": 0, "exorcised": 0, "port-bug": 0 }
      },
      "busy": false
    }
  ]
}
```

The values in `counts` above are placeholders. The real counts come from the cached report. `lastReport.source` is `seed` (shipped in the image), `run` (written by a finished run), or `null` when `available` is `false`. When `available` is `false`, the other `lastReport` fields are `null`. `busy` is `true` for the entry of the active run.

### `GET /entries/:entryId/report`

200 body:

```json
{
  "entryId": "bec",
  "generatedAt": "2026-12-01T10:00:00.000Z",
  "source": "seed",
  "runId": null,
  "report": { }
}
```

`report` is the séance report in its canonical serialisation, unchanged. It validates against `engine/src/seance/schemas/seance-report.schema.json`.

### `POST /seances`

Request: `Content-Type: application/json` and a body of exactly `{ "entryId": "<id>" }`. Any other field is rejected. The body limit is `MAX_BODY_BYTES` (default 1,024).

202 body (headers include `Location: /seances/<id>`):

```json
{
  "id": "3f0c9e1a5b7d4c2e8a6f1b0d9c3e7a52",
  "entryId": "bec",
  "status": "running",
  "phase": "building",
  "startedAt": "2026-12-01T10:00:00.000Z",
  "timeoutSeconds": 300,
  "links": { "self": "/seances/3f0c9e1a5b7d4c2e8a6f1b0d9c3e7a52", "events": "/seances/3f0c9e1a5b7d4c2e8a6f1b0d9c3e7a52/events" }
}
```

The response is sent before any `forge` process finishes. The id is 32 lowercase hex characters from a secure random source.

Errors: 400 `INVALID_REQUEST` (not a JSON object, missing or malformed `entryId`, or an unknown field; `details.fields` names the fields), 400 `UNKNOWN_ENTRY` (well-formed id not in the catalogue; `details.validEntryIds` lists the ids), 413, 415, 429 `RATE_LIMITED`, 429 `BUSY` (section 6), 500 `INTERNAL` (the graveyard files or the planting edit failed to load; no run starts).

### `GET /seances/:id`

200 body:

```json
{
  "id": "3f0c9e1a5b7d4c2e8a6f1b0d9c3e7a52",
  "entryId": "bec",
  "status": "running",
  "phase": "discovery",
  "startedAt": "2026-12-01T10:00:00.000Z",
  "finishedAt": null,
  "elapsedMs": 12034,
  "timeoutSeconds": 300,
  "progress": {
    "phase": "discovery",
    "elapsedMs": 12034,
    "calls": 3120,
    "fuzzCalls": 3120,
    "counts": { "match": 3000, "reason-modernised": 100, "exorcised": 20, "port-bug": 0 },
    "firstExorcismFuzzOrdinal": 50,
    "updatedAt": "2026-12-01T10:00:12.034Z"
  },
  "report": null,
  "error": null,
  "cachedReportUpdated": false
}
```

| Field | Values |
|---|---|
| `status` | `running`, `succeeded`, `failed`, `timed-out`. The last three are terminal. |
| `phase` | `building`, `discovery`, `witness`, `replay`, or `null` once the run is terminal. |
| `report` | The séance report, only when `status` is `succeeded`. Otherwise `null`. |
| `error` | `{ code, message, details? }`, only when `status` is `failed` or `timed-out`. Otherwise `null`. |
| `cachedReportUpdated` | `true` when this run replaced the cached report of the entry. |
| `progress` | Aggregated counts only. It contains no record line and no calldata. |

Run records live in memory. A restart or deploy discards them, and the id then returns 404 `RUN_NOT_FOUND`. Finished runs are kept for `RUN_RETENTION_MINUTES` and at most `MAX_RETAINED_RUNS` are kept.

Run error codes (`error.code` of a `failed` or `timed-out` run): `TIMEOUT` (status `timed-out`; `details.phase` and `details.partialCounts`), `HANDLER_FAULT` (`details.partialCounts`), `BUILD_FAILED`, `BYTECODE_MISMATCH`, `SOLC_MISSING`, `REPORT_WRITE_FAILED`, `ACCEPTANCE_FAILED` (`details.failed` lists the failed conditions), `SEANCE_FAILED`, `MISSING_INPUT`, `INVALID_INPUT`, `AUTOPSY_REJECTED`, `SHUTTING_DOWN`, and `INTERNAL`. A successful run is only stored as the cached report if it passes the acceptance check of its entry.

### `GET /seances/:id/events`

Response headers: `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-store`, `X-Accel-Buffering: no`. The stream starts with `retry: 3000`. Event ids count 1, 2, 3, ... per connection.

| Event | When | `data` |
|---|---|---|
| `phase` | On connect, then when the phase changes. | `{ "phase": "building", "at": "<ISO time>" }` |
| `progress` | On connect, then when the counts change. At most 2 per second per connection. | The `progress` object of `GET /seances/:id`. |
| `heartbeat` | After 15 seconds without another event. | `{ "t": "<ISO time>" }` |
| `done` | Once, when the run is terminal. The server then closes the stream. | `{ "runId", "status", "report", "error", "cachedReportUpdated" }` |

Connecting to a finished run sends `done` immediately. Closing the stream does not cancel the run. Limits: `SSE_MAX_CONNECTIONS` in total and `SSE_MAX_PER_IP` per client; beyond them the answer is 429 `RATE_LIMITED` with `details.scope` `sse` and `Retry-After: 5`.

### `GET /healthz` and `GET /readyz`

`GET /healthz` returns `{ "status": "ok", "uptimeSeconds": 123, "version": "...", "busy": false }`.

`GET /readyz` returns `{ "ready": true, "checks": { ... } }` with 200, or a 503 `NOT_READY` error whose `details` carry the `checks` and `shuttingDown`, with `Retry-After: 5`. During startup and shutdown the other routes answer 503 `NOT_READY` too.

### Rate limits and CORS

- `ip-requests`: `RATE_LIMIT_REQUESTS_PER_MINUTE` per client IP, all routes except `/healthz`.
- `ip-starts`: `RATE_LIMIT_STARTS_PER_HOUR` run starts per client IP.
- `global-daily`: `DAILY_RUN_BUDGET` run starts per UTC day, for all clients.
- A 429 `RATE_LIMITED` carries `details.scope` (`ip-requests`, `ip-starts`, `global-daily`, or `sse`) and a `Retry-After` header in seconds. A rejected start request does not use up a start slot.
- The client IP is the `Fly-Client-IP` header when `TRUST_FLY_CLIENT_IP` is `true` and the header is a valid IP address, otherwise the socket address. State is in memory and resets on restart.
- CORS applies to browsers only. A request with an `Origin` header must match an entry of `ALLOWED_ORIGIN` exactly, or it gets 403 `CORS_ORIGIN_NOT_ALLOWED`. Allowed origins get `Access-Control-Allow-Origin` set to that origin, `Vary: Origin`, `Access-Control-Expose-Headers: Retry-After`, and preflight answers allow `GET, POST, OPTIONS` and the headers `Content-Type, Last-Event-ID`. There is no wildcard and no credentials header. Requests without `Origin` (curl) are not affected.
- Request line plus headers may not exceed 8 KiB. The whole request must arrive within 10 seconds.

## 4. curl examples

Replace `<BASE_URL>` with the worker address, for example `https://exhume-worker.fly.dev`. `curl` sends no `Origin` header, so CORS does not apply.

List the entries:

```sh
curl -s <BASE_URL>/entries
```

Read the cached report of `bec`:

```sh
curl -s <BASE_URL>/entries/bec/report
```

Start a séance for `bec`:

```sh
curl -s -i -X POST <BASE_URL>/seances \
  -H 'Content-Type: application/json' \
  -d '{"entryId":"bec"}'
```

The answer is `202 Accepted` with the body of section 3. Copy the `id`.

Poll the run:

```sh
curl -s <BASE_URL>/seances/<RUN_ID>
```

Follow the run live. `-N` turns off curl's output buffering so events appear as they arrive:

```sh
curl -N <BASE_URL>/seances/<RUN_ID>/events
```

Output (abridged):

```text
retry: 3000

id: 1
event: phase
data: {"phase":"building","at":"2026-12-01T10:00:00.120Z"}

id: 2
event: progress
data: {"phase":"building","elapsedMs":120,"calls":0,"fuzzCalls":0,"counts":{"match":0,"reason-modernised":0,"exorcised":0,"port-bug":0},"firstExorcismFuzzOrdinal":null,"updatedAt":"2026-12-01T10:00:00.120Z"}

...

id: 40
event: done
data: {"runId":"3f0c...","status":"succeeded","report":{...},"error":null,"cachedReportUpdated":true}
```

A Busy_Response. Start a second run while one is active:

```sh
curl -s -i -X POST <BASE_URL>/seances \
  -H 'Content-Type: application/json' \
  -d '{"entryId":"bec"}'
```

```text
HTTP/2 429
content-type: application/json
retry-after: 214

{
  "error": { "code": "BUSY", "message": "A seance is already running." },
  "busy": {
    "runId": "3f0c9e1a5b7d4c2e8a6f1b0d9c3e7a52",
    "entryId": "bec",
    "status": "running",
    "phase": "discovery",
    "startedAt": "2026-12-01T10:00:00.000Z",
    "elapsedMs": 86000,
    "timeoutSeconds": 300,
    "progress": { "phase": "discovery", "calls": 3120, "...": "..." }
  },
  "cachedReport": { "entryId": "bec", "generatedAt": "...", "source": "seed", "runId": null, "report": { } }
}
```

The body is a single line in practice. It is wrapped here for reading. `retry-after` is the number of seconds until the active run's deadline.

## 5. Browser example: EventSource

The page origin must be in `ALLOWED_ORIGIN`. Start the run with `fetch`, then open the stream. An `EventSource` reconnects by itself after a network drop, and the server then sends the current phase and counts again. The `done` event ends the stream, so the client must close it, or `EventSource` reconnects.

```js
const BASE_URL = "<BASE_URL>";

async function runSeance(entryId) {
  const res = await fetch(`${BASE_URL}/seances`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ entryId }),
  });
  const body = await res.json();

  if (res.status === 429 && body.error.code === "BUSY") {
    // Another run is active. Show the cached report and, if wanted, follow the active run.
    showReport(body.cachedReport?.report ?? null);
    return followRun(body.busy.runId);
  }
  if (!res.ok) {
    // RATE_LIMITED and every other error: wait for Retry-After seconds, then retry or give up.
    throw new Error(`${body.error.code}: ${body.error.message}`);
  }
  return followRun(body.id);
}

function followRun(runId) {
  const source = new EventSource(`${BASE_URL}/seances/${runId}/events`);

  source.addEventListener("phase", (e) => {
    const { phase } = JSON.parse(e.data); // building | discovery | witness | replay
    setPhase(phase);
  });

  source.addEventListener("progress", (e) => {
    const p = JSON.parse(e.data); // calls, fuzzCalls, counts, firstExorcismFuzzOrdinal, ...
    setCounts(p.counts, p.firstExorcismFuzzOrdinal);
  });

  source.addEventListener("heartbeat", () => {
    // Keep-alive every 15 s of silence. No action needed.
  });

  source.addEventListener("done", (e) => {
    const done = JSON.parse(e.data); // { runId, status, report, error, cachedReportUpdated }
    source.close(); // stop the automatic reconnect
    if (done.status === "succeeded") showReport(done.report);
    else showError(done.error); // status is "failed" or "timed-out"
  });

  source.onerror = () => {
    // EventSource retries after 3 s. If the run is gone (worker restarted), the retry gets 404
    // RUN_NOT_FOUND and you should close the source and read GET /entries/<id>/report instead.
  };
  return source;
}
```

## 6. Busy_Response and Rate_Limit_Response

Both are HTTP 429 with a `Retry-After` header. **Tell them apart by `error.code`, not by status.**

| | Busy_Response | Rate_Limit_Response |
|---|---|---|
| `error.code` | `BUSY` | `RATE_LIMITED` |
| Cause | A run is already active. The worker runs one séance at a time and has no queue. | You, or the service as a whole, used up a limit. |
| HTTP status | 429 | 429 |
| `Retry-After` | Seconds until the active run's deadline. | Seconds until the limit window frees a slot (for `sse`, 5). |
| `details` | none | `{ "scope": "ip-requests" \| "ip-starts" \| "global-daily" \| "sse" }` |
| Extra top-level fields | `busy` (the active run: `runId`, `entryId`, `status`, `phase`, `startedAt`, `elapsedMs`, `timeoutSeconds`, `progress`) and `cachedReport` (the report of the entry you asked for, or `null`) | none |
| Starts a run? | No | No |
| Uses a start slot? | No | No |
| What to do | Show `cachedReport`. Optionally follow `busy.runId` with the event stream. Retry after `Retry-After`. | Wait for `Retry-After`. Do not retry in a loop. |

A start request is checked against the rate limits before the busy check. So a client that is both rate limited and facing a busy worker sees `RATE_LIMITED`.

## 7. Sandbox and allow-list design

### No user-supplied Solidity

The API takes an entry id and nothing else. There is no field for source code, bytecode, an autopsy report, a compiler version, a seed, or constructor arguments. Every input of a séance comes from the graveyard directory in the image (`bec`) or from the one fixed edit that makes `bec-planted`. No environment variable and no request field changes these inputs.

The reason is Foundry cheatcodes. A Solidity test run by `forge` can call cheatcodes such as `vm.ffi`, `vm.readFile`, `vm.writeFile`, `vm.envString`, and `vm.createFork`. These run shell commands, read and write files, read environment variables, and open network connections from inside the server. The worker cannot make arbitrary Solidity safe, so it does not run any. Only the test files that the engine generates from the fixed graveyard inputs are run.

### Hardening of the generated project and the process

- **No shell and no wide file access in Foundry.** The generated `foundry.toml` sets `ffi = false` and `fs_permissions` to read `./out` and read-write `./seance-out` only.
- **Offline.** The engine passes `--offline` to `forge`. The worker configures no RPC URL, fork URL, or Etherscan key. Where the Fly runtime allows an unprivileged network namespace, each `forge` process also runs without network interfaces.
- **Non-root.** The worker and every `forge`, `solc`, and shell descendant run as user `exhume` (uid and gid 10001). The toolchain and the application files are owned by root and are not writable by that user. Only `DATA_DIR` and `RUN_TMP_ROOT` are writable.
- **Run directories.** Each run gets its own directory under `RUN_TMP_ROOT`, mode `0700`, with no request data in the name. The size limit is `RUN_DISK_LIMIT_MB`. The directory is removed when the run ends. The worker keeps no failed run's directory.
- **Environment allow-list.** Each `forge` process gets only `PATH`, `HOME`, `SEANCE_FORGE_STD_DIR`, and `LANG`. No other variable of the worker environment reaches it. The app has zero Fly secrets, and the worker reads no credential. It writes no environment value to a log or a response.
- **bash wrapper.** `forge` starts through a fixed `/bin/bash -c` wrapper with constant script text. The wrapper sets `oom_score_adj` to 1000 (so the kernel ends `forge` before the worker), sets the process limit (`RUN_MAX_PIDS`) and the open-file limit (`RUN_MAX_FILES`), then replaces itself with `forge` by `exec`. The subcommand is passed as a separate positional parameter, and only `build` and `test` are accepted. No request-derived value reaches the wrapper. Every other child process starts with an argument array and no shell.
- **Run limits.** A run ends at the deadline (`SEANCE_TIMEOUT_SECONDS`) with status `timed-out` and code `TIMEOUT`. A `forge` process killed by the kernel or by a limit ends the run as `failed`, and the worker keeps answering cached-report requests.
- **Logs.** One JSON line per request and per run on stdout. Request bodies, query strings, and environment values are never logged. The client IP is logged only when `LOG_CLIENT_IP` is `true`.

## 8. Configuration

All settings are environment variables. An empty value counts as unset. An invalid value stops the worker at startup. The error names the variable and the expected format, and never prints the value. Nothing is read from a request.

| Variable | Default | Allowed values | Meaning |
|---|---|---|---|
| `PORT` | `8080` | integer 1 to 65535 | Listening port. |
| `ALLOWED_ORIGIN` | `http://localhost:3000` | comma-separated exact `scheme://host[:port]` origins; no `*`, path, or trailing slash | Origins allowed to call the API from a browser. |
| `GRAVEYARD_DIR` | `/app/graveyard` | absolute path without `..` | Graveyard entries (`bec/`). Read only. |
| `SEEDS_DIR` | `/app/seeds` | absolute path without `..` | Seed reports (`bec-planted.json`). |
| `DATA_DIR` | `/data` | absolute path without `..` | Cached reports (`reports/<entryId>.json`). Not a volume, so it is lost on restart. |
| `RUN_TMP_ROOT` | `/tmp/exhume-runs` | absolute path without `..` | Parent of the run directories. |
| `SEANCE_TIMEOUT_SECONDS` | `300` | integer 30 to 600 | Time limit of one run. |
| `SHUTDOWN_GRACE_SECONDS` | `10` | integer 1 to 60 | Time allowed to end the active run on shutdown. |
| `MAX_BODY_BYTES` | `1024` | integer 1 to 1,048,576 | Largest accepted request body. |
| `RATE_LIMIT_REQUESTS_PER_MINUTE` | `120` | integer 1 to 100,000 | `ip-requests` limit. |
| `RATE_LIMIT_STARTS_PER_HOUR` | `5` | integer 1 to 10,000 | `ip-starts` limit. |
| `DAILY_RUN_BUDGET` | `24` | integer 1 to 100,000 | `global-daily` limit (runs per UTC day). |
| `SSE_MAX_CONNECTIONS` | `20` | integer 1 to 10,000 | Open event streams in total. |
| `SSE_MAX_PER_IP` | `3` | integer 1 to 10,000 | Open event streams per client IP. |
| `RUN_RETENTION_MINUTES` | `60` | integer 1 to 10,080 | How long a finished run stays readable. |
| `MAX_RETAINED_RUNS` | `20` | integer 1 to 1,000 | Finished runs kept in memory. |
| `RUN_DISK_LIMIT_MB` | `256` | integer 1 to 65,536 | Size limit of a run directory. |
| `RUN_MAX_PIDS` | `512` | integer 16 to 65,536 | Process limit of a run. |
| `RUN_MAX_FILES` | `1024` | integer 64 to 1,048,576 | Open-file limit of a run. |
| `TRUST_FLY_CLIENT_IP` | `true` | `true` or `false` | Use `Fly-Client-IP` as the client IP. |
| `LOG_CLIENT_IP` | `false` | `true` or `false` | Include the client IP in access log lines. |

`worker/fly.toml` sets `PORT`, `ALLOWED_ORIGIN`, `GRAVEYARD_DIR`, `SEEDS_DIR`, `DATA_DIR`, `RUN_TMP_ROOT`, `SEANCE_TIMEOUT_SECONDS`, `TRUST_FLY_CLIENT_IP`, and `LOG_CLIENT_IP`. Add the production web origin to `ALLOWED_ORIGIN` there and redeploy. Do not add preview origins or a wildcard.

## 9. Seed reports and the offline seed procedure

A seed report is the first cached report of an entry after a restart. The worker validates each seed against the report schema and the acceptance check of its entry when it starts, and the image build and the test suite fail if a seed is invalid.

- `bec`: `graveyard/bec/seance-report.json`.
- `bec-planted`: `worker/seeds/bec-planted.json`, produced offline.

To regenerate the `bec-planted` seed, run on a machine with Docker and `jq`, from anywhere in the repository:

```sh
worker/scripts/make-planted-seed.sh
```

The script builds the `exhume-seance` image from `engine/test/docker/Dockerfile.seance` for linux/amd64 (skip with `SKIP_BUILD=1`; pick another image name with `SEANCE_IMAGE`). It runs the engine's planted-bug acceptance in the container with `graveyard/` mounted read-only, and writes the report only when the acceptance check passes. It then checks that the report holds a `transferFrom` port bug and copies it to `worker/seeds/bec-planted.json`. Commit the new file. The run is slow and CPU heavy, which is why it is done offline and not on the Fly Machine.

## 10. Always-on Machine and burst behaviour

The app runs one Machine, `shared-cpu-1x` with 512 MB of RAM and 512 MB of swap, in `iad`. It is never auto-stopped (`auto_stop_machines = "off"`, `min_machines_running = 1`) so a stop cannot end a run or reset the CPU burst balance. There is no volume and no second Machine.

- A measured BEC séance takes about 40 s of wall time and 30 CPU-seconds, and peaks at about 308 MB of RAM.
- A shared CPU runs at full speed only while it has burst balance. A restart or a deploy resets the balance. **The first séance after a restart or deploy may be throttled**, so it can run slowly and end as `timed-out` with `TIMEOUT`. This is a normal outcome and is not treated as an error. The cached report stays unchanged.
- About 15 idle minutes earn enough balance for one séance. Two séances back to back need about 30 minutes. Wait that long after a deploy before a test that starts two runs.
- A restart discards run records. Ids of runs from before the restart return 404 `RUN_NOT_FOUND`. Cached reports on disk are replaced by the seed reports at the next start.
- A request that arrives before the worker is ready gets 503 `NOT_READY` with `Retry-After`. The cached-report routes answer as soon as `/readyz` reports ready.

## 11. Deployment, cost, and availability

Fly commands are run by the maintainer. The exact commands for deploying, verifying, rolling back, and checking the bill are in [`RELEASE.md`](./RELEASE.md). In short:

```sh
# from the repository root
fly deploy . --config worker/fly.toml --ha=false --build-arg WORKER_VERSION=$(git rev-parse --short HEAD)
fly releases -a exhume-worker
fly deploy --image <previous-image> --ha=false -a exhume-worker   # roll back
```

- **Cost.** The fixed Machine price is about $3.69 per 30 days, plus about $0.10 of outbound transfer, under a $4.00 monthly ceiling. Check the Fly billing page weekly until the end date. `DAILY_RUN_BUDGET` limits CPU load and does not change the bill.
- **Availability.** The demo is meant to stay up until 29 Jan 2027. The plan is a GitHub Actions workflow that probes the read-only routes every 6 hours (see `RELEASE.md`, section 6). Push a commit by 15 Jan 2027 so GitHub keeps the schedule enabled.
- **After 29 Jan 2027** there is no guarantee that the service runs.
