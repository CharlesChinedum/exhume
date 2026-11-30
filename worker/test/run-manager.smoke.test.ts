/** Smoke test for the run manager (task 18.2): fake engine and fake runner, no forge. */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { SeanceReport } from "../../engine/src/seance/index.js";
import { createLogger } from "../src/logging.js";
import { createRunManager, type RunManagerDeps } from "../src/run-manager.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const planted = JSON.parse(readFileSync(path.join(here, "../seeds/bec-planted.json"), "utf8")) as SeanceReport;

describe("run manager smoke", () => {
  it("runs one Run to succeeded, rejects a second start with BUSY, then admits a new one", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const replaced: string[] = [];
    const removed: string[] = [];
    const events: string[] = [];
    const lines: string[] = [];

    const deps: RunManagerDeps = {
      config: {
        runTmpRoot: "/nonexistent",
        graveyardDir: path.resolve(here, "../../graveyard"),
        seanceTimeoutSeconds: 300,
        runRetentionMinutes: 60,
        maxRetainedRuns: 20,
        runDiskLimitMb: 256,
      },
      logger: createLogger({ write: (l) => void lines.push(l) }),
      cache: { replace: async (entryId, _report, runId) => void replaced.push(`${entryId}:${runId}`) },
      sse: {
        publishPhase: () => void events.push("phase"),
        publishProgress: () => void events.push("progress"),
        publishDone: () => void events.push("done"),
      },
      runner: { run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }), killAll: async () => {} },
      runEngine: async (_input, opts) => {
        // The manager hands the engine a Run_Directory and a runner wrapper.
        expect(opts.tmpRoot).toBe("/nonexistent/dir");
        await opts.runner!.run("forge", ["build", "--offline"], { cwd: "/x", env: {}, timeoutMs: 1 });
        await gate;
        return { ok: true, value: { report: planted } };
      },
      createRunDirectory: async () => "/nonexistent/dir",
      removeRunDirectory: async (id) => void removed.push(id),
    };
    const mgr = createRunManager(deps);

    const first = mgr.start("bec-planted");
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error("unreachable");
    const run = first.value;
    expect(run.id).toMatch(/^[0-9a-f]{32}$/);
    expect(run.status).toBe("running");

    const second = mgr.start("bec");
    expect(second.ok).toBe(false);
    if (second.ok) throw new Error("unreachable");
    if (second.error !== "BUSY") throw new Error("expected BUSY");
    expect(second.active.id).toBe(run.id);

    release();
    await new Promise((r) => setTimeout(r, 20));

    expect(run.status).toBe("succeeded");
    expect(run.phase).toBeNull();
    expect(run.report).toEqual(planted);
    expect(run.cachedReportUpdated).toBe(true);
    expect(replaced).toEqual([`bec-planted:${run.id}`]);
    expect(removed).toEqual([run.id]);
    expect(events).toContain("done");
    expect(mgr.active()).toBeUndefined();
    expect(lines.filter((l) => JSON.parse(l).msg === "run")).toHaveLength(1);

    expect(mgr.start("bec-planted").ok).toBe(true);
    await mgr.shutdown();
  });
});
