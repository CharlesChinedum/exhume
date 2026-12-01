import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { loadStaticData, type EntrySummary } from "../data/static-data.ts";
import { LIVE_NOTE, LiveGraveyardView, UNAVAILABLE_NOTE } from "./LiveGraveyard.tsx";

const data = loadStaticData();
const [bec, planted] = data.entries as [EntrySummary, EntrySummary];
const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/'/g, "&#x27;");
const view = (live: EntrySummary[] | null): string =>
  renderToStaticMarkup(<LiveGraveyardView staticEntries={data.entries} live={live} />);

describe("LiveGraveyardView", () => {
  it("shows server entries in the returned order with the live note, replacing the static ones", () => {
    const serverPlanted: EntrySummary = {
      ...planted,
      lastReport: { ...planted.lastReport, counts: { match: 1001, "reason-modernised": 2, exorcised: 3, "port-bug": 4 } },
    };
    const serverBec: EntrySummary = { ...bec, lastReport: { ...bec.lastReport, available: false, counts: null } };
    const out = view([serverPlanted, serverBec]);
    expect(out.indexOf("/graveyard/bec-planted")).toBeGreaterThan(-1);
    expect(out.indexOf("/graveyard/bec-planted")).toBeLessThan(out.indexOf('/graveyard/bec"'));
    expect(out).toContain(">1001</span></li>");
    expect(out).not.toContain(">7792</span></li>");
    expect(out).not.toContain(">8081</span></li>");
    expect(out).toContain("no cached report");
    expect(out).toContain(esc(LIVE_NOTE));
    expect(out).not.toContain(esc(UNAVAILABLE_NOTE));
  });

  it("shows only the entries the server returned", () => {
    const out = view([bec]);
    expect(out).toContain('href="/graveyard/bec"');
    expect(out).not.toContain("/graveyard/bec-planted");
  });

  it("falls back to the two static entries and the unavailable note", () => {
    const out = view(null);
    expect(out).toContain('href="/graveyard/bec"');
    expect(out).toContain('href="/graveyard/bec-planted"');
    expect(out).toContain(">8081</span></li>");
    expect(out).toContain(esc(UNAVAILABLE_NOTE));
    expect(out).not.toContain(esc(LIVE_NOTE));
  });
});
