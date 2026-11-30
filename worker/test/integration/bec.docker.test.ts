/**
 * Task 25.1: BEC end to end through the HTTP API, with the real engine and real forge (Linux, in the
 * integration image). Requirements 4.4, 4.7, 6.3, 6.4, 8.16, 9.4, 9.9, 16.11, 16.12, 24.5, 24.6, 24.8, 26.4, 26.5.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkBecAcceptance,
  deriveSenderLegacyBalance,
  parseRecords,
  validateReport,
  type SeanceReport,
} from "../../../engine/src/seance/index.js";
import {
  followEvents,
  getJson,
  listForgeProcesses,
  listRunDirectories,
  postSeance,
  startWorker,
  waitUntil,
  type SseEvent,
  type StartedWorker,
} from "./harness.js";

const PHASES = ["building", "discovery", "witness", "replay"] as const;
const EXTRA_SECONDS = 30;

describe("BEC séance through the HTTP API", () => {
  let worker: StartedWorker;
  beforeAll(async () => {
    worker = await startWorker();
  });
  afterAll(async () => {
    await worker?.close();
  });

  it("runs bec to a succeeded report served from the run source", async () => {
    const timeoutS = worker.config.seanceTimeoutSeconds;
    const started = Date.now();
    const post = await postSeance<{ id: string; entryId: string; status: string; links: { events: string } }>(
      worker.baseUrl,
      "bec",
    );
    expect(post.status).toBe(202);
    expect(post.body.entryId).toBe("bec");
    const runId = post.body.id;
    expect(post.headers.get("location")).toBe(`/seances/${runId}`);

    const events: SseEvent[] = await followEvents(worker.baseUrl, runId, { timeoutMs: (timeoutS + EXTRA_SECONDS) * 1000 });
    const wallMs = Date.now() - started;
    expect(wallMs).toBeLessThanOrEqual((timeoutS + EXTRA_SECONDS) * 1000);

    // Phases in order, each once.
    const phases = events.filter((e) => e.event === "phase").map((e) => e.data.phase as string);
    const seen = [...new Set(phases)];
    expect(seen.filter((p) => (PHASES as readonly string[]).includes(p))).toEqual([...PHASES]);
    // At least one progress event, and ids strictly consecutive.
    expect(events.filter((e) => e.event === "progress").length).toBeGreaterThanOrEqual(1);
    events.forEach((e, i) => expect(e.id).toBe(events[0]!.id! + i));
    // `done` is last and succeeded.
    const done = events[events.length - 1]!;
    expect(done.event).toBe("done");
    expect(done.data.runId ?? done.data.id).toBe(runId);
    expect(done.data.status).toBe("succeeded");
    expect(done.data.cachedReportUpdated).toBe(true);

    // Report: Report_Schema, then the BEC acceptance check with the balance derived from the Record_File.
    const report = done.data.report as SeanceReport;
    const valid = validateReport(report);
    expect(valid.ok, valid.ok ? "" : valid.error.message).toBe(true);
    const jsonl = worker.lastRecords();
    expect(jsonl, "the Record_File copy").toBeDefined();
    const parsed = parseRecords(jsonl!, report.runs);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.totalCalls).toBe(report.totalCalls);
    const setup = parsed.value.setupRecords;
    const checked = checkBecAcceptance(report, {
      legacyBalanceOf: (_sender, finding) => deriveSenderLegacyBalance(setup, finding),
    });
    expect(checked.ok, checked.ok ? "" : JSON.stringify(checked.error.details)).toBe(true);

    // The cached report is now the run's.
    const served = await getJson<{ entryId: string; source: string; runId: string; report: SeanceReport }>(
      worker.baseUrl,
      "/entries/bec/report",
    );
    expect(served.status).toBe(200);
    expect(served.body.source).toBe("run");
    expect(served.body.runId).toBe(runId);
    expect(validateReport(served.body.report).ok).toBe(true);
    expect(served.body.report).toEqual(report);

    // The Run_Directory is gone and no forge process remains.
    // Cleanup runs right after `done` is published, so allow a short bounded wait.
    await waitUntil(() => listRunDirectories(worker.runTmpRoot).length === 0 && listForgeProcesses().length === 0, 10_000);
    expect(listRunDirectories(worker.runTmpRoot)).toEqual([]);
    expect(listForgeProcesses()).toEqual([]);

    const status = await getJson<{ status: string }>(worker.baseUrl, `/seances/${runId}`);
    expect(status.body.status).toBe("succeeded");
    process.stdout.write(`bec integration: ${Math.round(wallMs / 1000)} s, ${report.totalCalls} calls, ${events.length} events\n`);
  });
});
