import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { loadStaticData, type EntrySummary } from "../data/static-data.ts";
import { GraveyardList } from "./GraveyardList.tsx";

const NOTE = "Live séances are unavailable.";
const data = loadStaticData();

function html(entries: EntrySummary[]): string {
  return renderToStaticMarkup(<GraveyardList entries={entries} note={NOTE} />);
}

describe("GraveyardList", () => {
  const markup = html(data.entries);

  it("renders both entries with links", () => {
    expect(markup).toContain('href="/graveyard/bec"');
    expect(markup).toContain('href="/graveyard/bec-planted"');
  });

  it("renders the real counts for both entries", () => {
    for (const n of ["8081", "56", "184", "0", "7792", "52", "191", "35"]) {
      expect(markup).toContain(`>${n}</span></li>`);
    }
    expect(markup).toContain("port bug");
  });

  it("renders the planted label once and the unavailable note", () => {
    expect(markup.match(/planted-bug demonstration/g)).toHaveLength(1);
    expect(markup).toContain(NOTE);
  });

  it("shows 'no cached report' when a report is unavailable", () => {
    const first = data.entries[0]!;
    const entry: EntrySummary = {
      ...first,
      lastReport: { ...first.lastReport, available: false, counts: null },
    };
    const out = html([entry]);
    expect(out).toContain("no cached report");
    expect(out).not.toContain("<li><span class=\"class-badge");
  });
});
