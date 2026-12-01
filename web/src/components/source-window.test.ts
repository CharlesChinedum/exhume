import { describe, expect, it } from "vitest";
import { loadStaticData } from "../data/static-data.ts";
import { expandLabel, sourceWindow, splitSourceLines } from "./source-window.ts";

const file = (n: number): string => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");
const bounds = (w: ReturnType<typeof sourceWindow>) => [w.visible[0]?.no, w.visible.at(-1)?.no];

describe("sourceWindow", () => {
  it("real BecToken.sol, flagged line 257: lines 245 to 269 visible, 244 above, 30 below", () => {
    const { legacySource } = loadStaticData();
    const w = sourceWindow(legacySource, [257]);
    expect(bounds(w)).toEqual([245, 269]);
    expect(w.above).toHaveLength(244);
    expect(w.below).toHaveLength(30);
    expect(w.above[0]).toMatchObject({ no: 1 });
    expect(w.below.at(-1)).toMatchObject({ no: 299 });
    expect(w.visible.find((l) => l.no === 257)?.text).toContain("uint256 amount = uint256(cnt) * _value;");
  });

  it("clamps at the file start and end, with nothing hidden on that side", () => {
    const top = sourceWindow(file(100), [5]);
    expect(bounds(top)).toEqual([1, 17]);
    expect(top.above).toEqual([]);
    expect(top.below).toHaveLength(83);
    const bottom = sourceWindow(file(100), [98]);
    expect(bounds(bottom)).toEqual([86, 100]);
    expect(bottom.below).toEqual([]);
    expect(bottom.above).toHaveLength(85);
  });

  it("spans from the first flagged line minus 12 to the last flagged line plus 12", () => {
    const w = sourceWindow(file(200), [100, 60, 80]);
    expect(bounds(w)).toEqual([48, 112]);
    expect(w.above).toHaveLength(47);
    expect(w.below).toHaveLength(88);
  });

  it("hides nothing when the whole file fits in the window", () => {
    const w = sourceWindow(file(20), [10]);
    expect(w.above).toEqual([]);
    expect(w.below).toEqual([]);
    expect(w.visible).toHaveLength(20);
  });

  it("window plus hidden lines always give back every line in order", () => {
    const w = sourceWindow(file(75), [30, 33]);
    expect([...w.above, ...w.visible, ...w.below].map((l) => l.no)).toEqual(Array.from({ length: 75 }, (_, i) => i + 1));
  });

  it("shows the whole file when no flagged line is in it", () => {
    expect(sourceWindow(file(50), []).visible).toHaveLength(50);
    expect(sourceWindow(file(50), [99]).visible).toHaveLength(50);
  });

  it("splits CRLF and LF, and ignores one trailing terminator", () => {
    expect(splitSourceLines("a\r\nb\nc")).toEqual(["a", "b", "c"]);
    expect(splitSourceLines("a\nb\n")).toEqual(["a", "b"]);
  });
});

describe("expandLabel", () => {
  it("uses the singular for one line", () => {
    expect(expandLabel(1, "above")).toBe("Show 1 line above");
    expect(expandLabel(1, "below")).toBe("Show 1 line below");
    expect(expandLabel(244, "above")).toBe("Show 244 lines above");
  });
});
