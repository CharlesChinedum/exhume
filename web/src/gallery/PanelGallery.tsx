/**
 * Dev-only state gallery for the séance panel (task 10.3). Not part of the app: it is rendered by
 * `panel.gallery.tsx`, which only runs under `vitest.gallery.config.ts` (`pnpm --filter web gallery:panel`).
 * Every state uses the real reducer state shapes and the real panel view. No worker is contacted.
 */
import type { SeanceReport } from "../../../engine/src/seance/types.ts";
import { SeancePanelView, type CacheStatus } from "../components/SeancePanelView.tsx";
import type { RunProgress, RunState, RunPhase } from "../run-tracker/reducer.ts";
import type { CachedReportPayload } from "../worker/types.ts";
import type { VerdictEntry } from "../report/verdict.ts";

export interface PanelGalleryProps {
  becReport: SeanceReport;
  plantedReport: SeanceReport;
  becEntry: VerdictEntry;
  plantedEntry: VerdictEntry;
}

type Counts = RunProgress["counts"];

function progress(phase: RunPhase, elapsedMs: number, calls: number, fuzzCalls: number, counts: Counts, ordinal: number | null): RunProgress {
  return { phase, elapsedMs, calls, fuzzCalls, counts, firstExorcismFuzzOrdinal: ordinal, updatedAt: "2026-12-01T10:00:00.000Z" };
}

const RUN_ID = "run-7f3a9c21";
const noop = () => {};

interface Scene {
  id: string;
  title: string;
  state: RunState;
  cacheStatus: CacheStatus;
  which: "bec" | "planted";
  cached?: boolean;
  /** Extra live-state variants used by the width measurement. */
  note?: string;
}

function running(phase: RunPhase | null, p: RunProgress | null): RunState {
  return { kind: "running", runId: RUN_ID, phase, progress: p, streamState: "open" };
}

export function PanelGallery({ becReport, plantedReport, becEntry, plantedEntry }: PanelGalleryProps) {
  const cachedPayload = (entryId: string, report: SeanceReport): CachedReportPayload => ({
    entryId,
    generatedAt: "2026-11-30T18:42:07.000Z",
    source: "seed",
    runId: null,
    report,
  });

  const scenes: Scene[] = [
    { id: "idle", title: "Idle", state: { kind: "idle" }, cacheStatus: "ok", which: "bec", cached: true },
    { id: "starting", title: "Starting", state: { kind: "starting" }, cacheStatus: "ok", which: "bec", cached: true },
    {
      id: "running-building",
      title: "Running: building",
      state: running("building", progress("building", 4200, 0, 0, { match: 0, "reason-modernised": 0, exorcised: 0, "port-bug": 0 }, null)),
      cacheStatus: "ok",
      which: "bec",
      cached: true,
    },
    {
      id: "running-discovery",
      title: "Running: discovery",
      state: running("discovery", progress("discovery", 11800, 2012, 0, { match: 1964, "reason-modernised": 41, exorcised: 7, "port-bug": 0 }, null)),
      cacheStatus: "ok",
      which: "bec",
      cached: true,
    },
    {
      id: "running-witness",
      title: "Running: witness",
      state: running("witness", progress("witness", 22400, 6044, 1980, { match: 5790, "reason-modernised": 118, exorcised: 136, "port-bug": 0 }, 7)),
      cacheStatus: "ok",
      which: "bec",
      cached: true,
    },
    {
      id: "running-replay",
      title: "Running: replay",
      state: running("replay", progress("replay", 36100, 8070, 2790, { match: 7792, "reason-modernised": 52, exorcised: 191, "port-bug": 35 }, 7)),
      cacheStatus: "ok",
      which: "bec",
      cached: true,
    },
    {
      id: "joined-witness",
      title: "Joined mid-run at witness (no earlier phase seen)",
      state: running("witness", progress("witness", 24900, 6310, 2210, { match: 6050, "reason-modernised": 120, exorcised: 140, "port-bug": 0 }, 7)),
      cacheStatus: "ok",
      which: "bec",
      cached: true,
    },
    {
      id: "busy",
      title: "Busy with an active run and its cached report",
      state: { kind: "busy", activeRunId: RUN_ID, retryAfterSeconds: 38, cachedReport: becReport },
      cacheStatus: "ok",
      which: "bec",
      cached: true,
    },
    { id: "rate-limited", title: "Rate limited (ip-starts, Retry-After 60)", state: { kind: "rateLimited", scope: "ip-starts", retryAfterSeconds: 60 }, cacheStatus: "ok", which: "bec", cached: true },
    { id: "not-ready", title: "Worker starting (NOT_READY)", state: { kind: "notReady", retryAfterSeconds: 5, retriedOnce: false }, cacheStatus: "loading", which: "bec" },
    { id: "timed-out", title: "Timed out (TIMEOUT)", state: { kind: "terminal", runId: RUN_ID, status: "timed-out", report: null, errorCode: "TIMEOUT" }, cacheStatus: "ok", which: "bec", cached: true },
    { id: "failed", title: "Failed (BUILD_FAILED)", state: { kind: "terminal", runId: RUN_ID, status: "failed", report: null, errorCode: "BUILD_FAILED" }, cacheStatus: "ok", which: "bec", cached: true },
    { id: "succeeded-bec", title: "Succeeded: real BEC report", state: { kind: "terminal", runId: RUN_ID, status: "succeeded", report: becReport, errorCode: null }, cacheStatus: "ok", which: "bec", cached: true },
    { id: "succeeded-planted", title: "Succeeded: real planted report", state: { kind: "terminal", runId: RUN_ID, status: "succeeded", report: plantedReport, errorCode: null }, cacheStatus: "ok", which: "planted", cached: true },
    // Width check: the same running state with counts that cross a digit boundary.
    {
      id: "width-a",
      title: "Width check A (999, 8,001 style)",
      state: running("discovery", progress("discovery", 9000, 999, 999, { match: 999, "reason-modernised": 99, exorcised: 9, "port-bug": 0 }, null)),
      cacheStatus: "ok",
      which: "bec",
      cached: true,
    },
    {
      id: "width-b",
      title: "Width check B (1,000, 8,001 style)",
      state: running("discovery", progress("discovery", 9500, 1000, 1000, { match: 1000, "reason-modernised": 100, exorcised: 10, "port-bug": 1 }, null)),
      cacheStatus: "ok",
      which: "bec",
      cached: true,
    },
    {
      id: "width-c",
      title: "Width check C",
      state: running("replay", progress("replay", 9000, 8001, 7999, { match: 8001, "reason-modernised": 7999, exorcised: 1001, "port-bug": 8001 }, null)),
      cacheStatus: "ok",
      which: "bec",
      cached: true,
    },
    {
      id: "width-d",
      title: "Width check D",
      state: running("replay", progress("replay", 9500, 1000, 1, { match: 999, "reason-modernised": 1000, exorcised: 8000, "port-bug": 1 }, null)),
      cacheStatus: "ok",
      which: "bec",
      cached: true,
    },
    // Remaining active states, for the animation check.
    {
      id: "reconnecting",
      title: "Reconnecting",
      state: { kind: "reconnecting", runId: RUN_ID, phase: "witness", progress: progress("witness", 22400, 6044, 1980, { match: 5790, "reason-modernised": 118, exorcised: 136, "port-bug": 0 }, 7), failedAttempts: 1, failedReads: 0, delayMs: 2000 },
      cacheStatus: "ok",
      which: "bec",
      cached: true,
    },
    {
      id: "polling",
      title: "Polling",
      state: { kind: "polling", runId: RUN_ID, phase: "replay", progress: progress("replay", 36100, 8070, 2790, { match: 7792, "reason-modernised": 52, exorcised: 191, "port-bug": 35 }, 7), failedReads: 0 },
      cacheStatus: "ok",
      which: "bec",
      cached: true,
    },
    { id: "unavailable", title: "Unavailable", state: { kind: "unavailable", lastReport: null }, cacheStatus: "unavailable", which: "bec" },
  ];

  return (
    <main>
      <h1>Séance panel states (dev gallery)</h1>
      {scenes.map((s) => {
        const planted = s.which === "planted";
        const report = planted ? plantedReport : becReport;
        return (
          <section key={s.id} id={`state-${s.id}`} data-gallery-state={s.id} className="gallery-state">
            <h2>{s.title}</h2>
            <SeancePanelView
              state={s.state}
              staticReport={report}
              cached={s.cached ? cachedPayload(planted ? "bec-planted" : "bec", report) : null}
              cacheStatus={s.cacheStatus}
              entry={planted ? plantedEntry : becEntry}
              onHold={noop}
              onWatch={noop}
            />
          </section>
        );
      })}
    </main>
  );
}
