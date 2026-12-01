import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type NumberedLine, numberLines, planDiff, toBlocks } from "./diff-plan.ts";
import { type DiffLine, lineDiff } from "./line-diff.ts";

const same = (n: number): DiffLine[] => Array.from({ length: n }, (_, i) => ({ kind: "same", text: `s${i}` }));
const add: DiffLine = { kind: "add", text: "+x" };
const remove: DiffLine = { kind: "remove", text: "-x" };
const flat = (plan: ReturnType<typeof planDiff>): NumberedLine[] => plan.flatMap((s) => s.lines);
const hidden = (plan: ReturnType<typeof planDiff>) => plan.filter((s) => s.type === "hidden");

describe("numberLines", () => {
  it("numbers old and new sides independently", () => {
    const out = numberLines([
      { kind: "same", text: "a" },
      { kind: "remove", text: "b" },
      { kind: "add", text: "c" },
      { kind: "same", text: "d" },
    ]);
    expect(out.map((l) => [l.oldNo, l.newNo])).toEqual([
      [1, 1],
      [2, null],
      [null, 2],
      [3, 3],
    ]);
  });
});

describe("planDiff", () => {
  const shape = (plan: ReturnType<typeof planDiff>) =>
    plan.map((s) => (s.type === "hidden" ? `H${s.lines.length}` : s.lines.length));

  it("interior run: collapses only from 11 lines (hides L-6 >= 5), keeping 3 context lines each side", () => {
    expect(hidden(planDiff(numberLines([add, ...same(10), remove])))).toEqual([]);
    for (const n of [11, 12, 20]) {
      const plan = planDiff(numberLines([add, ...same(n), remove]));
      const h = hidden(plan);
      expect(h).toHaveLength(1);
      expect(h[0]!.lines).toHaveLength(n - 6);
      expect(h[0]!.lines.map((l) => l.text)).toEqual(same(n).slice(3, n - 3).map((l) => l.text));
      expect(shape(plan)).toEqual([4, `H${n - 6}`, 4]);
    }
  });

  it("edge run: collapses only from 8 lines (hides L-3 >= 5), with context on the bordering side only", () => {
    expect(hidden(planDiff(numberLines([...same(7), add])))).toEqual([]);
    expect(hidden(planDiff(numberLines([add, ...same(7)])))).toEqual([]);
    expect(shape(planDiff(numberLines([...same(8), add])))).toEqual(["H5", 4]);
    expect(shape(planDiff(numberLines([add, ...same(8)])))).toEqual([4, "H5"]);
    expect(shape(planDiff(numberLines([...same(10), add])))).toEqual(["H7", 4]);
    expect(shape(planDiff(numberLines([add, ...same(10)])))).toEqual([4, "H7"]);
  });

  it("isolated run (no change): collapses only from 5 lines, hiding all of them", () => {
    for (const n of [0, 1, 4]) expect(hidden(planDiff(numberLines(same(n))))).toEqual([]);
    for (const n of [5, 7]) {
      const plan = planDiff(numberLines(same(n)));
      expect(plan).toHaveLength(1);
      expect(plan[0]).toMatchObject({ type: "hidden", id: 0 });
      expect(plan[0]!.lines).toHaveLength(n);
    }
  });

  it("never hides a changed line and numbers hidden segments in order", () => {
    const plan = planDiff(numberLines([...same(11), remove, ...same(13), add, ...same(11)]));
    expect(hidden(plan).map((s) => (s as { id: number }).id)).toEqual([0, 1, 2]);
    for (const s of hidden(plan)) expect(s.lines.every((l) => l.kind === "same")).toBe(true);
  });

  // Property: reconstruction holds over the plan.
  it("visible plus hidden lines in order give back the diff; expanding reveals exactly the hidden lines", () => {
    const lineArb = fc.constantFrom("a", "b", "c", "d", "e", "f", "g", "h");
    fc.assert(
      fc.property(fc.array(lineArb, { maxLength: 40 }), fc.array(fc.nat({ max: 39 }), { maxLength: 4 }), (base, edits) => {
        const next: string[] = base.filter((_, i) => !edits.includes(i));
        if (edits.length > 0) next.push("new");
        const diff = lineDiff(base.join("\n"), next.join("\n"));
        const numbered = numberLines(diff);
        const plan = planDiff(numbered);
        expect(flat(plan)).toEqual(numbered);
        // changes are never hidden
        for (const s of hidden(plan)) expect(s.lines.every((l) => l.kind === "same")).toBe(true);
        // expanding everything yields every line, in order
        const all = new Set(hidden(plan).map((s) => (s as { id: number }).id));
        const blocks = toBlocks(plan, all);
        expect(blocks.some((b) => b.type === "collapsed")).toBe(false);
        const oldOut = blocks.flatMap((b) =>
          b.type === "same" ? [b.line.text] : b.type === "change" ? b.removes.map((l) => l.text) : [],
        );
        // old side (same + removes) is preserved and ordered
        expect(oldOut).toEqual(diff.filter((d) => d.kind !== "add").map((d) => d.text));
      }),
      { numRuns: 100 },
    );
  });

  it("expanding one run shows exactly its hidden lines in order and leaves the others collapsed", () => {
    const plan = planDiff(numberLines([...same(14), add, ...same(14)]));
    const [first, second] = hidden(plan) as { id: number; lines: NumberedLine[] }[];
    const blocks = toBlocks(plan, new Set([first!.id]));
    const collapsed = blocks.filter((b) => b.type === "collapsed");
    expect(collapsed).toHaveLength(1);
    expect(collapsed[0]).toMatchObject({ id: second!.id });
    const shownSame = blocks.flatMap((b) => (b.type === "same" ? [b.line] : []));
    const firstIdx = shownSame.findIndex((l) => l === first!.lines[0]);
    expect(shownSame.slice(firstIdx, firstIdx + first!.lines.length)).toEqual(first!.lines);
    expect(blocks.find((b) => b.type === "same" && b.runStart !== undefined)).toMatchObject({ line: first!.lines[0], runStart: first!.id });
  });
});
