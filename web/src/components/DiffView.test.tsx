import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { DiffLine } from "../diff/line-diff.ts";
import { DiffView } from "./DiffView.tsx";

const same = (n: number, prefix = "s"): DiffLine[] =>
  Array.from({ length: n }, (_, i) => ({ kind: "same", text: `${prefix}${i}` }));
// 14 unchanged, a change, 14 unchanged: each edge run hides 11 lines.
const lines: DiffLine[] = [...same(14, "a"), { kind: "remove", text: "OLD" }, { kind: "add", text: "NEW" }, ...same(14, "b")];

describe("DiffView collapsing", () => {
  it("renders a button with the hidden count for each collapsed run, and keeps the change visible", () => {
    const markup = renderToStaticMarkup(<DiffView lines={lines} />);
    expect(markup.match(/<button type="button"[^>]*aria-expanded="false"[^>]*aria-label="Show 11 unchanged lines"[^>]*>11 unchanged lines<\/button>/g)).toHaveLength(2);
    expect(markup).toContain("OLD");
    expect(markup).toContain("NEW");
    expect(markup).not.toContain(">a0<");
    expect(markup).toContain(">a11<"); // 3 context lines before the change
  });

  it("renders an expanded run without its button, and the other run stays collapsed", () => {
    const markup = renderToStaticMarkup(<DiffView lines={lines} initiallyExpanded={[0]} />);
    expect(markup).toContain(">a0<");
    expect(markup).toContain(">a10<");
    expect(markup.match(/<button/g)).toHaveLength(1);
    expect(markup).toContain('aria-label="Show 11 unchanged lines"');
  });

  it("does not collapse runs that would hide fewer than 5 lines", () => {
    // edge runs of 7 hide 4 lines
    const markup = renderToStaticMarkup(<DiffView lines={[...same(7), { kind: "add", text: "N" }, ...same(7, "z")]} />);
    expect(markup).not.toContain("<button");
  });
});
