import { describe, expect, it } from "vitest";
import { loadStaticData, type SeanceReport } from "../data/static-data.ts";
import { verdictFor, verdictLineText, type VerdictEntry } from "./verdict.ts";

const data = loadStaticData();
const entryOf = (id: string): VerdictEntry => {
  const e = data.entries.find((x) => x.id === id)!;
  return { name: e.name, causeOfDeath: e.causeOfDeath, plantedBugDemonstration: e.plantedBugDemonstration };
};
const text = (r: SeanceReport, e?: VerdictEntry): string[] => verdictFor(r, e).detail.map(verdictLineText);

describe("verdictFor", () => {
  it("bec: good, names batchTransfer, 184 calls, 0 port bugs, killed BeautyChain", () => {
    const v = verdictFor(data.becReport, entryOf("bec"));
    expect(v.tone).toBe("good");
    expect(v.headline).toBe("Verdict: the 0.8 port stops the overflow that killed BeautyChain.");
    expect(text(data.becReport, entryOf("bec"))).toEqual([
      "The original overflow in `batchTransfer` was reproduced, and the port reverts on every attempt (184 calls).",
      "No other behaviour changed (0 port bugs).",
    ]);
  });

  it("bec-planted: bad, transferFrom with state.allowance, and the still-stopped overflow", () => {
    const v = verdictFor(data.plantedReport, entryOf("bec-planted"));
    expect(v.tone).toBe("bad");
    expect(v.headline).toBe("Verdict: the séance caught a bug in the port.");
    const lines = v.detail.map(verdictLineText);
    expect(lines[0]).toBe(
      "`transferFrom` behaves differently from the original: the allowance is not reduced, in 35 calls.",
    );
    expect(lines[1]).toBe("The overflow in `batchTransfer` is still stopped by 0.8 (191 calls).");
  });

  it("omits the killed clause without an entry and for a planted entry", () => {
    expect(verdictFor(data.becReport).headline).toBe("Verdict: the 0.8 port stops the overflow.");
    const exorcismOnly: SeanceReport = {
      ...data.becReport,
    };
    expect(verdictFor(exorcismOnly, entryOf("bec-planted")).headline).toBe(
      "Verdict: the 0.8 port stops the overflow.",
    );
  });

  it("neutral for an all-match report, with a thousands separator", () => {
    const r: SeanceReport = {
      ...data.becReport,
      totalCalls: 8321,
      counts: { match: 8321, "reason-modernised": 0, exorcised: 0, "port-bug": 0 },
      exorcisms: [],
      portBugs: [],
    };
    const v = verdictFor(r, entryOf("bec"));
    expect(v.tone).toBe("neutral");
    expect(v.headline).toBe("Verdict: no difference found; the port behaves like the original.");
    expect(v.detail.map(verdictLineText)).toEqual(["8,321 calls compared."]);
  });

  it("does not throw when findings are empty despite non-zero counts, or differingFields is missing", () => {
    const noFindings: SeanceReport = { ...data.plantedReport, exorcisms: [], portBugs: [] };
    const v = verdictFor(noFindings);
    expect(v.tone).toBe("bad");
    expect(v.detail.map(verdictLineText)).toEqual([
      "The port behaves differently from the original in 35 calls.",
      "The overflow is still stopped by 0.8 (191 calls).",
    ]);
    const goodNoFindings = verdictFor({ ...data.becReport, exorcisms: [] });
    expect(goodNoFindings.tone).toBe("good");
    expect(verdictLineText(goodNoFindings.detail[0]!)).toBe(
      "The original overflow was reproduced, and the port reverts on every attempt (184 calls).",
    );
    const bug = { ...data.plantedReport.portBugs[0]! } as Record<string, unknown>;
    delete bug.differingFields;
    const noFields = verdictFor({ ...data.plantedReport, portBugs: [bug as never] });
    expect(verdictLineText(noFields.detail[0]!)).toBe("`transferFrom` behaves differently from the original, in 35 calls.");
  });

  describe("field phrases", () => {
    const base = data.plantedReport.portBugs[0]!;
    const line = (differingFields: string[], legacy?: Record<string, string>, port?: Record<string, string>): string => {
      const bug = {
        ...base,
        differingFields,
        legacy: { ...base.legacy, stateFields: legacy ?? {} },
        port: { ...base.port, stateFields: port ?? {} },
      } as never;
      return verdictLineText(verdictFor({ ...data.plantedReport, portBugs: [bug] }).detail[0]!);
    };
    const pre = "`transferFrom` behaves differently from the original: ";

    it("maps each known prefix", () => {
      expect(line(["state.balance(1)"])).toBe(`${pre}a balance differs, in 35 calls.`);
      expect(line(["state.totalSupply"])).toBe(`${pre}the total supply differs, in 35 calls.`);
      expect(line(["state.owner"])).toBe(`${pre}the owner differs, in 35 calls.`);
      expect(line(["state.paused"])).toBe(`${pre}the paused flag differs, in 35 calls.`);
    });

    it("keeps unknown keys as code and joins with commas", () => {
      const v = verdictFor({
        ...data.plantedReport,
        portBugs: [{ ...base, differingFields: ["state.owner", "returnData"] } as never],
      });
      expect(v.detail[0]).toContainEqual({ code: "returnData" });
      expect(verdictLineText(v.detail[0]!)).toBe(`${pre}the owner differs, \`returnData\`, in 35 calls.`);
    });

    it("deduplicates identical phrases", () => {
      expect(line(["state.balance(1)", "state.balance(2)"])).toBe(`${pre}a balance differs, in 35 calls.`);
    });

    it("allowance direction: higher port -> not reduced; lower or equal -> differs", () => {
      const k = "allowance(3,0)";
      expect(line(["state.allowance(3,0)"], { [k]: "0x10" }, { [k]: "0x20" })).toContain("the allowance is not reduced");
      expect(line(["state.allowance(3,0)"], { [k]: "0x20" }, { [k]: "0x10" })).toContain("the allowance differs");
      expect(line(["state.allowance(3,0)"], { [k]: "0x10" }, { [k]: "0x10" })).toContain("the allowance differs");
      expect(line(["state.allowance(3,0)"])).toContain("the allowance differs");
    });
  });
});
