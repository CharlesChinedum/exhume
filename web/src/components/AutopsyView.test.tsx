import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { loadStaticData, type AutopsyFile } from "../data/static-data.ts";
import { AutopsyView, operandLabel } from "./AutopsyView.tsx";

const data = loadStaticData();
const lineNumbers = (markup: string): number[] =>
  [...markup.matchAll(/<span class="[^"]*number[^"]*" aria-hidden="true">(\d+)<\/span>/g)].map((m) => Number(m[1]));
const buttons = (markup: string): string[] => [...markup.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) => m[1] ?? "");

describe("AutopsyView source window", () => {
  it("shows lines 245 to 269 with a button above and one below", () => {
    const markup = renderToStaticMarkup(<AutopsyView autopsy={data.autopsy} legacySource={data.legacySource} />);
    const nums = lineNumbers(markup);
    expect(nums[0]).toBe(245);
    expect(nums.at(-1)).toBe(269);
    expect(nums).toHaveLength(25);
    expect(buttons(markup)).toEqual(["Show 244 lines above", "Show 30 lines below"]);
    expect(markup.match(/<button type="button"[^>]*aria-expanded="false"[^>]*>Show 244 lines above<\/button>/g)).toHaveLength(1);
    expect(markup).not.toContain("aria-label=\"Show");
    expect(markup).toContain('role="region" aria-label="Legacy source" tabindex="0"');
  });

  it("keeps line numbers aria-hidden", () => {
    const markup = renderToStaticMarkup(<AutopsyView autopsy={data.autopsy} legacySource={data.legacySource} />);
    expect(markup.match(/aria-hidden="true">\d+<\/span>/g)).toHaveLength(25);
  });

  it("initiallyExpanded shows every line and no buttons", () => {
    const markup = renderToStaticMarkup(
      <AutopsyView autopsy={data.autopsy} legacySource={data.legacySource} initiallyExpanded={["above", "below"]} />,
    );
    expect(lineNumbers(markup)).toEqual(Array.from({ length: 299 }, (_, i) => i + 1));
    expect(buttons(markup)).toEqual([]);
    expect(markup).toContain('data-reveal-start="above"');
    expect(markup).toContain('data-reveal-start="below"');
  });

  it("expanding one side leaves the other button", () => {
    const markup = renderToStaticMarkup(
      <AutopsyView autopsy={data.autopsy} legacySource={data.legacySource} initiallyExpanded={["above"]} />,
    );
    expect(buttons(markup)).toEqual(["Show 30 lines below"]);
    expect(lineNumbers(markup)[0]).toBe(1);
  });

  it("has no button when nothing is hidden, and a singular label for one hidden line", () => {
    const src = Array.from({ length: 40 }, (_, i) => `l${i + 1}`).join("\n");
    const site = (line: number) => ({ ...data.autopsy.sites[0]!, location: { ...data.autopsy.sites[0]!.location, line } });
    const make = (line: number): AutopsyFile => ({ ...data.autopsy, sites: [site(line)] });
    const short = src.split("\n").slice(0, 25).join("\n");
    expect(buttons(renderToStaticMarkup(<AutopsyView autopsy={make(13)} legacySource={short} />))).toEqual([]);
    // flagged line 14: window 2..26, so line 1 above and 14 below
    expect(buttons(renderToStaticMarkup(<AutopsyView autopsy={make(14)} legacySource={src} />))).toEqual([
      "Show 1 line above",
      "Show 14 lines below",
    ]);
  });
});

describe("AutopsyView operands", () => {
  const operandRows = (markup: string): string[] => {
    const list = /<ul[^>]*aria-label="Operands"[^>]*>(.*?)<\/ul>/.exec(markup)?.[1] ?? "";
    return [...list.matchAll(/<li>(.*?)<\/li>/g)].map((m) => (m[1] ?? "").replace(/<[^>]+>/g, ""));
  };

  it("real autopsy: arrayLength shows name.length with its type, param shows the bare name", () => {
    const markup = renderToStaticMarkup(<AutopsyView autopsy={data.autopsy} legacySource={data.legacySource} />);
    expect(data.autopsy.sites[0]!.operands.map((o) => o.kind)).toEqual(["arrayLength", "param"]);
    expect(operandRows(markup)).toEqual(["_receivers.length: uint256", "_value: uint256"]);
  });

  it("operandLabel: param and other kinds keep the bare name", () => {
    expect(operandLabel({ kind: "arrayLength", name: "_receivers" })).toBe("_receivers.length");
    expect(operandLabel({ kind: "param", name: "_value" })).toBe("_value");
    expect(operandLabel({ kind: "unknown", name: "x" })).toBe("x");
  });
});
