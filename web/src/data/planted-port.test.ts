import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadStaticData, repoPath } from "./static-data.ts";
import { plantPort } from "./planted-port.ts";

const STATEMENT = "allowed[_from][msg.sender] = allowed[_from][msg.sender] - _value;";
const webDir = path.resolve(process.cwd());
if (!webDir.endsWith("/web")) throw new Error(`tests must run from web/, got ${webDir}`);
const goldenPath = path.join(webDir, "..", "graveyard", "bec", "port.golden.sol");
const golden = fs.readFileSync(goldenPath, "utf8");

const tmpRoots: string[] = [];
afterAll(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true });
});

/** Copies the six loader inputs into a temp tree and overrides the golden port text. */
function treeWithGolden(text: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "exhume-planted-"));
  tmpRoots.push(root);
  fs.mkdirSync(path.join(root, "web"));
  const files = [
    ["graveyard", "bec", "BecToken.sol"],
    ["graveyard", "bec", "autopsy.json"],
    ["graveyard", "bec", "seance-report.json"],
    ["worker", "seeds", "bec-planted.json"],
    ["engine", "src", "seance", "schemas", "seance-report.schema.json"],
  ];
  for (const seg of files) {
    const dest = path.join(root, ...seg);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(repoPath(webDir, ...seg), dest);
  }
  fs.writeFileSync(path.join(root, "graveyard", "bec", "port.golden.sol"), text);
  return path.join(root, "web");
}

describe("Planted_Port", () => {
  it("has the statement on line 85 of the real golden port", () => {
    const lines = golden.split(/\r\n|\n/);
    expect(lines[84]?.trim()).toBe(STATEMENT);
  });

  it("equals the golden port with exactly line 85 removed", () => {
    const lines = golden.split(/\r\n|\n/);
    const planted = plantPort(golden).split(/\r\n|\n/);
    expect(planted).toEqual([...lines.slice(0, 84), ...lines.slice(85)]);
    expect(planted.length).toBe(lines.length - 1);
  });

  it("the loader exposes the same planted text", () => {
    const data = loadStaticData(webDir);
    expect(data.planted).toBe(plantPort(golden));
  });

  it("the loader fails when the golden port lacks the statement", () => {
    const cwd = treeWithGolden(golden.replace(STATEMENT, "// removed"));
    expect(() => loadStaticData(cwd)).toThrow(/port\.golden\.sol.*expected exactly one allowance decrement/s);
  });

  it("the loader fails when the golden port has the statement twice", () => {
    const lines = golden.split("\n");
    lines.splice(85, 0, lines[84] as string);
    const cwd = treeWithGolden(lines.join("\n"));
    expect(() => loadStaticData(cwd)).toThrow(/port\.golden\.sol.*expected exactly one allowance decrement/s);
  });
});
