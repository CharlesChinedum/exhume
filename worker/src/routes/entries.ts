/**
 * GET /entries and GET /entries/:entryId/report (Requirements 1 and 7).
 *
 * Both answer from the in-memory report cache and the catalogue. No process starts, no file is read.
 */
import { catalogue, isEntryId } from "../catalogue.js";
import type { CachedReport } from "../report-cache.js";
import type { Router, RouteContext } from "../router.js";
import { serializeReport } from "../../../engine/src/seance/index.js";

export interface LastReportSummary {
  available: boolean;
  generatedAt: string | null;
  source: "seed" | "run" | null;
  runId: string | null;
  firstExorcismFuzzOrdinal: number | null;
  counts: Record<"match" | "reason-modernised" | "exorcised" | "port-bug", number> | null;
}

export function summarizeLastReport(cached: CachedReport | undefined): LastReportSummary {
  if (cached === undefined) {
    return { available: false, generatedAt: null, source: null, runId: null, firstExorcismFuzzOrdinal: null, counts: null };
  }
  const c = cached.report.counts;
  return {
    available: true,
    generatedAt: cached.generatedAt,
    source: cached.source,
    runId: cached.runId,
    firstExorcismFuzzOrdinal: cached.report.firstExorcismFuzzOrdinal,
    counts: {
      match: c.match,
      "reason-modernised": c["reason-modernised"],
      exorcised: c.exorcised,
      "port-bug": c["port-bug"],
    },
  };
}

export function listEntriesHandler(ctx: RouteContext): void {
  const { cache, runManager } = ctx.deps;
  const activeEntryId = runManager.active()?.entryId;
  const entries = catalogue().map((entry) => ({
    ...entry,
    lastReport: summarizeLastReport(cache.get(entry.id)),
    busy: activeEntryId === entry.id,
  }));
  ctx.sendJson(200, { entries });
}

export function reportHandler(ctx: RouteContext): void {
  const entryId = ctx.params["entryId"] ?? "";
  // Validate against the Entry_Id pattern and the catalogue before any lookup (11.7).
  if (!isEntryId(entryId)) {
    ctx.sendError(404, "UNKNOWN_ENTRY");
    return;
  }
  const cached = ctx.deps.cache.get(entryId);
  if (cached === undefined) {
    ctx.sendError(404, "NO_CACHED_REPORT");
    return;
  }
  // The report text is the canonical serialisation, embedded unchanged (7.8, 7.9).
  const reportText = serializeReport(cached.report).trimEnd();
  const text =
    `{"entryId":${JSON.stringify(cached.entryId)},"generatedAt":${JSON.stringify(cached.generatedAt)},` +
    `"source":${JSON.stringify(cached.source)},"runId":${JSON.stringify(cached.runId)},"report":${reportText}}`;
  ctx.sendJsonText(200, text);
}

export function registerEntryRoutes(router: Router): void {
  router.get("/entries", listEntriesHandler);
  router.get("/entries/:entryId/report", reportHandler);
}
