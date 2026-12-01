import fs from "node:fs";
import path from "node:path";
import Ajv2020Module from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv";
import type { ClassificationCounts, SeanceReport } from "../../../engine/src/seance/types.ts";
import { catalogue } from "../../../worker/src/catalogue.ts";
import { plantPort } from "./planted-port.ts";

export type { SeanceReport };

export interface AutopsySite {
  id: string;
  function: string;
  operator: string;
  operands: { kind: string; name: string; type: string }[];
  location: { file: string; line: number; column?: number; col?: number };
  precondition: { kind: string; hint: string }[];
}
export interface AutopsyFile {
  schemaVersion: string;
  contract: string;
  sites: AutopsySite[];
}

/** Mirrors the worker's GET /entries item (worker/README.md section 2). */
export interface EntrySummary {
  id: string;
  name: string;
  description: string;
  contract: string;
  address: string;
  network: string;
  solcVersion: string;
  optimizer: boolean;
  causeOfDeath: string;
  plantedBugDemonstration: boolean;
  lastReport: {
    available: boolean;
    generatedAt: string | null;
    source: "seed" | "run" | null;
    runId: string | null;
    firstExorcismFuzzOrdinal: number | null;
    counts: ClassificationCounts | null;
  };
  busy: boolean;
}
export interface StaticData {
  legacySource: string;
  golden: string;
  planted: string;
  autopsy: AutopsyFile;
  becReport: SeanceReport;
  plantedReport: SeanceReport;
  /** Entry summaries built from the worker's Entry_Catalogue and the two reports. No values are copied into web/. */
  entries: EntrySummary[];
}

/** Resolves a repository path from `cwd`, which is `web/`. Resolves from the working directory only. */
export function repoPath(cwd: string, ...segments: string[]): string {
  return path.resolve(cwd, "..", ...segments);
}

function fail(file: string, cwd: string, reason: string): never {
  throw new Error(`${file} (cwd: ${cwd}): ${reason}`);
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function readText(file: string, cwd: string): string {
  let bytes: Buffer;
  try {
    bytes = fs.readFileSync(file);
  } catch (e) {
    return fail(file, cwd, `cannot read file: ${errText(e)}`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail(file, cwd, "file is not valid UTF-8");
  }
}

function readJson(file: string, cwd: string): unknown {
  const text = readText(file, cwd);
  try {
    return JSON.parse(text) as unknown;
  } catch (e) {
    return fail(file, cwd, `invalid JSON: ${errText(e)}`);
  }
}

type Ajv2020Ctor = new (opts: object) => { compile(schema: object): ValidateFunction };

function makeValidator(schema: object): ValidateFunction {
  // ajv ships CommonJS; depending on the loader the class is the default export or `.default` of it.
  const mod: unknown = Ajv2020Module;
  const Ctor = (typeof mod === "function" ? mod : (mod as { default: unknown }).default) as Ajv2020Ctor;
  return new Ctor({ allErrors: true, strict: true, strictRequired: true }).compile(schema);
}

function validateReport(validate: ValidateFunction, data: unknown, file: string, cwd: string): SeanceReport {
  if (!validate(data)) {
    const reason = (validate.errors ?? [])
      .slice(0, 5)
      .map((e) => `${e.instancePath || "/"} ${e.message ?? "invalid"}`)
      .join("; ");
    return fail(file, cwd, `does not match the Report_Schema: ${reason}`);
  }
  return data as SeanceReport;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseAutopsy(data: unknown, file: string, cwd: string): AutopsyFile {
  if (!isRecord(data) || !Array.isArray(data.sites)) return fail(file, cwd, "autopsy file has no `sites` array");
  for (const [i, site] of data.sites.entries()) {
    if (!isRecord(site) || typeof site.id !== "string" || !isRecord(site.location) || typeof site.location.line !== "number") {
      return fail(file, cwd, `sites[${i}] is malformed`);
    }
  }
  return data as unknown as AutopsyFile;
}

export function loadStaticData(cwd: string = process.cwd()): StaticData {
  const legacyFile = repoPath(cwd, "graveyard", "bec", "BecToken.sol");
  const goldenFile = repoPath(cwd, "graveyard", "bec", "port.golden.sol");
  const autopsyFile = repoPath(cwd, "graveyard", "bec", "autopsy.json");
  const becReportFile = repoPath(cwd, "graveyard", "bec", "seance-report.json");
  const plantedReportFile = repoPath(cwd, "worker", "seeds", "bec-planted.json");
  const schemaFile = repoPath(cwd, "engine", "src", "seance", "schemas", "seance-report.schema.json");

  const legacySource = readText(legacyFile, cwd);
  const golden = readText(goldenFile, cwd);
  const autopsyRaw = readJson(autopsyFile, cwd);
  const becRaw = readJson(becReportFile, cwd);
  const plantedRaw = readJson(plantedReportFile, cwd);
  const schema = readJson(schemaFile, cwd);
  if (!isRecord(schema)) return fail(schemaFile, cwd, "schema is not a JSON object");

  const validate = makeValidator(schema);
  const becReport = validateReport(validate, becRaw, becReportFile, cwd);
  const plantedReport = validateReport(validate, plantedRaw, plantedReportFile, cwd);

  const autopsy = parseAutopsy(autopsyRaw, autopsyFile, cwd);
  const lines = legacySource.split(/\r\n|\n/);
  for (const site of autopsy.sites) {
    const line = site.location.line;
    if (!Number.isInteger(line) || line < 1 || line > lines.length) {
      return fail(autopsyFile, cwd, `site ${site.id} line ${line} does not exist in ${legacyFile} (${lines.length} lines)`);
    }
  }

  let planted: string;
  try {
    planted = plantPort(golden);
  } catch (e) {
    return fail(goldenFile, cwd, errText(e));
  }

  const reports: Record<string, SeanceReport> = { bec: becReport, "bec-planted": plantedReport };
  const entries: EntrySummary[] = catalogue().map((c) => {
    const r = reports[c.id];
    if (r === undefined) return fail(goldenFile, cwd, `no report for catalogue entry ${c.id}`);
    return {
      ...c,
      lastReport: {
        available: true,
        generatedAt: null,
        source: "seed",
        runId: null,
        firstExorcismFuzzOrdinal: r.firstExorcismFuzzOrdinal,
        counts: r.counts,
      },
      busy: false,
    };
  });
  return { legacySource, golden, planted, autopsy, becReport, plantedReport, entries };
}
