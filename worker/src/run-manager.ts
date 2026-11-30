/**
 * Run manager: the single-run lock, the Run state machine, Run_Id generation, retention, and
 * the in-process execution of one séance (design.md, "Run state machine", "Temp directory
 * lifecycle", "Progress derivation"; Requirements 3, 4, 5, 6, 10, 15, 16, 18.2, 26).
 *
 * Engine call. The Entry_Point `runSeance(input, opts)` (engine `entry.ts`) always fills in a
 * default `graveyardRoot` (the repository graveyard) in `resolveDeps`, and the Runner then writes
 * `seance-report.json` there. The Worker must never write the graveyard (Requirements 2.4, 26.3),
 * so the default `runEngine` resolves the options with the engine's own `resolveDeps`, drops
 * `graveyardRoot`, and calls the Runner (`runSeanceWithDeps`) directly. Everything else is the
 * Entry_Point's behaviour: unexpected exceptions become `SEANCE_FAILED` results.
 *
 * Phase tracking. The manager wraps the injected runner per Run, so `phaseFromArgvWithK(args)` is
 * evaluated for every `forge` invocation without the runner having to know the manager.
 */
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import {
  INVARIANT_RUNS,
  checkBecAcceptance,
  checkPlantedBugAcceptance,
  deriveSenderLegacyBalance,
  parseRecords,
  resolveDeps,
  runSeanceWithDeps,
  type ClassificationCounts,
  type ProcessResult,
  type ProcessRunOptions,
  type ProcessRunner,
  type Result,
  type SeanceError,
  type SeanceInput,
  type SeanceOptions,
  type SeanceReport,
  type SeanceRunResult,
} from "../../engine/src/seance/index.js";
import type { EntryId } from "./catalogue.js";
import type { Config } from "./config.js";
import {
  createRunDirectory as defaultCreateRunDirectory,
  removeRunDirectory as defaultRemoveRunDirectory,
  watchRunDirectorySize,
} from "./cleanup.js";
import { errorBody, fixedMessage, mapSeanceError, type ErrorBody } from "./errors.js";
import type { AcceptanceState, Logger, RunOutcome } from "./logging.js";
import { loadInputForEntry } from "./planted.js";
import type { WorkerProcessRunner } from "./process-runner.js";
import {
  RECORDS_RELATIVE_PATH,
  applyFinalReport,
  applyPartialCounts,
  buildProgress,
  createRecordFilePoller,
  phaseFromArgvWithK,
  type Progress,
  type ProgressAggregate,
  type RecordFilePoller,
  type RunPhase,
} from "./progress.js";
import type { ReportCache } from "./report-cache.js";
import type { SseHub, SseRun } from "./sse.js";

export type { RunPhase } from "./progress.js";

export type RunStatus = "running" | "succeeded" | "failed" | "timed-out";

/** One Run. The manager mutates it until it leaves `running`; after that it never changes. */
export interface Run {
  id: string; // ^[0-9a-f]{32}$
  entryId: EntryId;
  status: RunStatus;
  /** null once terminal */
  phase: RunPhase | null;
  startedAt: string; // ISO 8601 UTC
  finishedAt: string | null;
  timeoutSeconds: number;
  /** ms epoch, from the injected clock */
  deadlineAt: number;
  progress: Progress;
  /** set only on `succeeded` */
  report: SeanceReport | null;
  /** set only on `failed` / `timed-out` */
  error: ErrorBody["error"] | null;
  cachedReportUpdated: boolean;
}

export type StartResult =
  | { ok: true; value: Run }
  | { ok: false; error: "BUSY"; active: Run }
  /** The graveyard input failed to load; no Run exists and the lock was not taken (Requirement 3.11). */
  | { ok: false; error: "INTERNAL" };

export type RunChange = { kind: "phase" | "progress" | "done"; run: Run };

export interface RunManager {
  /**
   * Synchronous and atomic: no await. Order: busy check, then the synchronous input load (small
   * files), then the lock set. A load failure returns `INTERNAL` with no Run and no lock taken.
   */
  start(entryId: EntryId): StartResult;
  get(id: string): Run | undefined;
  /** Retained Runs (active and finished), oldest start first. */
  list(): Run[];
  active(): Run | undefined;
  /** Same as `active()` (design.md name). */
  activeRun(): Run | undefined;
  /** Drops finished Runs older than the retention or beyond the maximum. Never the Active_Run. */
  sweepRetention(): void;
  onChange(listener: (change: RunChange) => void): () => void;
  /** Ends the Active_Run with SHUTTING_DOWN, kills its groups, removes every Run_Directory. */
  shutdown(): Promise<void>;
}

export type RunEngine = (input: unknown, opts: SeanceOptions) => Promise<Result<SeanceRunResult>>;

export interface RunManagerDeps {
  config: Pick<
    Config,
    "runTmpRoot" | "graveyardDir" | "seanceTimeoutSeconds" | "runRetentionMinutes" | "maxRetainedRuns" | "runDiskLimitMb"
  >;
  logger: Logger;
  cache: Pick<ReportCache, "replace">;
  sse: Pick<SseHub, "publishPhase" | "publishProgress" | "publishDone">;
  runner: WorkerProcessRunner;
  /** Default: the engine Runner without `graveyardRoot` (see the file comment). */
  runEngine?: RunEngine;
  loadInput?: typeof loadInputForEntry;
  /** ms epoch. Default `Date.now`. */
  now?: () => number;
  /** Default `crypto.randomBytes`. */
  random?: (bytes: number) => Buffer;
  /** Default: cleanup.ts under `config.runTmpRoot`. */
  createRunDirectory?: (runId: string) => Promise<string>;
  removeRunDirectory?: (runId: string) => Promise<unknown>;
  createPoller?: typeof createRecordFilePoller;
  watchDisk?: typeof watchRunDirectorySize;
  /** Wait after `killAll("deadline-backstop")` for the engine to return before ending the Run. Default 2000. */
  backstopGraceMs?: number;
  /** Default 2000. */
  diskPollMs?: number;
  /** Default 60000. */
  retentionSweepMs?: number;
}

/** Seconds added to the Deadline before the backstop fires (Requirement 16.3). */
export const BACKSTOP_EXTRA_SECONDS = 10;

const ZERO_AGGREGATE: ProgressAggregate = {
  calls: 0,
  fuzzCalls: 0,
  counts: { match: 0, "reason-modernised": 0, exorcised: 0, "port-bug": 0 },
  firstExorcismFuzzOrdinal: null,
};

/** The SSE snapshot of a Run (for `SseHub.subscribe` and `publish*`). */
export function toSseRun(run: Run): SseRun {
  const base: SseRun = {
    id: run.id,
    status: run.status,
    phase: run.phase ?? run.progress.phase,
    progress: run.progress,
  };
  if (run.status === "running") return base;
  return { ...base, final: { report: run.report, error: run.error, cachedReportUpdated: run.cachedReportUpdated } };
}

/** Default engine call: the Runner with the Entry_Point's defaults, and no `graveyardRoot`. */
export const defaultRunEngine: RunEngine = async (input, opts) => {
  try {
    const { graveyardRoot: _unused, ...deps } = resolveDeps(opts);
    return await runSeanceWithDeps(input, deps);
  } catch (e) {
    return {
      ok: false,
      error: {
        code: "SEANCE_FAILED",
        message: `unexpected failure: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500),
      },
    };
  }
};

interface Settlement {
  status: Exclude<RunStatus, "running">;
  error?: ErrorBody["error"];
  report?: SeanceReport;
  partialCounts?: ClassificationCounts | undefined;
  cachedReportUpdated?: boolean;
}

interface RunContext {
  run: Run;
  startMs: number;
  runDir: string | undefined;
  dirAttempted: boolean;
  cleanupPromise: Promise<void> | undefined;
  poller: RecordFilePoller | undefined;
  stopDisk: (() => void) | undefined;
  backstop: NodeJS.Timeout | undefined;
  agg: ProgressAggregate;
  acceptance: AcceptanceState;
}

export function createRunManager(deps: RunManagerDeps): RunManager {
  const { config, logger, cache, sse, runner } = deps;
  const now = deps.now ?? Date.now;
  const random = deps.random ?? randomBytes;
  const runEngine = deps.runEngine ?? defaultRunEngine;
  const loadInput = deps.loadInput ?? loadInputForEntry;
  const createDir = deps.createRunDirectory ?? ((id: string) => defaultCreateRunDirectory(config.runTmpRoot, id));
  const removeDir =
    deps.removeRunDirectory ?? ((id: string) => defaultRemoveRunDirectory(config.runTmpRoot, id, { logger }));
  const createPoller = deps.createPoller ?? createRecordFilePoller;
  const watchDisk = deps.watchDisk ?? watchRunDirectorySize;
  const backstopGraceMs = deps.backstopGraceMs ?? 2000;
  const diskPollMs = deps.diskPollMs ?? 2000;

  const runs = new Map<string, Run>();
  /** Contexts whose Run_Directory may still exist. */
  const dirContexts = new Map<string, RunContext>();
  const listeners = new Set<(change: RunChange) => void>();
  let activeCtx: RunContext | undefined;

  const retentionTimer = setInterval(() => sweepRetention(), deps.retentionSweepMs ?? 60_000);
  retentionTimer.unref();

  // --- helpers -------------------------------------------------------------

  const iso = (ms: number): string => new Date(ms).toISOString();

  function emit(kind: RunChange["kind"], run: Run): void {
    for (const l of [...listeners]) {
      try {
        l({ kind, run });
      } catch {
        // a listener must not affect the Run
      }
    }
  }

  function sseSafe(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      logger.log("warn", "sse-publish-failed", { error: e instanceof Error ? e.message : String(e) });
    }
  }

  function cleanup(ctx: RunContext): Promise<void> {
    ctx.cleanupPromise ??= (async () => {
      try {
        await removeDir(ctx.run.id);
      } catch {
        // removeRunDirectory logs; nothing else to do
      } finally {
        dirContexts.delete(ctx.run.id);
      }
    })();
    return ctx.cleanupPromise;
  }

  /** Moves the Run to a Terminal_Status exactly once. Returns false when it already was terminal. */
  function settle(ctx: RunContext, s: Settlement): boolean {
    const run = ctx.run;
    if (run.status !== "running") return false;
    const finishedMs = now();
    const phase = run.phase ?? run.progress.phase;
    let progress: Progress = { ...run.progress, phase, elapsedMs: finishedMs - ctx.startMs, updatedAt: iso(finishedMs) };
    if (s.status === "succeeded" && s.report !== undefined) progress = applyFinalReport(progress, s.report);
    else progress = applyPartialCounts(progress, s.partialCounts);

    run.status = s.status;
    run.phase = null;
    run.finishedAt = iso(finishedMs);
    run.progress = progress;
    run.report = s.status === "succeeded" ? (s.report ?? null) : null;
    run.error = s.status === "succeeded" ? null : (s.error ?? errorBody("SEANCE_FAILED", fixedMessage("SEANCE_FAILED")).error);
    run.cachedReportUpdated = s.status === "succeeded" && s.cachedReportUpdated === true;

    if (ctx.backstop !== undefined) clearTimeout(ctx.backstop);
    ctx.backstop = undefined;
    ctx.stopDisk?.();
    ctx.poller?.stop();
    if (activeCtx === ctx) activeCtx = undefined;

    sseSafe(() => sse.publishDone(toSseRun(run)));
    emit("done", run);
    try {
      logger.run({
        runId: run.id,
        entryId: run.entryId,
        durationMs: finishedMs - ctx.startMs,
        outcome: run.status as RunOutcome,
        errorCode: run.error?.code ?? null,
        calls: progress.calls,
        counts: progress.counts,
        firstExorcismFuzzOrdinal: progress.firstExorcismFuzzOrdinal,
        acceptance: ctx.acceptance,
        cachedReportUpdated: run.cachedReportUpdated,
      });
    } catch {
      // logging must not affect the Run
    }
    return true;
  }

  function failInternal(ctx: RunContext, message: string): void {
    try {
      logger.engineError({ runId: ctx.run.id, code: "SEANCE_FAILED", message });
    } catch {
      // ignore
    }
    settle(ctx, { status: "failed", error: errorBody("SEANCE_FAILED", fixedMessage("SEANCE_FAILED")).error });
  }

  function failFromSeanceError(ctx: RunContext, e: SeanceError): void {
    const mapped = mapSeanceError(e);
    try {
      logger.engineError({ runId: ctx.run.id, code: e.code, message: e.message, details: e.details });
    } catch {
      // ignore
    }
    settle(ctx, { status: mapped.status, error: mapped.error, partialCounts: e.partialCounts });
  }

  // --- progress ------------------------------------------------------------

  function refreshProgress(ctx: RunContext, kind: "phase" | "progress"): void {
    const run = ctx.run;
    if (run.status !== "running") return;
    const t = now();
    run.progress = buildProgress(ctx.agg, run.phase ?? run.progress.phase, t - ctx.startMs, new Date(t));
    sseSafe(() => sse.publishProgress(toSseRun(run)));
    emit(kind === "phase" ? "phase" : "progress", run);
  }

  function onInvoke(ctx: RunContext, args: readonly string[]): void {
    const run = ctx.run;
    if (run.status !== "running") return;
    const info = phaseFromArgvWithK(args);
    if (info === undefined) return;
    if (info.phase !== run.phase) {
      run.phase = info.phase;
      sseSafe(() => sse.publishPhase(toSseRun(run)));
      refreshProgress(ctx, "phase");
    }
    if (info.phase === "discovery" && ctx.poller === undefined && ctx.runDir !== undefined) {
      ctx.poller = createPoller({
        runDir: ctx.runDir,
        runs: INVARIANT_RUNS,
        onProgress: (agg) => {
          ctx.agg = agg;
          refreshProgress(ctx, "progress");
        },
      });
      ctx.poller.start();
    }
  }

  function wrapRunner(ctx: RunContext): ProcessRunner {
    return {
      run(cmd: string, args: string[], opts: ProcessRunOptions): Promise<ProcessResult> {
        onInvoke(ctx, args);
        return runner.run(cmd, args, opts);
      },
    };
  }

  // --- acceptance ----------------------------------------------------------

  function failedConditionNames(e: SeanceError): string[] {
    const failed = (e.details as { failed?: unknown } | undefined)?.failed;
    if (!Array.isArray(failed)) return [];
    return failed
      .map((f) => (typeof f === "string" ? f : (f as { condition?: unknown } | null)?.condition))
      .filter((c): c is string => typeof c === "string");
  }

  async function checkReport(
    ctx: RunContext,
    value: SeanceRunResult,
  ): Promise<{ ok: true } | { ok: false; error: SeanceError }> {
    const { report, tempDir } = value;
    if (ctx.run.entryId === "bec-planted") {
      const checked = checkPlantedBugAcceptance(report);
      return checked.ok ? { ok: true } : checked;
    }
    // bec: the sender's legacy balance comes from the kept Record_File (Requirement 6.3).
    let parsed: ReturnType<typeof parseRecords>;
    try {
      if (tempDir === undefined) throw new Error("the engine did not keep the project directory");
      const jsonl = await readFile(join(tempDir, RECORDS_RELATIVE_PATH), "utf8");
      parsed = parseRecords(jsonl, report.runs);
    } catch (e) {
      return {
        ok: false,
        error: {
          code: "SEANCE_FAILED",
          message: `cannot read the discovery records for the acceptance check: ${e instanceof Error ? e.message : String(e)}`,
        },
      };
    }
    if (!parsed.ok) return parsed;
    if (parsed.value.totalCalls !== report.totalCalls) {
      return {
        ok: false,
        error: {
          code: "SEANCE_FAILED",
          message: `discovery records (${parsed.value.totalCalls} calls) do not match the report (${report.totalCalls} calls)`,
        },
      };
    }
    const setup = parsed.value.setupRecords;
    const checked = checkBecAcceptance(report, {
      legacyBalanceOf: (_sender, finding) => deriveSenderLegacyBalance(setup, finding),
    });
    return checked.ok ? { ok: true } : checked;
  }

  async function handleSuccess(ctx: RunContext, value: SeanceRunResult): Promise<void> {
    const run = ctx.run;
    // A report with `shrinking.deadlineReached` goes through the same check (Requirement 10.8).
    const checked = await checkReport(ctx, value);
    if (run.status !== "running") return;
    if (!checked.ok) {
      if (checked.error.code === "ACCEPTANCE_FAILED") {
        ctx.acceptance = "failed";
        const failed = failedConditionNames(checked.error);
        try {
          logger.acceptanceFailed({ runId: run.id, entryId: run.entryId, failed });
        } catch {
          // ignore
        }
        settle(ctx, {
          status: "failed",
          error: errorBody("ACCEPTANCE_FAILED", fixedMessage("ACCEPTANCE_FAILED"), { failed }).error,
        });
      } else {
        failFromSeanceError(ctx, checked.error);
      }
      return;
    }
    ctx.acceptance = "passed";
    let updated = false;
    try {
      await cache.replace(run.entryId, value.report, run.id);
      updated = true;
    } catch (e) {
      logger.log("error", "cache-replace-failed", {
        runId: run.id,
        entryId: run.entryId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    settle(ctx, { status: "succeeded", report: value.report, cachedReportUpdated: updated });
  }

  // --- execution -----------------------------------------------------------

  async function execute(ctx: RunContext, input: SeanceInput): Promise<void> {
    const run = ctx.run;
    try {
      ctx.dirAttempted = true;
      dirContexts.set(run.id, ctx);
      ctx.runDir = await createDir(run.id);
      if (run.status !== "running") {
        // Ended (shutdown, backstop) while the directory was being created: remove it again.
        ctx.cleanupPromise = undefined;
        return;
      }
      ctx.stopDisk = watchDisk({
        dir: ctx.runDir,
        limitMb: config.runDiskLimitMb,
        intervalMs: diskPollMs,
        onExceeded: () => {
          const ended = settle(ctx, {
            status: "failed",
            error: errorBody("SEANCE_FAILED", fixedMessage("SEANCE_FAILED")).error,
          });
          if (!ended) return;
          logger.log("warn", "run-disk-limit", { runId: run.id, limitMb: config.runDiskLimitMb });
          void runner
            .killAll("disk")
            .catch(() => undefined)
            .then(() => cleanup(ctx));
        },
      });

      const result = await runEngine(input, {
        runner: wrapRunner(ctx),
        tmpRoot: ctx.runDir,
        keepTempOnFailure: false,
        // `bec` needs records.jsonl for the balance derivation; the Run_Directory removal deletes it.
        keepTempOnSuccess: run.entryId === "bec",
      });

      if (ctx.poller !== undefined && run.status === "running") {
        try {
          ctx.agg = await ctx.poller.flush();
        } catch {
          // best effort
        }
      }
      ctx.poller?.stop();
      if (run.status !== "running") return; // ended by the backstop, the disk limit, or shutdown

      if (!result.ok) failFromSeanceError(ctx, result.error);
      else await handleSuccess(ctx, result.value);
    } catch (e) {
      failInternal(ctx, e instanceof Error ? e.message : String(e));
    } finally {
      ctx.poller?.stop();
      ctx.stopDisk?.();
      await cleanup(ctx);
    }
  }

  function armBackstop(ctx: RunContext): void {
    const ms = (ctx.run.timeoutSeconds + BACKSTOP_EXTRA_SECONDS) * 1000;
    ctx.backstop = setTimeout(() => {
      ctx.backstop = undefined;
      void (async () => {
        const run = ctx.run;
        if (run.status !== "running") return;
        await runner.killAll("deadline-backstop").catch(() => undefined);
        // Give the engine a moment to return its own result after the kill.
        await new Promise<void>((resolve) => setTimeout(resolve, backstopGraceMs).unref());
        if (settle(ctx, { status: "failed", error: errorBody("SEANCE_FAILED", fixedMessage("SEANCE_FAILED")).error })) {
          await cleanup(ctx);
        }
      })();
    }, ms);
    ctx.backstop.unref();
  }

  // --- retention -----------------------------------------------------------

  function sweepRetention(): void {
    const t = now();
    const maxAgeMs = config.runRetentionMinutes * 60_000;
    const finished: Run[] = [];
    for (const [id, run] of runs) {
      if (run.status === "running") continue;
      const finishedMs = run.finishedAt === null ? t : Date.parse(run.finishedAt);
      if (t - finishedMs > maxAgeMs) runs.delete(id);
      else finished.push(run);
    }
    finished.sort((a, b) => Date.parse(a.finishedAt ?? "") - Date.parse(b.finishedAt ?? ""));
    for (let i = 0; finished.length - i > config.maxRetainedRuns; i++) runs.delete(finished[i]!.id);
  }

  // --- API -----------------------------------------------------------------

  return {
    start(entryId: EntryId): StartResult {
      if (activeCtx !== undefined) return { ok: false, error: "BUSY", active: activeCtx.run };
      const timeoutSeconds = config.seanceTimeoutSeconds;
      // Synchronous, so no other start() can interleave between the busy check and the lock set.
      const loaded = loadInput(entryId, config.graveyardDir, { timeoutSeconds });
      if (!loaded.ok) {
        try {
          logger.log("error", "input-load-failed", { entryId, code: "INTERNAL", message: loaded.error.logMessage });
        } catch {
          // logging must not affect the request
        }
        return { ok: false, error: "INTERNAL" };
      }
      sweepRetention();
      const startMs = now();
      const run: Run = {
        id: random(16).toString("hex"),
        entryId,
        status: "running",
        phase: "building",
        startedAt: iso(startMs),
        finishedAt: null,
        timeoutSeconds,
        deadlineAt: startMs + timeoutSeconds * 1000,
        progress: buildProgress(ZERO_AGGREGATE, "building", 0, new Date(startMs)),
        report: null,
        error: null,
        cachedReportUpdated: false,
      };
      const ctx: RunContext = {
        run,
        startMs,
        runDir: undefined,
        dirAttempted: false,
        cleanupPromise: undefined,
        poller: undefined,
        stopDisk: undefined,
        backstop: undefined,
        agg: ZERO_AGGREGATE,
        acceptance: "not-evaluated",
      };
      activeCtx = ctx;
      runs.set(run.id, run);
      armBackstop(ctx);
      void execute(ctx, loaded.input);
      return { ok: true, value: run };
    },

    get: (id) => runs.get(id),
    list: () => [...runs.values()],
    active: () => activeCtx?.run,
    activeRun: () => activeCtx?.run,
    sweepRetention,

    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },

    async shutdown(): Promise<void> {
      clearInterval(retentionTimer);
      const ctx = activeCtx;
      if (ctx !== undefined) {
        settle(ctx, {
          status: "failed",
          error: errorBody("SHUTTING_DOWN", fixedMessage("SHUTTING_DOWN")).error,
        });
        // SIGTERM to every group, SIGKILL after the runner's 3 s grace.
        await runner.killAll("shutdown").catch(() => undefined);
      }
      await Promise.all([...dirContexts.values()].map((c) => cleanup(c)));
    },
  };
}
