import { readFileSync } from "node:fs";
import path from "node:path";
import Ajv2020Module from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import fc from "fast-check";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Finding, SeanceReport } from "../../../engine/src/seance/types.ts";
import { ReportView } from "./ReportView.tsx";

type Ajv2020Ctor = new (opts: object) => { compile(schema: object): ValidateFunction };

function makeValidator(): ValidateFunction {
  const file = path.resolve(
    process.cwd(),
    "..",
    "engine",
    "src",
    "seance",
    "schemas",
    "seance-report.schema.json",
  );
  const schema = JSON.parse(readFileSync(file, "utf8")) as object;
  const mod: unknown = Ajv2020Module;
  const Ctor = (typeof mod === "function" ? mod : (mod as { default: unknown }).default) as Ajv2020Ctor;
  return new Ctor({ allErrors: true, strict: true, strictRequired: true }).compile(schema);
}

const validate = makeValidator();

// ---------------------------------------------------------------------------
// Generators
// ---------------------------------------------------------------------------

const hexDigits = fc.constantFrom(..."0123456789abcdefABCDEF".split(""));
const hex = fc
  .array(fc.tuple(hexDigits, hexDigits), { maxLength: 40 })
  .map((bytes) => "0x" + bytes.map(([a, b]) => a + b).join(""));
const address = fc.array(hexDigits, { minLength: 40, maxLength: 40 }).map((d) => "0x" + d.join(""));
const wei = fc.bigInt({ min: 0n, max: 2n ** 256n }).map((n) => n.toString());
const ident = fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_]{0,15}$/);
const nat = fc.nat({ max: 100_000 });

const precedingCall = fc.record({
  function: ident,
  calldata: hex,
  sender: address,
  value: wei,
});

const site = fc.oneof(
  fc.constant("unattributed" as const),
  fc.record({
    id: fc.stringMatching(/^[A-Za-z_][A-Za-z0-9_:*]{0,19}$/),
    location: fc.record({
      file: fc.stringMatching(/^[A-Za-z0-9_.\/]{1,20}$/),
      line: fc.integer({ min: 1, max: 5000 }),
      column: fc.integer({ min: 1, max: 200 }),
    }),
  }),
);

const normLog = fc.record({
  emitter: fc.oneof(fc.constant("SELF"), address),
  topics: fc.array(hex, { maxLength: 3 }),
  data: hex,
});

const callRecord = fc.record(
  {
    success: fc.boolean(),
    data: hex,
    logs: fc.array(normLog, { maxLength: 2 }),
    stateHash: hex,
    stateFields: fc.dictionary(ident, fc.string({ maxLength: 12 }), { maxKeys: 3 }),
  },
  { requiredKeys: ["success", "data", "logs", "stateHash"] },
);

const unshrunkReason = fc.constantFrom(
  "witness-not-failed",
  "replay-mismatch",
  "witness-cap",
  "deadline",
  "setup",
) as fc.Arbitrary<"witness-not-failed" | "replay-mismatch" | "witness-cap" | "deadline" | "setup">;

const findingBase = fc.record({
  function: ident,
  calldata: hex,
  sender: address,
  value: wei,
  precedingCalls: fc.array(precedingCall, { maxLength: 4 }),
});

/** Shrunk (originalLength) or unshrunk (unshrunk + unshrunkReason); `site` present, absent or "unattributed". */
const shrinkPart = fc.oneof(
  fc.record({ originalLength: nat }),
  fc.record({ unshrunk: fc.constant(true as const), unshrunkReason }),
);
const sitePart = fc.oneof(fc.constant({}), fc.record({ site }));

const exorcisedFinding: fc.Arbitrary<Finding> = fc
  .tuple(findingBase, shrinkPart, sitePart)
  .map(([base, shrink, s]) => ({ ...base, ...shrink, ...s, classification: "exorcised" as const }) as Finding);

const portBugFinding: fc.Arbitrary<Finding> = fc
  .tuple(
    findingBase,
    shrinkPart,
    sitePart,
    fc.record({
      legacy: callRecord,
      port: callRecord,
      differingFields: fc.array(ident, { maxLength: 4 }),
    }),
  )
  .map(([base, shrink, s, bug]) => ({ ...base, ...shrink, ...s, ...bug, classification: "port-bug" as const }) as Finding);

const counts = fc.record({
  match: nat,
  "reason-modernised": nat,
  exorcised: nat,
  "port-bug": nat,
});

const skippedFunctions = fc
  .uniqueArray(ident, { maxLength: 3 })
  .map((names) => [...names].sort().map((name) => ({ name, reason: "stack" as const })));

const seanceReport: fc.Arbitrary<SeanceReport> = fc
  .record({
    contract: ident,
    seed: fc.string({ maxLength: 20 }),
    runs: nat,
    depth: nat,
    counts,
    taintedCalls: nat,
    setupCalls: nat,
    firstExorcismFuzzOrdinal: fc.option(fc.integer({ min: 1, max: 100_000 }), { nil: null }),
    exorcisms: fc.array(exorcisedFinding, { maxLength: 4 }),
    portBugs: fc.array(portBugFinding, { maxLength: 4 }),
    sequenceResults: fc.record({
      total: nat,
      endedExorcised: nat,
      exorcisedAtIndex: fc.array(nat, { maxLength: 5 }),
    }),
    shrinking: fc.record({
      witnessCap: fc.constant(10 as const),
      pairsFound: nat,
      pairsSetup: nat,
      pairsShrunk: nat,
      pairsUnshrunk: nat,
      pairsOverCap: nat,
      deadlineReached: fc.boolean(),
    }),
    unreachableSites: fc.array(ident, { maxLength: 4 }),
    skippedFunctions,
  })
  .map((r) => ({
    schemaVersion: "1" as const,
    ...r,
    totalCalls: r.counts.match + r.counts["reason-modernised"] + r.counts.exorcised + r.counts["port-bug"],
  }));

// ---------------------------------------------------------------------------

function renderedCounts(markup: string): string[] {
  return (["match", "reason-modernised", "exorcised", "port-bug"] as const).map((cls) => {
    const m = new RegExp(`data-count="${cls}">([^<]*)<`).exec(markup);
    if (m === null) throw new Error(`no rendered count for ${cls}`);
    return m[1]!;
  });
}

describe("ReportView properties", () => {
  // Feature: web-ui, Property 2: Report_View renders any schema-valid report without error
  // **Validates: Requirements 4.10**
  it("renders any schema-valid report without error and shows its four counts", () => {
    fc.assert(
      fc.property(seanceReport, (report) => {
        // The generator must produce reports the Report_Schema accepts.
        expect(validate(report), JSON.stringify(validate.errors)).toBe(true);

        let markup = "";
        expect(() => {
          markup = renderToStaticMarkup(<ReportView report={report} />);
        }).not.toThrow();

        expect(renderedCounts(markup)).toEqual([
          String(report.counts.match),
          String(report.counts["reason-modernised"]),
          String(report.counts.exorcised),
          String(report.counts["port-bug"]),
        ]);
      }),
      { numRuns: 200 },
    );
  });
});
