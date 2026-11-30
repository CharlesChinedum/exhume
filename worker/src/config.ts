/**
 * Worker configuration (Requirement 19). Pure: `loadConfig(env)` takes a plain
 * object so tests never touch `process.env`.
 *
 * A `ConfigError` carries only the variable name and the expected format. It
 * never carries the offending value (Requirements 13.2, 19.3).
 */

export class ConfigError extends Error {
  readonly variable: string;
  readonly expected: string;

  constructor(variable: string, expected: string) {
    super(`Invalid configuration: ${variable} must be ${expected}`);
    this.name = "ConfigError";
    this.variable = variable;
    this.expected = expected;
  }
}

export interface Config {
  readonly port: number;
  readonly allowedOrigins: readonly string[];
  readonly graveyardDir: string;
  readonly seedsDir: string;
  readonly dataDir: string;
  readonly runTmpRoot: string;
  readonly seanceTimeoutSeconds: number;
  readonly shutdownGraceSeconds: number;
  readonly maxBodyBytes: number;
  readonly rateLimitRequestsPerMinute: number;
  readonly rateLimitStartsPerHour: number;
  readonly dailyRunBudget: number;
  readonly sseMaxConnections: number;
  readonly sseMaxPerIp: number;
  readonly runRetentionMinutes: number;
  readonly maxRetainedRuns: number;
  readonly runDiskLimitMb: number;
  readonly runMaxPids: number;
  readonly runMaxFiles: number;
  readonly trustFlyClientIp: boolean;
  readonly logClientIp: boolean;
}

type Env = Readonly<Record<string, string | undefined>>;

/** Empty string counts as missing (Requirement 19.5). */
function raw(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value === "" ? undefined : value;
}

function int(env: Env, name: string, def: number, min: number, max: number): number {
  const value = raw(env, name);
  if (value === undefined) return def;
  const expected = `an integer from ${min} to ${max}`;
  if (!/^[0-9]+$/.test(value)) throw new ConfigError(name, expected);
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new ConfigError(name, expected);
  return n;
}

function bool(env: Env, name: string, def: boolean): boolean {
  const value = raw(env, name);
  if (value === undefined) return def;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new ConfigError(name, "`true` or `false`");
}

function absPath(env: Env, name: string, def: string): string {
  const value = raw(env, name);
  if (value === undefined) return def;
  // Absolute, no NUL, no `..` segment, no trailing-slash ambiguity.
  if (
    !value.startsWith("/") ||
    value.includes("\0") ||
    value.split("/").includes("..")
  ) {
    throw new ConfigError(name, "an absolute path without `..` segments");
  }
  return value.length > 1 ? value.replace(/\/+$/, "") || "/" : value;
}

const ORIGIN_EXPECTED =
  "a comma-separated list of exact `scheme://host[:port]` origins (no wildcard, path, or trailing slash)";

/** Exact `http(s)://host[:port]`, nothing else. */
function parseOrigin(entry: string): string | undefined {
  if (!/^https?:\/\/[A-Za-z0-9.-]+(:[0-9]{1,5})?$|^https?:\/\/\[[0-9A-Fa-f:.]+\](:[0-9]{1,5})?$/.test(entry)) {
    return undefined;
  }
  let url: URL;
  try {
    url = new URL(entry);
  } catch {
    return undefined;
  }
  if (url.origin !== entry) return undefined; // rejects default ports, uppercase, etc.
  return entry;
}

function origins(env: Env, name: string, def: string): readonly string[] {
  const value = raw(env, name) ?? def;
  const list: string[] = [];
  for (const part of value.split(",")) {
    const entry = part.trim();
    const ok = entry === "" ? undefined : parseOrigin(entry);
    if (ok === undefined) throw new ConfigError(name, ORIGIN_EXPECTED);
    if (!list.includes(ok)) list.push(ok);
  }
  return Object.freeze(list);
}

export function loadConfig(env: Env): Config {
  const config: Config = {
    port: int(env, "PORT", 8080, 1, 65535),
    allowedOrigins: origins(env, "ALLOWED_ORIGIN", "http://localhost:3000"),
    graveyardDir: absPath(env, "GRAVEYARD_DIR", "/app/graveyard"),
    seedsDir: absPath(env, "SEEDS_DIR", "/app/seeds"),
    dataDir: absPath(env, "DATA_DIR", "/data"),
    runTmpRoot: absPath(env, "RUN_TMP_ROOT", "/tmp/exhume-runs"),
    seanceTimeoutSeconds: int(env, "SEANCE_TIMEOUT_SECONDS", 300, 30, 600),
    shutdownGraceSeconds: int(env, "SHUTDOWN_GRACE_SECONDS", 10, 1, 60),
    maxBodyBytes: int(env, "MAX_BODY_BYTES", 1024, 1, 1_048_576),
    rateLimitRequestsPerMinute: int(env, "RATE_LIMIT_REQUESTS_PER_MINUTE", 120, 1, 100_000),
    rateLimitStartsPerHour: int(env, "RATE_LIMIT_STARTS_PER_HOUR", 5, 1, 10_000),
    dailyRunBudget: int(env, "DAILY_RUN_BUDGET", 24, 1, 100_000),
    sseMaxConnections: int(env, "SSE_MAX_CONNECTIONS", 20, 1, 10_000),
    sseMaxPerIp: int(env, "SSE_MAX_PER_IP", 3, 1, 10_000),
    runRetentionMinutes: int(env, "RUN_RETENTION_MINUTES", 60, 1, 10_080),
    maxRetainedRuns: int(env, "MAX_RETAINED_RUNS", 20, 1, 1_000),
    runDiskLimitMb: int(env, "RUN_DISK_LIMIT_MB", 256, 1, 65_536),
    runMaxPids: int(env, "RUN_MAX_PIDS", 512, 16, 65_536),
    runMaxFiles: int(env, "RUN_MAX_FILES", 1024, 64, 1_048_576),
    trustFlyClientIp: bool(env, "TRUST_FLY_CLIENT_IP", true),
    logClientIp: bool(env, "LOG_CLIENT_IP", false),
  };
  return Object.freeze(config);
}
