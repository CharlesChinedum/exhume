"use client";

import { useEffect, useState } from "react";
import type { SeanceReport } from "../../../engine/src/seance/types.ts";
import type { VerdictEntry } from "../report/verdict.ts";
import { useRunTracker } from "../run-tracker/use-run-tracker.ts";
import { getEntryReport } from "../worker/client.ts";
import type { CachedReportPayload } from "../worker/types.ts";
import { SeancePanelView, type CacheStatus } from "./SeancePanelView.tsx";

export interface SeancePanelProps {
  entryId: string;
  /** From `workerBaseUrl`. `undefined` means Static_Only_Mode: no request, no button. */
  baseUrl: string | undefined;
  staticReport: SeanceReport;
  /** Plain data only: name, causeOfDeath, plantedBugDemonstration. */
  entry?: VerdictEntry;
}

export function SeancePanel({ entryId, baseUrl, staticReport, entry }: SeancePanelProps) {
  if (baseUrl === undefined) {
    return <SeancePanelView state={{ kind: "idle" }} staticReport={staticReport} cacheStatus="static-only" entry={entry} />;
  }
  return <LiveSeancePanel entryId={entryId} baseUrl={baseUrl} staticReport={staticReport} entry={entry} />;
}

function LiveSeancePanel({ entryId, baseUrl, staticReport, entry }: SeancePanelProps & { baseUrl: string }) {
  const [cached, setCached] = useState<CachedReportPayload | null>(null);
  const [cacheStatus, setCacheStatus] = useState<CacheStatus>("loading");
  // Bumped to start over after a terminal or unavailable state, which the reducer treats as final.
  const [attempt, setAttempt] = useState(0);
  const [autoStart, setAutoStart] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setCacheStatus("loading");
    void getEntryReport(baseUrl, entryId).then((result) => {
      if (cancelled) return;
      if (result.ok) {
        setCached(result.value);
        setCacheStatus("ok");
      } else {
        setCacheStatus("unavailable");
      }
    });
    return () => {
      cancelled = true;
    };
  }, [baseUrl, entryId]);

  return (
    <TrackedPanel
      key={attempt}
      entryId={entryId}
      baseUrl={baseUrl}
      staticReport={staticReport}
      entry={entry}
      cached={cached}
      cacheStatus={cacheStatus}
      autoStart={autoStart}
      onRestart={() => {
        setAutoStart(true);
        setAttempt((n) => n + 1);
      }}
    />
  );
}

function TrackedPanel(props: {
  entryId: string;
  baseUrl: string;
  staticReport: SeanceReport;
  entry?: VerdictEntry;
  cached: CachedReportPayload | null;
  cacheStatus: CacheStatus;
  autoStart: boolean;
  onRestart: () => void;
}) {
  const { state, holdSeance, watchBusyRun } = useRunTracker(props.baseUrl, props.entryId);

  // After a restart the fresh tracker is idle; start it once its controller exists.
  useEffect(() => {
    if (props.autoStart && state.kind === "idle") holdSeance();
  }, [props.autoStart, state.kind, holdSeance]);

  const finished = state.kind === "terminal" || state.kind === "unavailable";
  return (
    <SeancePanelView
      state={state}
      staticReport={props.staticReport}
      entry={props.entry}
      cached={props.cached}
      cacheStatus={props.cacheStatus}
      onHold={finished ? props.onRestart : holdSeance}
      onWatch={watchBusyRun}
    />
  );
}
