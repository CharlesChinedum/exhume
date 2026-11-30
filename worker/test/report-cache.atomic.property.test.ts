/**
 * Property 5: cached-report replacement is atomic under interleaved reads.
 *
 * **Validates: Requirements 6.6, 7.8**
 */
import { readFileSync } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseReport, serializeReport, validateReport, type SeanceReport } from "../../engine/src/seance/index.js";
import { createReportCache, type CacheFs, type ReportCacheHooks } from "../src/report-cache.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const parsedBase = parseReport(readFileSync(path.join(ROOT, "graveyard/bec/seance-report.json"), "utf8"));
if (!parsedBase.ok) throw new Error(parsedBase.error.message);
const base: SeanceReport = parsedBase.value;

const withSeed = (seed: string): SeanceReport => ({ ...base, seed });
// Invalid variants: counts no longer sum to totalCalls.
const invalidVariant = (kind: number, n: number): SeanceReport =>
  kind % 2 === 0
    ? { ...base, totalCalls: base.totalCalls + n }
    : { ...base, counts: { ...base.counts, match: base.counts.match + n } };

const seedArb = fc.stringMatching(/^[0-9a-f]{0,12}$/);
const seedsArb = fc.array(seedArb, { minLength: 1, maxLength: 5 });
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let tmp: string;
let seedPath: string;
const logger = { seedInvalid: () => undefined, cachedReportUpdated: () => undefined };
const reportsDir = () => path.join(tmp, "data", "reports");
const finalPath = () => path.join(reportsDir(), "bec.json");

function make(hooks?: ReportCacheHooks, fs?: CacheFs) {
  return createReportCache({
    dataDir: path.join(tmp, "data"),
    seedPaths: { bec: seedPath, "bec-planted": path.join(tmp, "missing.json") },
    logger,
    ...(hooks ? { hooks } : {}),
    ...(fs ? { fs } : {}),
  });
}

async function finalNames(): Promise<string[]> {
  return (await readdir(reportsDir())).filter((n) => !n.includes(".tmp-"));
}

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "report-cache-atomic-"));
  seedPath = path.join(tmp, "seed.json");
  await writeFile(seedPath, serializeReport(base));
});
afterEach(() => rm(tmp, { recursive: true, force: true }));

describe("Property 5: cached-report replacement is atomic", () => {
  it("every on-disk read and get() during delayed replaces is a complete old or new document", async () => {
    await fc.assert(
      fc.asyncProperty(seedsArb, fc.integer({ min: 0, max: 4 }), async (seeds, delayMs) => {
        const dir = await mkdtemp(path.join(tmpdir(), "rc-interleave-"));
        try {
          tmp = dir;
          await writeFile(seedPath, serializeReport(base));
          const hooks: ReportCacheHooks = {
            afterTempWrite: () => delay(delayMs),
            beforeRename: () => delay(delayMs),
          };
          const cache = make(hooks);
          await cache.loadOrSeed("bec");

          const allowed = new Set<string>([serializeReport(base), ...seeds.map((s) => serializeReport(withSeed(s)))]);
          let running = true;
          const violations: string[] = [];
          let diskReads = 0;
          let gets = 0;

          const diskReader = (async () => {
            while (running) {
              const text = await readFile(finalPath(), "utf8");
              diskReads++;
              if (!allowed.has(text)) violations.push(`partial/unknown disk content (${text.length} bytes)`);
              const parsed = parseReport(text);
              if (!parsed.ok) violations.push(`disk doc failed parseReport: ${parsed.error.message}`);
              await delay(0);
            }
          })();
          const getReader = (async () => {
            while (running) {
              const got = cache.get("bec");
              gets++;
              if (got === undefined) violations.push("get() returned undefined");
              else {
                if (!validateReport(got.report).ok) violations.push("get() returned invalid report");
                if (!allowed.has(serializeReport(got.report))) violations.push("get() returned unknown document");
              }
              await delay(0);
            }
          })();

          let prev = serializeReport(base);
          for (const [i, s] of seeds.entries()) {
            await cache.replace("bec", withSeed(s), `run-${i}`);
            const now = serializeReport(withSeed(s));
            expect(await readFile(finalPath(), "utf8")).toBe(now);
            expect(serializeReport(cache.get("bec")!.report)).toBe(now);
            prev = now;
          }
          running = false;
          await Promise.all([diskReader, getReader]);
          expect(prev).toBe(await readFile(finalPath(), "utf8"));
          expect(diskReads).toBeGreaterThan(0);
          expect(gets).toBeGreaterThan(0);
          expect(violations).toEqual([]);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: 100 },
    );
  }, 120_000);

  it("a crash before the rename leaves the old report and no partial final file; later replace works", async () => {
    await fc.assert(
      fc.asyncProperty(
        seedArb,
        seedArb,
        seedArb,
        fc.constantFrom("afterTempWrite", "beforeRename"),
        async (oldSeed, newSeed, laterSeed, hookName) => {
          const dir = await mkdtemp(path.join(tmpdir(), "rc-crash-"));
          try {
            tmp = dir;
            let crash = false;
            const crashHook = () => {
              if (crash) throw new Error("simulated crash");
            };
            const cache = make({ [hookName]: crashHook } as ReportCacheHooks);
            await cache.loadOrSeed("bec");
            await cache.replace("bec", withSeed(oldSeed), "run-old");
            const oldText = serializeReport(withSeed(oldSeed));

            crash = true;
            await expect(cache.replace("bec", withSeed(newSeed), "run-new")).rejects.toThrow("simulated crash");

            expect(await readFile(finalPath(), "utf8")).toBe(oldText);
            expect(serializeReport(cache.get("bec")!.report)).toBe(oldText);
            expect(cache.get("bec")).toMatchObject({ source: "run", runId: "run-old" });
            // Final names are never partial: only the report and its sidecar exist under final names.
            const names = await finalNames();
            expect(names.every((n) => n === "bec.json" || n === "bec.meta.json")).toBe(true);
            for (const n of names.filter((x) => x === "bec.json")) {
              expect(parseReport(await readFile(path.join(reportsDir(), n), "utf8")).ok).toBe(true);
            }

            crash = false;
            await cache.replace("bec", withSeed(laterSeed), "run-later");
            expect(await readFile(finalPath(), "utf8")).toBe(serializeReport(withSeed(laterSeed)));
            expect(cache.get("bec")).toMatchObject({ runId: "run-later" });

            // A fresh process after the crash also sees a valid report.
            const reloaded = make();
            await reloaded.loadOrSeed("bec");
            expect(validateReport(reloaded.get("bec")!.report).ok).toBe(true);
          } finally {
            await rm(dir, { recursive: true, force: true });
          }
        },
      ),
      { numRuns: 100 },
    );
  }, 120_000);

  it("a crash in the middle of the sidecar write leaves a valid, complete report", async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, async (seed) => {
        const dir = await mkdtemp(path.join(tmpdir(), "rc-sidecar-"));
        try {
          tmp = dir;
          const crashingFs: CacheFs = {
            ...nodeFs,
            open: (async (p: string, flags?: string) => {
              const handle = await nodeFs.open(p, flags as string);
              if (!String(p).includes(".meta.json.tmp-")) return handle;
              return new Proxy(handle, {
                get(target, prop) {
                  if (prop === "writeFile") {
                    return async (data: string) => {
                      await target.writeFile(String(data).slice(0, 10), "utf8");
                      throw new Error("simulated crash mid-sidecar");
                    };
                  }
                  const v = Reflect.get(target, prop) as unknown;
                  return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
                },
              });
            }) as CacheFs["open"],
          };
          const cache = make(undefined, crashingFs);
          await cache.loadOrSeed("bec");
          await cache.replace("bec", withSeed(seed), "run-x");

          const text = await readFile(finalPath(), "utf8");
          expect(text).toBe(serializeReport(withSeed(seed)));
          expect(parseReport(text).ok).toBe(true);
          expect(validateReport(cache.get("bec")!.report).ok).toBe(true);
          expect(await finalNames()).not.toContain("bec.meta.json");

          const reloaded = make();
          await reloaded.loadOrSeed("bec");
          expect(serializeReport(reloaded.get("bec")!.report)).toBe(text);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: 100 },
    );
  }, 120_000);

  it("rejects invalid reports (counts not summing) and leaves the old file and cache untouched", async () => {
    await fc.assert(
      fc.asyncProperty(seedArb, fc.nat(3), fc.integer({ min: 1, max: 1000 }), async (oldSeed, kind, n) => {
        const dir = await mkdtemp(path.join(tmpdir(), "rc-invalid-"));
        try {
          tmp = dir;
          const cache = make();
          await cache.loadOrSeed("bec");
          await cache.replace("bec", withSeed(oldSeed), "run-old");
          const oldText = serializeReport(withSeed(oldSeed));

          const bad = invalidVariant(kind, n);
          expect(validateReport(bad).ok).toBe(false);
          await expect(cache.replace("bec", bad, "run-bad")).rejects.toThrow(/rejected/i);

          expect(await readFile(finalPath(), "utf8")).toBe(oldText);
          expect(serializeReport(cache.get("bec")!.report)).toBe(oldText);
          expect(cache.get("bec")?.runId).toBe("run-old");
          expect((await readdir(reportsDir())).filter((x) => x.includes(".tmp-"))).toEqual([]);
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      }),
      { numRuns: 100 },
    );
  }, 120_000);
});
