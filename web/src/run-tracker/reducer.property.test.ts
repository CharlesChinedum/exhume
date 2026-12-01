import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { SeanceReport } from "../../../engine/src/seance/types.ts";
import {
  runTrackerReducer,
  type PolledRun,
  type RunEvent,
  type RunPhase,
  type RunProgress,
  type RunState,
} from "./reducer.ts";

const RUNS = { numRuns: 200 };
const REPORT = { fake: "report" } as unknown as SeanceReport;

const phaseArb: fc.Arbitrary<RunPhase> = fc.constantFrom(
  "building",
  "discovery",
  "witness",
  "replay",
);
const terminalStatusArb = fc.constantFrom(
  "succeeded",
  "failed",
  "timed-out",
) as fc.Arbitrary<"succeeded" | "failed" | "timed-out">;
const scopeArb = fc.constantFrom(
  "ip-requests",
  "ip-starts",
  "global-daily",
  "other",
) as fc.Arbitrary<"ip-requests" | "ip-starts" | "global-daily" | "other">;

const progressArb: fc.Arbitrary<RunProgress> = fc.record({
  phase: phaseArb,
  elapsedMs: fc.nat(300_000),
  calls: fc.nat(100_000),
  fuzzCalls: fc.nat(100_000),
  counts: fc.record({
    match: fc.nat(),
    "reason-modernised": fc.nat(),
    exorcised: fc.nat(),
    "port-bug": fc.nat(),
  }),
  firstExorcismFuzzOrdinal: fc.option(fc.nat(), { nil: null }),
  updatedAt: fc.constant("2026-12-01T00:00:00.000Z"),
});

const reportArb = fc.constantFrom<SeanceReport | null>(REPORT, null);
const errorCodeArb = fc.option(fc.constantFrom("TIMEOUT", "INTERNAL"), {
  nil: null,
});

const doneArb = fc.record({
  type: fc.constant("STREAM_DONE" as const),
  status: terminalStatusArb,
  report: reportArb,
  errorCode: errorCodeArb,
});

const startOutcomeArb: fc.Arbitrary<RunEvent> = fc.oneof(
  fc.record({ type: fc.constant("START_OK" as const), runId: fc.string() }),
  fc.record({
    type: fc.constant("START_BUSY" as const),
    activeRunId: fc.option(fc.string(), { nil: null }),
    retryAfterSeconds: fc.nat(60),
    cachedReport: reportArb,
  }),
  fc.record({
    type: fc.constant("START_RATE_LIMITED" as const),
    scope: scopeArb,
    retryAfterSeconds: fc.nat(60),
  }),
  fc.record({
    type: fc.constant("START_NOT_READY" as const),
    retryAfterSeconds: fc.nat(60),
  }),
  fc.constant({ type: "START_FAILED" as const }),
);

const polledRunningArb: fc.Arbitrary<PolledRun> = fc.record({
  status: fc.constant("running" as const),
  phase: fc.option(phaseArb, { nil: null }),
  progress: fc.option(progressArb, { nil: null }),
});
const polledTerminalArb: fc.Arbitrary<PolledRun> = fc.record({
  status: terminalStatusArb,
  report: reportArb,
  errorCode: errorCodeArb,
});

/** Every event type, including terminal-producing ones. */
const anyEventArb: fc.Arbitrary<RunEvent> = fc.oneof(
  fc.constant({ type: "START_REQUESTED" as const }),
  startOutcomeArb,
  fc.constant({ type: "WATCH_BUSY_RUN" as const }),
  fc.constant({ type: "NOT_READY_RETRY_TIMER_FIRED" as const }),
  startOutcomeArb.map(
    (result) =>
      ({ type: "NOT_READY_RETRY_RESULT", result }) as RunEvent,
  ),
  phaseArb.map((phase) => ({ type: "STREAM_PHASE", phase }) as RunEvent),
  progressArb.map(
    (progress) => ({ type: "STREAM_PROGRESS", progress }) as RunEvent,
  ),
  fc.constant({ type: "STREAM_HEARTBEAT" as const }),
  doneArb,
  fc.constant({ type: "STREAM_ERROR" as const }),
  fc.constant({ type: "STREAM_ERROR" as const }),
  fc.constant({ type: "RECONNECT_TIMER_FIRED" as const }),
  fc.constant({ type: "RECONNECT_OPENED" as const }),
  fc
    .oneof(polledRunningArb, polledTerminalArb)
    .map((run) => ({ type: "POLL_RESULT", run }) as RunEvent),
  fc.constant({ type: "POLL_RUN_NOT_FOUND" as const }),
  fc.constant({ type: "POLL_NETWORK_ERROR" as const }),
);

/** Events that can never reach `terminal` or `unavailable` from a live run. */
const nonTerminalEventArb: fc.Arbitrary<RunEvent> = fc.oneof(
  fc.constant({ type: "START_REQUESTED" as const }),
  startOutcomeArb,
  fc.constant({ type: "WATCH_BUSY_RUN" as const }),
  fc.constant({ type: "NOT_READY_RETRY_TIMER_FIRED" as const }),
  phaseArb.map((phase) => ({ type: "STREAM_PHASE", phase }) as RunEvent),
  progressArb.map(
    (progress) => ({ type: "STREAM_PROGRESS", progress }) as RunEvent,
  ),
  fc.constant({ type: "STREAM_HEARTBEAT" as const }),
  fc.constant({ type: "STREAM_ERROR" as const }),
  fc.constant({ type: "RECONNECT_TIMER_FIRED" as const }),
  fc.constant({ type: "RECONNECT_OPENED" as const }),
  polledRunningArb.map((run) => ({ type: "POLL_RESULT", run }) as RunEvent),
);

function runningState(runId: string): RunState {
  return {
    kind: "running",
    runId,
    phase: null,
    progress: null,
    streamState: "open",
  };
}

const DELAYS = { 1: 2000, 2: 4000, 3: 8000 } as const;

// Feature: web-ui, Property 3: Run_Tracker reconnect/backoff/poll-fallback invariants
describe("Property 3: Run_Tracker reconnect/backoff/poll-fallback invariants", () => {
  it("holds at every step of an arbitrary event sequence from running", () => {
    /** Validates: Requirements 7.6, 7.7, 7.8, 7.10, 7.11, 7.13 */
    fc.assert(
      fc.property(
        fc.string(),
        fc.array(anyEventArb, { maxLength: 40 }),
        (runId, events) => {
          let state = runningState(runId);
          for (const event of events) {
            const prev = state;
            const next = runTrackerReducer(prev, event); // never throws

            // terminal and unavailable never change.
            if (prev.kind === "terminal" || prev.kind === "unavailable") {
              expect(next).toBe(prev);
            }

            // Delays follow the failure count.
            if (next.kind === "reconnecting") {
              expect(next.delayMs).toBe(DELAYS[next.failedAttempts]);
            }

            // Each stream error while reconnecting adds exactly 1.
            if (prev.kind === "reconnecting" && event.type === "STREAM_ERROR") {
              if (prev.failedAttempts < 3) {
                expect(next.kind).toBe("reconnecting");
                if (next.kind === "reconnecting") {
                  expect(next.failedAttempts).toBe(prev.failedAttempts + 1);
                }
              } else {
                // Count would be 4: above 3 gives polling.
                expect(next.kind).toBe("polling");
              }
            }

            // First error from running starts the count at 1 with 2000 ms.
            if (prev.kind === "running" && event.type === "STREAM_ERROR") {
              expect(next).toMatchObject({
                kind: "reconnecting",
                failedAttempts: 1,
                delayMs: 2000,
              });
            }

            // The count resets only on RECONNECT_OPENED.
            if (prev.kind === "reconnecting" && next.kind === "running") {
              expect(event.type).toBe("RECONNECT_OPENED");
            }
            if (prev.kind === "reconnecting" && next.kind === "reconnecting") {
              expect(next.failedAttempts).toBeGreaterThanOrEqual(
                prev.failedAttempts,
              );
            }
            if (
              prev.kind === "reconnecting" &&
              event.type !== "STREAM_ERROR" &&
              event.type !== "RECONNECT_OPENED"
            ) {
              if (next.kind === "reconnecting") {
                expect(next.failedAttempts).toBe(prev.failedAttempts);
              }
            }

            // Failed reads: +1 per POLL_NETWORK_ERROR, reset by POLL_RESULT,
            // unchanged otherwise; the 3rd in a row gives unavailable.
            if (
              (prev.kind === "reconnecting" || prev.kind === "polling") &&
              event.type === "POLL_NETWORK_ERROR"
            ) {
              if (prev.failedReads === 2) {
                expect(next.kind).toBe("unavailable");
              } else {
                expect(next).toMatchObject({
                  kind: prev.kind,
                  failedReads: prev.failedReads + 1,
                });
              }
            }
            if (
              (prev.kind === "reconnecting" || prev.kind === "polling") &&
              event.type === "POLL_RESULT" &&
              (next.kind === "reconnecting" || next.kind === "polling")
            ) {
              expect(next.failedReads).toBe(0);
            }
            if (
              prev.kind === "reconnecting" &&
              event.type === "STREAM_ERROR" &&
              (next.kind === "reconnecting" || next.kind === "polling")
            ) {
              expect(next.failedReads).toBe(prev.failedReads);
            }

            // Polling is only entered after a third failure.
            if (prev.kind !== "polling" && next.kind === "polling") {
              expect(prev.kind).toBe("reconnecting");
              expect(event.type).toBe("STREAM_ERROR");
            }
            state = next;
          }
        },
      ),
      RUNS,
    );
  });

  it("walks 2000, 4000, 8000 then polling on consecutive errors", () => {
    let s = runningState("r");
    const seen: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      s = runTrackerReducer(s, { type: "STREAM_ERROR" });
      seen.push(s.kind === "reconnecting" ? s.delayMs : s.kind);
    }
    expect(seen).toEqual([2000, 4000, 8000, "polling"]);
  });
});

// Feature: web-ui, Property 4: Reconnect equivalence
describe("Property 4: Reconnect equivalence", () => {
  it("non-terminal events then STREAM_DONE equal a single STREAM_DONE from running", () => {
    /** Validates: Requirements 12.3 */
    fc.assert(
      fc.property(
        fc.string(),
        fc.array(nonTerminalEventArb, { maxLength: 40 }),
        doneArb,
        (runId, events, done) => {
          let state = runningState(runId);
          for (const event of events) state = runTrackerReducer(state, event);
          // Only a followed run can receive a done event.
          fc.pre(
            state.kind === "running" ||
              state.kind === "reconnecting" ||
              state.kind === "polling",
          );
          const viaEvents = runTrackerReducer(state, done);
          const direct = runTrackerReducer(runningState(runId), done);
          expect(viaEvents).toEqual(direct);
        },
      ),
      RUNS,
    );
  });
});
