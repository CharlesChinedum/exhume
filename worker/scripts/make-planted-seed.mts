// Runs INSIDE the exhume-seance image (mounted at /app/engine/make-planted-seed.mts by make-planted-seed.sh).
// Runs the engine's planted-bug acceptance and writes /out/bec-planted/seance-report.json only on a pass.
// Exits 1 on any failure (ACCEPTANCE_FAILED included).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPlantedBugAcceptance } from "./src/seance/acceptance.js";
import { createProcessRunner } from "./src/seance/runner.js";
import { plantAllowanceBug } from "./test/seance/planted-bug.js";

const tmp = mkdtempSync(join(tmpdir(), "exhume-planted-seed-"));
const r = await runPlantedBugAcceptance(
  {
    graveyardRoot: "/app/graveyard",
    outputRoot: "/out",
    runner: createProcessRunner(),
    now: Date.now,
    tmpRoot: tmp,
    forgeStdDir: process.env.SEANCE_FORGE_STD_DIR ?? "/opt/forge-std",
  },
  { plant: plantAllowanceBug },
);
if (!r.ok) {
  console.error(`[make-planted-seed] ${r.error.code}: ${r.error.message}`);
  process.exit(1);
}
console.log(`[make-planted-seed] acceptance passed; wrote ${r.value.reportPath}`);
