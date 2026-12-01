/**
 * Run_Tracker hook (task 10.1). `createRunTrackerController` is a plain
 * function (no React, no DOM) that wires `runTrackerReducer` to the worker
 * client, an `EventSource` factory, and timers. `useRunTracker` wraps it.
 *
 * The controller makes no decisions of its own. After each dispatch it looks
 * at the new reducer state and runs what that state asks for (see the header
 * of reducer.ts): the POST, the NOT_READY repeat, the stream, the
 * re-read-then-reconnect cycle, the 3 s poll. There is no client-side
 * deadline: polling continues until the reducer reaches `terminal` or
 * `unavailable`.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  getRun,
  isNotReady,
  openSeanceEvents,
  parseDoneEvent,
  parsePhaseEvent,
  parseProgressEvent,
  startSeance,
  type RunStatusResponse,
  type StartResponse,
  type WorkerResult,
} from "../worker/client.ts";
import {
  INITIAL_RUN_STATE,
  POLL_INTERVAL_MS,
  runTrackerReducer,
  type PolledRun,
  type RunEvent,
  type RunState,
  type StartOutcomeEvent,
} from "./reducer.ts";

/** Used when a BUSY response carries no usable `Retry-After`. */
export const BUSY_FALLBACK_RETRY_SECONDS = 5;
/** Used when a RATE_LIMITED response carries no usable `Retry-After`. */
export const RATE_LIMITED_FALLBACK_RETRY_SECONDS = 60;

/** The requests the controller makes. Defaults call `client.ts` (which uses the global `fetch`). */
export interface RunTrackerApi {
  startSeance: (baseUrl: string, entryId: string) => Promise<WorkerResult<StartResponse>>;
  getRun: (baseUrl: string, runId: string) => Promise<WorkerResult<RunStatusResponse>>;
}

export interface RunTrackerDeps {
  /** Worker requests. Tests can pass fakes, or stub `globalThis.fetch` and keep the default. */
  api: RunTrackerApi;
  /** Opens `GET /seances/:id/events`. Default: `openSeanceEvents(baseUrl, runId)`. */
  openEventSource: (runId: string) => EventSource;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
  /** Reserved for callers that need a clock. The controller itself has no deadline and does not read it. */
  now: () => number;
}

export interface RunTrackerController {
  getState: () => RunState;
  /** Calls `listener` after every state change. Returns the unsubscribe function. */
  subscribe: (listener: () => void) => () => void;
  holdSeance: () => void;
  watchBusyRun: () => void;
  /** Closes the stream and clears every timer. Safe to call twice. */
  dispose: () => void;
}

// ---------------------------------------------------------------------------
// Mapping client results to reducer events
// ---------------------------------------------------------------------------

export function startResultToEvent(result: WorkerResult<StartResponse>): StartOutcomeEvent {
  if (result.ok) return { type: "START_OK", runId: result.value.id };
  const error = result.error;
  if (isNotReady(error)) {
    return { type: "START_NOT_READY", retryAfterSeconds: error.retryAfterSeconds };
  }
  if (error.kind === "http" && error.code === "BUSY") {
    return {
      type: "START_BUSY",
      activeRunId: error.busy?.runId ?? null,
      retryAfterSeconds: error.retryAfterSeconds ?? BUSY_FALLBACK_RETRY_SECONDS,
      cachedReport: error.cachedReport?.report ?? null,
    };
  }
  if (error.kind === "http" && error.code === "RATE_LIMITED") {
    return {
      type: "START_RATE_LIMITED",
      scope: error.scope ?? "other",
      retryAfterSeconds: error.retryAfterSeconds ?? RATE_LIMITED_FALLBACK_RETRY_SECONDS,
    };
  }
  return { type: "START_FAILED" };
}

export function getRunResultToEvent(result: WorkerResult<RunStatusResponse>): RunEvent {
  if (result.ok) {
    const run = result.value;
    const polled: PolledRun =
      run.status === "running"
        ? { status: "running", phase: run.phase, progress: run.progress }
        : { status: run.status, report: run.report, errorCode: run.errorCode };
    return { type: "POLL_RESULT", run: polled };
  }
  const error = result.error;
  if (error.kind === "http" && error.code === "RUN_NOT_FOUND") {
    return { type: "POLL_RUN_NOT_FOUND" };
  }
  // Includes NOT_READY, network, parse, and every other error.
  return { type: "POLL_NETWORK_ERROR" };
}

// ---------------------------------------------------------------------------
// Controller
// ---------------------------------------------------------------------------

/** Changes when the reducer state asks for a new side effect. */
function effectKey(state: RunState): string {
  switch (state.kind) {
    case "running":
      return `running:${state.runId}`;
    case "reconnecting":
      return `reconnecting:${state.runId}:${state.failedAttempts}`;
    case "polling":
      return `polling:${state.runId}`;
    case "notReady":
      return `notReady:${state.retriedOnce}`;
    default:
      return state.kind;
  }
}

export function createRunTrackerController(
  baseUrl: string,
  entryId: string,
  deps: RunTrackerDeps,
): RunTrackerController {
  let state: RunState = INITIAL_RUN_STATE;
  let source: EventSource | null = null;
  let timer: unknown = null;
  let hasTimer = false;
  /** Bumped whenever the pending effect is replaced, so late async results are dropped. */
  let epoch = 0;
  let disposed = false;
  const listeners = new Set<() => void>();

  function clearTimer(): void {
    if (hasTimer) deps.clearTimeout(timer);
    hasTimer = false;
    timer = null;
  }

  function closeSource(): void {
    if (source !== null) {
      const s = source;
      source = null;
      s.onopen = null;
      s.onerror = null;
      s.close();
    }
  }

  function schedule(ms: number, fn: () => void): void {
    clearTimer();
    hasTimer = true;
    timer = deps.setTimeout(() => {
      hasTimer = false;
      timer = null;
      if (!disposed) fn();
    }, ms);
  }

  function dispatch(event: RunEvent): void {
    if (disposed) return;
    const prev = state;
    const next = runTrackerReducer(prev, event);
    if (next === prev) return;
    state = next;
    if (effectKey(prev) !== effectKey(next)) onTransition(prev, next);
    for (const l of [...listeners]) l();
  }

  function attach(s: EventSource, reconnect: boolean): void {
    source = s;
    s.onopen = reconnect
      ? () => {
          if (source === s) dispatch({ type: "RECONNECT_OPENED" });
        }
      : null;
    s.onerror = () => {
      if (source !== s) return;
      closeSource();
      dispatch({ type: "STREAM_ERROR" });
    };
    s.addEventListener("phase", (e) => {
      if (source !== s) return;
      const phase = parsePhaseEvent((e as MessageEvent).data);
      if (phase !== null) dispatch({ type: "STREAM_PHASE", phase });
    });
    s.addEventListener("progress", (e) => {
      if (source !== s) return;
      const progress = parseProgressEvent((e as MessageEvent).data);
      if (progress !== null) dispatch({ type: "STREAM_PROGRESS", progress });
    });
    s.addEventListener("heartbeat", () => {
      if (source === s) dispatch({ type: "STREAM_HEARTBEAT" });
    });
    s.addEventListener("done", (e) => {
      if (source !== s) return;
      const done = parseDoneEvent((e as MessageEvent).data);
      if (done === null) {
        closeSource();
        dispatch({ type: "STREAM_ERROR" });
        return;
      }
      dispatch({
        type: "STREAM_DONE",
        status: done.status,
        report: done.report,
        errorCode: done.errorCode,
      });
    });
  }

  function openStream(runId: string, reconnect: boolean): void {
    closeSource();
    attach(deps.openEventSource(runId), reconnect);
  }

  /** GET /seances/:id, then dispatch its event. Returns `false` when the effect was replaced meanwhile. */
  async function readRun(runId: string, myEpoch: number): Promise<boolean> {
    const result = await deps.api.getRun(baseUrl, runId);
    if (disposed || myEpoch !== epoch) return false;
    dispatch(getRunResultToEvent(result));
    return myEpoch === epoch;
  }

  function onTransition(prev: RunState, next: RunState): void {
    // RECONNECT_OPENED keeps the stream that just opened.
    const keepSource = prev.kind === "reconnecting" && next.kind === "running";
    epoch += 1;
    const myEpoch = epoch;
    clearTimer();
    if (!keepSource) closeSource();

    switch (next.kind) {
      case "starting":
        void deps.api.startSeance(baseUrl, entryId).then((result) => {
          if (disposed || myEpoch !== epoch) return;
          dispatch(startResultToEvent(result));
        });
        return;

      case "notReady":
        if (next.retriedOnce) return;
        schedule(next.retryAfterSeconds * 1000, () => {
          dispatch({ type: "NOT_READY_RETRY_TIMER_FIRED" });
          // The key changed, so the dispatch above bumped the epoch. The repeat is sent here.
          const retryEpoch = epoch;
          void deps.api.startSeance(baseUrl, entryId).then((result) => {
            if (disposed || retryEpoch !== epoch) return;
            dispatch({ type: "NOT_READY_RETRY_RESULT", result: startResultToEvent(result) });
          });
        });
        return;

      case "running":
        if (!keepSource) openStream(next.runId, false);
        return;

      case "reconnecting": {
        const { runId, delayMs } = next;
        void (async () => {
          // SSE does not replay: re-read the run before every reconnect.
          if (!(await readRun(runId, myEpoch))) return;
          if (state.kind !== "reconnecting") return;
          schedule(delayMs, () => {
            dispatch({ type: "RECONNECT_TIMER_FIRED" });
            openStream(runId, true);
          });
        })();
        return;
      }

      case "polling": {
        const { runId } = next;
        const poll = async (): Promise<void> => {
          if (!(await readRun(runId, myEpoch))) return;
          if (state.kind !== "polling") return;
          schedule(POLL_INTERVAL_MS, () => void poll());
        };
        void poll();
        return;
      }

      default:
        // idle, busy, rateLimited, terminal, unavailable: nothing to run.
        return;
    }
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    holdSeance() {
      dispatch({ type: "START_REQUESTED" });
    },
    watchBusyRun() {
      dispatch({ type: "WATCH_BUSY_RUN" });
    },
    dispose() {
      disposed = true;
      epoch += 1;
      clearTimer();
      closeSource();
      listeners.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

function defaultDeps(baseUrl: string): RunTrackerDeps {
  return {
    api: { startSeance, getRun },
    openEventSource: (runId) => openSeanceEvents(baseUrl, runId),
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
  };
}

export function useRunTracker(
  baseUrl: string,
  entryId: string,
  deps?: Partial<RunTrackerDeps>,
): {
  state: RunState;
  holdSeance: () => void;
  watchBusyRun: () => void;
} {
  const depsRef = useRef(deps);
  depsRef.current = deps;
  const [controller, setController] = useState<RunTrackerController | null>(null);
  const [state, setState] = useState<RunState>(INITIAL_RUN_STATE);

  useEffect(() => {
    const c = createRunTrackerController(baseUrl, entryId, {
      ...defaultDeps(baseUrl),
      ...depsRef.current,
    });
    setController(c);
    setState(c.getState());
    const unsubscribe = c.subscribe(() => setState(c.getState()));
    return () => {
      unsubscribe();
      c.dispose();
      setController(null);
    };
  }, [baseUrl, entryId]);

  const holdSeance = useCallback(() => controller?.holdSeance(), [controller]);
  const watchBusyRun = useCallback(() => controller?.watchBusyRun(), [controller]);

  return { state, holdSeance, watchBusyRun };
}
