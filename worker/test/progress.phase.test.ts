import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { phaseFromArgv, phaseFromArgvWithK, witnessIndexFromArgv, type RunPhase } from "../src/progress.js";

interface Entry {
  phase: "build" | "discovery" | "witness" | "replay";
  k?: number;
  cmd: string;
  args: string[];
}

const fixture = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../../engine/test/fixtures/argv/phases.json", import.meta.url)),
    "utf8",
  ),
) as Entry[];

describe("phaseFromArgv: engine argv fixture", () => {
  it.each(fixture.map((e) => [`${e.phase}${e.k ?? ""}`, e] as const))("%s", (_name, e) => {
    const expected: RunPhase = e.phase === "build" ? "building" : e.phase;
    expect(phaseFromArgv(e.args)).toBe(expected);
    expect(phaseFromArgvWithK(e.args)).toEqual(e.k === undefined ? { phase: expected } : { phase: expected, k: e.k });
    expect(witnessIndexFromArgv(e.args)).toBe(e.k);
  });
});

describe("phaseFromArgv: edge cases", () => {
  const cases: [string, unknown, RunPhase | undefined][] = [
    ["empty", [], undefined],
    ["unknown subcommand", ["fmt"], undefined],
    ["test without match-contract", ["test", "--offline"], undefined],
    ["match-contract with no value", ["test", "--match-contract"], undefined],
    ["unrelated pattern", ["test", "--match-contract", "^Other$"], undefined],
    ["unanchored pattern", ["test", "--match-contract", "Witness1"], undefined],
    ["Witness without number", ["test", "--match-contract", "^Witness$"], undefined],
    ["build is not first", ["--offline", "build"], undefined],
    ["pattern on build", ["build", "--match-contract", "^SeanceDiscovery$"], "building"],
    ["witness 10", ["test", "--match-contract", "^Witness10$"], "witness"],
    ["replay 10", ["test", "--match-contract", "^SeanceReplay10$"], "replay"],
    ["null", null, undefined],
    ["undefined", undefined, undefined],
    ["string", "build", undefined],
    ["object", { 0: "build" }, undefined],
    ["non-string elements", [1, null, {}], undefined],
    ["non-string pattern", ["test", "--match-contract", 5], undefined],
  ];
  it.each(cases)("%s", (_n, input, expected) => {
    expect(phaseFromArgv(input as string[])).toBe(expected);
    if (expected !== "witness" && expected !== "replay") {
      expect(witnessIndexFromArgv(input as string[])).toBeUndefined();
    }
  });
  it("extracts k 10", () => {
    expect(witnessIndexFromArgv(["test", "--match-contract", "^Witness10$"])).toBe(10);
    expect(witnessIndexFromArgv(["test", "--match-contract", "^SeanceReplay10$"])).toBe(10);
  });
});
