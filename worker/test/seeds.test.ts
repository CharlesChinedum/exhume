/**
 * Seed validation test (task 14.2). The image build's `bundle` stage runs it (task 24.1).
 * Paths default to the repository layout; `SEED_TEST_GRAVEYARD_DIR` and `SEED_TEST_SEEDS_DIR`
 * override them for the Docker layout (/app/graveyard and /app/seeds).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { SeanceReport } from "../../engine/src/seance/index.js";
import { makeSeedCheck, validateSeed } from "../src/seeds.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const graveyardDir = process.env["SEED_TEST_GRAVEYARD_DIR"] ?? path.resolve(here, "../../graveyard");
const seedsDir = process.env["SEED_TEST_SEEDS_DIR"] ?? path.resolve(here, "../seeds");

const load = (file: string): SeanceReport => JSON.parse(readFileSync(file, "utf8")) as SeanceReport;
const bec = (): SeanceReport => load(path.join(graveyardDir, "bec", "seance-report.json"));
const planted = (): SeanceReport => load(path.join(seedsDir, "bec-planted.json"));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Mut = any;

describe("seed validation", () => {
  it("accepts the bec seed", () => {
    expect(validateSeed("bec", bec())).toEqual([]);
  });

  it("accepts the bec-planted seed", () => {
    expect(validateSeed("bec-planted", planted())).toEqual([]);
  });

  it("makeSeedCheck returns the same result", () => {
    expect(makeSeedCheck()("bec", bec())).toEqual([]);
  });

  it("rejects a bec report with a port-bug count of 1", () => {
    const r: Mut = bec();
    r.counts["port-bug"] = 1;
    r.counts.match -= 1;
    expect(validateSeed("bec", r)).not.toEqual([]);
  });

  it("rejects a bec report with an unshrunk finding", () => {
    const r: Mut = bec();
    const f = r.exorcisms.find((x: Mut) => x.function === "batchTransfer");
    delete f.originalLength;
    f.unshrunkReason = "tampered";
    expect(validateSeed("bec", r)).not.toEqual([]);
  });

  it.each([2001, null])("rejects a bec report with firstExorcismFuzzOrdinal %s", (v) => {
    const r: Mut = bec();
    r.firstExorcismFuzzOrdinal = v;
    expect(validateSeed("bec", r)).not.toEqual([]);
  });

  it("rejects a bec report whose counts do not sum to totalCalls", () => {
    const r: Mut = bec();
    r.counts.match += 1;
    expect(validateSeed("bec", r)).not.toEqual([]);
  });

  it("rejects a planted seed without the transferFrom finding", () => {
    const r: Mut = planted();
    r.portBugs = r.portBugs.filter((f: Mut) => f.function !== "transferFrom");
    expect(validateSeed("bec-planted", r)).not.toEqual([]);
  });

  it("rejects a planted seed with 4 preceding calls", () => {
    const r: Mut = planted();
    const f = r.portBugs.find((x: Mut) => x.function === "transferFrom");
    const call = f.precedingCalls[0];
    f.precedingCalls = [call, call, call, call];
    expect(validateSeed("bec-planted", r)).not.toEqual([]);
  });

  it("rejects a planted seed without an allowance field", () => {
    const r: Mut = planted();
    for (const f of r.portBugs) f.differingFields = f.differingFields.filter((k: string) => !k.startsWith("state.allowance("));
    expect(validateSeed("bec-planted", r)).not.toEqual([]);
  });

  it("returns a failure for an unknown entry id", () => {
    expect(validateSeed("nope", bec())).not.toEqual([]);
  });
});
