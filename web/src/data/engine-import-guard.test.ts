import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const webDir = path.resolve(process.cwd());
if (!webDir.endsWith("/web")) throw new Error(`tests must run from web/, got ${webDir}`);
const srcDir = path.join(webDir, "src");
const ALLOWED = path.join(srcDir, "data", "planted-port.ts");

const IMPORT_RE =
  /\b(?:import|export)\b(\s+type\b)?[^;'"]*?\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

/** Returns "line N: <statement>" for each non type-only import of a path containing `engine/`. */
export function findValueEngineImports(text: string): string[] {
  const offenders: string[] = [];
  for (const m of text.matchAll(IMPORT_RE)) {
    const spec = m[2] ?? m[3] ?? m[4];
    if (spec === undefined || !spec.includes("engine/")) continue;
    if (m[1] !== undefined) continue; // `import type` / `export type`
    const line = text.slice(0, m.index).split("\n").length;
    offenders.push(`line ${line}: ${m[0].replace(/\s+/g, " ")}`);
  }
  return offenders;
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (/\.tsx?$/.test(e.name)) out.push(p);
  }
  return out;
}

describe("engine import guard", () => {
  it("detects value imports and ignores type-only ones (scanner self-check)", () => {
    const imp = "im" + "port"; // built at runtime so the scan does not match this file
    const text = [
      `${imp} type { A } from "../../../engine/src/a.ts";`,
      `${imp} { b } from "../../../engine/src/b.ts";`,
      `export type { C } from "../../engine/src/c.ts";`,
      `const d = await ${imp}("../engine/src/d.ts");`,
      `${imp} { e } from "./local.ts";`,
    ].join("\n");
    const found = findValueEngineImports(text);
    expect(found).toHaveLength(2);
    expect(found[0]).toMatch(/^line 2:/);
    expect(found[1]).toMatch(/^line 4:/);
  });

  it("only src/data/planted-port.ts has a value import from engine/", () => {
    const files = [...walk(srcDir), path.join(webDir, "next.config.ts")].filter((f) => fs.existsSync(f));
    expect(files.length).toBeGreaterThan(0);
    const offenders: string[] = [];
    for (const f of files) {
      if (f === ALLOWED) continue;
      for (const o of findValueEngineImports(fs.readFileSync(f, "utf8"))) {
        offenders.push(`${path.relative(webDir, f)} ${o}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("planted-port.ts does hold the value import", () => {
    expect(findValueEngineImports(fs.readFileSync(ALLOWED, "utf8"))).toHaveLength(1);
  });
});
