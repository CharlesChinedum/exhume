/**
 * Application wiring, startup, graceful shutdown and fatal-error handling (task 22.3).
 *
 * `createApp(config, deps)` builds every module, runs the startup sequence (sweep, directories,
 * seeds, readiness checks, `startup` log line) and returns an `App` that is not listening yet.
 * `start(env, deps)` adds `loadConfig` and `listen`. `main.ts` only reads `process.env`, installs
 * the process handlers and calls `start`.
 *
 * Nothing in here touches `process` unless it is the default of an injectable dependency
 * (`exit`, `setTimer`, `env`), so tests drive it with fakes.
 *
 * Requirements: 6.11, 6.12, 16.8, 16.9, 16.10, 17.5, 19.2, 20.11, 21.4.
 */
import { execFile } from "node:child_process";
import { access, constants, mkdir } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { listInstalledSolc } from "../../engine/src/seance/index.js";
import { catalogue, type EntryId } from "./catalogue.js";
import { ensureRunTmpRoot, startupSweep } from "./cleanup.js";
import { ConfigError, loadConfig, type Config } from "./config.js";
import { createLogger, truncateAscii, type Logger } from "./logging.js";
import { loadInputForEntry } from "./planted.js";
import { createWorkerProcessRunner, type WorkerProcessRunner } from "./process-runner.js";
import { RateLimiter } from "./rate-limit.js";
import {
  CHECK_NAMES,
  createReadiness,
  forgeVersionProbe,
  runStartupChecks,
  type CheckResults,
  type Readiness,
  type StartupProbes,
} from "./readiness.js";
import { createReportCache, type ReportCache } from "./report-cache.js";
import { createRunManager, type RunManager, type RunManagerDeps } from "./run-manager.js";
import { makeSeedCheck } from "./seeds.js";
import { createServer } from "./server.js";
import { SseHub } from "./sse.js";

type Env = Readonly<Record<string, string | undefined>>;

export const DEFAULT_VERSION = "dev";
export const DEFAULT_FORGE_STD_DIR = "/opt/forge-std";
export const DEFAULT_HOME = "/home/exhume";
export const FORGE_VERSION_TIMEOUT_MS = 10_000;
export const REQUIRED_SOLC_VERSIONS: readonly string[] = ["0.4.19", "0.8.28"];
/** Time the shutdown waits for sockets to flush before it exits. */
export const SHUTDOWN_FLUSH_MS = 200;

export interface AppDeps {
  /** Environment for PATH, HOME, LANG, SEANCE_FORGE_STD_DIR and WORKER_VERSION. Default `process.env`. */
  env?: Env;
  logger?: Logger;
  /** Default: the Worker process runner built from `config` and `env`. */
  runner?: WorkerProcessRunner;
  /** Default `createRunManager`. */
  createRunManager?: (deps: RunManagerDeps) => RunManager;
  runEngine?: RunManagerDeps["runEngine"];
  sse?: SseHub;
  now?: () => number;
  /** Output of `forge --version`. Default: one `execFile` of `forge --version`. */
  forgeVersion?: () => Promise<string>;
  /** Installed solc versions. Default: the engine's `listInstalledSolc`. */
  listSolc?: () => string[];
  /** Default `process.exit`. */
  exit?: (code: number) => void;
  /** Default `setTimeout`. The hard exit timer is scheduled through it and must not be unref'd. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  uptimeSeconds?: () => number;
}

export interface App {
  readonly config: Config;
  readonly server: Server;
  readonly logger: Logger;
  readonly readiness: Readiness;
  readonly runManager: RunManager;
  readonly runner: WorkerProcessRunner;
  readonly cache: ReportCache;
  readonly sse: SseHub;
  readonly version: string;
  /** Results of the startup checks. */
  readonly startupChecks: CheckResults;
  /** Starts listening on `config.port`, host 0.0.0.0. Resolves when listening. */
  listen(): Promise<void>;
  /** Port the server listens on (after `listen`). */
  port(): number | undefined;
  /**
   * SIGTERM/SIGINT handler. The first call runs the shutdown and returns its promise (it resolves
   * after `exit(0)` was requested). A second call while shutting down calls `exit(1)` at once.
   */
  shutdown(signal?: string): Promise<void>;
  /**
   * Uncaught exception / unhandled rejection handler: logs, terminates the Active_Run's process
   * groups, removes its directory, then `exit(1)`. A second fatal event calls `exit(1)` at once.
   */
  handleFatal(error: unknown, origin?: string): Promise<void>;
}

/** Message printed on stderr for an invalid variable: its name and expected format, never its value. */
export function formatConfigError(error: ConfigError): string {
  return `Invalid configuration: ${error.variable} must be ${error.expected}\n`;
}

function describeFatal(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ""}` : String(error);
  return truncateAscii(text, 4000);
}

/** The non-secret configuration values for the `startup` line. */
export function configSummary(config: Config): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(config)) {
    out[key] = Array.isArray(value) ? value.join(",") : (value as string | number | boolean);
  }
  return out;
}

async function writable(dir: string): Promise<boolean> {
  try {
    await access(dir, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultForgeVersion(env: Env): () => Promise<string> {
  const childEnv: Record<string, string> = { HOME: env["HOME"] ?? DEFAULT_HOME };
  for (const name of ["PATH", "SEANCE_FORGE_STD_DIR", "LANG"]) {
    const v = env[name];
    if (v !== undefined) childEnv[name] = v;
  }
  return () =>
    new Promise<string>((resolve, reject) => {
      execFile(
        "forge",
        ["--version"],
        { timeout: FORGE_VERSION_TIMEOUT_MS, env: childEnv, maxBuffer: 64 * 1024, windowsHide: true },
        (error, stdout) => (error ? reject(error) : resolve(String(stdout))),
      );
    });
}

export async function createApp(config: Config, deps: AppDeps = {}): Promise<App> {
  const env = deps.env ?? process.env;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = deps.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout));
  const version = env["WORKER_VERSION"] !== undefined && env["WORKER_VERSION"] !== "" ? env["WORKER_VERSION"] : DEFAULT_VERSION;
  const forgeStdDir = env["SEANCE_FORGE_STD_DIR"] || DEFAULT_FORGE_STD_DIR;
  const logger = deps.logger ?? createLogger({ logClientIp: config.logClientIp });

  // --- startup: sweep, directories, seeds ----------------------------------
  try {
    await startupSweep(config.runTmpRoot, logger);
  } catch (e) {
    logger.cleanupFailed({ error: e });
  }
  try {
    await ensureRunTmpRoot(config.runTmpRoot);
  } catch (e) {
    logger.log("error", "startup-directory-failed", { dir: "runTmpRoot", error: truncateAscii(String(e)) });
  }
  try {
    await mkdir(join(config.dataDir, "reports"), { recursive: true });
  } catch (e) {
    logger.log("error", "startup-directory-failed", { dir: "dataDir", error: truncateAscii(String(e)) });
  }

  const cache = createReportCache({
    dataDir: config.dataDir,
    seedPaths: {
      bec: join(config.graveyardDir, "bec", "seance-report.json"),
      "bec-planted": join(config.seedsDir, "bec-planted.json"),
    },
    logger: {
      seedInvalid: (f) =>
        logger.log("error", "seed-invalid", {
          entryId: f.entryId,
          failed: f.failed ?? [],
          reason: truncateAscii(f.reason, 500),
        }),
      cachedReportUpdated: (f) =>
        logger.log("info", "cached-report-updated", {
          entryId: f.entryId,
          source: f.source,
          runId: f.runId,
          generatedAt: f.generatedAt,
        }),
    },
    seedCheck: makeSeedCheck(),
  });
  const entryIds: EntryId[] = catalogue().map((e) => e.id);
  for (const id of entryIds) {
    try {
      await cache.loadOrSeed(id);
    } catch (e) {
      logger.log("error", "seed-invalid", { entryId: id, failed: [], reason: truncateAscii(String(e), 500) });
    }
  }

  // --- wiring ---------------------------------------------------------------
  const readiness = createReadiness();
  const sse =
    deps.sse ?? new SseHub({ maxConnections: config.sseMaxConnections, maxPerIp: config.sseMaxPerIp });
  const now = deps.now ?? Date.now;
  const runner =
    deps.runner ??
    createWorkerProcessRunner({
      maxPids: config.runMaxPids,
      maxFiles: config.runMaxFiles,
      env: {
        PATH: env["PATH"],
        HOME: env["HOME"] ?? DEFAULT_HOME,
        SEANCE_FORGE_STD_DIR: env["SEANCE_FORGE_STD_DIR"] ?? forgeStdDir,
        LANG: env["LANG"],
      },
      logger,
    });
  const makeRunManager = deps.createRunManager ?? createRunManager;
  const runManager = makeRunManager({
    config,
    logger,
    cache,
    sse,
    runner,
    now,
    ...(deps.runEngine !== undefined && { runEngine: deps.runEngine }),
  });
  const limiter = new RateLimiter({
    requestsPerMinute: config.rateLimitRequestsPerMinute,
    startsPerHour: config.rateLimitStartsPerHour,
    dailyBudget: config.dailyRunBudget,
    now,
  });
  const server = createServer({
    config,
    logger,
    limiter,
    sse,
    now,
    readiness,
    runManager,
    cache,
    version,
    uptimeSeconds: deps.uptimeSeconds ?? (() => process.uptime()),
  });

  // --- startup checks (run once) -------------------------------------------
  const probes: StartupProbes = {
    config: () => true,
    forge: forgeVersionProbe(deps.forgeVersion ?? defaultForgeVersion(env)),
    solc: () => {
      const installed = (deps.listSolc ?? (() => listInstalledSolc()))();
      return REQUIRED_SOLC_VERSIONS.every((v) => installed.includes(v));
    },
    forgeStd: () => access(join(forgeStdDir, "src", "Test.sol"), constants.R_OK),
    graveyard: () =>
      entryIds.every((id) => loadInputForEntry(id, config.graveyardDir, { timeoutSeconds: config.seanceTimeoutSeconds }).ok),
    dataDir: async () => (await writable(config.dataDir)) && (await writable(join(config.dataDir, "reports"))),
    runTmpRoot: () => writable(config.runTmpRoot),
    reports: () => entryIds.every((id) => cache.get(id) !== undefined),
  };
  const startupChecks = await runStartupChecks(probes, readiness);

  logger.startup({
    config: configSummary(config),
    version,
    readiness: Object.fromEntries(CHECK_NAMES.map((n) => [n, startupChecks[n]])),
  });

  // --- shutdown and fatal handling -----------------------------------------
  let shuttingDown: Promise<void> | undefined;
  let fataling = false;

  function shutdown(signal?: string): Promise<void> {
    if (shuttingDown !== undefined) {
      exit(1); // a second signal during shutdown exits immediately
      return shuttingDown;
    }
    shuttingDown = (async () => {
      logger.log("info", "shutdown", { signal: signal ?? null });
      let finished = false;
      const hardTimer = setTimer(() => {
        if (!finished) exit(0);
      }, config.shutdownGraceSeconds * 1000);
      try {
        // 1. stop accepting connections, 2. /readyz 503. Both are synchronous, so there is no gap.
        const closed = new Promise<void>((resolve) => {
          if (!server.listening) resolve();
          else server.close(() => resolve());
        });
        readiness.markShuttingDown();
        server.closeIdleConnections();
        // 3. end the Active_Run (kills groups, `done` to SSE, removes directories).
        await runManager.shutdown().catch((e: unknown) => {
          logger.log("error", "shutdown-run-manager-failed", { error: truncateAscii(String(e)) });
        });
        // 4. close every SSE stream, then let sockets flush briefly.
        sse.closeAll();
        server.closeIdleConnections();
        await Promise.race([closed, new Promise<void>((r) => setTimeout(r, SHUTDOWN_FLUSH_MS))]);
      } catch (e) {
        logger.log("error", "shutdown-failed", { error: truncateAscii(String(e)) });
      } finally {
        finished = true;
        clearTimer(hardTimer);
      }
      exit(0);
    })();
    return shuttingDown;
  }

  function handleFatal(error: unknown, origin?: string): Promise<void> {
    if (fataling) {
      exit(1);
      return Promise.resolve();
    }
    fataling = true;
    return (async () => {
      const hardTimer = setTimer(() => exit(1), config.shutdownGraceSeconds * 1000);
      try {
        logger.log("error", "fatal-error", { origin: origin ?? "uncaughtException", error: describeFatal(error) });
        readiness.markShuttingDown();
        // Settles the Active_Run, kills its process groups, removes every Run_Directory.
        await runManager.shutdown();
      } catch (e) {
        try {
          logger.log("error", "fatal-cleanup-failed", { error: truncateAscii(String(e)) });
        } catch {
          // nothing more to do
        }
      } finally {
        clearTimer(hardTimer);
      }
      exit(1);
    })();
  }

  return {
    config,
    server,
    logger,
    readiness,
    runManager,
    runner,
    cache,
    sse,
    version,
    startupChecks,
    listen: () =>
      new Promise<void>((resolve, reject) => {
        const onError = (e: Error): void => reject(e);
        server.once("error", onError);
        server.listen(config.port, "0.0.0.0", () => {
          server.off("error", onError);
          resolve();
        });
      }),
    port: () => (server.listening ? (server.address() as AddressInfo).port : undefined),
    shutdown,
    handleFatal,
  };
}

/** `loadConfig(env)`, then `createApp`, then `listen`. Throws `ConfigError` for an invalid variable. */
export async function start(env: Env, deps: AppDeps = {}): Promise<{ server: Server; shutdown: App["shutdown"]; app: App }> {
  const config = loadConfig(env);
  const app = await createApp(config, { env, ...deps });
  await app.listen();
  return { server: app.server, shutdown: app.shutdown, app };
}

/** Registers the signal and fatal-error handlers. `main.ts` calls it once with `process`. */
export function installProcessHandlers(app: App, proc: Pick<NodeJS.Process, "on"> = process): void {
  proc.on("SIGTERM", () => void app.shutdown("SIGTERM"));
  proc.on("SIGINT", () => void app.shutdown("SIGINT"));
  proc.on("uncaughtException", (error) => void app.handleFatal(error, "uncaughtException"));
  proc.on("unhandledRejection", (reason) => void app.handleFatal(reason, "unhandledRejection"));
}

export { ConfigError };
