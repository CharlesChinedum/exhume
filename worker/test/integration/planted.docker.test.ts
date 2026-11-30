/**
 * Task 25.2: the planted entry end to end through the HTTP API, with the real engine and real forge
 * (Linux, in the integration image). Requirements 2.1, 2.4, 6.4, 24.7.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkPlantedBugAcceptance, validateReport, type SeanceReport } from "../../../engine/src/seance/index.js";
import { followEvents, getJson, postSeance, ROOT, startWorker, type StartedWorker } from "./harness.js";

const EXTRA_SECONDS = 30;

/** SHA-256 over every file path, mode and content under `dir`. */
function hashDir(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = path.join(d, name);
      const st = statSync(p);
      h.update(`${path.relative(dir, p)}\0${st.mode}\0`);
      if (st.isDirectory()) walk(p);
      else h.update(readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex");
}

describe("bec-planted séance through the HTTP API", () => {
  let worker: StartedWorker;
  beforeAll(async () => {
    worker = await startWorker();
  });
  afterAll(async () => {
    await worker?.close();
  });

  it("runs bec-planted to a report with a shrunk transferFrom port bug, leaving the graveyard untouched", async () => {
    const graveyard = path.join(ROOT, "graveyard");
    const before = hashDir(graveyard);
    const timeoutS = worker.config.seanceTimeoutSeconds;

    const post = await postSeance<{ id: string; entryId: string }>(worker.baseUrl, "bec-planted");
    expect(post.status).toBe(202);
    expect(post.body.entryId).toBe("bec-planted");
    const runId = post.body.id;

    const events = await followEvents(worker.baseUrl, runId, { timeoutMs: (timeoutS + EXTRA_SECONDS) * 1000 });
    const done = events[events.length - 1]!;
    expect(done.event).toBe("done");
    expect(done.data.status).toBe("succeeded");

    const report = done.data.report as SeanceReport;
    const valid = validateReport(report);
    expect(valid.ok, valid.ok ? "" : valid.error.message).toBe(true);
    const checked = checkPlantedBugAcceptance(report);
    expect(checked.ok, checked.ok ? "" : JSON.stringify(checked.error.details)).toBe(true);
    if (!checked.ok) return;
    expect(checked.value.finding.function).toBe("transferFrom");
    expect(checked.value.finding.classification).toBe("port-bug");
    expect(checked.value.precedingCalls).toBeLessThanOrEqual(3);
    expect(checked.value.finding.precedingCalls.length).toBeLessThanOrEqual(3);

    const served = await getJson<{ entryId: string; source: string; runId: string; report: SeanceReport }>(
      worker.baseUrl,
      "/entries/bec-planted/report",
    );
    expect(served.status).toBe(200);
    expect(served.body.source).toBe("run");
    expect(served.body.runId).toBe(runId);
    expect(served.body.report).toEqual(report);

    expect(hashDir(graveyard)).toBe(before);
  });
});
