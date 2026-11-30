/**
 * Task 25.3: Busy response while a Run is active, with the real engine and real forge (Linux, in the
 * integration image). Requirements 5.2, 5.3, 5.4, 5.5, 5.6, 5.9, 5.10, 7.4, 17.7, 24.9.
 *
 * Rate limits: only accepted starts count towards RATE_LIMIT_STARTS_PER_HOUR (default 5). This test makes
 * two accepted starts and one Busy attempt (not recorded), so the default configuration is enough.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { validateReport } from "../../../engine/src/seance/index.js";
import {
  followEvents,
  getJson,
  listForgeProcesses,
  listRunDirectories,
  postSeance,
  startWorker,
  waitUntil,
  type StartedWorker,
} from "./harness.js";

const EXTRA_SECONDS = 30;
const FAST_MS = 1000;

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const t0 = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - t0 };
}

describe("Busy response while a Run is active", () => {
  let worker: StartedWorker;
  let closed = false;
  beforeAll(async () => {
    worker = await startWorker();
  });
  afterAll(async () => {
    if (!closed) await worker?.close();
  });

  it("answers 429 BUSY, stays responsive, and accepts the next start after done", async () => {
    const timeoutS = worker.config.seanceTimeoutSeconds;

    const first = await postSeance<{ id: string }>(worker.baseUrl, "bec");
    expect(first.status).toBe(202);
    const runId = first.body.id;

    // Immediately start again: Busy_Response.
    const busy = await postSeance<{
      error: { code: string };
      busy: { runId: string; entryId: string; status: string };
      cachedReport: { report: unknown } | null;
    }>(worker.baseUrl, "bec");
    expect(busy.status).toBe(429);
    expect(busy.body.error.code).toBe("BUSY");
    const retryAfter = busy.headers.get("retry-after");
    expect(retryAfter).not.toBeNull();
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
    expect(busy.body.busy.runId).toBe(runId);
    expect(busy.body.busy.entryId).toBe("bec");
    expect(busy.body.cachedReport).not.toBeNull();
    const cachedValid = validateReport(busy.body.cachedReport!.report);
    expect(cachedValid.ok, cachedValid.ok ? "" : cachedValid.error.message).toBe(true);

    // Other routes stay fast while the Run is active (probe while the stream is followed).
    const stream = followEvents(worker.baseUrl, runId, { timeoutMs: (timeoutS + EXTRA_SECONDS) * 1000 });
    const probes: Array<{ path: string; ms: number; status: number }> = [];
    for (let i = 0; i < 3; i++) {
      for (const p of ["/healthz", "/entries", "/entries/bec/report"]) {
        const r = await timed(() => getJson(worker.baseUrl, p));
        probes.push({ path: p, ms: r.ms, status: r.value.status });
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    for (const pr of probes) {
      expect(pr.status, pr.path).toBe(200);
      expect(pr.ms, `${pr.path} took ${Math.round(pr.ms)} ms`).toBeLessThan(FAST_MS);
    }
    const stillRunning = await getJson<{ status: string }>(worker.baseUrl, `/seances/${runId}`);
    expect(stillRunning.body.status).toBe("running");

    const events = await stream;
    const done = events[events.length - 1]!;
    expect(done.event).toBe("done");
    expect(done.data.status).toBe("succeeded");

    // After done the next start is accepted at once (no retry).
    const next = await postSeance<{ id: string }>(worker.baseUrl, "bec");
    expect(next.status).toBe(202);
    expect(next.body.id).not.toBe(runId);

    // End the accepted Run cleanly: shutdown stops it and removes its Run_Directory; no forge may remain.
    await worker.close();
    closed = true;
    await waitUntil(() => listForgeProcesses().length === 0, 15_000);
    expect(listForgeProcesses()).toEqual([]);
    expect(listRunDirectories(worker.runTmpRoot)).toEqual([]);
    process.stdout.write(
      `busy integration: retry-after ${retryAfter}, probes max ${Math.round(Math.max(...probes.map((p) => p.ms)))} ms\n`,
    );
  });
});
