import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { loadStaticData, type SeanceReport } from "../data/static-data.ts";
import { CLASS_LABEL, CLASS_SYMBOL, type Classification } from "./ClassBadge.tsx";
import { CLASS_EXPLANATION, ReportView } from "./ReportView.tsx";

const data = loadStaticData();
const render = (report: SeanceReport): string => renderToStaticMarkup(<ReportView report={report} />);

function countOf(markup: string, cls: Classification): string {
  const m = new RegExp(`data-count="${cls}">([^<]*)<`).exec(markup);
  if (m === null) throw new Error(`no count for ${cls}`);
  return m[1]!;
}
const counts = (markup: string): string[] =>
  (["match", "reason-modernised", "exorcised", "port-bug"] as const).map((c) => countOf(markup, c));
const section = (markup: string, title: string): string => {
  const m = new RegExp(`<section aria-label="${title}">(.*?)</section>`, "s").exec(markup);
  if (m === null) throw new Error(`no section ${title}`);
  return m[1]!;
};
const items = (markup: string): number => (markup.match(/data-finding=/g) ?? []).length;

describe("ReportView verdict", () => {
  it("renders before the first count card, with function names in <code>", () => {
    const e = data.entries.find((x) => x.id === "bec")!;
    const markup = renderToStaticMarkup(<ReportView report={data.becReport} entry={e} />);
    const v = markup.indexOf('data-verdict="good"');
    expect(v).toBeGreaterThan(-1);
    expect(v).toBeLessThan(markup.indexOf("Divergence counts"));
    expect(markup).toContain("<code>batchTransfer</code>");
    expect(markup).toContain("<strong>Verdict: the 0.8 port stops the overflow that killed BeautyChain.</strong>");
    expect(markup).not.toMatch(/<h[1-6][^>]*>[^<]*Verdict/);
  });
});

describe("ReportView with the real bec report", () => {
  const markup = render(data.becReport);
  it("shows the four counts, totalCalls and firstExorcismFuzzOrdinal", () => {
    expect(counts(markup)).toEqual(["8081", "56", "184", "0"]);
    expect(markup).toContain("<span data-total-calls=\"true\">8321</span>");
    expect(markup).toContain("<span data-first-exorcism=\"true\">82</span>");
  });
  it("lists one batchTransfer exorcism with site line 257 and no port bugs", () => {
    const ex = section(markup, "Exorcisms");
    expect(items(ex)).toBe(1);
    expect(ex).toContain("<strong>batchTransfer</strong>");
    expect(ex).toContain("batchTransfer:cnt*_value (line 257)");
    expect(ex).toContain("0x83f12fec");
    expect(section(markup, "Port bugs")).toContain("No port bug findings.");
  });
});

describe("ReportView with the real bec-planted report", () => {
  const markup = render(data.plantedReport);
  it("shows the four counts, totalCalls and firstExorcismFuzzOrdinal", () => {
    expect(counts(markup)).toEqual(["7792", "52", "191", "35"]);
    expect(markup).toContain("<span data-total-calls=\"true\">8070</span>");
    expect(markup).toContain("<span data-first-exorcism=\"true\">7</span>");
  });
  it("lists one batchTransfer exorcism and one transferFrom port bug with differing fields", () => {
    const ex = section(markup, "Exorcisms");
    expect(items(ex)).toBe(1);
    expect(ex).toContain("<strong>batchTransfer</strong>");
    const pb = section(markup, "Port bugs");
    expect(items(pb)).toBe(1);
    expect(pb).toContain("<strong>transferFrom</strong>");
    const bug = data.plantedReport.portBugs[0]!;
    if (bug.classification !== "port-bug") throw new Error("expected a port-bug finding");
    expect(bug.differingFields.length).toBeGreaterThan(0);
    for (const field of bug.differingFields) {
      expect(pb).toContain(`<code>${field}</code>`);
    }
    expect(pb).toContain("approve");
  });
});

describe("ReportView class labels, symbols and explanations", () => {
  it("shows a text label, a distinct symbol and the explanation for each class", () => {
    const markup = render(data.becReport);
    const symbols = new Set(Object.values(CLASS_SYMBOL));
    expect(symbols.size).toBe(4);
    for (const cls of Object.keys(CLASS_LABEL) as Classification[]) {
      expect(markup).toContain(`${CLASS_SYMBOL[cls]}</span> ${CLASS_LABEL[cls]}`);
      expect(markup).toContain(CLASS_EXPLANATION[cls]);
    }
    expect(CLASS_EXPLANATION.match).toBe("Original and port behave the same.");
    expect(CLASS_EXPLANATION["reason-modernised"]).toBe("Both revert, with different revert data.");
    expect(CLASS_EXPLANATION.exorcised).toBe(
      "The original succeeds; the 0.8 port reverts with Panic(0x11), an arithmetic overflow check.",
    );
    expect(CLASS_EXPLANATION["port-bug"]).toBe("Any other difference between original and port.");
    expect(CLASS_LABEL["port-bug"]).toBe("port bug");
  });
});

describe("ReportView edge cases", () => {
  it("states no findings and no exorcism for an empty report", () => {
    const report: SeanceReport = {
      ...data.becReport,
      exorcisms: [],
      portBugs: [],
      firstExorcismFuzzOrdinal: null,
    };
    const markup = render(report);
    expect(markup).toContain("No exorcism findings.");
    expect(markup).toContain("No port bug findings.");
    expect(markup).toContain("No exorcism was found.");
    expect(markup).not.toContain("data-first-exorcism");
    expect(items(markup)).toBe(0);
    expect(counts(markup)).toEqual(["8081", "56", "184", "0"]);
  });

  it("marks an unshrunk finding and shows its reason", () => {
    const base = data.becReport.exorcisms[0]!;
    const { originalLength: _drop, ...rest } = base;
    const unshrunk = { ...rest, unshrunk: true, unshrunkReason: "deadline" } as typeof base;
    const markup = render({ ...data.becReport, exorcisms: [unshrunk] });
    expect(markup).toContain("not shrunk");
    expect(markup).toContain("deadline");
    expect(render(data.becReport)).not.toContain("not shrunk");
  });

  it("shows 'unattributed' for an unattributed site and for a missing site", () => {
    const base = data.becReport.exorcisms[0]!;
    const a = render({ ...data.becReport, exorcisms: [{ ...base, site: "unattributed" }] });
    expect(section(a, "Exorcisms")).toContain("<code>unattributed</code>");
    const { site: _site, ...noSite } = base;
    const b = render({ ...data.becReport, exorcisms: [noSite as typeof base] });
    expect(section(b, "Exorcisms")).toContain("<code>unattributed</code>");
  });

  it("renders preceding calls before the final call, each with function, sender, value and calldata", () => {
    const pb = data.plantedReport.portBugs[0]!;
    const pb_markup = section(render(data.plantedReport), "Port bugs");
    const calls = [...pb.precedingCalls, pb];
    expect((pb_markup.match(/class="[^"]*call[^"]*"/g) ?? []).length).toBe(calls.length);
    for (const c of calls) {
      expect(pb_markup).toContain(`<code>${c.function}</code>`);
      expect(pb_markup).toContain(c.sender);
      expect(pb_markup).toContain(c.calldata);
    }
  });
});
