/**
 * Error_Body construction and the SeanceError -> Run outcome mapping
 * (Requirements 10.1 to 10.12).
 *
 * Engine types are imported with a relative path (`../../engine/src/seance/index.js`),
 * type-only, so nothing from the engine is bundled for this file.
 */
import type { ClassificationCounts, SeanceError, SeanceErrorCode } from "../../engine/src/seance/index.js";

/** Error_Codes for HTTP request errors and Worker-level run outcomes. */
export const WORKER_ERROR_CODES = [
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
] as const;

/** Engine codes that can appear as `error.code`; every engine code is emitted unchanged (Requirement 10.6). */
export const ENGINE_ERROR_CODES = [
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

/** The documented Error_Code set. */
export const ERROR_CODES = [...WORKER_ERROR_CODES, ...ENGINE_ERROR_CODES] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

export const MAX_MESSAGE_LENGTH = 500;

export interface ErrorBody {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
  };
}

/** JSON schema every Error_Body validates against (Requirement 10.12). */
export const ERROR_BODY_SCHEMA = {
  $schema: "http://json-schema.org/draft-07/schema#",
  type: "object",
  additionalProperties: false,
  required: ["error"],
  properties: {
    // Only the Busy_Response (Requirement 5.4, 5.5) adds these two optional top-level fields.
    busy: { type: "object" },
    cachedReport: { type: ["object", "null"] },
    error: {
      type: "object",
      additionalProperties: false,
      required: ["code", "message"],
      properties: {
        code: { type: "string", enum: [...ERROR_CODES] },
        message: { type: "string", maxLength: MAX_MESSAGE_LENGTH, pattern: "^[\\x20-\\x7E]*$" },
        details: { type: "object" },
      },
    },
  },
} as const;

const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);
export function isErrorCode(v: unknown): v is ErrorCode {
  return typeof v === "string" && ERROR_CODE_SET.has(v);
}

/** Printable ASCII only, absolute paths removed, capped at 500 characters. */
export function sanitizeText(text: string, max: number = MAX_MESSAGE_LENGTH): string {
  return text
    .replace(/[^\x20-\x7E]/g, "?")
    .replace(/(^|[\s(=:'"])\/[^\s'")]*/g, "$1<path>")
    .slice(0, max);
}

const DROPPED_KEYS = new Set(["tempDir", "stack"]);

/** Copies JSON-safe values; strings are sanitised, path/stack keys dropped. */
function sanitizeValue(v: unknown, depth: number): unknown {
  if (typeof v === "string") return sanitizeText(v);
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean" || v === null) return v;
  if (depth >= 4) return null;
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => sanitizeValue(x, depth + 1));
  if (typeof v === "object" && v !== undefined) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (DROPPED_KEYS.has(k) || x === undefined) continue;
      out[sanitizeText(k, 100)] = sanitizeValue(x, depth + 1);
    }
    return out;
  }
  return null;
}

export function errorBody(code: ErrorCode, message: string, details?: Record<string, unknown>): ErrorBody {
  const error: ErrorBody["error"] = { code, message: sanitizeText(message) };
  if (details !== undefined) error.details = sanitizeValue(details, 0) as Record<string, unknown>;
  return { error };
}

// ---------------------------------------------------------------------------
// SeanceError mapping
// ---------------------------------------------------------------------------

export type RunErrorStatus = "failed" | "timed-out";

export interface MappedSeanceError {
  status: RunErrorStatus;
  error: ErrorBody["error"];
  /** Engine message, for the log only. Never returned to clients. */
  logMessage: string;
  /** Engine details, for the log only (the logger drops `tempDir`). */
  logDetails?: unknown;
}

/** Engine code -> emitted Error_Code, per the design's error mapping table. */
export const ENGINE_CODE_MAP: Readonly<Record<SeanceErrorCode, ErrorCode>> = {
  TIMEOUT: "TIMEOUT",
  HANDLER_FAULT: "HANDLER_FAULT",
  BUILD_FAILED: "BUILD_FAILED",
  BYTECODE_MISMATCH: "BYTECODE_MISMATCH",
  SOLC_MISSING: "SOLC_MISSING",
  REPORT_WRITE_FAILED: "REPORT_WRITE_FAILED",
  ACCEPTANCE_FAILED: "ACCEPTANCE_FAILED",
  SEANCE_FAILED: "SEANCE_FAILED",
  MISSING_INPUT: "MISSING_INPUT",
  INVALID_INPUT: "INVALID_INPUT",
  AUTOPSY_REJECTED: "AUTOPSY_REJECTED",
};

/** Fixed client-facing messages. Engine text never reaches the client (Requirement 10.2, 10.9). */
const FIXED_MESSAGES: Readonly<Record<ErrorCode, string>> = {
  INVALID_REQUEST: "The request is invalid.",
  UNKNOWN_ENTRY: "Unknown entry.",
  RUN_NOT_FOUND: "Run not found.",
  NO_CACHED_REPORT: "No cached report for this entry.",
  NOT_FOUND: "Not found.",
  METHOD_NOT_ALLOWED: "Method not allowed.",
  PAYLOAD_TOO_LARGE: "Request body too large.",
  UNSUPPORTED_MEDIA_TYPE: "Content-Type must be application/json.",
  BUSY: "A seance is already running.",
  RATE_LIMITED: "Rate limit exceeded.",
  CORS_ORIGIN_NOT_ALLOWED: "Origin not allowed.",
  NOT_READY: "The worker is not ready.",
  SHUTTING_DOWN: "The worker is shutting down.",
  INTERNAL: "Internal error.",
  TIMEOUT: "The seance reached its time limit.",
  HANDLER_FAULT: "The seance handler faulted.",
  BUILD_FAILED: "The build failed.",
  BYTECODE_MISMATCH: "The compiled bytecode does not match the original.",
  SOLC_MISSING: "A required compiler version is not installed.",
  REPORT_WRITE_FAILED: "The report could not be written.",
  ACCEPTANCE_FAILED: "The seance report failed the acceptance check.",
  SEANCE_FAILED: "The seance failed.",
  MISSING_INPUT: "The seance input is missing.",
  INVALID_INPUT: "The seance input is invalid.",
  AUTOPSY_REJECTED: "The autopsy report was rejected.",
};

/** Fixed message for a code, for callers that build bodies without custom text. */
export function fixedMessage(code: ErrorCode): string {
  return FIXED_MESSAGES[code];
}

function stringArray(v: unknown): string[] | undefined {
  return Array.isArray(v) && v.every((x) => typeof x === "string") ? v.map((x) => sanitizeText(x, 100)) : undefined;
}

function countsOf(c: ClassificationCounts | undefined): Record<string, unknown> | undefined {
  return c === undefined ? undefined : { partialCounts: { ...c } };
}

export function mapSeanceError(e: SeanceError): MappedSeanceError {
  const code = ENGINE_CODE_MAP[e.code];
  const log = { logMessage: e.message, ...(e.details !== undefined && { logDetails: e.details }) };
  const status: RunErrorStatus = e.code === "TIMEOUT" ? "timed-out" : "failed";

  let details: Record<string, unknown> | undefined;
  if (e.code === "TIMEOUT") {
    details = { phase: e.phase, ...countsOf(e.partialCounts) };
  } else if (e.code === "HANDLER_FAULT") {
    details = countsOf(e.partialCounts);
  } else if (e.code === "ACCEPTANCE_FAILED") {
    const failed = stringArray((e.details as { failed?: unknown } | undefined)?.failed);
    if (failed !== undefined) details = { failed };
  }

  return { status, error: errorBody(code, FIXED_MESSAGES[code], details).error, ...log };
}
