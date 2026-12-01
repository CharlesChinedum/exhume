/**
 * Worker-facing types (worker/README.md sections 3 to 6). Type-only: no
 * runtime code, so both `client.ts` and the Run_Tracker reducer can both depend on it.
 * The browser bundle must not pull in `worker/src`, so the error codes are a
 * literal copy of `ERROR_CODES` in `worker/src/errors.ts`.
 */

import type { SeanceReport } from "../../../engine/src/seance/types.ts";

export type { SeanceReport };

export const RUN_PHASES = ["building", "discovery", "witness", "replay"] as const;
export type RunPhase = (typeof RUN_PHASES)[number];

export const TERMINAL_STATUSES = ["succeeded", "failed", "timed-out"] as const;
export type TerminalStatus = (typeof TERMINAL_STATUSES)[number];

export type RateLimitScope = "ip-requests" | "ip-starts" | "global-daily" | "other";

export const ERROR_CODES = [
  "INVALID_REQUEST",
  "UNKNOWN_ENTRY",
  "RUN_NOT_FOUND",
  "NO_CACHED_REPORT",
  "NOT_FOUND",
  "METHOD_NOT_ALLOWED",
  "PAYLOAD_TOO_LARGE",
  "UNSUPPORTED_MEDIA_TYPE",
  "BUSY",
  "RATE_LIMITED",
  "CORS_ORIGIN_NOT_ALLOWED",
  "NOT_READY",
  "SHUTTING_DOWN",
  "INTERNAL",
  "TIMEOUT",
  "HANDLER_FAULT",
  "BUILD_FAILED",
  "BYTECODE_MISMATCH",
  "SOLC_MISSING",
  "REPORT_WRITE_FAILED",
  "ACCEPTANCE_FAILED",
  "SEANCE_FAILED",
  "MISSING_INPUT",
  "INVALID_INPUT",
  "AUTOPSY_REJECTED",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface RunProgress {
  phase: RunPhase;
  elapsedMs: number;
  calls: number;
  fuzzCalls: number;
  counts: {
    match: number;
    "reason-modernised": number;
    exorcised: number;
    "port-bug": number;
  };
  firstExorcismFuzzOrdinal: number | null;
  updatedAt: string;
}

export interface LastReportSummary {
  available: boolean;
  generatedAt: string | null;
  source: "seed" | "run" | null;
  runId: string | null;
  firstExorcismFuzzOrdinal: number | null;
  counts: RunProgress["counts"] | null;
}

export interface EntrySummary {
  id: string;
  name: string;
  description: string;
  contract: string;
  address: string;
  network: string;
  solcVersion: string;
  optimizer: boolean;
  causeOfDeath: string;
  plantedBugDemonstration: boolean;
  lastReport: LastReportSummary;
  busy: boolean;
}

export interface EntriesResponse {
  entries: EntrySummary[];
}

/** Body of `GET /entries/:entryId/report` and the `cachedReport` of a Busy_Response. */
export interface EntryReportResponse {
  entryId: string;
  generatedAt: string;
  source: "seed" | "run";
  runId: string | null;
  report: SeanceReport;
}

export type CachedReportPayload = EntryReportResponse;

/** The 202 body of `POST /seances`. */
export interface StartResponse {
  id: string;
  entryId: string;
}

/** `runId` is `null` when the Busy_Response carries no usable `busy.runId`. */
export interface BusyPayload {
  runId: string | null;
}

export type RunStatusResponse =
  | {
      id: string;
      entryId: string;
      status: "running";
      phase: RunPhase | null;
      progress: RunProgress | null;
    }
  | {
      id: string;
      entryId: string;
      status: TerminalStatus;
      phase: RunPhase | null;
      progress: RunProgress | null;
      report: SeanceReport | null;
      /** `error.code` only. The worker's `message` and `details` never leave the client module. */
      errorCode: string | null;
    };

/** Parsed `data` of a `done` event. */
export interface DoneEventData {
  runId: string;
  status: TerminalStatus;
  report: SeanceReport | null;
  errorCode: string | null;
}

export type WorkerClientError =
  | {
      kind: "http";
      status: number;
      code: ErrorCode | "UNKNOWN";
      /** Whole seconds, `>= 0`. `NOT_READY` falls back to 5 when the header is missing or invalid. */
      retryAfterSeconds?: number;
      /** Only for `RATE_LIMITED`. Any scope other than the three named ones (including `sse`) is `other`. */
      scope?: RateLimitScope;
      /** Only for `BUSY`. */
      busy?: BusyPayload;
      /** Only for `BUSY`. `null` when the worker has no cached report for the entry. */
      cachedReport?: CachedReportPayload | null;
    }
  | { kind: "network" }
  | { kind: "parse" };

export type WorkerResult<T> = { ok: true; value: T } | { ok: false; error: WorkerClientError };
