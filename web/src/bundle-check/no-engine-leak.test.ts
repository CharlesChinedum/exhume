import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MARKERS, findLeaks } from "./scanner";

describe("client bundle leak check (scanner self-check on synthetic directories)", () => {
  function withTmp(files: Record<string, string>, fn: (dir: string) => void): void {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leak-"));
    try {
      for (const [name, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), text);
      }
      fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  it("passes on clean chunks", () => {
    withTmp({ "chunks/a.js": "console.log(1)" }, (d) => expect(findLeaks(d)).toEqual([]));
  });

  it("fails on each marker, including in nested directories", () => {
    for (const m of MARKERS) {
      withTmp({ "chunks/ok.js": "x", "chunks/deep/leak.js": `var a="${m.replace(/"/g, '\\"')}";` }, (d) => {
        expect(findLeaks(d)).toEqual([`${path.join("chunks", "deep", "leak.js")}: ${m}`]);
      });
    }
  });

  it("ignores non-.js files", () => {
    withTmp({ "chunks/a.js": "x", "chunks/a.css": "plantAllowanceBug" }, (d) => expect(findLeaks(d)).toEqual([]));
  });

  it("fails with a build hint when the directory is missing or has no .js", () => {
    expect(() => findLeaks(path.join(os.tmpdir(), "no-such-exhume-static"))).toThrow(/pnpm --filter web build/);
    withTmp({ "chunks/a.css": "x" }, (d) => expect(() => findLeaks(d)).toThrow(/pnpm --filter web build/));
  });
});

