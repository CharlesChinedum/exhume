import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  applyFinalReport,
  applyPartialCounts,
  buildProgress,
  createIncrementalJsonlReader,
  createRecordFilePoller,
  type ProgressAggregate,
} from "../src/progress.js";

const line = (idx: number, classification = "match"): string => JSON.stringify({ idx, classification, calldata: "0x" }) + "\n";
const seq = (n: number, cls: Record<number, string> = {}): string =>
  Array.from({ length: n }, (_, i) => line(i, cls[i] ?? "match")).join("");

describe("createIncrementalJsonlReader", () => {
  it("is the same at every cut point, including inside a line", () => {
    const text = line(-1) + seq(3, { 1: "exorcised" }) + seq(2);
    const whole = createIncrementalJsonlReader(256);
    whole.push(text);
    for (let cut = 0; cut <= text.length; cut++) {
      const r = createIncrementalJsonlReader(256);
      r.push(text.slice(0, cut));
      r.push(text.slice(cut));
      expect(r.snapshot()).toEqual(whole.snapshot());
    }
    // setup (1) + seq1 kept up to exorcised (2) + seq2 (2)
    expect(whole.snapshot()).toMatchObject({ calls: 5, fuzzCalls: 4, firstExorcismFuzzOrdinal: 2 });
  });

  it("decodes multi-byte UTF-8 split across byte chunks", () => {
    const text = JSON.stringify({ idx: 0, classification: "match", note: "é€😀" }) + "\n";
    const bytes = new TextEncoder().encode(text);
    for (let cut = 0; cut <= bytes.length; cut++) {
      const r = createIncrementalJsonlReader(3);
      r.push(bytes.subarray(0, cut));
      r.push(bytes.subarray(cut));
      expect(r.snapshot().calls).toBe(1);
    }
  });

  it("ignores a partial last line and skips invalid lines", () => {
    const r = createIncrementalJsonlReader(3);
    r.push("not json\n" + line(0) + '{"idx":1,"classification":"bogus"}\n{"idx":1.5,"classification":"match"}\n[1]\n');
    r.push('{"idx":1,"classification":"mat');
    expect(r.snapshot().calls).toBe(1);
    r.push('ch"}\n');
    expect(r.snapshot()).toMatchObject({ calls: 2, fuzzCalls: 2 });
  });

  it("counts setup lines in calls and counts but not fuzzCalls", () => {
    const r = createIncrementalJsonlReader(3);
    r.push(line(-1, "exorcised") + line(-1, "port-bug"));
    expect(r.snapshot()).toEqual({
      calls: 2,
      fuzzCalls: 0,
      counts: { match: 0, "reason-modernised": 0, exorcised: 1, "port-bug": 1 },
      firstExorcismFuzzOrdinal: null,
    });
  });

  it("starts the tail at the 4th idx-0 line with runs=3", () => {
    const r = createIncrementalJsonlReader(3);
    r.push(seq(2) + seq(2) + seq(2));
    expect(r.snapshot().calls).toBe(6);
    r.push(line(0, "port-bug") + line(1, "port-bug"));
    r.push(seq(5));
    expect(r.snapshot()).toMatchObject({ calls: 6, counts: { "port-bug": 0, match: 6 } });
  });

  it("applies the kept filter after exorcised and resets on idx 0", () => {
    const r = createIncrementalJsonlReader(5);
    r.push(line(0) + line(1, "exorcised") + line(2, "port-bug") + line(3) + line(0, "reason-modernised"));
    expect(r.snapshot()).toMatchObject({
      calls: 3,
      fuzzCalls: 3,
      firstExorcismFuzzOrdinal: 2,
      counts: { match: 1, exorcised: 1, "reason-modernised": 1, "port-bug": 0 },
    });
  });

  it("numbers firstExorcismFuzzOrdinal over fuzz lines only", () => {
    const r = createIncrementalJsonlReader(5);
    r.push(line(-1) + line(-1) + line(0) + line(1, "exorcised"));
    expect(r.snapshot().firstExorcismFuzzOrdinal).toBe(2);
  });
});

describe("progress builders", () => {
  const agg: ProgressAggregate = {
    calls: 5,
    fuzzCalls: 4,
    counts: { match: 5, "reason-modernised": 0, exorcised: 0, "port-bug": 0 },
    firstExorcismFuzzOrdinal: null,
  };
  const p = buildProgress(agg, "discovery", 1200, new Date("2026-01-01T00:00:00Z"));
  it("builds aggregates only", () => {
    expect(Object.keys(p).sort()).toEqual(
      ["calls", "counts", "elapsedMs", "firstExorcismFuzzOrdinal", "fuzzCalls", "phase", "updatedAt"],
    );
    expect(p.updatedAt).toBe("2026-01-01T00:00:00.000Z");
  });
  it("overwrites with the final report and keeps or replaces on failure", () => {
    const counts = { match: 1, "reason-modernised": 0, exorcised: 2, "port-bug": 0 };
    const f = applyFinalReport(p, { totalCalls: 10, setupCalls: 3, counts, firstExorcismFuzzOrdinal: 4 });
    expect(f).toMatchObject({ calls: 10, fuzzCalls: 7, counts, firstExorcismFuzzOrdinal: 4 });
    expect(applyPartialCounts(p)).toEqual(p);
    expect(applyPartialCounts(p, counts)).toMatchObject({ calls: 3, counts });
  });
});

describe("createRecordFilePoller", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

  it("tolerates a missing directory, then reads appended bytes only", async () => {
    const root = mkdtempSync(join(tmpdir(), "poller-"));
    dirs.push(root);
    const runDir = join(root, "run");
    const seen: ProgressAggregate[] = [];
    const poller = createRecordFilePoller({ runDir, runs: 3, intervalMs: 10, onProgress: (a) => seen.push(a) });
    poller.start();
    await sleep(30);
    expect(seen).toEqual([]);

    const out = join(runDir, "exhume-seance-abc", "seance-out");
    mkdirSync(out, { recursive: true });
    const file = join(out, "records.jsonl");
    writeFileSync(file, line(-1) + line(0) + '{"idx":1,"classif');
    expect((await poller.flush()).calls).toBe(2);
    appendFileSync(file, 'ication":"exorcised"}\n');
    const agg = await poller.flush();
    expect(agg).toMatchObject({ calls: 3, fuzzCalls: 2, firstExorcismFuzzOrdinal: 2 });
    expect(seen.length).toBeGreaterThan(0);

    poller.stop();
    const n = seen.length;
    appendFileSync(file, line(2));
    await sleep(40);
    expect(seen.length).toBe(n);
  });

  it("resets when the file is smaller than the offset", async () => {
    const root = mkdtempSync(join(tmpdir(), "poller-"));
    dirs.push(root);
    const out = join(root, "exhume-seance-x", "seance-out");
    mkdirSync(out, { recursive: true });
    const file = join(out, "records.jsonl");
    writeFileSync(file, line(0) + line(1));
    const poller = createRecordFilePoller({ runDir: root, runs: 3, onProgress: () => {} });
    expect((await poller.flush()).calls).toBe(2);
    writeFileSync(file, line(0));
    expect((await poller.flush()).calls).toBe(1);
  });
});
