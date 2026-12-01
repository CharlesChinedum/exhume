import { describe, expect, it } from "vitest";
import type { SeanceReport } from "../../../engine/src/seance/types.ts";
import {
  INITIAL_RUN_STATE,
  runTrackerReducer,
  type PolledRun,
  type RunEvent,
  type RunPhase,
  type RunProgress,
  type RunState,
} from "./reducer.ts";

const REPORT = { fake: "report" } as unknown as SeanceReport;

function progress(phase: RunPhase, calls: number): RunProgress {
  return {
    phase,
    elapsedMs: calls * 10,
    calls,
    fuzzCalls: calls,
    counts: { match: calls, "reason-modernised": 0, exorcised: 0, "port-bug": 0 },
    firstExorcismFuzzOrdinal: null,
    updatedAt: "2026-11-30T00:00:00Z",
  };
}

function run(events: RunEvent[], from: RunState = INITIAL_RUN_STATE): RunState {
  return events.reduce(runTrackerReducer, from);
}

const started: RunEvent[] = [{ type: "START_REQUESTED" }, { type: "START_OK", runId: "r1" }];
const drop: RunEvent = { type: "STREAM_ERROR" };

describe("run tracker reducer", () => {
  it("starts idle and moves to starting then running", () => {
    expect(INITIAL_RUN_STATE).toEqual({ kind: "idle" });
    expect(run([{ type: "START_REQUESTED" }])).toEqual({ kind: "starting" });
    expect(run(started)).toEqual({
      kind: "running",
      runId: "r1",
      phase: null,
      progress: null,
      streamState: "open",
    });
  });

  describe("terminal states", () => {
    for (const status of ["succeeded", "failed", "timed-out"] as const) {
      it(`STREAM_DONE ${status} gives terminal ${status}`, () => {
        const report = status === "succeeded" ? REPORT : null;
        const errorCode = status === "succeeded" ? null : "boom";
        expect(
          run([...started, { type: "STREAM_DONE", status, report, errorCode }]),
        ).toEqual({ kind: "terminal", runId: "r1", status, report, errorCode });
      });

      it(`a new START_REQUESTED from idle is possible after ${status} (fresh idle)`, () => {
        const done = run([
          ...started,
          { type: "STREAM_DONE", status, report: null, errorCode: null },
        ]);
        // Terminal is absorbing; the hook starts a new run from a fresh idle.
        expect(runTrackerReducer(done, { type: "START_REQUESTED" })).toBe(done);
        expect(run([{ type: "START_REQUESTED" }], INITIAL_RUN_STATE).kind).toBe("starting");
      });
    }
  });

  describe("busy", () => {
    it("keeps the active run id and cached report", () => {
      const s = run([
        { type: "START_REQUESTED" },
        {
          type: "START_BUSY",
          activeRunId: "other",
          retryAfterSeconds: 30,
          cachedReport: REPORT,
        },
      ]);
      expect(s).toEqual({
        kind: "busy",
        activeRunId: "other",
        retryAfterSeconds: 30,
        cachedReport: REPORT,
      });
      expect(runTrackerReducer(s, { type: "WATCH_BUSY_RUN" })).toEqual({
        kind: "running",
        runId: "other",
        phase: null,
        progress: null,
        streamState: "open",
      });
    });

    it("without a run id the watch action does nothing", () => {
      const s = run([
        { type: "START_REQUESTED" },
        { type: "START_BUSY", activeRunId: null, retryAfterSeconds: 5, cachedReport: null },
      ]);
      expect(s).toMatchObject({ kind: "busy", activeRunId: null });
      expect(runTrackerReducer(s, { type: "WATCH_BUSY_RUN" })).toBe(s);
    });

    it("accepts START_REQUESTED again", () => {
      const s = run([
        { type: "START_REQUESTED" },
        { type: "START_BUSY", activeRunId: null, retryAfterSeconds: 5, cachedReport: null },
        { type: "START_REQUESTED" },
      ]);
      expect(s).toEqual({ kind: "starting" });
    });
  });

  describe("rate limited", () => {
    for (const scope of ["ip-requests", "ip-starts", "global-daily", "other"] as const) {
      it(`scope ${scope}`, () => {
        const s = run([
          { type: "START_REQUESTED" },
          { type: "START_RATE_LIMITED", scope, retryAfterSeconds: 60 },
        ]);
        expect(s).toEqual({ kind: "rateLimited", scope, retryAfterSeconds: 60 });
        expect(runTrackerReducer(s, { type: "START_REQUESTED" })).toEqual({ kind: "starting" });
      });
    }
  });

  describe("not ready", () => {
    const notReady: RunEvent[] = [
      { type: "START_REQUESTED" },
      { type: "START_NOT_READY", retryAfterSeconds: 4 },
    ];

    it("waits for the retry, then a success runs", () => {
      const s = run(notReady);
      expect(s).toEqual({ kind: "notReady", retryAfterSeconds: 4, retriedOnce: false });
      expect(
        run(
          [
            { type: "NOT_READY_RETRY_TIMER_FIRED" },
            { type: "NOT_READY_RETRY_RESULT", result: { type: "START_OK", runId: "r2" } },
          ],
          s,
        ),
      ).toMatchObject({ kind: "running", runId: "r2" });
    });

    it("a second NOT_READY gives unavailable (one repeat only)", () => {
      const s = run([
        ...notReady,
        { type: "NOT_READY_RETRY_TIMER_FIRED" },
        {
          type: "NOT_READY_RETRY_RESULT",
          result: { type: "START_NOT_READY", retryAfterSeconds: 4 },
        },
      ]);
      expect(s).toEqual({ kind: "unavailable", lastReport: null });
    });

    it("a retry that fails gives unavailable", () => {
      const s = run([
        ...notReady,
        { type: "NOT_READY_RETRY_TIMER_FIRED" },
        { type: "NOT_READY_RETRY_RESULT", result: { type: "START_FAILED" } },
      ]);
      expect(s.kind).toBe("unavailable");
    });

    it("ignores a retry result before the timer fired, and a second timer", () => {
      const s = run(notReady);
      expect(
        runTrackerReducer(s, {
          type: "NOT_READY_RETRY_RESULT",
          result: { type: "START_OK", runId: "x" },
        }),
      ).toBe(s);
      const fired = runTrackerReducer(s, { type: "NOT_READY_RETRY_TIMER_FIRED" });
      expect(runTrackerReducer(fired, { type: "NOT_READY_RETRY_TIMER_FIRED" })).toBe(fired);
    });

    it("START_FAILED gives unavailable", () => {
      expect(run([{ type: "START_REQUESTED" }, { type: "START_FAILED" }]).kind).toBe("unavailable");
    });
  });

  describe("stream drop and recovery", () => {
    it("uses delays 2 s, 4 s, 8 s in order, then polls", () => {
      const s1 = run([...started, drop]);
      expect(s1).toMatchObject({ kind: "reconnecting", failedAttempts: 1, delayMs: 2000 });
      const s2 = runTrackerReducer(s1, drop);
      expect(s2).toMatchObject({ kind: "reconnecting", failedAttempts: 2, delayMs: 4000 });
      const s3 = runTrackerReducer(s2, drop);
      expect(s3).toMatchObject({ kind: "reconnecting", failedAttempts: 3, delayMs: 8000 });
      expect(runTrackerReducer(s3, drop)).toMatchObject({ kind: "polling", runId: "r1" });
    });

    it("keeps phase and progress across the drop", () => {
      const p = progress("witness", 5);
      const s = run([...started, { type: "STREAM_PROGRESS", progress: p }, drop]);
      expect(s).toMatchObject({ kind: "reconnecting", phase: "witness", progress: p });
    });

    it("RECONNECT_TIMER_FIRED changes nothing", () => {
      const s = run([...started, drop]);
      expect(runTrackerReducer(s, { type: "RECONNECT_TIMER_FIRED" })).toBe(s);
    });

    it("RECONNECT_OPENED resets the failure count", () => {
      const s = run([...started, drop, drop, { type: "RECONNECT_OPENED" }]);
      expect(s).toMatchObject({ kind: "running", runId: "r1" });
      expect(runTrackerReducer(s, drop)).toMatchObject({
        kind: "reconnecting",
        failedAttempts: 1,
        delayMs: 2000,
      });
    });

    it("recovers to a terminal state through GET /seances/:id (reconnecting)", () => {
      const s = run([
        ...started,
        drop,
        { type: "POLL_RESULT", run: { status: "succeeded", report: REPORT, errorCode: null } },
      ]);
      expect(s).toEqual({
        kind: "terminal",
        runId: "r1",
        status: "succeeded",
        report: REPORT,
        errorCode: null,
      });
    });

    it("polling keeps going on a running result and ends on a terminal one", () => {
      const polling = run([...started, drop, drop, drop, drop]);
      expect(polling.kind).toBe("polling");
      const p = progress("replay", 9);
      const running: PolledRun = { status: "running", phase: "replay", progress: p };
      const still = runTrackerReducer(polling, { type: "POLL_RESULT", run: running });
      expect(still).toMatchObject({ kind: "polling", phase: "replay", progress: p });
      for (const status of ["failed", "timed-out"] as const) {
        expect(
          runTrackerReducer(still, {
            type: "POLL_RESULT",
            run: { status, report: null, errorCode: "e" },
          }),
        ).toEqual({ kind: "terminal", runId: "r1", status, report: null, errorCode: "e" });
      }
    });

    it("a running poll result with nulls keeps the earlier phase and progress", () => {
      const p = progress("witness", 3);
      const s = run([
        ...started,
        { type: "STREAM_PROGRESS", progress: p },
        drop,
        { type: "POLL_RESULT", run: { status: "running", phase: null, progress: null } },
      ]);
      expect(s).toMatchObject({ kind: "reconnecting", phase: "witness", progress: p });
    });

    it("stream drop then RUN_NOT_FOUND gives unavailable", () => {
      expect(run([...started, drop, { type: "POLL_RUN_NOT_FOUND" }])).toEqual({
        kind: "unavailable",
        lastReport: null,
      });
    });

    it("stream drop then RUN_NOT_FOUND gives unavailable at once (404 is not tolerated)", () => {
      const polling = run([...started, drop, drop, drop, drop]);
      expect(runTrackerReducer(polling, { type: "POLL_RUN_NOT_FOUND" }).kind).toBe("unavailable");
    });

    describe("failed reads (3 in a row end the live view)", () => {
      const fail: RunEvent = { type: "POLL_NETWORK_ERROR" };
      const okRead: RunEvent = {
        type: "POLL_RESULT",
        run: { status: "running", phase: null, progress: null },
      };
      const starts: Array<[string, RunEvent[]]> = [
        ["reconnecting", [...started, drop]],
        ["polling", [...started, drop, drop, drop, drop]],
      ];

      it.each(starts)("%s: 2 failures are tolerated, the 3rd gives unavailable", (kind, evs) => {
        const s1 = run([...evs, fail]);
        expect(s1).toMatchObject({ kind, failedReads: 1 });
        const s2 = runTrackerReducer(s1, fail);
        expect(s2).toMatchObject({ kind, failedReads: 2 });
        expect(runTrackerReducer(s2, fail)).toEqual({ kind: "unavailable", lastReport: null });
      });

      it.each(starts)("%s: a successful read resets the count", (kind, evs) => {
        const s = run([...evs, fail, fail, okRead]);
        expect(s).toMatchObject({ kind, failedReads: 0 });
        expect(run([...evs, fail, fail, okRead, fail, fail])).toMatchObject({
          kind,
          failedReads: 2,
        });
      });

      it("failedReads does not change failedAttempts and survives a stream error", () => {
        const s = run([...started, drop, fail, drop]);
        expect(s).toMatchObject({
          kind: "reconnecting",
          failedAttempts: 2,
          failedReads: 1,
          delayMs: 4000,
        });
        expect(run([...started, drop, fail, drop, drop, drop])).toMatchObject({
          kind: "polling",
          failedReads: 1,
        });
      });

      it("a new reconnecting episode starts at 0 failed reads", () => {
        const s = run([...started, drop, fail, { type: "RECONNECT_OPENED" }, drop]);
        expect(s).toMatchObject({ kind: "reconnecting", failedAttempts: 1, failedReads: 0 });
      });
    });

    it("a stream event is accepted while reconnecting and polling", () => {
      const reconnecting = run([...started, drop]);
      expect(
        runTrackerReducer(reconnecting, { type: "STREAM_PHASE", phase: "replay" }),
      ).toMatchObject({ kind: "reconnecting", phase: "replay" });
      const polling = run([...started, drop, drop, drop, drop]);
      expect(
        runTrackerReducer(polling, {
          type: "STREAM_DONE",
          status: "failed",
          report: null,
          errorCode: "x",
        }),
      ).toMatchObject({ kind: "terminal", status: "failed" });
    });

    it("poll errors while running are ignored", () => {
      const s = run(started);
      expect(runTrackerReducer(s, { type: "POLL_NETWORK_ERROR" })).toBe(s);
      expect(runTrackerReducer(s, { type: "POLL_RUN_NOT_FOUND" })).toBe(s);
    });
  });

  describe("phases", () => {
    it("accepts a first event of discovery with no building", () => {
      const s = run([...started, { type: "STREAM_PHASE", phase: "discovery" }]);
      expect(s).toMatchObject({ kind: "running", phase: "discovery" });
    });

    it("takes the phase of the first progress when none was announced", () => {
      const s = run([...started, { type: "STREAM_PROGRESS", progress: progress("witness", 1) }]);
      expect(s).toMatchObject({ phase: "witness" });
    });

    it("never rejects a phase order", () => {
      const order: RunPhase[] = ["witness", "replay", "witness", "building", "replay", "discovery", "building"];
      let s = run(started);
      for (const phase of order) {
        s = runTrackerReducer(s, { type: "STREAM_PHASE", phase });
        expect(s).toMatchObject({ kind: "running", phase });
      }
    });

    it("the same phase returns the same state object", () => {
      const s = run([...started, { type: "STREAM_PHASE", phase: "replay" }]);
      expect(runTrackerReducer(s, { type: "STREAM_PHASE", phase: "replay" })).toBe(s);
    });
  });

  describe("progress", () => {
    it("keeps only the latest", () => {
      const p1 = progress("witness", 1);
      const p2 = progress("witness", 2);
      const s = run([
        ...started,
        { type: "STREAM_PROGRESS", progress: p1 },
        { type: "STREAM_PROGRESS", progress: p2 },
      ]);
      expect(s).toMatchObject({ progress: p2 });
      expect(Object.keys(s).sort()).toEqual(["kind", "phase", "progress", "runId", "streamState"]);
    });

    it("the same progress object returns the same state", () => {
      const p = progress("witness", 1);
      const s = run([...started, { type: "STREAM_PROGRESS", progress: p }]);
      expect(runTrackerReducer(s, { type: "STREAM_PROGRESS", progress: p })).toBe(s);
    });

    it("an announced phase is not overwritten by progress", () => {
      const s = run([
        ...started,
        { type: "STREAM_PHASE", phase: "replay" },
        { type: "STREAM_PROGRESS", progress: progress("witness", 1) },
      ]);
      expect(s).toMatchObject({ phase: "replay" });
    });
  });

  describe("heartbeat", () => {
    it("is a no-op in every state", () => {
      const states: RunState[] = [
        INITIAL_RUN_STATE,
        run([{ type: "START_REQUESTED" }]),
        run(started),
        run([...started, drop]),
        run([...started, drop, drop, drop, drop]),
        run([...started, { type: "STREAM_DONE", status: "failed", report: null, errorCode: null }]),
        run([{ type: "START_REQUESTED" }, { type: "START_FAILED" }]),
      ];
      for (const s of states) {
        expect(runTrackerReducer(s, { type: "STREAM_HEARTBEAT" })).toBe(s);
      }
    });
  });

  describe("absorbing states", () => {
    const events: RunEvent[] = [
      { type: "START_REQUESTED" },
      { type: "START_OK", runId: "z" },
      { type: "START_FAILED" },
      { type: "WATCH_BUSY_RUN" },
      { type: "NOT_READY_RETRY_TIMER_FIRED" },
      { type: "STREAM_PHASE", phase: "replay" },
      { type: "STREAM_PROGRESS", progress: progress("replay", 1) },
      { type: "STREAM_DONE", status: "succeeded", report: REPORT, errorCode: null },
      { type: "STREAM_ERROR" },
      { type: "RECONNECT_OPENED" },
      { type: "POLL_RESULT", run: { status: "running", phase: null, progress: null } },
      { type: "POLL_RUN_NOT_FOUND" },
      { type: "POLL_NETWORK_ERROR" },
    ];

    it("terminal ignores every event", () => {
      const t = run([
        ...started,
        { type: "STREAM_DONE", status: "timed-out", report: null, errorCode: "t" },
      ]);
      for (const e of events) expect(runTrackerReducer(t, e)).toBe(t);
    });

    it("unavailable ignores every event", () => {
      const u = run([...started, drop, { type: "POLL_RUN_NOT_FOUND" }]);
      expect(u.kind).toBe("unavailable");
      for (const e of events) expect(runTrackerReducer(u, e)).toBe(u);
    });
  });

  describe("events in the wrong state", () => {
    it("start outcomes outside starting are ignored", () => {
      const s = run(started);
      expect(runTrackerReducer(s, { type: "START_OK", runId: "other" })).toBe(s);
      expect(runTrackerReducer(s, { type: "START_REQUESTED" })).toBe(s);
    });

    it("stream events in idle are ignored", () => {
      expect(runTrackerReducer(INITIAL_RUN_STATE, { type: "STREAM_ERROR" })).toBe(INITIAL_RUN_STATE);
      expect(runTrackerReducer(INITIAL_RUN_STATE, { type: "STREAM_PHASE", phase: "replay" })).toBe(
        INITIAL_RUN_STATE,
      );
    });
  });
});
