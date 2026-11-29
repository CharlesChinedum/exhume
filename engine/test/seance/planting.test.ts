/**
 * Task 3.1: `plantAllowanceBug` in engine/src (Requirements 2.2, 2.3, 26.2).
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { listInstalledSolc } from "../../src/seance/bytecode.js";
import { ALLOWANCE_DECREMENT, plantAllowanceBug } from "../../src/seance/planting.js";
import { ENGINE } from "./template-project.js";

const GOLDEN_PATH = join(resolve(ENGINE, "../graveyard"), "bec", "port.golden.sol");
const GOLDEN = readFileSync(GOLDEN_PATH, "utf8");

describe("plantAllowanceBug", () => {
  it("removes exactly the allowance decrement and leaves every other byte alone", () => {
    const planted = plantAllowanceBug(GOLDEN);
    const lines = GOLDEN.split("\n");
    const i = lines.findIndex((l) => l.includes(ALLOWANCE_DECREMENT));
    expect(i).toBeGreaterThan(0);
    expect(planted).toBe([...lines.slice(0, i), ...lines.slice(i + 1)].join("\n"));
    expect(planted).not.toContain(ALLOWANCE_DECREMENT);
    expect(planted.length).toBe(GOLDEN.length - (lines[i]!.length + 1));
  });

  it("yields the golden text minus the one decrement line, compared line by line", () => {
    const planted = plantAllowanceBug(GOLDEN).split("\n");
    const golden = GOLDEN.split("\n");
    const removed = golden.filter((l) => l.includes(ALLOWANCE_DECREMENT));
    expect(removed).toHaveLength(1);
    expect(planted).toHaveLength(golden.length - 1);
    const i = golden.indexOf(removed[0]!);
    for (let n = 0; n < planted.length; n++) expect(planted[n]).toBe(golden[n < i ? n : n + 1]);
  });

  it("throws when the pattern is missing or appears twice", () => {
    expect(() => plantAllowanceBug("contract A {}")).toThrow(/found 0/);
    expect(() => plantAllowanceBug(GOLDEN + "\n    " + ALLOWANCE_DECREMENT + "\n")).toThrow(/found 2/);
    expect(() => plantAllowanceBug(plantAllowanceBug(GOLDEN))).toThrow(/found 0/);
  });

  it("does not modify the golden file", () => {
    const before = readFileSync(GOLDEN_PATH);
    plantAllowanceBug(GOLDEN);
    expect(readFileSync(GOLDEN_PATH).equals(before)).toBe(true);
  });
});

const solcs = listInstalledSolc();
const compileSkip =
  spawnSync("forge", ["--version"]).status !== 0 ? "forge is not on PATH" : !solcs.includes("0.8.28") ? "solc 0.8.28 is not installed" : "";
describe.skipIf(compileSkip !== "")(`planted source compiles (skipped: ${compileSkip})`, () => {
  it("compiles under solc 0.8.28", () => {
    const dir = mkdtempSync(join(tmpdir(), "exhume-planted-compile-"));
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/Port.sol"), plantAllowanceBug(GOLDEN));
    writeFileSync(join(dir, "foundry.toml"), `[profile.default]\nsolc = "0.8.28"\nsrc = "src"\nout = "out"\ncache_path = "cache"\noffline = true\n`);
    const r = spawnSync("forge", ["build", "--root", dir], { encoding: "utf8" });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  }, 120_000);
});
