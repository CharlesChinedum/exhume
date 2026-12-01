import fs from "node:fs";
import path from "node:path";

/**
 * Client_Bundle leak check (Requirements 3.8, 9.7, 9.10, 12.9).
 *
 * Reads every `.js` file under `web/.next/static` (the Client_Bundle) and fails if any contains a marker.
 * The real-build assertion lives in `no-engine-leak.build.ts` and runs via `pnpm --filter web check:bundle`
 * (after `pnpm --filter web build`). A missing build fails instead of passing silently.
 */

/** Required by Requirements 9.10 / 12.9. */
export const REQUIRED_MARKERS: readonly string[] = [
  "plantAllowanceBug",
  "expected exactly one allowance decrement",
];

/**
 * Extra canaries for server-only code that `static-data.ts` / `planted-port.ts` pull in at build time.
 * Each string survives minification because it is a literal, not an identifier.
 * - `allowed[_from][msg.sender]`: the ALLOWANCE_DECREMENT literal in engine/src/seance/planting.ts.
 * - `ethereum-mainnet`: a literal in worker/src/catalogue.ts (the Entry_Catalogue).
 * - `seance-report.schema` / `autopsy-v1.schema`: schema file names read by the Data_Loader.
 * - `node:fs` / `node:path`: Node-only imports of the Data_Loader.
 */
export const SERVER_ONLY_MARKERS: readonly string[] = [
  "allowed[_from][msg.sender]",
  "ethereum-mainnet",
  "seance-report.schema",
  "autopsy-v1.schema",
  "node:fs",
  "node:path",
];

export const MARKERS: readonly string[] = [...REQUIRED_MARKERS, ...SERVER_ONLY_MARKERS];

function walkJs(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkJs(p));
    else if (e.name.endsWith(".js")) out.push(p);
  }
  return out;
}

/** Returns "<relative file>: <marker>" for every marker found in every `.js` file under `staticDir`. */
export function findLeaks(staticDir: string, markers: readonly string[] = MARKERS): string[] {
  if (!fs.existsSync(staticDir) || !fs.statSync(staticDir).isDirectory()) {
    throw new Error(`${staticDir} does not exist: run \`pnpm --filter web build\` first`);
  }
  const files = walkJs(staticDir);
  if (files.length === 0) {
    throw new Error(`${staticDir} contains no .js files: run \`pnpm --filter web build\` first`);
  }
  const leaks: string[] = [];
  for (const f of files) {
    const text = fs.readFileSync(f, "utf8");
    for (const m of markers) {
      if (text.includes(m)) leaks.push(`${path.relative(staticDir, f)}: ${m}`);
    }
  }
  return leaks;
}

