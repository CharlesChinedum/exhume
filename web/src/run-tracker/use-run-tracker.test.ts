/**
 * Task 10.2: tests for `createRunTrackerController` with a fake api, a fake
 * `EventSource`, and fake timers. No DOM, no network.
 *
 * Note on current behaviour: while `reconnecting` or `polling`, a failed GET
 * /seances/:id (network, parse, NOT_READY) is tolerated; the 3rd failed read in
 * a row goes to `unavailable` and any successful read resets the count.
 * RUN_NOT_FOUND (404) goes to `unavailable` at once.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  RunProgress,
  RunStatusResponse,
  StartResponse,
  WorkerClientError,
  WorkerResult,
} from "../worker/client.ts";
import {
  createRunTrackerController,
  type RunTrackerController,
  type RunTrackerDeps,
} from "./use-run-tracker.ts";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

type Listener = (e: { data: string }) => void;

class FakeEventSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  private listeners = new Map<string, Listener[]>();
  constructor(readonly runId: string) {}
  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  close(): void {
    this.closed = true;
  }
  emit(type: string, data: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn({ data: JSON.stringify(data) });
  }
  open(): void {
    this.onopen?.();
  }
  fail(): void {
    this.onerror?.();
  }
}

const REPORT = {
  schemaVersion: "1",
  contract: "BecToken",
  totalCalls: 10,
  counts: { match: 1, "reason-modernised": 0, exorcised: 9, "port-bug": 0 },
  firstExorcismFuzzOrdinal: 3,
  exorcisms: [],
  portBugs: [],
};

function progress(phase: RunProgress["phase"], calls: number): RunProgress {
  return {
    phase,
    elapsedMs: calls * 10,
    calls,
    fuzzCalls: calls,
    counts: { match: calls, "reason-modernised": 0, exorcised: 0, "port-bug": 0 },
    firstExorcismFuzzOrdinal: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

const ok = <T>(value: T): WorkerResult<T> => ({ ok: true, value });
const fail = (error: WorkerClientError): WorkerResult<never> => ({ ok: false, error });
const http = (
  code: string,
  extra: Record<string, unknown> = {},
  status = 503,
): WorkerResult<never> =>
  fail({ kind: "http", status, code, ...extra } as unknown as WorkerClientError);

const started = (id = "run-1") => ok<StartResponse>({ id, entryId: "bec" });
const running = (p: RunProgress | null = null): WorkerResult<RunStatusResponse> =>
  ok({
    id: "run-1",
    entryId: "bec",
    status: "running",
    phase: p?.phase ?? null,
    progress: p,
  });
const terminalRun = (
  status: "succeeded" | "failed" | "timed-out",
  errorCode: string | null = null,
): WorkerResult<RunStatusResponse> =>
  ok({
    id: "run-1",
    entryId: "bec",
    status,
    phase: null,
    progress: null,
    report: status === "succeeded" ? (REPORT as never) : null,
    errorCode,
  });

interface Harness {
  controller: RunTrackerController;
  sources: FakeEventSource[];
  startSeance: ReturnType<typeof vi.fn>;
  getRun: ReturnType<typeof vi.fn>;
  startResults: Array<WorkerResult<StartResponse> | Promise<WorkerResult<StartResponse>>>;
  getRunResults: Array<
    WorkerResult<RunStatusResponse> | Promise<WorkerResult<RunStatusResponse>>
  >;
  last: () => FakeEventSource;
  flush: () => Promise<void>;
}

function setup(): Harness {
  const sources: FakeEventSource[] = [];
  const startResults: Harness["startResults"] = [];
  const getRunResults: Harness["getRunResults"] = [];
  const startSeance = vi.fn(async () => {
    const next = startResults.shift();
    if (next === undefined) throw new Error("unscripted startSeance");
    return next;
  });
  // An empty queue means "still running".
  const getRun = vi.fn(async () => getRunResults.shift() ?? running());
  const deps: RunTrackerDeps = {
    api: { startSeance, getRun },
    openEventSource: (runId) => {
      const s = new FakeEventSource(runId);
      sources.push(s);
      return s as unknown as EventSource;
    },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
  };
  const controller = createRunTrackerController("https://worker.test", "bec", deps);
  return {
    controller,
    sources,
    startSeance,
    getRun,
    startResults,
    getRunResults,
    last: () => sources[sources.length - 1]!,
    flush: async () => {
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

/** Starts a run and returns once the first stream is open on `run-1`. */
async function startRunning(h: Harness): Promise<FakeEventSource> {
  h.startResults.push(started());
  h.controller.holdSeance();
  await h.flush();
  expect(h.controller.getState().kind).toBe("running");
  return h.last();
}

/** Fails the current stream and waits for the re-read plus the reconnect delay. */
async function dropAndReconnect(h: Harness, delayMs: number): Promise<FakeEventSource> {
  const before = h.sources.length;
  h.last().fail();
  await h.flush();
  await vi.advanceTimersByTimeAsync(delayMs);
  expect(h.sources.length).toBe(before + 1);
  return h.last();
}

let h: Harness;
beforeEach(() => {
  vi.useFakeTimers();
  h = setup();
});
afterEach(() => {
  h.controller.dispose();
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

describe("starting a run", () => {
  it("sends POST /seances only after holdSeance(), and only once", async () => {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.startSeance).not.toHaveBeenCalled();
    expect(h.controller.getState().kind).toBe("idle");

    h.startResults.push(started());
    h.controller.holdSeance();
    h.controller.holdSeance();
    await h.flush();
    expect(h.startSeance).toHaveBeenCalledTimes(1);
    expect(h.startSeance).toHaveBeenCalledWith("https://worker.test", "bec");
    expect(h.sources.map((s) => s.runId)).toEqual(["run-1"]);
  });

  it("follows phase, progress, and done events on the happy path", async () => {
    const states: string[] = [];
    h.controller.subscribe(() => states.push(h.controller.getState().kind));
    const es = await startRunning(h);

    es.emit("phase", { phase: "building" });
    expect(h.controller.getState()).toMatchObject({ kind: "running", phase: "building" });
    es.emit("heartbeat", {});
    es.emit("phase", { phase: "discovery" });
    const p = progress("discovery", 5);
    es.emit("progress", p);
    expect(h.controller.getState()).toMatchObject({
      kind: "running",
      phase: "discovery",
      progress: p,
    });
    es.emit("done", { runId: "run-1", status: "succeeded", report: REPORT, error: null });

    expect(h.controller.getState()).toMatchObject({
      kind: "terminal",
      runId: "run-1",
      status: "succeeded",
      errorCode: null,
    });
    expect(es.closed).toBe(true);
    expect(states[0]).toBe("starting");
    expect(states.at(-1)).toBe("terminal");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts a stream whose first event is `discovery` with no `building`", async () => {
    const es = await startRunning(h);
    es.emit("phase", { phase: "discovery" });
    expect(h.controller.getState()).toMatchObject({ kind: "running", phase: "discovery" });
    es.emit("phase", { phase: "witness" });
    expect(h.controller.getState()).toMatchObject({ phase: "witness" });
  });

  it("goes to unavailable when the POST fails", async () => {
    h.startResults.push(fail({ kind: "network" }));
    h.controller.holdSeance();
    await h.flush();
    expect(h.controller.getState().kind).toBe("unavailable");
    expect(h.sources).toHaveLength(0);
  });
});

describe("BUSY", () => {
  const cached = { entryId: "bec", generatedAt: "t", source: "seed", runId: null, report: REPORT };

  it("with a runId: reports the active run and watches it on request", async () => {
    h.startResults.push(
      http("BUSY", { retryAfterSeconds: 7, busy: { runId: "other-run" }, cachedReport: cached }, 429),
    );
    h.controller.holdSeance();
    await h.flush();
    expect(h.controller.getState()).toMatchObject({
      kind: "busy",
      activeRunId: "other-run",
      retryAfterSeconds: 7,
      cachedReport: REPORT,
    });
    expect(h.sources).toHaveLength(0);

    h.controller.watchBusyRun();
    expect(h.controller.getState()).toMatchObject({ kind: "running", runId: "other-run" });
    expect(h.sources.map((s) => s.runId)).toEqual(["other-run"]);

    h.last().emit("done", { runId: "other-run", status: "succeeded", report: REPORT, error: null });
    expect(h.controller.getState().kind).toBe("terminal");
    expect(h.last().closed).toBe(true);
  });

  it("without a runId: uses the fallback delay and cannot watch", async () => {
    h.startResults.push(http("BUSY", { busy: { runId: null }, cachedReport: null }, 429));
    h.controller.holdSeance();
    await h.flush();
    expect(h.controller.getState()).toMatchObject({
      kind: "busy",
      activeRunId: null,
      retryAfterSeconds: 5,
      cachedReport: null,
    });
    h.controller.watchBusyRun();
    expect(h.controller.getState().kind).toBe("busy");
    expect(h.sources).toHaveLength(0);
  });

  it("allows a new attempt from busy", async () => {
    h.startResults.push(http("BUSY", { busy: { runId: null }, cachedReport: null }, 429));
    h.controller.holdSeance();
    await h.flush();
    h.startResults.push(started());
    h.controller.holdSeance();
    await h.flush();
    expect(h.controller.getState().kind).toBe("running");
    expect(h.startSeance).toHaveBeenCalledTimes(2);
  });
});

describe("RATE_LIMITED", () => {
  it("keeps the scope and Retry-After", async () => {
    h.startResults.push(http("RATE_LIMITED", { scope: "ip-starts", retryAfterSeconds: 42 }, 429));
    h.controller.holdSeance();
    await h.flush();
    expect(h.controller.getState()).toEqual({
      kind: "rateLimited",
      scope: "ip-starts",
      retryAfterSeconds: 42,
    });
    expect(h.sources).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("falls back to 60 s and scope `other`", async () => {
    h.startResults.push(http("RATE_LIMITED", {}, 429));
    h.controller.holdSeance();
    await h.flush();
    expect(h.controller.getState()).toEqual({
      kind: "rateLimited",
      scope: "other",
      retryAfterSeconds: 60,
    });
  });
});

describe("NOT_READY on POST", () => {
  it("repeats exactly once after Retry-After, then succeeds", async () => {
    h.startResults.push(http("NOT_READY", { retryAfterSeconds: 3 }));
    h.controller.holdSeance();
    await h.flush();
    expect(h.controller.getState()).toMatchObject({ kind: "notReady", retriedOnce: false });
    expect(h.startSeance).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2999);
    expect(h.startSeance).toHaveBeenCalledTimes(1);

    h.startResults.push(started());
    await vi.advanceTimersByTimeAsync(1);
    expect(h.startSeance).toHaveBeenCalledTimes(2);
    expect(h.controller.getState()).toMatchObject({ kind: "running", runId: "run-1" });
    expect(h.sources.map((s) => s.runId)).toEqual(["run-1"]);
  });

  it("goes to unavailable on a second NOT_READY, with no third POST", async () => {
    h.startResults.push(http("NOT_READY", { retryAfterSeconds: 2 }));
    h.controller.holdSeance();
    await h.flush();
    h.startResults.push(http("NOT_READY", { retryAfterSeconds: 2 }));
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.controller.getState().kind).toBe("unavailable");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.startSeance).toHaveBeenCalledTimes(2);
    expect(h.sources).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Stream drops
// ---------------------------------------------------------------------------

describe("stream error", () => {
  it("re-reads the run first; a terminal answer ends the run without reconnecting", async () => {
    const es = await startRunning(h);
    h.getRunResults.push(terminalRun("succeeded"));
    es.fail();
    await h.flush();
    expect(h.getRun).toHaveBeenCalledTimes(1);
    expect(h.getRun).toHaveBeenCalledWith("https://worker.test", "run-1");
    expect(h.controller.getState()).toMatchObject({ kind: "terminal", status: "succeeded" });
    expect(es.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sources).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("re-reads a failed run with its error code", async () => {
    const es = await startRunning(h);
    h.getRunResults.push(terminalRun("failed", "WORKER_CRASHED"));
    es.fail();
    await h.flush();
    expect(h.controller.getState()).toMatchObject({
      kind: "terminal",
      status: "failed",
      errorCode: "WORKER_CRASHED",
    });
  });

  it("reconnects after 2 s, 4 s, 8 s, then polls every 3 s until terminal", async () => {
    const es1 = await startRunning(h);
    const mark = () => h.getRun.mock.calls.length;

    // 1st drop: re-read now, reconnect after exactly 2000 ms.
    es1.fail();
    await h.flush();
    expect(es1.closed).toBe(true);
    expect(mark()).toBe(1);
    expect(h.controller.getState()).toMatchObject({ kind: "reconnecting", delayMs: 2000 });
    await vi.advanceTimersByTimeAsync(1999);
    expect(h.sources).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sources).toHaveLength(2);
    expect(h.sources[1]!.runId).toBe("run-1");

    // 2nd drop: 4000 ms.
    h.sources[1]!.fail();
    await h.flush();
    expect(mark()).toBe(2);
    expect(h.controller.getState()).toMatchObject({ kind: "reconnecting", delayMs: 4000 });
    await vi.advanceTimersByTimeAsync(3999);
    expect(h.sources).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sources).toHaveLength(3);

    // 3rd drop: 8000 ms.
    h.sources[2]!.fail();
    await h.flush();
    expect(mark()).toBe(3);
    expect(h.controller.getState()).toMatchObject({ kind: "reconnecting", delayMs: 8000 });
    await vi.advanceTimersByTimeAsync(7999);
    expect(h.sources).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sources).toHaveLength(4);

    // 4th drop: polling, first read now, then every 3000 ms, no new streams.
    h.sources[3]!.fail();
    await h.flush();
    expect(h.controller.getState().kind).toBe("polling");
    expect(mark()).toBe(4);
    await vi.advanceTimersByTimeAsync(2999);
    expect(mark()).toBe(4);
    await vi.advanceTimersByTimeAsync(1);
    expect(mark()).toBe(5);
    await vi.advanceTimersByTimeAsync(3000);
    expect(mark()).toBe(6);

    h.getRunResults.push(terminalRun("timed-out", "RUN_TIMEOUT"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.controller.getState()).toMatchObject({
      kind: "terminal",
      status: "timed-out",
      errorCode: "RUN_TIMEOUT",
    });
    expect(h.sources).toHaveLength(4);
    expect(vi.getTimerCount()).toBe(0);
    const calls = mark();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mark()).toBe(calls);
  });

  it("returns to running when a reconnect opens, resetting the backoff", async () => {
    const es1 = await startRunning(h);
    es1.fail();
    await h.flush();
    await vi.advanceTimersByTimeAsync(2000);
    h.last().open();
    expect(h.controller.getState().kind).toBe("running");
    expect(h.last().closed).toBe(false);

    // The next drop starts again at 2 s.
    const es3 = await dropAndReconnect(h, 2000);
    expect(es3.runId).toBe("run-1");
  });

  it("keeps the last phase and progress while reconnecting", async () => {
    const es = await startRunning(h);
    const p = progress("witness", 9);
    es.emit("progress", p);
    es.fail();
    await h.flush();
    expect(h.controller.getState()).toMatchObject({
      kind: "reconnecting",
      phase: "witness",
      progress: p,
    });
  });

  it("treats a malformed done event as a stream error", async () => {
    const es = await startRunning(h);
    h.getRunResults.push(terminalRun("succeeded"));
    es.emit("done", { nonsense: true });
    await h.flush();
    expect(es.closed).toBe(true);
    expect(h.getRun).toHaveBeenCalledTimes(1);
    expect(h.controller.getState().kind).toBe("terminal");
  });
});

describe("terminal states from the stream", () => {
  it.each([
    ["failed", "WORKER_CRASHED"],
    ["timed-out", "RUN_TIMEOUT"],
  ] as const)("%s keeps the error code and closes the stream", async (status, code) => {
    const es = await startRunning(h);
    es.emit("done", { runId: "run-1", status, report: null, error: { code, message: "x" } });
    expect(h.controller.getState()).toMatchObject({
      kind: "terminal",
      status,
      report: null,
      errorCode: code,
    });
    expect(es.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// GET failures: 3 in a row end the live view
// ---------------------------------------------------------------------------

/** Drops the stream 4 times so the controller is in `polling` (first read already done). */
async function reachPolling(): Promise<void> {
  await startRunning(h);
  await dropAndReconnect(h, 2000);
  await dropAndReconnect(h, 4000);
  await dropAndReconnect(h, 8000);
  h.last().fail();
  await h.flush();
  expect(h.controller.getState().kind).toBe("polling");
}

describe("failed GET /seances/:id", () => {
  it("NOT_READY on a read counts as one failure, and the reconnect timer is still armed", async () => {
    const es = await startRunning(h);
    h.getRunResults.push(http("NOT_READY", { retryAfterSeconds: 5 }));
    es.fail();
    await h.flush();
    expect(h.controller.getState()).toMatchObject({ kind: "reconnecting", failedReads: 1 });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.sources).toHaveLength(2);
  });

  it("reconnecting: 3 consecutive failed reads go to unavailable and stop all work", async () => {
    const es = await startRunning(h);
    h.getRunResults.push(fail({ kind: "network" }), fail({ kind: "network" }), fail({ kind: "network" }));
    es.fail();
    await h.flush();
    await vi.advanceTimersByTimeAsync(2000);
    h.last().fail();
    await h.flush();
    expect(h.controller.getState()).toMatchObject({ kind: "reconnecting", failedReads: 2 });
    await vi.advanceTimersByTimeAsync(4000);
    h.last().fail();
    await h.flush();
    expect(h.controller.getState().kind).toBe("unavailable");
    const calls = h.getRun.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.getRun.mock.calls.length).toBe(calls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reconnecting: 2 failures then a success keeps tracking and resets the count", async () => {
    const es = await startRunning(h);
    h.getRunResults.push(fail({ kind: "network" }), fail({ kind: "network" }), running());
    es.fail();
    await h.flush();
    await vi.advanceTimersByTimeAsync(2000);
    h.last().fail();
    await h.flush();
    await vi.advanceTimersByTimeAsync(4000);
    h.last().fail();
    await h.flush();
    expect(h.controller.getState()).toMatchObject({ kind: "reconnecting", failedAttempts: 3, failedReads: 0 });
    expect(vi.getTimerCount()).toBe(1);
  });

  it("reconnecting: a success between failures resets the count", async () => {
    const es = await startRunning(h);
    h.getRunResults.push(
      fail({ kind: "network" }),
      fail({ kind: "network" }),
      running(),
      fail({ kind: "network" }),
    );
    es.fail();
    await h.flush();
    await vi.advanceTimersByTimeAsync(2000);
    h.last().fail();
    await h.flush();
    await vi.advanceTimersByTimeAsync(4000);
    h.last().fail();
    await h.flush();
    await vi.advanceTimersByTimeAsync(8000);
    h.last().fail(); // polling: next read fails, count 1 (not 3)
    await h.flush();
    expect(h.controller.getState()).toMatchObject({ kind: "polling", failedReads: 1 });
  });

  it("polling: 2 failures then success keeps polling every 3 s", async () => {
    await reachPolling();
    h.getRunResults.push(fail({ kind: "network" }), fail({ kind: "network" }), running());
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.controller.getState()).toMatchObject({ kind: "polling", failedReads: 1 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.controller.getState()).toMatchObject({ kind: "polling", failedReads: 2 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.controller.getState()).toMatchObject({ kind: "polling", failedReads: 0 });
    expect(vi.getTimerCount()).toBe(1);
  });

  it("polling: 3 consecutive failed reads go to unavailable", async () => {
    await reachPolling();
    h.getRunResults.push(
      fail({ kind: "network" }),
      http("NOT_READY", { retryAfterSeconds: 5 }),
      fail({ kind: "network" }),
    );
    await vi.advanceTimersByTimeAsync(9000);
    expect(h.controller.getState().kind).toBe("unavailable");
    const calls = h.getRun.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.getRun.mock.calls.length).toBe(calls);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("polling: a terminal result after failures ends in terminal", async () => {
    await reachPolling();
    h.getRunResults.push(fail({ kind: "network" }), terminalRun("failed", "WORKER_CRASHED"));
    await vi.advanceTimersByTimeAsync(6000);
    expect(h.controller.getState()).toMatchObject({ kind: "terminal", status: "failed" });
  });

  it("RUN_NOT_FOUND (404) goes straight to unavailable while reconnecting", async () => {
    const es = await startRunning(h);
    h.getRunResults.push(http("RUN_NOT_FOUND", {}, 404));
    es.fail();
    await h.flush();
    expect(h.controller.getState().kind).toBe("unavailable");
  });

  it("RUN_NOT_FOUND (404) goes straight to unavailable while polling", async () => {
    await reachPolling();
    h.getRunResults.push(http("RUN_NOT_FOUND", {}, 404));
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.controller.getState().kind).toBe("unavailable");
  });
});

// ---------------------------------------------------------------------------
// Dispose and lifetime
// ---------------------------------------------------------------------------

describe("dispose", () => {
  it("closes the stream and stops notifying", async () => {
    const es = await startRunning(h);
    const listener = vi.fn();
    h.controller.subscribe(listener);
    h.controller.dispose();
    expect(es.closed).toBe(true);
    es.emit("phase", { phase: "building" });
    expect(listener).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  it("clears the reconnect timer", async () => {
    const es = await startRunning(h);
    es.fail();
    await h.flush();
    expect(vi.getTimerCount()).toBe(1);
    h.controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sources).toHaveLength(1);
  });

  it("clears the polling timer", async () => {
    await startRunning(h);
    await dropAndReconnect(h, 2000);
    await dropAndReconnect(h, 4000);
    await dropAndReconnect(h, 8000);
    h.last().fail();
    await h.flush();
    expect(h.controller.getState().kind).toBe("polling");
    expect(vi.getTimerCount()).toBe(1);
    h.controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
    const calls = h.getRun.mock.calls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.getRun.mock.calls.length).toBe(calls);
  });

  it("clears the NOT_READY retry timer", async () => {
    h.startResults.push(http("NOT_READY", { retryAfterSeconds: 5 }));
    h.controller.holdSeance();
    await h.flush();
    expect(vi.getTimerCount()).toBe(1);
    h.controller.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.startSeance).toHaveBeenCalledTimes(1);
  });

  it("ignores a POST result that arrives after dispose", async () => {
    let resolve!: (r: WorkerResult<StartResponse>) => void;
    h.startResults.push(new Promise((r) => (resolve = r)));
    h.controller.holdSeance();
    await h.flush();
    h.controller.dispose();
    resolve(started());
    await h.flush();
    expect(h.controller.getState().kind).toBe("starting");
    expect(h.sources).toHaveLength(0);
  });

  it("ignores a GET result that arrives after dispose", async () => {
    const es = await startRunning(h);
    let resolve!: (r: WorkerResult<RunStatusResponse>) => void;
    h.getRunResults.push(new Promise((r) => (resolve = r)));
    es.fail();
    await h.flush();
    h.controller.dispose();
    resolve(terminalRun("succeeded"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.controller.getState().kind).toBe("reconnecting");
    expect(h.sources).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("no client-side deadline", () => {
  it("keeps tracking a run that lasts 250 s of fake time while polling", async () => {
    await startRunning(h);
    await dropAndReconnect(h, 2000);
    await dropAndReconnect(h, 4000);
    await dropAndReconnect(h, 8000);
    h.last().fail();
    await h.flush();
    expect(h.controller.getState().kind).toBe("polling");

    // 14 s have passed so far. Poll up to 250 s total.
    await vi.advanceTimersByTimeAsync(250_000 - 14_000);
    expect(h.controller.getState()).toMatchObject({ kind: "polling", runId: "run-1" });
    expect(h.getRun.mock.calls.length).toBeGreaterThan(70);

    h.getRunResults.push(terminalRun("succeeded"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(h.controller.getState()).toMatchObject({ kind: "terminal", status: "succeeded" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a stream-only run open for 250 s with heartbeats", async () => {
    const es = await startRunning(h);
    for (let t = 0; t < 250; t += 10) {
      await vi.advanceTimersByTimeAsync(10_000);
      es.emit("heartbeat", {});
    }
    expect(h.controller.getState().kind).toBe("running");
    expect(es.closed).toBe(false);
    es.emit("done", { runId: "run-1", status: "succeeded", report: REPORT, error: null });
    expect(h.controller.getState().kind).toBe("terminal");
  });
});
