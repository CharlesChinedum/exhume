/**
 * Structured logging for the Séance worker (Requirement 18).
 *
 * One JSON object per line on stdout, with `ts`, `level`, `msg` and the fields
 * of the event. Callers pass only the fields named here: bodies, query
 * strings, header values (other than `Origin`), and environment values have no
 * parameter, so they cannot be logged by accident.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

export type RunOutcome = "succeeded" | "failed" | "timed-out";
export type AcceptanceState = "passed" | "failed" | "not-evaluated";
export type RunKillReason = "deadline-backstop" | "memory" | "pids" | "disk" | "shutdown";
export type RateLimitScope = "ip-requests" | "ip-starts" | "global-daily";

export interface LoggerOptions {
  /** Receives one complete line, including the trailing newline. Defaults to stdout. */
  readonly write?: (line: string) => void;
  /** Clock for `ts`. Defaults to `() => new Date()`. */
  readonly now?: () => Date;
  /** Adds `ip` to access lines when true. Defaults to false. */
  readonly logClientIp?: boolean;
}

export interface RunLogFields {
  readonly runId: string;
  readonly entryId: string;
  readonly durationMs: number;
  readonly outcome: RunOutcome;
  readonly errorCode: string | null;
  readonly calls: number;
  readonly counts: Readonly<Record<string, number>>;
  readonly firstExorcismFuzzOrdinal: number | null;
  readonly acceptance: AcceptanceState;
  readonly cachedReportUpdated: boolean;
}

export interface RequestLogFields {
  readonly method: string;
  /** Route pattern such as `/seances/:id`, never the concrete path. */
  readonly route: string;
  readonly status: number;
  readonly durationMs: number;
  /** Client IP; written only when the logger was created with `logClientIp: true`. */
  readonly ip?: string | undefined;
  /** `Origin` header value, the only header value that may be logged. */
  readonly origin?: string | null | undefined;
  /** Length of the `User-Agent` header, never its value. */
  readonly userAgentLength?: number | undefined;
}

export interface EngineErrorLogFields {
  readonly runId: string;
  readonly code: string;
  readonly message: string;
  readonly details?: unknown;
}

export interface StartupLogFields {
  /** Non-secret configuration values only. */
  readonly config: Readonly<Record<string, string | number | boolean | null>>;
  readonly version: string;
  readonly readiness: Readonly<Record<string, unknown>>;
}

export interface Logger {
  log(level: LogLevel, msg: string, fields?: Readonly<Record<string, unknown>>): void;
  run(fields: RunLogFields): void;
  request(fields: RequestLogFields): void;
  engineError(fields: EngineErrorLogFields): void;
  startup(fields: StartupLogFields): void;
  busyRejected(): void;
  rateLimited(scope: RateLimitScope): void;
  acceptanceFailed(fields: { readonly runId?: string; readonly entryId?: string; readonly failed: readonly string[] }): void;
  runKilled(fields: { readonly runId?: string; readonly reason: RunKillReason }): void;
  cleanupFailed(fields: { readonly runId?: string; readonly error?: unknown }): void;
  startupSweep(count: number): void;
  seedInvalid(fields: { readonly entryId: string; readonly failed: readonly string[] }): void;
  cachedReportUpdated(fields: { readonly entryId: string; readonly runId: string }): void;
}

export const MAX_ENGINE_MESSAGE_LENGTH = 2000;
const MAX_DETAILS_DEPTH = 8;
const RESERVED_KEYS = new Set(["ts", "level", "msg"]);

/** Replaces every non-printable-ASCII character with `?`, then cuts to `max` characters. */
export function truncateAscii(text: string, max: number = MAX_ENGINE_MESSAGE_LENGTH): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[^\x20-\x7e]/g, "?").slice(0, max);
}

/** Deep copy of `details` without any `tempDir` key, safe to serialize (cycles, bigint, depth). */
export function sanitizeDetails(value: unknown): unknown {
  return sanitize(value, 0, new WeakSet<object>());
}

function sanitize(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value !== "object") return undefined;
  if (seen.has(value)) return "[circular]";
  if (depth >= MAX_DETAILS_DEPTH) return "[truncated]";
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((v) => sanitize(v, depth + 1, seen) ?? null);
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      if (key === "tempDir") continue;
      const cleaned = sanitize((value as Record<string, unknown>)[key], depth + 1, seen);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return truncateAscii(text);
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const write = options.write ?? ((line: string) => void process.stdout.write(line));
  const now = options.now ?? (() => new Date());
  const logClientIp = options.logClientIp === true;

  function log(level: LogLevel, msg: string, fields: Readonly<Record<string, unknown>> = {}): void {
    const entry: Record<string, unknown> = { ts: now().toISOString(), level, msg };
    for (const [key, val] of Object.entries(fields)) {
      if (RESERVED_KEYS.has(key) || val === undefined) continue;
      entry[key] = val;
    }
    write(`${JSON.stringify(entry)}\n`);
  }

  return {
    log,

    run(f) {
      log(f.outcome === "succeeded" ? "info" : "warn", "run", {
        runId: f.runId,
        entryId: f.entryId,
        durationMs: f.durationMs,
        outcome: f.outcome,
        errorCode: f.errorCode,
        calls: f.calls,
        counts: f.counts,
        firstExorcismFuzzOrdinal: f.firstExorcismFuzzOrdinal,
        acceptance: f.acceptance,
        cachedReportUpdated: f.cachedReportUpdated,
      });
    },

    request(f) {
      log("info", "request", {
        method: f.method,
        route: f.route,
        status: f.status,
        durationMs: f.durationMs,
        ...(f.origin !== undefined && f.origin !== null ? { origin: truncateAscii(f.origin, 256) } : {}),
        ...(f.userAgentLength !== undefined ? { userAgentLength: f.userAgentLength } : {}),
        ...(logClientIp && f.ip !== undefined ? { ip: f.ip } : {}),
      });
    },

    engineError(f) {
      const details = f.details === undefined ? undefined : sanitizeDetails(f.details);
      log("error", "engine-error", {
        runId: f.runId,
        code: f.code,
        message: truncateAscii(f.message),
        details,
      });
    },

    startup(f) {
      log("info", "startup", { config: f.config, version: f.version, readiness: f.readiness });
    },

    busyRejected() {
      log("info", "busy-rejected");
    },

    rateLimited(scope) {
      log("warn", "rate-limited", { scope });
    },

    acceptanceFailed(f) {
      log("warn", "acceptance-failed", { runId: f.runId, entryId: f.entryId, failed: f.failed });
    },

    runKilled(f) {
      log("warn", "run-killed", { runId: f.runId, reason: f.reason });
    },

    cleanupFailed(f) {
      log("error", "cleanup-failed", {
        runId: f.runId,
        error: f.error === undefined ? undefined : describeError(f.error),
      });
    },

    startupSweep(count) {
      log("info", "startup-sweep", { count });
    },

    seedInvalid(f) {
      log("error", "seed-invalid", { entryId: f.entryId, failed: f.failed });
    },

    cachedReportUpdated(f) {
      log("info", "cached-report-updated", { entryId: f.entryId, runId: f.runId });
    },
  };
}
