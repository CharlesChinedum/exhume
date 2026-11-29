// Feature: seance-worker, task 2.2: findTailStart and createKeptFilter (engine-side basis of Property 11)
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { INVARIANT_RUNS } from "../../src/seance/forge-std-pin.js";
import { createKeptFilter, emptyCounts, findTailStart, parseRecords } from "../../src/seance/report.js";
import type { Classification, RecordLine } from "../../src/seance/types.js";

const NUM_RUNS = 200;
const CLASSES: Classification[] = ["match", "reason-modernised", "exorcised", "port-bug"];

const wire = (data: string): RecordLine["legacy"] => ({ success: true, data, logs: [], stateHash: "0x00" });
function rec(idx: number, classification: Classification, salt: number): RecordLine {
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
const jl = (lines: readonly RecordLine[]): string => lines.map((l) => JSON.stringify(l)).join("\n") + "\n";

describe("findTailStart", () => {
  it("returns idxs.length when there is no tail", () => {
    expect(findTailStart([0, 1, 2, 0, 1], 2)).toEqual({ starts: [0, 3], tailStart: 5 });
    expect(findTailStart([0, 1, 2], 3)).toEqual({ starts: [0], tailStart: 3 });
  });

  it("puts the boundary at the (runs + 1)-th idx === 0 line", () => {
    const idxs = [0, 1, 0, 1, 2, 0, 1];
    expect(findTailStart(idxs, 2)).toEqual({ starts: [0, 2, 5], tailStart: 5 });
    expect(findTailStart(idxs, 1)).toEqual({ starts: [0, 2, 5], tailStart: 2 });
  });

  it("with runs = 3 and a repeated last sequence, the tail is the copy", () => {
    const idxs = [0, 1, 0, 1, 2, 0, 1, 0, 1]; // 3 sequences, then a copy of [0, 1]
    expect(findTailStart(idxs, 3)).toEqual({ starts: [0, 2, 5, 7], tailStart: 7 });
  });

  it("handles empty input", () => {
    expect(findTailStart([], 1)).toEqual({ starts: [], tailStart: 0 });
    expect(findTailStart([], 256)).toEqual({ starts: [], tailStart: 0 });
  });

  it("counts setup lines (idx -1) before the first sequence as ordinary lines", () => {
    expect(findTailStart([-1, -1, 0, 1, 0], 1)).toEqual({ starts: [2, 4], tailStart: 4 });
    expect(findTailStart([-1, -1, 0, 1], 1)).toEqual({ starts: [2], tailStart: 4 });
  });
});

describe("createKeptFilter", () => {
  const run = (items: [number, Classification][]): boolean[] => {
    const f = createKeptFilter();
    return items.map(([idx, classification]) => f({ idx, classification }));
  };

  it("keeps the first exorcised line and drops later lines of the sequence", () => {
    expect(
      run([
        [0, "match"],
        [1, "exorcised"],
        [2, "match"],
        [3, "exorcised"],
      ]),
    ).toEqual([true, true, false, false]);
  });

  it("resets at idx 0", () => {
    expect(
      run([
        [0, "exorcised"],
        [1, "match"],
        [0, "match"],
        [1, "match"],
      ]),
    ).toEqual([true, false, true, true]);
  });

  it("never lets setup lines affect state", () => {
    expect(
      run([
        [-1, "exorcised"],
        [-1, "match"],
        [0, "match"],
        [-1, "exorcised"],
        [1, "match"],
        [2, "exorcised"],
        [-1, "match"],
        [3, "match"],
      ]),
    ).toEqual([true, true, true, true, true, true, true, false]);
  });

  it("keeps everything when nothing is exorcised", () => {
    expect(run([[0, "match"], [1, "port-bug"], [2, "reason-modernised"]])).toEqual([true, true, true]);
  });
});

// ---------------------------------------------------------------------------
// Property: parseRecords keeps exactly the lines before tailStart that createKeptFilter keeps.
// ---------------------------------------------------------------------------

interface Spec {
  runs: number;
  setup: Classification[];
  seqs: Classification[][];
  tail: boolean;
  partial: boolean;
}

const cls = fc.constantFrom<Classification>(...CLASSES, "match", "match");
const seqArb = fc.array(cls, { minLength: 1, maxLength: 4 });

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

const smallSpec = fc
  .integer({ min: 1, max: 5 })
  .chain((runs) => specFor(runs, fc.integer({ min: 1, max: runs })));
const productionSpec = specFor(
  INVARIANT_RUNS,
  fc.oneof(fc.constant(INVARIANT_RUNS), fc.integer({ min: 1, max: INVARIANT_RUNS - 1 })),
);

function build(spec: Spec): { jsonl: string } {
  let salt = 1;
  const lines: RecordLine[] = spec.setup.map((c) => rec(-1, c, salt++));
  const rawSeqs = spec.seqs.map((s) => s.map((c, i) => rec(i, c, salt++)));
  for (const s of rawSeqs) lines.push(...s);
  // A tail exists only when the file holds exactly `runs` sequences.
  if (spec.tail && rawSeqs.length === spec.runs) lines.push(...rawSeqs[rawSeqs.length - 1]!);
  let jsonl = jl(lines);
  if (spec.partial) jsonl += JSON.stringify(rec(0, "match", salt)).slice(0, 25);
  return { jsonl };
}

function check(spec: Spec): void {
  const { jsonl } = build(spec);
  const parsed = parseRecords(jsonl, spec.runs);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) return;

  // Independent computation with only findTailStart and createKeptFilter.
  const all: RecordLine[] = jsonl
    .split("\n")
    .filter((t, i, a) => t !== "" && !(i === a.length - 1 && !jsonl.endsWith("\n")))
    .map((t) => JSON.parse(t) as RecordLine);
  const { tailStart } = findTailStart(
    all.map((r) => r.idx),
    spec.runs,
  );
  const keep = createKeptFilter();
  const expected = all.slice(0, tailStart).filter((r) => keep(r));

  const actual = parsed.value.records.map((o) => {
    const { ordinal: _o, fuzzOrdinal: _f, ...rest } = o;
    return rest;
  });
  expect(actual).toEqual(expected);

  const counts = emptyCounts();
  for (const r of expected) counts[r.classification as Classification]++;
  expect(parsed.value.counts).toEqual(counts);
  expect(parsed.value.totalCalls).toBe(expected.length);
  expect(parsed.value.tail.present).toBe(all.length > tailStart);
}

describe("Property 11 (engine side): parseRecords keeps the createKeptFilter lines before tailStart", () => {
  // **Validates: Requirements 8.18, 26.9**
  it("holds for small runs (1..5)", () => {
    fc.assert(fc.property(smallSpec, check), { numRuns: NUM_RUNS });
  });

  it("holds for runs = INVARIANT_RUNS with small sequences", () => {
    fc.assert(fc.property(productionSpec, check), { numRuns: NUM_RUNS });
  });
});
