/**
 * Unit tests for the run manager (task 18.6). A scripted fake engine (`runEngine`), a fake runner,
 * fake directory functions and a fake clock: no forge, no real Run_Directory.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  INVARIANT_RUNS,
  loadGraveyardInput,
  plantAllowanceBug,
  type ClassificationCounts,
  type SeanceError,
  type SeanceInput,
  type SeanceReport,
  type SeanceRunResult,
} from "../../engine/src/seance/index.js";
import { errorBody, fixedMessage, type ErrorCode } from "../src/errors.js";
import { createLogger } from "../src/logging.js";
import { loadInputForEntry } from "../src/planted.js";
import type { RecordFilePollerOptions, RunPhase } from "../src/progress.js";
import { createRunManager, toSseRun, type Run, type RunEngine, type RunManager, type RunManagerDeps } from "../src/run-manager.js";
import type { SseRun } from "../src/sse.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const graveyardDir = path.resolve(here, "../../graveyard");
const becReport = JSON.parse(readFileSync(path.join(graveyardDir, "bec/seance-report.json"), "utf8")) as SeanceReport;
const plantedReport = JSON.parse(readFileSync(path.join(here, "../seeds/bec-planted.json"), "utf8")) as SeanceReport;

type Config = RunManagerDeps["config"];
const baseConfig: Config = {
  runTmpRoot: "/nonexistent",
  graveyardDir,
  seanceTimeoutSeconds: 300,
  runRetentionMinutes: 60,
  maxRetainedRuns: 20,
  runDiskLimitMb: 256,
};

const ZERO: ClassificationCounts = { match: 0, "reason-modernised": 0, exorcised: 0, "port-bug": 0 };
const ok = (report: SeanceReport, tempDir?: string) => ({
  ok: true as const,
  value: { report, ...(tempDir !== undefined && { tempDir }) } as SeanceRunResult,
});
const fail = (error: SeanceError) => ({ ok: false as const, error });

interface Harness {
  mgr: RunManager;
  deps: RunManagerDeps;
  lines: string[];
  replaced: string[];
  removed: string[];
  created: string[];
  killed: string[];
  phases: RunPhase[];
  done: SseRun[];
  progressCount: () => number;
  engineCalls: { input: unknown; opts: Parameters<RunEngine>[1] }[];
  clock: { ms: number };
}

const managers: RunManager[] = [];

function harness(over: Partial<RunManagerDeps> & { engine?: RunEngine } = {}): Harness {
  const { engine, config, ...rest } = over;
  const lines: string[] = [];
  const replaced: string[] = [];
  const removed: string[] = [];
  const created: string[] = [];
  const killed: string[] = [];
  const phases: RunPhase[] = [];
  const done: SseRun[] = [];
  let progress = 0;
  const engineCalls: Harness["engineCalls"] = [];
  const clock = { ms: Date.parse("2026-01-01T00:00:00Z") };
  const deps: RunManagerDeps = {
    config: { ...baseConfig, ...config },
    logger: createLogger({ write: (l) => void lines.push(l) }),
    cache: { replace: async (entryId, _r, runId) => void replaced.push(`${entryId}:${runId}`) },
    sse: {
      publishPhase: (r) => void phases.push(r.phase as RunPhase),
      publishProgress: () => void progress++,
      publishDone: (r) => void done.push(r),
    },
    runner: {
      run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }),
      killAll: async (reason) => void killed.push(reason),
    },
    runEngine: async (input, opts) => {
      engineCalls.push({ input, opts });
      return engine !== undefined ? engine(input, opts) : ok(plantedReport);
    },
    now: () => clock.ms,
    createRunDirectory: async (id) => {
      created.push(id);
      return `/nonexistent/${id}`;
    },
    removeRunDirectory: async (id) => void removed.push(id),
    ...rest,
  };
  const mgr = createRunManager(deps);
  managers.push(mgr);
  return { mgr, deps, lines, replaced, removed, created, killed, phases, done, progressCount: () => progress, engineCalls, clock };
}

function startOk(mgr: RunManager, entry: "bec" | "bec-planted"): Run {
  const r = mgr.start(entry);
  if (!r.ok) throw new Error("start rejected");
  return r.value;
}

/** Starts a Run and waits until it is terminal and its directory is removed. */
async function runToEnd(h: Harness, entry: "bec" | "bec-planted" = "bec-planted"): Promise<Run> {
  const run = startOk(h.mgr, entry);
  await vi.waitFor(() => {
    expect(run.status).not.toBe("running");
    expect(h.removed).toContain(run.id);
  });
  return run;
}

function gate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
}

const tempDirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const m of managers.splice(0)) await m.shutdown();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A kept project directory with a records.jsonl consistent with the real bec report. */
function becTempDir(totalCalls: number = becReport.totalCalls): string {
  const dir = mkdtempSync(path.join(tmpdir(), "run-manager-test-"));
  tempDirs.push(dir);
  const deployer = "0x00000000000000000000000000000000000000d0";
  const pad = (hex: string): string => hex.padStart(64, "0");
  const transfer = (to: string, value: bigint): string => `0xa9059cbb${pad(to)}${pad(value.toString(16))}`;
  const rec = (idx: number, fn: string, selector: string, calldata: string) =>
    JSON.stringify({
      idx,
      function: fn,
      selector,
      calldata,
      sender: deployer,
      value: "0",
      legacy: { success: true, data: "0x", logs: [], stateHash: "0x01" },
      port: { success: true, data: "0x", logs: [], stateHash: "0x01" },
      classification: "match",
      differingFields: [],
      invalidRecord: false,
      afterDivergence: false,
    });
  const lines = [rec(-1, "constructor", "0x", "0x")];
  for (let i = 1; i < becReport.setupCalls; i++) lines.push(rec(-1, "transfer", "0xa9059cbb", transfer(String(0xa0 + i), 250000n)));
  const fuzz = totalCalls - becReport.setupCalls;
  const seqs = becReport.runs;
  for (let s = 0; s < seqs; s++) {
    const n = Math.floor(fuzz / seqs) + (s < fuzz % seqs ? 1 : 0);
    for (let i = 0; i < n; i++) lines.push(rec(i, "transfer", "0xa9059cbb", transfer("a1", 1n)));
  }
  mkdirSync(path.join(dir, "seance-out"));
  writeFileSync(path.join(dir, "seance-out/records.jsonl"), `${lines.join("\n")}\n`);
  return dir;
}

const runLines = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.msg === "run");

describe("Run_Id", () => {
  it("is 32 lowercase hex characters, unique per Run", async () => {
    const h = harness();
    const ids = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const run = await runToEnd(h);
      expect(run.id).toMatch(/^[0-9a-f]{32}$/);
      ids.add(run.id);
    }
    expect(ids.size).toBe(3);
  });
});

describe("SeanceError mapping to Run outcome", () => {
  const partial: ClassificationCounts = { match: 5, "reason-modernised": 2, exorcised: 1, "port-bug": 0 };
  const plain = (code: string): SeanceError => ({ code, message: `engine says ${code} at /secret/path` }) as SeanceError;

  it("TIMEOUT in discovery: timed-out with phase and partialCounts, progress keeps the counts", async () => {
    const h = harness({
      engine: async () =>
        fail({ code: "TIMEOUT", phase: "discovery", message: "deadline", partialCounts: partial }),
    });
    const run = await runToEnd(h);
    expect(run.status).toBe("timed-out");
    expect(run.phase).toBeNull();
    expect(run.report).toBeNull();
    expect(run.cachedReportUpdated).toBe(false);
    expect(run.error).toEqual(errorBody("TIMEOUT", fixedMessage("TIMEOUT"), { phase: "discovery", partialCounts: partial }).error);
    expect(run.progress.counts).toEqual(partial);
    expect(run.progress.calls).toBe(8);
    expect(h.replaced).toEqual([]);
  });

  it("TIMEOUT in build: timed-out with the phase only", async () => {
    const h = harness({ engine: async () => fail({ code: "TIMEOUT", phase: "build", message: "deadline" }) });
    const run = await runToEnd(h);
    expect(run.status).toBe("timed-out");
    expect(run.error).toEqual(errorBody("TIMEOUT", fixedMessage("TIMEOUT"), { phase: "build" }).error);
  });

  it("BUILD_FAILED: failed with the fixed message, engine text never reaches the body", async () => {
    const h = harness({ engine: async () => fail(plain("BUILD_FAILED")) });
    const run = await runToEnd(h);
    expect(run.status).toBe("failed");
    expect(run.error).toEqual({ code: "BUILD_FAILED", message: "The build failed." });
    expect(JSON.stringify(run.error)).not.toContain("secret");
  });

  it("HANDLER_FAULT: failed with partialCounts", async () => {
    const h = harness({ engine: async () => fail({ code: "HANDLER_FAULT", message: "boom", partialCounts: partial }) });
    const run = await runToEnd(h);
    expect(run.status).toBe("failed");
    expect(run.error).toEqual(errorBody("HANDLER_FAULT", fixedMessage("HANDLER_FAULT"), { partialCounts: partial }).error);
    expect(run.progress.counts).toEqual(partial);
  });

  it("ACCEPTANCE_FAILED from the engine: failed with details.failed", async () => {
    const h = harness({
      engine: async () =>
        fail({ code: "ACCEPTANCE_FAILED", message: "x", details: { failed: ["missing-exorcism", "unshrunk"] } }),
    });
    const run = await runToEnd(h);
    expect(run.status).toBe("failed");
    expect(run.error).toEqual(errorBody("ACCEPTANCE_FAILED", fixedMessage("ACCEPTANCE_FAILED"), { failed: ["missing-exorcism", "unshrunk"] }).error);
  });

  it.each<[SeanceError["code"], ErrorCode]>([
    ["SOLC_MISSING", "SOLC_MISSING"],
    ["BYTECODE_MISMATCH", "BYTECODE_MISMATCH"],
    ["REPORT_WRITE_FAILED", "REPORT_WRITE_FAILED"],
    ["SEANCE_FAILED", "SEANCE_FAILED"],
    ["MISSING_INPUT", "MISSING_INPUT"],
    ["INVALID_INPUT", "INVALID_INPUT"],
    ["AUTOPSY_REJECTED", "AUTOPSY_REJECTED"],
  ])("%s: failed with Error_Code %s and the fixed message", async (code, expected) => {
    const h = harness({ engine: async () => fail(plain(code)) });
    const run = await runToEnd(h);
    expect(run.status).toBe("failed");
    expect(run.error).toEqual({ code: expected, message: fixedMessage(expected) });
    expect(h.replaced).toEqual([]);
  });

  it("an exception thrown by the engine ends the Run failed with SEANCE_FAILED", async () => {
    const h = harness({
      engine: async () => {
        throw new Error("kaboom");
      },
    });
    const run = await runToEnd(h);
    expect(run.status).toBe("failed");
    expect(run.error).toEqual({ code: "SEANCE_FAILED", message: fixedMessage("SEANCE_FAILED") });
  });

  it("a graveyard load failure starts no Run, takes no slot, and never calls the engine or creates a directory", async () => {
    const bad = harness({ config: { ...baseConfig, graveyardDir: "/nonexistent-graveyard" } });
    expect(bad.mgr.start("bec-planted")).toEqual({ ok: false, error: "INTERNAL" });
    expect(bad.mgr.list()).toHaveLength(0);
    expect(bad.mgr.active()).toBeUndefined();
    expect(bad.engineCalls).toHaveLength(0);
    expect(bad.created).toHaveLength(0);
    expect(bad.lines.some((l) => (JSON.parse(l) as { msg?: string }).msg === "input-load-failed")).toBe(true);
    // the slot stays free: once the loader works, the next start succeeds
    let loadFails = true;
    const h = harness({
      loadInput: ((...a: Parameters<typeof import("../src/planted.js").loadInputForEntry>) =>
        loadFails
          ? { ok: false, error: { body: errorBody("INTERNAL", "Internal error."), status: 500, logMessage: "boom" } }
          : loadInputForEntry(...a)) as never,
    });
    expect(h.mgr.start("bec-planted")).toEqual({ ok: false, error: "INTERNAL" });
    loadFails = false;
    const run = await runToEnd(h, "bec-planted");
    expect(run.status).toBe("succeeded");
  });

  it("a busy manager answers BUSY before it loads any input", async () => {
    const g = gate();
    let loads = 0;
    const h = harness({
      loadInput: ((...a: Parameters<typeof loadInputForEntry>) => (loads++, loadInputForEntry(...a))) as never,
      engine: async () => {
        await g.promise;
        return ok(plantedReport);
      },
    });
    startOk(h.mgr, "bec-planted");
    expect(loads).toBe(1);
    expect(h.mgr.start("bec").ok).toBe(false);
    expect(loads).toBe(1);
    g.release();
  });
});

describe("acceptance and the report cache", () => {
  it("a good bec report (balance derived from the Record_File) replaces the cache and sets cachedReportUpdated", async () => {
    const dir = becTempDir();
    const h = harness({ engine: async () => ok(becReport, dir) });
    const run = await runToEnd(h, "bec");
    expect(run.status).toBe("succeeded");
    expect(run.report).toEqual(becReport);
    expect(run.error).toBeNull();
    expect(run.cachedReportUpdated).toBe(true);
    expect(h.replaced).toEqual([`bec:${run.id}`]);
    expect(run.progress.calls).toBe(becReport.totalCalls);
    expect(runLines(h.lines)[0]).toMatchObject({ outcome: "succeeded", acceptance: "passed", cachedReportUpdated: true });
    // bec keeps the project directory so the Record_File can be read
    expect(h.engineCalls[0]!.opts.keepTempOnSuccess).toBe(true);
    expect(h.engineCalls[0]!.opts.keepTempOnFailure).toBe(false);
  });

  it("a report failing the Acceptance_Check leaves the cache unchanged and returns ACCEPTANCE_FAILED with the condition names", async () => {
    const dir = becTempDir();
    const h = harness({ engine: async () => ok({ ...becReport, exorcisms: [] }, dir) });
    const run = await runToEnd(h, "bec");
    expect(run.status).toBe("failed");
    expect(run.report).toBeNull();
    expect(run.cachedReportUpdated).toBe(false);
    expect(h.replaced).toEqual([]);
    expect(run.error?.code).toBe("ACCEPTANCE_FAILED");
    expect(run.error?.message).toBe(fixedMessage("ACCEPTANCE_FAILED"));
    const failed = run.error?.details?.failed as string[];
    expect(failed).toContain("missing-exorcism");
    expect(failed.every((f) => typeof f === "string")).toBe(true);
    const line = runLines(h.lines)[0]!;
    expect(line).toMatchObject({ outcome: "failed", errorCode: "ACCEPTANCE_FAILED", acceptance: "failed", cachedReportUpdated: false });
    expect(h.lines.map((l) => JSON.parse(l).msg)).toContain("acceptance-failed");
  });

  it("bec without a kept project directory fails with SEANCE_FAILED and leaves the cache unchanged", async () => {
    const h = harness({ engine: async () => ok(becReport) });
    const run = await runToEnd(h, "bec");
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("SEANCE_FAILED");
    expect(h.replaced).toEqual([]);
  });

  it("bec records that do not match the report's totalCalls fail with SEANCE_FAILED", async () => {
    const dir = becTempDir(becReport.totalCalls - 1);
    const h = harness({ engine: async () => ok(becReport, dir) });
    const run = await runToEnd(h, "bec");
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("SEANCE_FAILED");
    expect(h.replaced).toEqual([]);
  });

  it("a cache write failure leaves the Run succeeded with cachedReportUpdated false", async () => {
    const h = harness({
      cache: {
        replace: async () => {
          throw new Error("disk full");
        },
      },
    });
    const run = await runToEnd(h);
    expect(run.status).toBe("succeeded");
    expect(run.report).toEqual(plantedReport);
    expect(run.cachedReportUpdated).toBe(false);
  });

  it("a planted report failing the check (no port bug) fails with ACCEPTANCE_FAILED", async () => {
    const h = harness({ engine: async () => ok(becReport) });
    const run = await runToEnd(h, "bec-planted");
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("ACCEPTANCE_FAILED");
    expect((run.error?.details?.failed as string[]).length).toBeGreaterThan(0);
    expect(h.replaced).toEqual([]);
  });
});

describe("bec-planted input", () => {
  it("runs the planted source and never the plain bec source; bec runs the plain source", async () => {
    const plain = loadGraveyardInput(graveyardDir, "bec");
    if (!plain.ok) throw new Error("graveyard load");
    const plainSource = plain.value.portSource;
    const planted = plantAllowanceBug(plainSource);
    expect(planted).not.toBe(plainSource);

    const h = harness();
    const run = await runToEnd(h, "bec-planted");
    expect(run.status).toBe("succeeded");
    expect(run.cachedReportUpdated).toBe(true);
    expect(h.replaced).toEqual([`bec-planted:${run.id}`]);
    const input = h.engineCalls[0]!.input as SeanceInput;
    expect(input.portSource).toBe(planted);
    expect(input.portSource).not.toBe(plainSource);
    expect(h.engineCalls[0]!.opts.keepTempOnSuccess).toBe(false);

    const h2 = harness({ engine: async () => fail({ code: "BUILD_FAILED", message: "x" }) });
    await runToEnd(h2, "bec");
    expect((h2.engineCalls[0]!.input as SeanceInput).portSource).toBe(plainSource);
  });
});

describe("retention", () => {
  async function finishRuns(h: Harness, n: number): Promise<Run[]> {
    const out: Run[] = [];
    for (let i = 0; i < n; i++) {
      h.clock.ms += 1000;
      out.push(await runToEnd(h));
    }
    return out;
  }

  it("drops the oldest finished Run beyond maxRetainedRuns", async () => {
    const h = harness({ config: { ...baseConfig, maxRetainedRuns: 3 } });
    const runs = await finishRuns(h, 5);
    h.mgr.sweepRetention();
    expect(h.mgr.list().map((r) => r.id)).toEqual(runs.slice(2).map((r) => r.id));
    expect(h.mgr.get(runs[0]!.id)).toBeUndefined();
    expect(h.mgr.get(runs[4]!.id)).toBe(runs[4]);
  });

  it("keeps at most 20 finished Runs with the spec's maximum", async () => {
    const h = harness();
    const runs = await finishRuns(h, 22);
    h.mgr.sweepRetention();
    expect(h.mgr.list()).toHaveLength(20);
    expect(h.mgr.get(runs[0]!.id)).toBeUndefined();
    expect(h.mgr.get(runs[1]!.id)).toBeUndefined();
    expect(h.mgr.get(runs[2]!.id)).toBe(runs[2]);
  });

  it("drops finished Runs older than the retention minutes", async () => {
    const h = harness();
    const [old, recent] = await finishRuns(h, 2);
    h.clock.ms += 59 * 60_000;
    h.mgr.sweepRetention();
    expect(h.mgr.get(old!.id)).toBe(old);
    h.clock.ms += 2 * 60_000; // old is now 62 min, recent 61 min
    h.mgr.sweepRetention();
    expect(h.mgr.get(old!.id)).toBeUndefined();
    expect(h.mgr.get(recent!.id)).toBeUndefined();
    expect(h.mgr.list()).toEqual([]);
  });

  it("never drops the Active_Run, however old or numerous the finished Runs", async () => {
    const g = gate();
    let hold = false;
    const h = harness({
      config: { ...baseConfig, maxRetainedRuns: 1, runRetentionMinutes: 1 },
      engine: async () => {
        if (hold) await g.promise;
        return ok(plantedReport);
      },
    });
    await finishRuns(h, 2);
    hold = true;
    const active = startOk(h.mgr, "bec-planted");
    h.clock.ms += 10 * 3600_000;
    h.mgr.sweepRetention();
    expect(h.mgr.get(active.id)).toBe(active);
    expect(h.mgr.active()).toBe(active);
    expect(h.mgr.list()).toEqual([active]);
    g.release();
    await vi.waitFor(() => expect(active.status).toBe("succeeded"));
  });
});

describe("Run_Directory lifecycle", () => {
  it.each<[string, RunEngine, string]>([
    ["success", async () => ok(plantedReport), "succeeded"],
    ["failure", async () => fail({ code: "BUILD_FAILED", message: "x" }), "failed"],
    ["timeout", async () => fail({ code: "TIMEOUT", phase: "build", message: "x" }), "timed-out"],
    [
      "exception",
      async () => {
        throw new Error("boom");
      },
      "failed",
    ],
  ])("is created for the engine and removed once after %s", async (_n, engine, status) => {
    const h = harness({ engine });
    const run = await runToEnd(h);
    expect(run.status).toBe(status);
    expect(h.created).toEqual([run.id]);
    expect(h.engineCalls[0]!.opts.tmpRoot).toBe(`/nonexistent/${run.id}`);
    expect(h.removed).toEqual([run.id]);
  });

  it("is still removed when its creation fails", async () => {
    const h = harness({
      createRunDirectory: async () => {
        throw new Error("no space");
      },
    });
    const run = await runToEnd(h);
    expect(run.status).toBe("failed");
    expect(run.error?.code).toBe("SEANCE_FAILED");
    expect(h.removed).toEqual([run.id]);
    expect(h.engineCalls).toHaveLength(0);
  });
});

describe("backstop", () => {
  it("calls killAll('deadline-backstop') at timeoutSeconds + 10 and ends the Run failed", async () => {
    vi.useFakeTimers();
    const g = gate();
    const h = harness({
      config: { ...baseConfig, seanceTimeoutSeconds: 5 },
      backstopGraceMs: 100,
      engine: async () => {
        await g.promise;
        return ok(plantedReport);
      },
    });
    const run = startOk(h.mgr, "bec-planted");
    await vi.advanceTimersByTimeAsync(14_999);
    expect(h.killed).toEqual([]);
    expect(run.status).toBe("running");
    await vi.advanceTimersByTimeAsync(1);
    expect(h.killed).toEqual(["deadline-backstop"]);
    await vi.advanceTimersByTimeAsync(100);
    expect(run.status).toBe("failed");
    expect(run.error).toEqual({ code: "SEANCE_FAILED", message: fixedMessage("SEANCE_FAILED") });
    expect(h.removed).toEqual([run.id]);
    // a late engine result changes nothing
    g.release();
    await vi.advanceTimersByTimeAsync(10);
    expect(run.status).toBe("failed");
    expect(h.replaced).toEqual([]);
  });

  it("does not fire once the Run has finished", async () => {
    vi.useFakeTimers();
    const h = harness({ config: { ...baseConfig, seanceTimeoutSeconds: 5 } });
    const run = startOk(h.mgr, "bec-planted");
    await vi.advanceTimersByTimeAsync(5);
    expect(run.status).toBe("succeeded");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.killed).toEqual([]);
  });
});

describe("disk watcher", () => {
  it("ends the Run failed, kills the groups and removes the directory when the limit is exceeded", async () => {
    const g = gate();
    let onExceeded!: (size: number) => void;
    let watched: { dir: string; limitMb: number } | undefined;
    let stops = 0;
    const h = harness({
      watchDisk: (o) => {
        watched = { dir: o.dir, limitMb: o.limitMb };
        onExceeded = o.onExceeded;
        return () => void stops++;
      },
      engine: async () => {
        await g.promise;
        return ok(plantedReport);
      },
    });
    const run = startOk(h.mgr, "bec-planted");
    await vi.waitFor(() => expect(watched).toBeDefined());
    expect(watched).toEqual({ dir: `/nonexistent/${run.id}`, limitMb: 256 });
    onExceeded(300 * 1024 * 1024);
    expect(run.status).toBe("failed");
    expect(run.error).toEqual({ code: "SEANCE_FAILED", message: fixedMessage("SEANCE_FAILED") });
    await vi.waitFor(() => expect(h.removed).toEqual([run.id]));
    expect(h.killed).toEqual(["disk"]);
    expect(stops).toBeGreaterThan(0);
    g.release();
    await vi.waitFor(() => expect(h.mgr.active()).toBeUndefined());
    expect(h.replaced).toEqual([]);
  });

  it("is stopped when the Run ends normally", async () => {
    let stops = 0;
    const h = harness({ watchDisk: () => () => void stops++ });
    await runToEnd(h);
    expect(stops).toBeGreaterThan(0);
    expect(h.killed).toEqual([]);
  });
});

describe("shutdown", () => {
  it("ends the Active_Run with SHUTTING_DOWN, notifies SSE and removes the directory", async () => {
    const g = gate();
    const h = harness({
      engine: async () => {
        await g.promise;
        return ok(plantedReport);
      },
    });
    const run = startOk(h.mgr, "bec-planted");
    await vi.waitFor(() => expect(h.created).toEqual([run.id]));
    await h.mgr.shutdown();
    expect(run.status).toBe("failed");
    expect(run.error).toEqual({ code: "SHUTTING_DOWN", message: fixedMessage("SHUTTING_DOWN") });
    expect(h.mgr.active()).toBeUndefined();
    expect(h.killed).toEqual(["shutdown"]);
    expect(h.removed).toEqual([run.id]);
    expect(h.done).toHaveLength(1);
    expect(h.done[0]).toEqual(toSseRun(run));
    expect(h.done[0]!.status).toBe("failed");
    expect((h.done[0]!.final?.error as { code?: string } | null | undefined)?.code).toBe("SHUTTING_DOWN");
    g.release();
    await new Promise((r) => setTimeout(r, 10));
    expect(run.status).toBe("failed");
    expect(h.replaced).toEqual([]);
    expect(h.removed).toEqual([run.id]);
  });

  it("with no Run active, only removes leftovers and does not kill", async () => {
    const h = harness();
    await runToEnd(h);
    await h.mgr.shutdown();
    expect(h.killed).toEqual([]);
  });
});

describe("phases and progress", () => {
  const argv = {
    build: ["build", "--offline"],
    discovery: ["test", "--match-contract", "^SeanceDiscovery$"],
    witness1: ["test", "--match-contract", "^Witness1$"],
    replay1: ["test", "--match-contract", "^SeanceReplay1$"],
  };

  it("records the phase from each forge argv, publishes changes and delegates to the real runner", async () => {
    const invoked: string[][] = [];
    const seen: (RunPhase | null)[] = [];
    let run!: Run;
    const h = harness({
      runner: {
        run: async (_c, args) => {
          invoked.push(args);
          return { code: 0, stdout: "", stderr: "", timedOut: false };
        },
        killAll: async () => {},
      },
      engine: async (_i, opts) => {
        for (const a of [argv.build, argv.discovery, argv.witness1, argv.replay1]) {
          await opts.runner!.run("forge", a, { cwd: "/x", env: {}, timeoutMs: 1 });
          seen.push(run.phase);
        }
        return ok(plantedReport);
      },
      createPoller: () => ({ start() {}, stop() {}, flush: async () => ({ calls: 0, fuzzCalls: 0, counts: ZERO, firstExorcismFuzzOrdinal: null }), snapshot: () => ({ calls: 0, fuzzCalls: 0, counts: ZERO, firstExorcismFuzzOrdinal: null }) }),
    });
    const events: string[] = [];
    h.mgr.onChange((c) => void events.push(c.kind));
    run = startOk(h.mgr, "bec-planted");
    expect(run.phase).toBe("building");
    await vi.waitFor(() => expect(run.status).toBe("succeeded"));
    expect(seen).toEqual(["building", "discovery", "witness", "replay"]);
    expect(invoked).toEqual([argv.build, argv.discovery, argv.witness1, argv.replay1]);
    // "building" is the initial phase, so only the three changes are published
    expect(h.phases).toEqual(["discovery", "witness", "replay"]);
    expect(events.filter((e) => e === "phase")).toHaveLength(3);
    expect(events.at(-1)).toBe("done");
    expect(run.phase).toBeNull();
  });

  it("starts the progress poller on discovery, publishes its aggregates and flushes it before ending", async () => {
    const order: string[] = [];
    let pollerOpts!: RecordFilePollerOptions;
    const agg = {
      calls: 40,
      fuzzCalls: 36,
      counts: { match: 30, "reason-modernised": 4, exorcised: 6, "port-bug": 0 } as ClassificationCounts,
      firstExorcismFuzzOrdinal: 12,
    };
    let createdCount = 0;
    const h = harness({
      createPoller: (o) => {
        createdCount++;
        pollerOpts = o;
        return {
          start: () => void order.push("start"),
          stop: () => void order.push("stop"),
          flush: async () => (order.push("flush"), agg),
          snapshot: () => agg,
        };
      },
      engine: async (_i, opts) => {
        await opts.runner!.run("forge", argv.build, { cwd: "/x", env: {}, timeoutMs: 1 });
        expect(createdCount).toBe(0);
        await opts.runner!.run("forge", argv.discovery, { cwd: "/x", env: {}, timeoutMs: 1 });
        expect(createdCount).toBe(1);
        pollerOpts.onProgress(agg);
        await opts.runner!.run("forge", argv.witness1, { cwd: "/x", env: {}, timeoutMs: 1 });
        return ok(plantedReport);
      },
    });
    const progressSeen: number[] = [];
    h.mgr.onChange((c) => c.kind === "progress" && progressSeen.push(c.run.progress.calls));
    const run = await runToEnd(h);
    expect(run.status).toBe("succeeded");
    expect(createdCount).toBe(1);
    expect(pollerOpts.runDir).toBe(`/nonexistent/${run.id}`);
    expect(pollerOpts.runs).toBe(INVARIANT_RUNS);
    expect(order.indexOf("start")).toBeLessThan(order.indexOf("flush"));
    expect(order.indexOf("flush")).toBeLessThan(order.lastIndexOf("stop"));
    expect(progressSeen[0]).toBe(40);
    expect(h.progressCount()).toBeGreaterThan(0);
    // the final progress takes the report's values
    expect(run.progress.calls).toBe(plantedReport.totalCalls);
  });
});

describe("run log line", () => {
  it("writes exactly one `run` line per Run with the fields of Requirement 18.2", async () => {
    const h = harness();
    const ok1 = await runToEnd(h);
    const h2 = harness({ engine: async () => fail({ code: "TIMEOUT", phase: "build", message: "x" }) });
    const timedOut = await runToEnd(h2);

    const [line] = runLines(h.lines);
    expect(runLines(h.lines)).toHaveLength(1);
    expect(Object.keys(line!).sort()).toEqual(
      ["cachedReportUpdated", "acceptance", "calls", "counts", "durationMs", "entryId", "errorCode", "firstExorcismFuzzOrdinal", "level", "msg", "outcome", "runId", "ts"].sort(),
    );
    expect(line).toMatchObject({
      runId: ok1.id,
      entryId: "bec-planted",
      outcome: "succeeded",
      errorCode: null,
      acceptance: "passed",
      cachedReportUpdated: true,
      calls: plantedReport.totalCalls,
      counts: plantedReport.counts,
      firstExorcismFuzzOrdinal: plantedReport.firstExorcismFuzzOrdinal,
    });
    expect(typeof line!.durationMs).toBe("number");

    const [tline] = runLines(h2.lines);
    expect(runLines(h2.lines)).toHaveLength(1);
    expect(tline).toMatchObject({ runId: timedOut.id, outcome: "timed-out", errorCode: "TIMEOUT", acceptance: "not-evaluated", cachedReportUpdated: false });
  });
});
