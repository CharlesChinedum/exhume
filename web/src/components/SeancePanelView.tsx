import type { SeanceReport } from "../../../engine/src/seance/types.ts";
import type { RunState, RunPhase, RunProgress, RateLimitScope } from "../run-tracker/reducer.ts";
import { RUN_PHASES } from "../worker/types.ts";
import type { CachedReportPayload } from "../worker/types.ts";
import { runErrorMessages } from "../worker/errors.ts";
import { ClassBadge, type Classification } from "./ClassBadge.tsx";
import { ReportView } from "./ReportView.tsx";
import styles from "./SeancePanel.module.css";

/* ------------------------------------------------------------------ copy -- */

export const PHASE_LABELS: Record<RunPhase, string> = {
  building: "building",
  discovery: "discovery",
  witness: "witness",
  replay: "replay",
};

/** One wording for every entry: bec takes about 40 s and bec-planted about 97 s on the live worker, the limit is 300 s. */
export const DURATION_COPY = "A séance usually finishes in under 2 minutes, but it can take longer.";
export const WORKER_STARTING_TEXT = "The worker is starting";
export const UNAVAILABLE_TEXT = "Live séances are unavailable right now.";
export const STATIC_ONLY_TEXT = "Live séances are unavailable right now. This is the saved report.";
export const CACHE_UNAVAILABLE_NOTE = "The worker's cached report is unavailable. Showing the saved report.";
export const BUSY_TEXT = "Another séance is running.";
export const WATCH_LABEL = "Watch that run";

export const RATE_LIMIT_TEXT: Record<RateLimitScope, string> = {
  "ip-requests": "Too many requests from this connection.",
  "ip-starts": "Too many séances started from this connection this hour.",
  "global-daily": "The daily séance budget of the demo is used up.",
  other: "Too many requests were made.",
};

const TERMINAL_ANNOUNCEMENT = {
  succeeded: "Séance finished.",
  failed: "Séance failed.",
  "timed-out": "Séance timed out.",
} as const;

export function secondsText(seconds: number): string {
  const n = Math.max(0, Math.round(seconds));
  return `Try again in ${n} ${n === 1 ? "second" : "seconds"}.`;
}

/** Text for the polite live region: phase changes and terminal statuses only, never counts. */
export function announcementFor(state: RunState): string {
  switch (state.kind) {
    case "running":
    case "reconnecting":
    case "polling":
      return state.phase ? `Phase: ${PHASE_LABELS[state.phase]}.` : "";
    case "terminal":
      return TERMINAL_ANNOUNCEMENT[state.status];
    case "unavailable":
      return UNAVAILABLE_TEXT;
    case "notReady":
      return WORKER_STARTING_TEXT;
    default:
      return "";
  }
}

export function isRunActive(state: RunState): boolean {
  return (
    state.kind === "starting" ||
    state.kind === "notReady" ||
    state.kind === "running" ||
    state.kind === "reconnecting" ||
    state.kind === "polling"
  );
}

/* ------------------------------------------------------------ run state -- */

function PhaseList({ phase }: { phase: RunPhase | null }) {
  const current = phase ? RUN_PHASES.indexOf(phase) : -1;
  return (
    <ol className={styles.phases} aria-label="Séance phases">
      {RUN_PHASES.map((p, i) => {
        // Position only: a stream opened late may never have seen earlier phases.
        const position = i < current ? "earlier" : i === current ? "current" : "later";
        return (
          <li key={p} className={styles.phase} data-position={position} aria-current={position === "current" ? "step" : undefined}>
            {PHASE_LABELS[p]}
            <span className={styles.phaseNote}>
              {position === "current" ? " (current)" : position === "earlier" ? " (earlier phase)" : ""}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

export function ProgressCounts({ progress }: { progress: RunProgress }) {
  const order: Classification[] = ["match", "reason-modernised", "exorcised", "port-bug"];
  return (
    <div className={styles.counts}>
      <p>
        calls: <strong>{progress.calls}</strong>, fuzzCalls: <strong>{progress.fuzzCalls}</strong>
      </p>
      <ul className={styles.countList}>
        {order.map((c) => (
          <li key={c}>
            <ClassBadge classification={c} /> <strong>{progress.counts[c]}</strong>
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface RunStateViewProps {
  state: RunState;
  onWatch?: () => void;
}

/** Pure view of a Run_State. No effects; the live region is rendered by `SeancePanelView`. */
export function RunStateView({ state, onWatch }: RunStateViewProps) {
  switch (state.kind) {
    case "idle":
      return null;
    case "starting":
      return <p>Starting a séance…</p>;
    case "notReady":
      return (
        <p>
          {WORKER_STARTING_TEXT}. {secondsText(state.retryAfterSeconds)}
        </p>
      );
    case "busy":
      return (
        <div>
          <p>
            {BUSY_TEXT} {secondsText(state.retryAfterSeconds)}
          </p>
          {state.activeRunId !== null && onWatch ? (
            <button type="button" className={styles.button} onClick={onWatch}>
              {WATCH_LABEL}
            </button>
          ) : null}
        </div>
      );
    case "rateLimited":
      return (
        <p>
          {RATE_LIMIT_TEXT[state.scope] ?? RATE_LIMIT_TEXT.other} {secondsText(state.retryAfterSeconds)}
        </p>
      );
    case "running":
    case "reconnecting":
    case "polling":
      return (
        <div>
          <p>{DURATION_COPY}</p>
          {state.kind === "reconnecting" ? <p>Connection lost, reconnecting…</p> : null}
          {state.kind === "polling" ? <p>Checking the run status every few seconds…</p> : null}
          <p>
            Current phase: <strong>{state.phase ? PHASE_LABELS[state.phase] : "waiting for the first update"}</strong>
          </p>
          <PhaseList phase={state.phase} />
          {state.progress ? <ProgressCounts progress={state.progress} /> : null}
        </div>
      );
    case "terminal":
      return state.status === "succeeded" ? (
        <p>Séance finished.</p>
      ) : (
        <div>
          {runErrorMessages(state.errorCode).map((m) => (
            <p key={m}>{m}</p>
          ))}
        </div>
      );
    case "unavailable":
      return <p>{UNAVAILABLE_TEXT}</p>;
    default: {
      const never: never = state;
      return never;
    }
  }
}

/* ---------------------------------------------------------- whole panel -- */

export type CacheStatus = "loading" | "ok" | "unavailable" | "static-only";

export interface SeancePanelViewProps {
  state: RunState;
  staticReport: SeanceReport;
  /** The worker's cached report, once fetched. */
  cached?: CachedReportPayload | null;
  cacheStatus: CacheStatus;
  onHold?: () => void;
  onWatch?: () => void;
}

/** The report shown under the run state: the run's own report on success, else the best known report. */
export function pickReport(props: Pick<SeancePanelViewProps, "state" | "staticReport" | "cached">): {
  report: SeanceReport;
  label: string;
} {
  const { state, staticReport, cached } = props;
  if (state.kind === "terminal" && state.status === "succeeded" && state.report) {
    return { report: state.report, label: "Report from this séance" };
  }
  if (state.kind === "busy" && state.cachedReport) {
    return { report: state.cachedReport, label: "Cached report" };
  }
  if (state.kind === "unavailable" && state.lastReport) {
    return { report: state.lastReport, label: "Last report" };
  }
  if (cached) return { report: cached.report, label: "Cached report" };
  return { report: staticReport, label: "Saved report" };
}

export function SeancePanelView(props: SeancePanelViewProps) {
  const { state, cached, cacheStatus, onHold, onWatch } = props;
  const { report, label } = pickReport(props);
  const showHold = cacheStatus !== "static-only";
  const announcement = announcementFor(state);
  const showCachedMeta = cached && report === cached.report;
  return (
    <section className={styles.panel} aria-labelledby="seance-heading">
      <h3 id="seance-heading">Séance</h3>

      {/* Phase changes and terminal statuses only. Progress counts are outside this region. */}
      <div role="status" aria-live="polite" aria-atomic="true" className={styles.live}>
        {announcement}
      </div>

      {showHold ? (
        <button type="button" className={styles.button} disabled={isRunActive(state)} onClick={onHold}>
          Hold séance
        </button>
      ) : (
        <p>{STATIC_ONLY_TEXT}</p>
      )}

      <div className={styles.runState}>
        <RunStateView state={state} onWatch={onWatch} />
      </div>

      {cacheStatus === "unavailable" ? <p className={styles.note}>{CACHE_UNAVAILABLE_NOTE}</p> : null}

      <h3>{label}</h3>
      {showCachedMeta ? (
        <p className={styles.note}>
          Generated at {cached.generatedAt}, source: {cached.source}.
        </p>
      ) : null}
      <ReportView report={report} />
    </section>
  );
}
