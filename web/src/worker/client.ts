/**
 * Worker client (task 8.2): typed wrappers for the five requests the worker
 * documents in worker/README.md sections 3 to 6. This module is the only place
 * that sees raw response bodies. Every body goes through a hand-written type
 * guard, and a mismatch becomes `{ kind: "parse" }`. Only `error.code`,
 * `error.details.scope`, `Retry-After`, `busy`, and `cachedReport` leave the
 * module: `error.message`, status text, and raw bodies never do.
 */

import {
  ERROR_CODES,
  RUN_PHASES,
  TERMINAL_STATUSES,
  type BusyPayload,
  type CachedReportPayload,
  type DoneEventData,
  type EntriesResponse,
  type EntryReportResponse,
  type EntrySummary,
  type ErrorCode,
  type LastReportSummary,
  type RateLimitScope,
  type RunPhase,
  type RunProgress,
  type RunStatusResponse,
  type SeanceReport,
  type StartResponse,
  type TerminalStatus,
  type WorkerClientError,
  type WorkerResult,
} from "./types.ts";

export type {
  BusyPayload,
  CachedReportPayload,
  DoneEventData,
  EntriesResponse,
  EntryReportResponse,
  EntrySummary,
  ErrorCode,
  LastReportSummary,
  RateLimitScope,
  RunPhase,
  RunProgress,
  RunStatusResponse,
  StartResponse,
  TerminalStatus,
  WorkerClientError,
  WorkerResult,
} from "./types.ts";

/** Fallback wait for `NOT_READY` when `Retry-After` is missing or invalid (worker README section 3). */
export const NOT_READY_DEFAULT_RETRY_SECONDS = 5;

// ---------------------------------------------------------------------------
// Type guards
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function isString(v: unknown): v is string {
  return typeof v === "string";
}
function isNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}
function isNullOr<T>(v: unknown, guard: (x: unknown) => x is T): v is T | null {
  return v === null || guard(v);
}
function isRunPhase(v: unknown): v is RunPhase {
  return typeof v === "string" && (RUN_PHASES as readonly string[]).includes(v);
}
function isTerminalStatus(v: unknown): v is TerminalStatus {
  return typeof v === "string" && (TERMINAL_STATUSES as readonly string[]).includes(v);
}
function isErrorCode(v: unknown): v is ErrorCode {
  return typeof v === "string" && (ERROR_CODES as readonly string[]).includes(v);
}

function isCounts(v: unknown): v is RunProgress["counts"] {
  return (
    isObject(v) &&
    isNumber(v["match"]) &&
    isNumber(v["reason-modernised"]) &&
    isNumber(v["exorcised"]) &&
    isNumber(v["port-bug"])
  );
}

function isRunProgress(v: unknown): v is RunProgress {
  return (
    isObject(v) &&
    isRunPhase(v["phase"]) &&
    isNumber(v["elapsedMs"]) &&
    isNumber(v["calls"]) &&
    isNumber(v["fuzzCalls"]) &&
    isCounts(v["counts"]) &&
    isNullOr(v["firstExorcismFuzzOrdinal"], isNumber) &&
    isString(v["updatedAt"])
  );
}

/** Checks the fields the UI reads. The report body itself is validated by the worker (acceptance check). */
function isSeanceReport(v: unknown): v is SeanceReport {
  return (
    isObject(v) &&
    v["schemaVersion"] === "1" &&
    isString(v["contract"]) &&
    isNumber(v["totalCalls"]) &&
    isCounts(v["counts"]) &&
    isNullOr(v["firstExorcismFuzzOrdinal"], isNumber) &&
    Array.isArray(v["exorcisms"]) &&
    Array.isArray(v["portBugs"])
  );
}

function isLastReportSummary(v: unknown): v is LastReportSummary {
  return (
    isObject(v) &&
    typeof v["available"] === "boolean" &&
    isNullOr(v["generatedAt"], isString) &&
    (v["source"] === null || v["source"] === "seed" || v["source"] === "run") &&
    isNullOr(v["runId"], isString) &&
    isNullOr(v["firstExorcismFuzzOrdinal"], isNumber) &&
    isNullOr(v["counts"], isCounts)
  );
}

function isEntrySummary(v: unknown): v is EntrySummary {
  return (
    isObject(v) &&
    isString(v["id"]) &&
    isString(v["name"]) &&
    isString(v["description"]) &&
    isString(v["contract"]) &&
    isString(v["address"]) &&
    isString(v["network"]) &&
    isString(v["solcVersion"]) &&
    typeof v["optimizer"] === "boolean" &&
    isString(v["causeOfDeath"]) &&
    typeof v["plantedBugDemonstration"] === "boolean" &&
    isLastReportSummary(v["lastReport"]) &&
    typeof v["busy"] === "boolean"
  );
}

function isEntriesResponse(v: unknown): v is EntriesResponse {
  return isObject(v) && Array.isArray(v["entries"]) && v["entries"].every(isEntrySummary);
}

function isEntryReportResponse(v: unknown): v is EntryReportResponse {
  return (
    isObject(v) &&
    isString(v["entryId"]) &&
    isString(v["generatedAt"]) &&
    (v["source"] === "seed" || v["source"] === "run") &&
    isNullOr(v["runId"], isString) &&
    isSeanceReport(v["report"])
  );
}

function isStartResponse(v: unknown): v is StartResponse {
  return isObject(v) && isString(v["id"]) && v["id"] !== "" && isString(v["entryId"]);
}

/** `error` of a failed or timed-out run: only `code` is read. */
function errorCodeOf(v: unknown): string | null | undefined {
  if (v === null) return null;
  if (isObject(v) && isString(v["code"])) return v["code"];
  return undefined;
}

function toRunStatus(v: unknown): RunStatusResponse | null {
  if (!isObject(v) || !isString(v["id"]) || !isString(v["entryId"])) return null;
  const status = v["status"];
  if (status !== "running" && !isTerminalStatus(status)) return null;
  const phase = v["phase"];
  if (!isNullOr(phase, isRunPhase)) return null;
  const progress = v["progress"];
  if (!isNullOr(progress, isRunProgress)) return null;
  const base = { id: v["id"], entryId: v["entryId"], phase, progress };
  if (status === "running") return { ...base, status };
  const report = v["report"];
  if (!isNullOr(report, isSeanceReport)) return null;
  const errorCode = errorCodeOf(v["error"]);
  if (errorCode === undefined) return null;
  return { ...base, status, report, errorCode };
}

// ---------------------------------------------------------------------------
// Response handling
// ---------------------------------------------------------------------------

const NETWORK: WorkerResult<never> = { ok: false, error: { kind: "network" } };
const PARSE: WorkerResult<never> = { ok: false, error: { kind: "parse" } };

/** `Number.parseInt`, clamped to `>= 0`. `undefined` when the header is missing or not a number. */
function parseRetryAfter(res: Response): number | undefined {
  const raw = res.headers.get("Retry-After");
  if (raw === null) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isNaN(n) ? undefined : Math.max(0, n);
}

function toScope(v: unknown): RateLimitScope {
  return v === "ip-requests" || v === "ip-starts" || v === "global-daily" ? v : "other";
}

/** Reads the body as JSON. `undefined` when it is empty or not JSON. */
async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function toBusy(body: Json): BusyPayload | null {
  const busy = body["busy"];
  if (!isObject(busy)) return null;
  const runId = busy["runId"];
  return { runId: isString(runId) && runId !== "" ? runId : null };
}

/** Maps a non-success response to a `WorkerClientError`, keeping only the allowed fields. */
function toHttpError(res: Response, body: unknown): WorkerClientError {
  const envelope = isObject(body) && isObject(body["error"]) ? body["error"] : undefined;
  const rawCode = envelope?.["code"];
  const code: ErrorCode | "UNKNOWN" = isErrorCode(rawCode) ? rawCode : "UNKNOWN";
  const error: Extract<WorkerClientError, { kind: "http" }> = {
    kind: "http",
    status: res.status,
    code,
  };
  const retryAfter = parseRetryAfter(res);
  if (code === "NOT_READY") {
    error.retryAfterSeconds = retryAfter ?? NOT_READY_DEFAULT_RETRY_SECONDS;
  } else if (retryAfter !== undefined) {
    error.retryAfterSeconds = retryAfter;
  }
  if (code === "RATE_LIMITED") {
    const details = envelope?.["details"];
    error.scope = toScope(isObject(details) ? details["scope"] : undefined);
  }
  return error;
}

/** BUSY needs `busy` and `cachedReport` to be well formed. Anything else is a shape mismatch. */
function toBusyError(res: Response, body: unknown): WorkerClientError {
  const base = toHttpError(res, body);
  if (base.kind !== "http" || base.code !== "BUSY" || !isObject(body)) return base;
  const busy = toBusy(body);
  const cached = body["cachedReport"];
  if (busy === null || !(cached === null || isEntryReportResponse(cached))) {
    return { kind: "parse" };
  }
  return { ...base, busy, cachedReport: cached };
}

async function request<T>(
  url: string,
  init: RequestInit,
  successStatus: number,
  guard: (body: unknown) => T | null,
): Promise<WorkerResult<T>> {
  let res: Response;
  let body: unknown;
  try {
    res = await fetch(url, { ...init, credentials: "omit" });
    body = await readJson(res);
  } catch {
    return NETWORK;
  }
  if (res.status === successStatus) {
    const value = guard(body);
    return value === null ? PARSE : { ok: true, value };
  }
  if (res.status >= 200 && res.status < 300) return PARSE;
  return { ok: false, error: toBusyError(res, body) };
}

function join(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

// ---------------------------------------------------------------------------
// The five requests
// ---------------------------------------------------------------------------

/** `GET /entries` */
export function getEntries(baseUrl: string): Promise<WorkerResult<EntriesResponse>> {
  return request(join(baseUrl, "/entries"), { method: "GET" }, 200, (b) =>
    isEntriesResponse(b) ? b : null,
  );
}

/** `GET /entries/:entryId/report` */
export function getEntryReport(
  baseUrl: string,
  entryId: string,
): Promise<WorkerResult<EntryReportResponse>> {
  return request(
    join(baseUrl, `/entries/${encodeURIComponent(entryId)}/report`),
    { method: "GET" },
    200,
    (b) => (isEntryReportResponse(b) ? b : null),
  );
}

/**
 * `POST /seances` with `{ "entryId": "<id>" }`. A Busy_Response is HTTP 429, so
 * it arrives as `error.code === "BUSY"` with `busy` and `cachedReport` set.
 */
export function startSeance(baseUrl: string, entryId: string): Promise<WorkerResult<StartResponse>> {
  return request(
    join(baseUrl, "/seances"),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ entryId }),
    },
    202,
    (b) => (isStartResponse(b) ? { id: b.id, entryId: b.entryId } : null),
  );
}

/**
 * `GET /seances/:id`. A 503 `NOT_READY` comes back as an http error with
 * `code: "NOT_READY"` and `retryAfterSeconds`, so the caller can tell it apart
 * from `RUN_NOT_FOUND`.
 */
export function getRun(baseUrl: string, runId: string): Promise<WorkerResult<RunStatusResponse>> {
  return request(join(baseUrl, `/seances/${encodeURIComponent(runId)}`), { method: "GET" }, 200, toRunStatus);
}

/** `GET /seances/:id/events`. A plain `EventSource` (no credentials); the caller parses events. */
export function openSeanceEvents(baseUrl: string, runId: string): EventSource {
  return new EventSource(join(baseUrl, `/seances/${encodeURIComponent(runId)}/events`));
}

// ---------------------------------------------------------------------------
// SSE event payloads (worker README section 3, `GET /seances/:id/events`)
// ---------------------------------------------------------------------------

function parseData(data: unknown): unknown {
  if (typeof data !== "string") return undefined;
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return undefined;
  }
}

/** `data` of a `phase` event, or `null` when it does not match. */
export function parsePhaseEvent(data: unknown): RunPhase | null {
  const v = parseData(data);
  return isObject(v) && isRunPhase(v["phase"]) ? v["phase"] : null;
}

/** `data` of a `progress` event, or `null` when it does not match. */
export function parseProgressEvent(data: unknown): RunProgress | null {
  const v = parseData(data);
  return isRunProgress(v) ? v : null;
}

/** `data` of a `done` event, or `null` when it does not match. Only `error.code` is kept. */
export function parseDoneEvent(data: unknown): DoneEventData | null {
  const v = parseData(data);
  if (!isObject(v) || !isString(v["runId"]) || !isTerminalStatus(v["status"])) return null;
  const report = v["report"];
  if (!isNullOr(report, isSeanceReport)) return null;
  const errorCode = errorCodeOf(v["error"]);
  if (errorCode === undefined) return null;
  return { runId: v["runId"], status: v["status"], report, errorCode };
}

/** Narrowing helper for the hook: a `NOT_READY` failure of any request. */
export function isNotReady(
  error: WorkerClientError,
): error is Extract<WorkerClientError, { kind: "http" }> & { retryAfterSeconds: number } {
  return error.kind === "http" && error.code === "NOT_READY" && error.retryAfterSeconds !== undefined;
}
