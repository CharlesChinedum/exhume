import { readFileSync } from "node:fs";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { lineDiff } from "./line-diff.ts";

const repoFile = (...segments: string[]): string =>
  readFileSync(path.resolve(process.cwd(), "..", ...segments), "utf8");

// Short non-empty ASCII lines (non-empty so that an empty array is the only way to
// produce zero lines: `"".split("\n")` would otherwise give `[""]`, while
// `lineDiff("", x)` yields no lines for the empty side). Each line may end in `\r`.
const lineArb = fc
  .tuple(fc.stringMatching(/^[a-z0-9 ;=()]{1,6}$/), fc.boolean())
  .map(([text, cr]) => ({ text, raw: cr ? `${text}\r` : text }));
const textArb = fc.array(lineArb, { maxLength: 12 });

const join = (lines: { raw: string }[]): string => lines.map((l) => l.raw).join("\n");

describe("lineDiff", () => {
  // Feature: web-ui, Property 1: Diff reconstruction
  // **Validates: Requirements 3.2, 3.9**
  it("same+remove reproduces old lines and same+add reproduces new lines", () => {
    fc.assert(
      fc.property(textArb, textArb, (oldLines, newLines) => {
        const diff = lineDiff(join(oldLines), join(newLines));
        const oldOut = diff.filter((d) => d.kind !== "add").map((d) => d.text);
        const newOut = diff.filter((d) => d.kind !== "remove").map((d) => d.text);
        expect(oldOut).toEqual(oldLines.map((l) => l.text));
        expect(newOut).toEqual(newLines.map((l) => l.text));
      }),
      { numRuns: 200 },
    );
  });

  it("returns no lines for two empty texts and only adds for an empty old text", () => {
    expect(lineDiff("", "")).toEqual([]);
    expect(lineDiff("", "a\nb")).toEqual([
      { kind: "add", text: "a" },
      { kind: "add", text: "b" },
    ]);
  });

  it("gives only same lines for identical texts", () => {
    const text = "a\r\nb\r\nc";
    const diff = lineDiff(text, text);
    expect(diff).toHaveLength(3);
    expect(diff.every((d) => d.kind === "same")).toBe(true);
  });

  it("ignores a difference only in the final newline", () => {
    const same = [
      { kind: "same", text: "a" },
      { kind: "same", text: "}" },
    ];
    expect(lineDiff("a\n}", "a\n}\n")).toEqual(same);
    expect(lineDiff("a\n}\n", "a\n}")).toEqual(same);
    expect(lineDiff("a\r\n}", "a\n}\n")).toEqual(same);
  });

  it("does not report lines that differ only by a carriage return (real CRLF vs LF files)", () => {
    const legacy = repoFile("graveyard", "bec", "BecToken.sol");
    const golden = repoFile("graveyard", "bec", "port.golden.sol");
    expect(legacy).toContain("\r\n");
    expect(golden).not.toContain("\r\n");
    const diff = lineDiff(legacy, golden);
    expect(diff.some((d) => d.text.includes("\r"))).toBe(false);
    // A CR-only difference would show up as an adjacent remove/add pair with equal text.
    for (let i = 1; i < diff.length; i++) {
      const prev = diff[i - 1];
      const cur = diff[i];
      if (prev?.kind === "remove" && cur?.kind === "add") {
        expect(prev.text).not.toBe(cur.text);
      }
    }
  });
});
