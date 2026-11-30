import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ALLOWANCE_DECREMENT } from "../../engine/src/seance/planting.js";
import { loadInputForEntry } from "../src/planted.js";

const REAL_GRAVEYARD = resolve(import.meta.dirname, "../../graveyard");

function hashDir(dir: string): string {
  const h = createHash("sha256");
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else h.update(p.slice(dir.length)).update("\0").update(readFileSync(p)).update("\0");
    }
  };
  walk(dir);
  return h.digest("hex");
}

function chmodTree(dir: string, fileMode: number, dirMode: number): void {
  chmodSync(dir, 0o755);
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) chmodTree(p, fileMode, dirMode);
    else chmodSync(p, fileMode);
  }
  chmodSync(dir, dirMode);
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

let roRoot: string; // read-only copy
let rwRoot: string; // writable copy for mutation tests
const tmpRoots: string[] = [];

function freshRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "planted-test-"));
  tmpRoots.push(root);
  cpSync(join(REAL_GRAVEYARD, "bec"), join(root, "bec"), { recursive: true });
  return root;
}

beforeAll(() => {
  roRoot = freshRoot();
  chmodTree(roRoot, 0o444, 0o555);
  rwRoot = freshRoot();
});

afterAll(() => {
  for (const r of tmpRoots) {
    try {
      chmodTree(r, 0o644, 0o755);
    } catch {
      /* ignore */
    }
    rmSync(r, { recursive: true, force: true });
  }
});

describe("loadInputForEntry", () => {
  it("returns an unplanted input for bec", () => {
    const r = loadInputForEntry("bec", REAL_GRAVEYARD);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const bytes = readFileSync(join(REAL_GRAVEYARD, "bec", "port.golden.sol"), "utf8");
    expect(r.input.portSource).toBe(bytes);
    expect(occurrences(r.input.portSource, ALLOWANCE_DECREMENT)).toBe(1);
  });

  it("plants deterministically", () => {
    const a = loadInputForEntry("bec-planted", REAL_GRAVEYARD);
    const b = loadInputForEntry("bec-planted", REAL_GRAVEYARD);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.input).toEqual(b.input);
  });

  it("shortens the planted port by exactly the removed line and removes every occurrence of the statement", () => {
    const bec = loadInputForEntry("bec", REAL_GRAVEYARD);
    const planted = loadInputForEntry("bec-planted", REAL_GRAVEYARD);
    if (!bec.ok || !planted.ok) throw new Error("load failed");
    const orig = bec.input.portSource;
    const out = planted.input.portSource;
    expect(occurrences(out, ALLOWANCE_DECREMENT)).toBe(0);
    const lines = orig.split("\n");
    const idx = lines.findIndex((l) => l.includes(ALLOWANCE_DECREMENT));
    expect(idx).toBeGreaterThanOrEqual(0);
    const removed = lines[idx]! + "\n";
    expect(out.length).toBe(orig.length - removed.length);
    expect(out.split("\n")).toEqual(lines.filter((_l, i) => i !== idx));
  });

  it("keeps legacy source, autopsy and runtime identical between bec and bec-planted", () => {
    const bec = loadInputForEntry("bec", REAL_GRAVEYARD);
    const planted = loadInputForEntry("bec-planted", REAL_GRAVEYARD);
    if (!bec.ok || !planted.ok) throw new Error("load failed");
    expect(planted.input.legacySource).toBe(bec.input.legacySource);
    expect(planted.input.autopsyReport).toEqual(bec.input.autopsyReport);
    expect(planted.input.onChainRuntimeCode).toBe(bec.input.onChainRuntimeCode);
    const { portSource: _a, ...restBec } = bec.input;
    const { portSource: _b, ...restPlanted } = planted.input;
    expect(restPlanted).toEqual(restBec);
  });

  it("returns INTERNAL 500 when the statement is missing, with details only in logMessage", () => {
    const root = freshRoot();
    const portPath = join(root, "bec", "port.golden.sol");
    writeFileSync(portPath, readFileSync(portPath, "utf8").split(ALLOWANCE_DECREMENT).join("// gone"));
    const r = loadInputForEntry("bec-planted", root);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.status).toBe(500);
    expect(r.error.body.error.code).toBe("INTERNAL");
    const body = JSON.stringify(r.error.body);
    expect(body).not.toContain(root);
    expect(body).not.toContain("plantAllowanceBug");
    expect(body).not.toContain("allowance");
    expect(body).not.toContain("/");
    expect(r.error.logMessage).toContain("plantAllowanceBug");
    // bec still loads from the same broken copy
    expect(loadInputForEntry("bec", root).ok).toBe(true);
  });

  it("returns UNKNOWN_ENTRY 404 for an unknown id", () => {
    const r = loadInputForEntry("nope", REAL_GRAVEYARD);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.status).toBe(404);
    expect(r.error.body.error.code).toBe("UNKNOWN_ENTRY");
  });

  it("does not change any file in the graveyard directory", () => {
    const before = hashDir(roRoot);
    const realBefore = hashDir(REAL_GRAVEYARD);
    for (const id of ["bec", "bec-planted", "bec", "bec-planted"]) {
      expect(loadInputForEntry(id, roRoot).ok).toBe(true);
    }
    expect(hashDir(roRoot)).toBe(before);
    expect(hashDir(REAL_GRAVEYARD)).toBe(realBefore);
  });

  it("loads fresh each time", () => {
    const portPath = join(rwRoot, "bec", "port.golden.sol");
    const original = readFileSync(portPath, "utf8");
    const first = loadInputForEntry("bec-planted", rwRoot);
    if (!first.ok) throw new Error("load failed");
    const marker = "\n// fresh-marker\n";
    writeFileSync(portPath, original + marker);
    const second = loadInputForEntry("bec-planted", rwRoot);
    const becSecond = loadInputForEntry("bec", rwRoot);
    if (!second.ok || !becSecond.ok) throw new Error("load failed");
    expect(second.input.portSource).toBe(first.input.portSource + marker);
    expect(becSecond.input.portSource).toBe(original + marker);
    expect(first.input.portSource).not.toContain("fresh-marker");
  });
});
