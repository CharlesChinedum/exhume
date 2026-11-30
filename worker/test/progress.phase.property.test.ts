import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
// buildForgeArgs is exported from runner.ts but not re-exported from the engine's index.ts.
import { buildForgeArgs, type Phase } from "../../engine/src/seance/runner.js";
import { phaseFromArgv, phaseFromArgvWithK, type RunPhase } from "../src/progress.js";

// Feature: seance-worker, Property 1: argv-to-phase mapping is total and correct
// **Validates: Requirements 8.16, 26.4**

const NUM_RUNS = 300;
const REGEN =
  "engine argv shape changed: regenerate engine/test/fixtures/argv/phases.json and update phaseFromArgv in worker/src/progress.ts";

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

const toPhase = (p: Entry["phase"]): RunPhase => (p === "build" ? "building" : p);

function forgeArgs(phase: Phase, fuzzSeed?: string): string[] {
  const r = buildForgeArgs(phase, fuzzSeed === undefined ? {} : { fuzzSeed });
  if (!r.ok) throw new Error(`buildForgeArgs failed: ${r.error.message}`);
  return r.value.args;
}

const kArb = fc.integer({ min: 1, max: 10 });
const seedArb = fc.option(fc.string(), { nil: undefined });

describe("Property 1: argv-to-phase mapping", () => {
  it("never throws for arbitrary string arrays", () => {
    fc.assert(
      fc.property(fc.array(fc.string()), (argv) => {
        phaseFromArgv(argv);
        phaseFromArgvWithK(argv);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("never throws for arbitrary values, including non-string elements", () => {
    fc.assert(
      fc.property(fc.oneof(fc.array(fc.anything()), fc.anything()), (argv) => {
        phaseFromArgv(argv as string[]);
        phaseFromArgvWithK(argv as string[]);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("maps the engine fixture to building, discovery, witness, replay in order", () => {
    const phases: RunPhase[] = [];
    for (const e of fixture) {
      const got = phaseFromArgv(e.args);
      expect(got, `${e.phase}${e.k ?? ""}: ${REGEN}`).toBe(toPhase(e.phase));
      expect(phaseFromArgvWithK(e.args), `${e.phase}${e.k ?? ""}: ${REGEN}`).toEqual(
        e.k === undefined ? { phase: toPhase(e.phase) } : { phase: toPhase(e.phase), k: e.k },
      );
      if (got) phases.push(got);
    }
    const firstOfEach = (["building", "discovery", "witness", "replay"] as const).map((p) => phases.indexOf(p));
    expect(firstOfEach.every((i) => i >= 0), REGEN).toBe(true);
    expect([...firstOfEach].sort((a, b) => a - b)).toEqual(firstOfEach);
  });

  it("matches the fixture argv exactly for buildForgeArgs with seed 42 (contract)", () => {
    for (const e of fixture) {
      const phase: Phase =
        e.phase === "build"
          ? { kind: "build" }
          : e.phase === "discovery"
            ? { kind: "discovery" }
            : { kind: e.phase, k: e.k as number };
      expect(forgeArgs(phase, e.phase === "build" ? undefined : "42"), REGEN).toEqual(e.args);
    }
  });

  it("maps buildForgeArgs output to the matching phase and k, with and without --fuzz-seed", () => {
    fc.assert(
      fc.property(kArb, seedArb, (k, seed) => {
        expect(phaseFromArgvWithK(forgeArgs({ kind: "build" }, seed)), REGEN).toEqual({ phase: "building" });
        expect(phaseFromArgvWithK(forgeArgs({ kind: "discovery" }, seed)), REGEN).toEqual({ phase: "discovery" });
        expect(phaseFromArgvWithK(forgeArgs({ kind: "witness", k }, seed)), REGEN).toEqual({ phase: "witness", k });
        expect(phaseFromArgvWithK(forgeArgs({ kind: "replay", k }, seed)), REGEN).toEqual({ phase: "replay", k });
        expect(phaseFromArgv(forgeArgs({ kind: "witness", k }, seed))).toBe("witness");
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("returns undefined when the first element is not build or test", () => {
    fc.assert(
      fc.property(
        fc.string().filter((s) => s !== "build" && s !== "test"),
        kArb,
        (first, k) => {
          const rest = forgeArgs({ kind: "witness", k }, "1").slice(1);
          expect(phaseFromArgv([first, ...rest])).toBeUndefined();
          expect(phaseFromArgv([first, "--match-contract", "^SeanceDiscovery$"])).toBeUndefined();
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("returns undefined for look-alike --match-contract values", () => {
    const lookalikes = fc.oneof(
      kArb.chain((k) =>
        fc.constantFrom(
          `^Witness${k}$x`,
          `x^Witness${k}$`,
          `Witness${k}`,
          `^Witness${k}`,
          `Witness${k}$`,
          `^witness${k}$`,
          `^Witness${k}$|^Witness${k}$`,
          `^SeanceReplay${k}$x`,
          `^seancereplay${k}$`,
          `SeanceReplay${k}`,
          `^SeanceReplay${k}`,
        ),
      ),
      fc.constantFrom(
        "^Witness$",
        "^SeanceReplay$",
        "^Witness-1$",
        "^SeanceReplayX$",
        "^SeanceDiscovery",
        "SeanceDiscovery",
        "^SeanceDiscovery$x",
        "^seancediscovery$",
        "",
      ),
    );
    fc.assert(
      fc.property(lookalikes, seedArb, (pattern, seed) => {
        const seedArgs = seed === undefined ? [] : ["--fuzz-seed", seed];
        expect(phaseFromArgv(["test", "--offline", "--json", "--match-contract", pattern, ...seedArgs])).toBeUndefined();
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("returns undefined for test argv without a match-contract value", () => {
    expect(phaseFromArgv(["test"])).toBeUndefined();
    expect(phaseFromArgv(["test", "--match-contract"])).toBeUndefined();
    expect(phaseFromArgv([])).toBeUndefined();
  });
});
