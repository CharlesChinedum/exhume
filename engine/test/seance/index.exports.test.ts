import { describe, expect, it } from "vitest";
import * as seance from "../../src/seance/index.js";

/** Pins the engine surface the Worker imports from `index.ts` (Requirements 26.1, 26.2, 26.9). */
describe("seance index exports", () => {
  const functions = [
    "findTailStart",
    "createKeptFilter",
    "parseRecords",
    "plantAllowanceBug",
    "checkPlantedBugAcceptance",
    "deriveSenderLegacyBalance",
    "runPlantedBugAcceptance",
    "checkBecAcceptance",
    "validateReport",
    "parseReport",
    "serializeReport",
    "loadGraveyardInput",
    "runSeance",
    "runSeanceWithDeps",
    "createProcessRunner",
    "listInstalledSolc",
    "isSeanceErrorException",
    "isSeanceErrorCode",
  ] as const;

  it.each(functions)("exports %s as a function", (name) => {
    expect(typeof seance[name]).toBe("function");
  });

  it("exports the constants and schema the Worker reads", () => {
    expect(seance.seanceReportSchema).toBeDefined();
    expect(seance.SEANCE_ERROR_CODES).toBeDefined();
    expect(seance.INVARIANT_RUNS).toBe(256);
    expect(seance.INVARIANT_DEPTH).toBe(64);
  });
});
