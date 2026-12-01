"use client";
import { useEffect, useState } from "react";
import type { EntrySummary } from "../data/static-data.ts";
import { getEntries } from "../worker/client.ts";
import { GraveyardList } from "./GraveyardList.tsx";

export const UNAVAILABLE_NOTE = "Live séances are unavailable. The counts shown are from build-time data.";
export const LIVE_NOTE = "Entries and counts are from the worker's cached reports.";

/** Presentational: `live === null` means the fallback (static entries and the unavailable note). */
export function LiveGraveyardView({
  staticEntries,
  live,
}: {
  staticEntries: EntrySummary[];
  live: EntrySummary[] | null;
}) {
  return live === null ? (
    <GraveyardList entries={staticEntries} note={UNAVAILABLE_NOTE} />
  ) : (
    <GraveyardList entries={live} note={LIVE_NOTE} />
  );
}

export function LiveGraveyard({
  staticEntries,
  baseUrl,
}: {
  staticEntries: EntrySummary[];
  /** From `workerBaseUrl`. `undefined` means Static_Only_Mode: no request. */
  baseUrl: string | undefined;
}) {
  const [live, setLive] = useState<EntrySummary[] | null>(null);
  useEffect(() => {
    if (baseUrl === undefined) return;
    let cancelled = false;
    void getEntries(baseUrl).then((result) => {
      if (!cancelled && result.ok) setLive(result.value.entries as EntrySummary[]);
    });
    return () => {
      cancelled = true;
    };
  }, [baseUrl]);
  return <LiveGraveyardView staticEntries={staticEntries} live={live} />;
}
