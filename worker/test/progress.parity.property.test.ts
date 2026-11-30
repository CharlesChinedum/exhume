// Feature: seance-worker, task 17.4
// **Property 11: Live progress equals the lines that `parseRecords` keeps**
// **Validates: Requirements 8.18, 8.19**
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { INVARIANT_RUNS, parseRecords } from "../../engine/src/seance/index.js";
import { createIncrementalJsonlReader, type ProgressAggregate } from "../src/progress.js";

type Cls = "match" | "reason-modernised" | "exorcised" | "port-bug";
const CLASSES: Cls[] = ["match", "reason-modernised", "exorcised", "port-bug"];
const NUM_RUNS = 200;

const wire = (data: string) => ({ success: true, data, logs: [], stateHash: "0x00" });
function rec(idx: number, classification: Cls, salt: number): Record<string, unknown> {
  return {
    idx,
    function: `f${salt % 3}`,
    selector: "0xa9059cbb",
    calldata: "0xa9059cbb" + salt.toString(16).padStart(8, "0"),
    sender: "0x" + "aa".repeat(20),
    value: String(salt % 4),
    legacy: wire("0x" + (salt % 7).toString(16)),
    port: wire("0x" + (salt % 5).toString(16)),
    classification,
    differingFields: classification === "port-bug" ? ["returnData"] : [],
    invalidRecord: false,
    afterDivergence: salt % 5 === 0,
  };
}

interface Spec {
  runs: number;
  setup: Cls[];
  seqs: Cls[][];
  tail: boolean;
  partial: boolean;
}

const cls = fc.constantFrom<Cls>(...CLASSES, "match", "exorcised");
const seqArb = fc.array(cls, { minLength: 1, maxLength: 5 });

const specFor = (runs: number, seqCount: fc.Arbitrary<number>): fc.Arbitrary<Spec> =>
  seqCount.chain((n) =>
    fc.record({
      runs: fc.constant(runs),
      setup: fc.array(cls, { minLength: 0, maxLength: 4 }),
      seqs: fc.array(seqArb, { minLength: n, maxLength: n }),
      tail: fc.boolean(),
      partial: fc.boolean(),
    }),
  );

// runs = 3: one to `runs` sequences (a tail copy exists only with exactly `runs`).
const boundarySpec = specFor(3, fc.integer({ min: 1, max: 3 }));

function build(spec: Spec): string {
  let salt = 1;
  const lines = spec.setup.map((c) => rec(-1, c, salt++));
  const seqs = spec.seqs.map((s) => s.map((c, i) => rec(i, c, salt++)));
  for (const s of seqs) lines.push(...s);
  if (spec.tail && seqs.length === spec.runs) lines.push(...seqs[seqs.length - 1]!);
  let text = lines.map((l) => JSON.stringify(l)).join("\n") + (lines.length > 0 ? "\n" : "");
  if (spec.partial) text += JSON.stringify(rec(0, "match", salt)).slice(0, 25);
  return text;
}

/** The aggregate the engine's parseRecords implies, or undefined when it returns an error. */
function engineAggregate(text: string, runs: number): ProgressAggregate | undefined {
  const r = parseRecords(text, runs);
  if (!r.ok) return undefined;
  const fuzz = r.value.records.filter((o) => o.idx >= 0);
  const firstEx = r.value.records.find((o) => o.idx >= 0 && o.classification === "exorcised");
  return {
    calls: r.value.totalCalls,
    fuzzCalls: fuzz.length,
    counts: { ...r.value.counts },
    firstExorcismFuzzOrdinal: firstEx?.fuzzOrdinal ?? null,
  };
}

function chunkify(text: string, cuts: number[], asBytes: boolean): (string | Uint8Array)[] {
  const pts = [...new Set(cuts.map((c) => c % (text.length + 1)))].sort((a, b) => a - b);
  const out: (string | Uint8Array)[] = [];
  let prev = 0;
  for (const p of [...pts, text.length]) {
    const piece = text.slice(prev, p);
    prev = p;
    out.push(asBytes ? Buffer.from(piece, "utf8") : piece);
  }
  return out;
}

function feed(runs: number, chunks: (string | Uint8Array)[]): ProgressAggregate {
  const reader = createIncrementalJsonlReader(runs);
  for (const c of chunks) reader.push(c);
  return reader.snapshot();
}

const cutsArb = fc.array(fc.nat({ max: 1_000_000 }), { maxLength: 30 });

/** Newline-aligned prefixes: feed line by line and compare at every prefix parseRecords accepts. */
function checkPrefixes(text: string, runs: number): number {
  const reader = createIncrementalJsonlReader(runs);
  let compared = 0;
  let pos = 0;
  while (true) {
    const nl = text.indexOf("\n", pos);
    if (nl === -1) break;
    reader.push(text.slice(pos, nl + 1));
    pos = nl + 1;
    const expected = engineAggregate(text.slice(0, pos), runs);
    if (expected === undefined) continue;
    expect(reader.snapshot()).toEqual(expected);
    compared++;
  }
  return compared;
}

function checkWhole(text: string, runs: number, cuts: number[], asBytes: boolean): void {
  const expected = engineAggregate(text, runs);
  expect(expected).toBeDefined();
  if (expected === undefined) return;
  expect(feed(runs, chunkify(text, cuts, asBytes))).toEqual(expected);
}

describe("Property 11: live progress equals the lines parseRecords keeps", () => {
  it("runs = 3: final aggregate equals parseRecords for any chunking", () => {
    fc.assert(
      fc.property(boundarySpec, cutsArb, fc.boolean(), (spec, cuts, asBytes) => {
        checkWhole(build(spec), spec.runs, cuts, asBytes);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("runs = 3: equality holds at every newline-aligned prefix parseRecords accepts", () => {
    fc.assert(
      fc.property(boundarySpec, (spec) => {
        const text = build(spec);
        expect(checkPrefixes(text, spec.runs)).toBeGreaterThan(0);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("runs = 3 with a (runs + 1)-th sequence: compared whenever parseRecords succeeds", () => {
    const arb = specFor(3, fc.constant(4));
    fc.assert(
      fc.property(arb, cutsArb, (spec, cuts) => {
        const text = build(spec);
        const expected = engineAggregate(text, 3);
        const got = feed(3, chunkify(text, cuts, false));
        if (expected !== undefined) expect(got).toEqual(expected);
        // Sane aggregates either way.
        const sum = CLASSES.reduce((n, c) => n + got.counts[c], 0);
        expect(sum).toBe(got.calls);
        expect(got.fuzzCalls).toBeLessThanOrEqual(got.calls);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("files that parseRecords rejects (bad continuity) still give sane aggregates", () => {
    const arb = fc.tuple(boundarySpec, cutsArb).map(([spec, cuts]) => {
      const lines = build({ ...spec, partial: false, tail: false }).split("\n").filter((l) => l !== "");
      // Skip an idx on the first fuzz line that is followed by another line of its sequence.
      const i = lines.findIndex((l, k) => {
        const o = JSON.parse(l) as { idx: number };
        return o.idx === 0 && k + 1 < lines.length && (JSON.parse(lines[k + 1]!) as { idx: number }).idx === 1;
      });
      if (i !== -1) {
        const o = JSON.parse(lines[i + 1]!) as Record<string, unknown>;
        o.idx = 5;
        lines[i + 1] = JSON.stringify(o);
      }
      return { text: lines.join("\n") + "\n", cuts };
    });
    fc.assert(
      fc.property(arb, ({ text, cuts }) => {
        const got = feed(3, chunkify(text, cuts, true));
        const expected = engineAggregate(text, 3);
        if (expected !== undefined) expect(got).toEqual(expected);
        expect(CLASSES.reduce((n, c) => n + got.counts[c], 0)).toBe(got.calls);
        expect(got.fuzzCalls).toBeLessThanOrEqual(got.calls);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("fixed example with INVARIANT_RUNS (256) and small sequences, with tail and truncated last line", () => {
    expect(INVARIANT_RUNS).toBe(256);
    const spec: Spec = {
      runs: INVARIANT_RUNS,
      setup: ["match", "exorcised", "port-bug"],
      seqs: Array.from({ length: INVARIANT_RUNS }, (_, i) =>
        i % 7 === 0
          ? (["match", "exorcised", "match", "exorcised"] as Cls[])
          : (["match", "reason-modernised", "match"] as Cls[]),
      ),
      tail: true,
      partial: true,
    };
    const text = build(spec);
    const expected = engineAggregate(text, INVARIANT_RUNS);
    expect(expected).toBeDefined();
    expect(expected!.firstExorcismFuzzOrdinal).toBe(2);
    // Whole file in 37-character chunks (cuts inside lines).
    const chunks: string[] = [];
    for (let p = 0; p < text.length; p += 37) chunks.push(text.slice(p, p + 37));
    expect(feed(INVARIANT_RUNS, chunks)).toEqual(expected);
    // Prefix equality on a shorter file (every prefix is parsed by the engine).
    const short = build({ ...spec, seqs: spec.seqs.slice(0, 20), tail: false, partial: false, runs: INVARIANT_RUNS });
    expect(checkPrefixes(short, INVARIANT_RUNS)).toBeGreaterThan(0);
  });
});
