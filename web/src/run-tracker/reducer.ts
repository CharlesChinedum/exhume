/**
 * Run_Tracker reducer (task 9.1): a pure state machine for one séance run as
 * seen by the browser. No React, no timers, no I/O. The hook (task 10.1)
 * turns callbacks into events and runs the timers and requests that the
 * returned state asks for:
 *
 * - `starting`: POST /seances is in flight.
 * - `notReady` with `retriedOnce: false`: wait `retryAfterSeconds`, then
 *   dispatch NOT_READY_RETRY_TIMER_FIRED and re-send the POST.
 * - `reconnecting`: GET /seances/:id now; if it says running, wait `delayMs`,
 *   dispatch RECONNECT_TIMER_FIRED, open a new stream, and dispatch
 *   RECONNECT_OPENED from `onopen` or STREAM_ERROR from `onerror`.
 * - `polling`: GET /seances/:id every POLL_INTERVAL_MS.
 *
 * Design facts honoured here (worker smoke test, 30 Nov):
 * - A stream opened late may start mid-run with no `building` phase. Any
 *   phase is accepted as the first and as the next phase. The reducer never
 *   checks phase order.
 * - About 60 progress events per run, at most 2 per second. Only the latest
 *   progress is kept, and an event that changes nothing returns the same
 *   state object.
 * - Run durations (bec ~40 s, bec-planted ~97 s, worker timeout 300 s) need no
 *   client-side timer. The worker ends every run with `done` or a terminal
 *   GET /seances/:id, so the reducer has no deadline of its own.
 */

import type { SeanceReport } from "../../../engine/src/seance/types.ts";

export const RECONNECT_DELAYS_MS = [2000, 4000, 8000] as const;
export const POLL_INTERVAL_MS = 3000;

// Worker-facing types live in ../worker/types.ts (worker/README.md sections 3 to 6).
import type {
  RateLimitScope,
  RunPhase,
  RunProgress,
  TerminalStatus,
} from "../worker/types.ts";

export type { RateLimitScope, RunPhase, RunProgress, TerminalStatus };

// ---------------------------------------------------------------------------
// States
// ---------------------------------------------------------------------------

export interface IdleState {
  kind: "idle";
}
export interface StartingState {
  kind: "starting";
}
export interface BusyState {
  kind: "busy";
  /** `busy.runId` of the Busy_Response. The watch action needs it. */
  activeRunId: string | null;
  retryAfterSeconds: number;
  cachedReport: SeanceReport | null;
}
export interface RateLimitedState {
  kind: "rateLimited";
  scope: RateLimitScope;
  retryAfterSeconds: number;
}
export interface NotReadyState {
  kind: "notReady";
  retryAfterSeconds: number;
  /** `true` once the automatic repeat has been sent. */
  retriedOnce: boolean;
}
export interface RunningState {
  kind: "running";
  runId: string;
  phase: RunPhase | null;
  progress: RunProgress | null;
  streamState: "open";
}
export interface ReconnectingState {
  kind: "reconnecting";
  runId: string;
  phase: RunPhase | null;
  progress: RunProgress | null;
  /** Stream errors in a row since the last RECONNECT_OPENED. */
  failedAttempts: 1 | 2 | 3;
  /** Failed GET /seances/:id reads in a row. Reset by any POLL_RESULT. */
  failedReads: 0 | 1 | 2;
  /** Delay before the next reconnect: 2000, 4000, or 8000. */
  delayMs: 2000 | 4000 | 8000;
}
export interface PollingState {
  kind: "polling";
  runId: string;
  phase: RunPhase | null;
  progress: RunProgress | null;
  /** Failed GET /seances/:id reads in a row. Reset by any POLL_RESULT. */
  failedReads: 0 | 1 | 2;
}
export interface TerminalState {
  kind: "terminal";
  runId: string;
  status: TerminalStatus;
  report: SeanceReport | null;
  errorCode: string | null;
}
export interface UnavailableState {
  kind: "unavailable";
  /** Always `null` from the reducer: the panel owns the last Cached_Report. */
  lastReport: SeanceReport | null;
}

export type RunState =
  | IdleState
  | StartingState
  | BusyState
  | RateLimitedState
  | NotReadyState
  | RunningState
  | ReconnectingState
  | PollingState
  | TerminalState
  | UnavailableState;

// ---------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------

export type StartOutcomeEvent =
  | { type: "START_OK"; runId: string }
  | {
      type: "START_BUSY";
      activeRunId: string | null;
      retryAfterSeconds: number;
      cachedReport: SeanceReport | null;
    }
  | {
      type: "START_RATE_LIMITED";
      scope: RateLimitScope;
      retryAfterSeconds: number;
    }
  | { type: "START_NOT_READY"; retryAfterSeconds: number }
  | { type: "START_FAILED" };

/** Result of GET /seances/:id (HTTP 200). */
export type PolledRun =
  | {
      status: "running";
      phase: RunPhase | null;
      progress: RunProgress | null;
    }
  | {
      status: TerminalStatus;
      report: SeanceReport | null;
      errorCode: string | null;
    };

export type RunEvent =
  | { type: "START_REQUESTED" }
  | StartOutcomeEvent
  | { type: "WATCH_BUSY_RUN" }
  | { type: "NOT_READY_RETRY_TIMER_FIRED" }
  | { type: "NOT_READY_RETRY_RESULT"; result: StartOutcomeEvent }
  | { type: "STREAM_PHASE"; phase: RunPhase }
  | { type: "STREAM_PROGRESS"; progress: RunProgress }
  | { type: "STREAM_HEARTBEAT" }
  | {
      type: "STREAM_DONE";
      status: TerminalStatus;
      report: SeanceReport | null;
      errorCode: string | null;
    }
  | { type: "STREAM_ERROR" }
  | { type: "RECONNECT_TIMER_FIRED" }
  | { type: "RECONNECT_OPENED" }
  | { type: "POLL_RESULT"; run: PolledRun }
  | { type: "POLL_RUN_NOT_FOUND" }
  | { type: "POLL_NETWORK_ERROR" };

export const INITIAL_RUN_STATE: RunState = { kind: "idle" };

// ---------------------------------------------------------------------------
// Reducer
// ---------------------------------------------------------------------------

function assertNever(value: never): never {
  throw new Error(`Unhandled run event: ${JSON.stringify(value)}`);
}

const UNAVAILABLE: UnavailableState = { kind: "unavailable", lastReport: null };

/** Moves `starting`/retry outcomes to the state they describe. */
function applyStartOutcome(
  event: StartOutcomeEvent,
  allowNotReadyRepeat: boolean,
): RunState {
  switch (event.type) {
    case "START_OK":
      return {
        kind: "running",
        runId: event.runId,
        phase: null,
        progress: null,
        streamState: "open",
      };
    case "START_BUSY":
      return {
        kind: "busy",
        activeRunId: event.activeRunId,
        retryAfterSeconds: event.retryAfterSeconds,
        cachedReport: event.cachedReport,
      };
    case "START_RATE_LIMITED":
      return {
        kind: "rateLimited",
        scope: event.scope,
        retryAfterSeconds: event.retryAfterSeconds,
      };
    case "START_NOT_READY":
      return allowNotReadyRepeat
        ? {
            kind: "notReady",
            retryAfterSeconds: event.retryAfterSeconds,
            retriedOnce: false,
          }
        : UNAVAILABLE;
    case "START_FAILED":
      return UNAVAILABLE;
    default:
      return assertNever(event);
  }
}

type LiveState = RunningState | ReconnectingState | PollingState;

function isLive(state: RunState): state is LiveState {
  return (
    state.kind === "running" ||
    state.kind === "reconnecting" ||
    state.kind === "polling"
  );
}

function withPhase<S extends LiveState>(state: S, phase: RunPhase): S {
  return state.phase === phase ? state : { ...state, phase };
}

function withProgress<S extends LiveState>(state: S, progress: RunProgress): S {
  // Keep only the latest counts. The first progress event also tells the
  // phase when a late stream delivered no `phase` event yet.
  return {
    ...state,
    progress,
    phase: state.phase ?? progress.phase,
  };
}

export function runTrackerReducer(state: RunState, event: RunEvent): RunState {
  // Absorbing states: a followed run never leaves them. A new run starts from
  // a fresh `idle`.
  if (state.kind === "terminal" || state.kind === "unavailable") {
    return state;
  }

  switch (event.type) {
    case "START_REQUESTED":
      // `busy` and `rateLimited` allow a retry by the visitor.
      return state.kind === "idle" ||
        state.kind === "busy" ||
        state.kind === "rateLimited"
        ? { kind: "starting" }
        : state;

    case "START_OK":
    case "START_BUSY":
    case "START_RATE_LIMITED":
    case "START_NOT_READY":
    case "START_FAILED":
      return state.kind === "starting" ? applyStartOutcome(event, true) : state;

    case "WATCH_BUSY_RUN":
      return state.kind === "busy" && state.activeRunId !== null
        ? {
            kind: "running",
            runId: state.activeRunId,
            phase: null,
            progress: null,
            streamState: "open",
          }
        : state;

    case "NOT_READY_RETRY_TIMER_FIRED":
      // The repeat is now in flight. A second NOT_READY cannot repeat again.
      return state.kind === "notReady" && !state.retriedOnce
        ? { ...state, retriedOnce: true }
        : state;

    case "NOT_READY_RETRY_RESULT":
      return state.kind === "notReady" && state.retriedOnce
        ? applyStartOutcome(event.result, false)
        : state;

    case "STREAM_PHASE":
      return isLive(state) ? withPhase(state, event.phase) : state;

    case "STREAM_PROGRESS":
      return isLive(state) && state.progress !== event.progress
        ? withProgress(state, event.progress)
        : state;

    case "STREAM_HEARTBEAT":
      return state;

    case "STREAM_DONE":
      return isLive(state)
        ? {
            kind: "terminal",
            runId: state.runId,
            status: event.status,
            report: event.report,
            errorCode: event.errorCode,
          }
        : state;

    case "STREAM_ERROR":
      if (state.kind === "running") {
        return {
          kind: "reconnecting",
          runId: state.runId,
          phase: state.phase,
          progress: state.progress,
          failedAttempts: 1,
          failedReads: 0,
          delayMs: 2000,
        };
      }
      if (state.kind === "reconnecting") {
        if (state.failedAttempts === 3) {
          return {
            kind: "polling",
            runId: state.runId,
            phase: state.phase,
            progress: state.progress,
            failedReads: state.failedReads,
          };
        }
        return state.failedAttempts === 1
          ? { ...state, failedAttempts: 2, delayMs: 4000 }
          : { ...state, failedAttempts: 3, delayMs: 8000 };
      }
      return state;

    case "RECONNECT_TIMER_FIRED":
      return state;

    case "RECONNECT_OPENED":
      // Resets the failure count: `running` carries none.
      return state.kind === "reconnecting"
        ? {
            kind: "running",
            runId: state.runId,
            phase: state.phase,
            progress: state.progress,
            streamState: "open",
          }
        : state;

    case "POLL_RESULT": {
      if (!isLive(state)) return state;
      const run = event.run;
      if (run.status !== "running") {
        return {
          kind: "terminal",
          runId: state.runId,
          status: run.status,
          report: run.report,
          errorCode: run.errorCode,
        };
      }
      if (state.kind === "running") return state;
      return {
        ...state,
        failedReads: 0,
        phase: run.phase ?? state.phase,
        progress: run.progress ?? state.progress,
      };
    }

    case "POLL_RUN_NOT_FOUND":
      // 404: the worker no longer knows the run (for example after a
      // restart). Retrying cannot help, so this is not tolerated.
      return state.kind === "reconnecting" || state.kind === "polling"
        ? UNAVAILABLE
        : state;

    case "POLL_NETWORK_ERROR":
      // Tolerate up to 2 failed reads in a row. The 3rd ends the live view.
      if (state.kind !== "reconnecting" && state.kind !== "polling") {
        return state;
      }
      return state.failedReads === 2
        ? UNAVAILABLE
        : { ...state, failedReads: (state.failedReads + 1) as 1 | 2 };

    default:
      return assertNever(event);
  }
}
