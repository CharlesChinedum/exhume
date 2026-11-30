import { readFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseReport, serializeReport, type SeanceReport } from "../../engine/src/seance/index.js";
import { createReportCache, type ReportCacheHooks, type ReportCacheLogger } from "../src/report-cache.js";

const ROOT = path.resolve(import.meta.dirname, "../..");

function loadFixture(): SeanceReport {
  const parsed = parseReport(readFileSync(path.join(ROOT, "graveyard/bec/seance-report.json"), "utf8"));
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
}

let tmp: string;
let seedPath: string;
let calls: { seedInvalid: unknown[]; updated: unknown[] };
let logger: ReportCacheLogger;
const base = loadFixture();
const variant = (tag: string): SeanceReport => ({ ...base, seed: tag });

function make(hooks?: ReportCacheHooks) {
  return createReportCache({
    dataDir: path.join(tmp, "data"),
    seedPaths: { bec: seedPath, "bec-planted": path.join(tmp, "missing.json") },
    logger,
    ...(hooks ? { hooks } : {}),
  });
}
const reportsDir = () => path.join(tmp, "data", "reports");

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "report-cache-"));
  seedPath = path.join(tmp, "seed.json");
  await writeFile(seedPath, serializeReport(base));
  calls = { seedInvalid: [], updated: [] };
  logger = {
    seedInvalid: (f) => void calls.seedInvalid.push(f),
    cachedReportUpdated: (f) => void calls.updated.push(f),
  };
});
afterEach(() => rm(tmp, { recursive: true, force: true }));

describe("report cache", () => {
  it("seeds an empty data dir with source seed and byte-identical content", async () => {
    const cache = make();
    await cache.loadOrSeed("bec");
    const got = cache.get("bec");
    expect(got).toMatchObject({ entryId: "bec", source: "seed", runId: null });
    expect(await readFile(path.join(reportsDir(), "bec.json"), "utf8")).toBe(serializeReport(base));
  });

  it("keeps a valid existing file and its metadata", async () => {
    const first = make();
    await first.loadOrSeed("bec");
    await first.replace("bec", variant("run1"), "run-1");
    const second = make();
    await second.loadOrSeed("bec");
    expect(second.get("bec")).toMatchObject({ source: "run", runId: "run-1" });
    expect(second.get("bec")?.report.seed).toBe("run1");
  });

  it("replaces atomically and stores exactly serializeReport(report)", async () => {
    const cache = make();
    await cache.loadOrSeed("bec");
    const r = variant("new");
    await cache.replace("bec", r, "run-2");
    expect(await readFile(path.join(reportsDir(), "bec.json"), "utf8")).toBe(serializeReport(r));
    expect(cache.get("bec")).toMatchObject({ source: "run", runId: "run-2" });
    expect((await readdir(reportsDir())).filter((n) => n.includes(".tmp-"))).toEqual([]);
    expect(calls.updated).toHaveLength(2);
  });

  it("rejects an invalid report and keeps the old one", async () => {
    const cache = make();
    await cache.loadOrSeed("bec");
    const bad = { ...base, totalCalls: -1 } as unknown as SeanceReport;
    await expect(cache.replace("bec", bad, "run-x")).rejects.toThrow();
    expect(cache.get("bec")?.source).toBe("seed");
    expect(await readFile(path.join(reportsDir(), "bec.json"), "utf8")).toBe(serializeReport(base));
  });

  it("a crash before the rename leaves the old report under the final name", async () => {
    const cache = make({
      beforeRename: () => {
        throw new Error("crash");
      },
    });
    await expect(cache.replace("bec", variant("x"), "r")).rejects.toThrow("crash");
    expect(cache.get("bec")).toBeUndefined();
    expect((await readdir(reportsDir())).filter((n) => !n.includes(".tmp-"))).toEqual([]);
  });

  it("marks the entry unavailable and logs seed-invalid for an invalid seed with no cache", async () => {
    await writeFile(seedPath, '{"nope":true}');
    const cache = make();
    await cache.loadOrSeed("bec");
    expect(cache.get("bec")).toBeUndefined();
    expect(calls.seedInvalid).toHaveLength(1);
    // missing seed file for the other entry
    await cache.loadOrSeed("bec-planted");
    expect(cache.get("bec-planted")).toBeUndefined();
    expect(calls.seedInvalid).toHaveLength(2);
  });

  it("logs seed-invalid when the seedCheck reports failed conditions", async () => {
    const cache = createReportCache({
      dataDir: path.join(tmp, "data"),
      seedPaths: { bec: seedPath, "bec-planted": seedPath },
      logger,
      seedCheck: () => ["cond"],
    });
    await cache.loadOrSeed("bec");
    expect(cache.get("bec")).toBeUndefined();
    expect(calls.seedInvalid[0]).toMatchObject({ failed: ["cond"] });
  });

  it("replaces a corrupted existing file with the seed", async () => {
    await mkdir(reportsDir(), { recursive: true });
    await writeFile(path.join(reportsDir(), "bec.json"), "{ truncated");
    const cache = make();
    await cache.loadOrSeed("bec");
    expect(cache.get("bec")?.source).toBe("seed");
    expect(await readFile(path.join(reportsDir(), "bec.json"), "utf8")).toBe(serializeReport(base));
  });

  it("removes stale tmp files of the entry at load time", async () => {
    await mkdir(reportsDir(), { recursive: true });
    await writeFile(path.join(reportsDir(), ".bec.json.tmp-abc"), "partial");
    await writeFile(path.join(reportsDir(), ".bec.meta.json.tmp-abc"), "partial");
    await make().loadOrSeed("bec");
    expect((await readdir(reportsDir())).filter((n) => n.includes(".tmp-"))).toEqual([]);
  });

  it("serialises concurrent replaces: the last queued wins and writes never interleave", async () => {
    let active = 0;
    let maxActive = 0;
    const cache = make({
      afterTempWrite: async () => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
      },
    });
    await Promise.all([1, 2, 3, 4].map((i) => cache.replace("bec", variant(`v${i}`), `run-${i}`)));
    expect(maxActive).toBe(1);
    expect(cache.get("bec")).toMatchObject({ runId: "run-4" });
    expect(await readFile(path.join(reportsDir(), "bec.json"), "utf8")).toBe(serializeReport(variant("v4")));
  });

  it("refuses entry ids outside the allow-list", async () => {
    const cache = make();
    for (const id of ["../etc", "other", "", "BEC"]) {
      await expect(cache.replace(id, base, "r")).rejects.toThrow();
      await expect(cache.loadOrSeed(id)).rejects.toThrow();
      expect(cache.get(id)).toBeUndefined();
    }
    expect(await readdir(tmp)).not.toContain("data");
  });
});

