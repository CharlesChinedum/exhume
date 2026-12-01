import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Ajv2020Module from "ajv/dist/2020.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadStaticData, repoPath } from "./static-data.ts";

const cwd = process.cwd();

const INPUTS = [
  ["graveyard", "bec", "BecToken.sol"],
  ["graveyard", "bec", "port.golden.sol"],
  ["graveyard", "bec", "autopsy.json"],
  ["graveyard", "bec", "seance-report.json"],
  ["worker", "seeds", "bec-planted.json"],
  ["engine", "src", "seance", "schemas", "seance-report.schema.json"],
] as const;

const tmpDirs: string[] = [];

/** Copies the six inputs into `<tmp>/...` and returns the `<tmp>/web` cwd. */
function makeTree(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "exhume-loader-"));
  tmpDirs.push(root);
  const web = path.join(root, "web");
  fs.mkdirSync(web);
  for (const segs of INPUTS) {
    const dest = path.join(root, ...segs);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(repoPath(cwd, ...segs), dest);
  }
  return web;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("loadStaticData with real files", () => {
  it("runs from the web/ directory", () => {
    expect(process.cwd().endsWith("/web")).toBe(true);
  });

  it("returns all six inputs with the expected bec numbers", () => {
    const d = loadStaticData();
    expect(d.legacySource.length).toBeGreaterThan(0);
    expect(d.golden.length).toBeGreaterThan(0);
    expect(d.planted.length).toBeGreaterThan(0);
    expect(d.autopsy.sites.length).toBeGreaterThan(0);

    const r = d.becReport;
    expect(r.counts).toEqual({ match: 8081, "reason-modernised": 56, exorcised: 184, "port-bug": 0 });
    expect(r.totalCalls).toBe(8321);
    expect(r.firstExorcismFuzzOrdinal).toBe(82);
    expect(r.exorcisms).toHaveLength(1);
    expect(r.exorcisms[0]?.function).toBe("batchTransfer");
    const site = r.exorcisms[0]?.site;
    expect(site).toBeDefined();
    expect(site).not.toBe("unattributed");
    if (typeof site === "object") expect(site.location.line).toBe(257);
    expect(r.portBugs).toHaveLength(0);
  });

  it("returns the expected bec-planted numbers", () => {
    const r = loadStaticData().plantedReport;
    expect(r.counts).toEqual({ match: 7792, "reason-modernised": 52, exorcised: 191, "port-bug": 35 });
    expect(r.totalCalls).toBe(8070);
    expect(r.firstExorcismFuzzOrdinal).toBe(7);
    expect(r.exorcisms).toHaveLength(1);
    expect(r.exorcisms[0]?.function).toBe("batchTransfer");
    expect(r.portBugs).toHaveLength(1);
    expect(r.portBugs[0]?.function).toBe("transferFrom");
  });

  it("builds the two entry summaries from the catalogue and the reports", () => {
    const e = loadStaticData().entries;
    expect(e.map((x) => x.id)).toEqual(["bec", "bec-planted"]);
    expect(e[0]?.address).toBe("0xC5d105E63711398aF9bbff092d4B6769C82F793D");
    expect(e[0]?.solcVersion).toBe("0.4.19");
    expect(e[0]?.causeOfDeath).toBe("batchOverflow, 2018");
    expect(e[0]?.plantedBugDemonstration).toBe(false);
    expect(e[0]?.lastReport.counts).toEqual({ match: 8081, "reason-modernised": 56, exorcised: 184, "port-bug": 0 });
    expect(e[1]?.plantedBugDemonstration).toBe(true);
    expect(e[1]?.lastReport.counts).toEqual({ match: 7792, "reason-modernised": 52, exorcised: 191, "port-bug": 35 });
  });
  it("validates both real reports against the Report_Schema", () => {
    const schema = JSON.parse(fs.readFileSync(repoPath(cwd, ...INPUTS[5]), "utf8")) as object;
    const mod: unknown = Ajv2020Module;
    const Ctor = (typeof mod === "function" ? mod : (mod as { default: unknown }).default) as new (
      o: object,
    ) => { compile(s: object): ((d: unknown) => boolean) & { errors?: unknown } };
    const validate = new Ctor({ allErrors: true, strict: true, strictRequired: true }).compile(schema);
    for (const segs of [INPUTS[3], INPUTS[4]]) {
      const data = JSON.parse(fs.readFileSync(repoPath(cwd, ...segs), "utf8")) as unknown;
      expect(validate(data), JSON.stringify(validate.errors)).toBe(true);
    }
  });
});

describe("loadStaticData cwd handling", () => {
  it("finds all files from the default process.cwd()", () => {
    expect(process.cwd().endsWith("/web")).toBe(true);
    expect(() => loadStaticData()).not.toThrow();
  });

  it("names the first missing file and the cwd for an unrelated directory", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "exhume-wrongcwd-"));
    tmpDirs.push(tmp);
    const first = repoPath(tmp, ...INPUTS[0]);
    let message = "";
    try {
      loadStaticData(tmp);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(first);
    expect(message).toContain(`cwd: ${tmp}`);
  });
});

describe("loadStaticData failure cases", () => {
  it("makes a valid temp tree load", () => {
    expect(() => loadStaticData(makeTree())).not.toThrow();
  });

  it.each(INPUTS.map((segs) => [segs.join("/"), segs] as const))("fails naming %s when it is missing", (_n, segs) => {
    const web = makeTree();
    const file = repoPath(web, ...segs);
    fs.rmSync(file);
    expect(() => loadStaticData(web)).toThrowError(file);
  });

  it("fails on invalid UTF-8", () => {
    const web = makeTree();
    const file = repoPath(web, ...INPUTS[0]);
    fs.writeFileSync(file, Buffer.from([0x70, 0xff, 0xfe, 0x71]));
    expect(() => loadStaticData(web)).toThrowError(file);
    expect(() => loadStaticData(web)).toThrowError(/UTF-8/);
  });

  it("fails on invalid JSON", () => {
    const web = makeTree();
    const file = repoPath(web, ...INPUTS[2]);
    fs.writeFileSync(file, "{ not json");
    expect(() => loadStaticData(web)).toThrowError(file);
    expect(() => loadStaticData(web)).toThrowError(/invalid JSON/);
  });

  it("fails on a schema-invalid report", () => {
    const web = makeTree();
    const file = repoPath(web, ...INPUTS[3]);
    const report = JSON.parse(fs.readFileSync(file, "utf8")) as { totalCalls: unknown };
    report.totalCalls = "many";
    fs.writeFileSync(file, JSON.stringify(report));
    expect(() => loadStaticData(web)).toThrowError(file);
    expect(() => loadStaticData(web)).toThrowError(/Report_Schema/);
  });

  it("fails when a site line does not exist in the Legacy_Source", () => {
    const web = makeTree();
    const file = repoPath(web, ...INPUTS[2]);
    const autopsy = JSON.parse(fs.readFileSync(file, "utf8")) as { sites: { location: { line: number } }[] };
    autopsy.sites[0]!.location.line = 999999;
    fs.writeFileSync(file, JSON.stringify(autopsy));
    expect(() => loadStaticData(web)).toThrowError(file);
    expect(() => loadStaticData(web)).toThrowError(/does not exist/);
  });
});

describe("source text", () => {
  const banned = [["import", "meta", "dirname"].join("."), ["_", "_", "dirname"].join(""), ["import", "meta", "url"].join(".")];
  const files: string[] = [];

  beforeAll(() => {
    const walk = (dir: string): void => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(ent.name)) files.push(p);
      }
    };
    walk(path.join(cwd, "src"));
    files.push(path.join(cwd, "next.config.ts"));
  });

  it("no web source file uses a module-relative path API", () => {
    expect(files.length).toBeGreaterThan(1);
    for (const f of files) {
      if (!fs.existsSync(f)) continue;
      const text = fs.readFileSync(f, "utf8");
      for (const b of banned) expect(text.includes(b), `${f} contains ${b}`).toBe(false);
    }
  });
});
