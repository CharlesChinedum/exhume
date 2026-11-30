/**
 * Seed validation (Requirements 6.13, 6.14, 6.17).
 *
 * `validateSeed` returns the names of the failed conditions; an empty list means the seed is acceptable.
 * It runs the engine's `validateReport` first, then the report-based conditions of the entry's
 * Acceptance_Check. For `bec` the sender-balance condition is ignored because it needs the Record_File,
 * which a stored report does not carry. `bec-planted` uses every condition of `checkPlantedBugAcceptance`.
 */
import { checkBecAcceptance, checkPlantedBugAcceptance, validateReport, type SeanceReport } from "../../engine/src/seance/index.js";

export const REPORT_INVALID = "report-invalid";
export const UNKNOWN_ENTRY = "unknown-entry";
/** The one BEC condition that needs the Record_File (`CONDITIONS.balance` in the engine). */
export const BEC_IGNORED_CONDITION = "wrapped-product-above-balance";

function failedNames(details: unknown): string[] {
  const failed = (details as { failed?: unknown } | undefined)?.failed;
  if (!Array.isArray(failed)) return [];
  return failed.map((f) => (f as { condition?: unknown }).condition).filter((c): c is string => typeof c === "string");
}

export function validateSeed(entryId: string, report: SeanceReport): string[] {
  if (entryId !== "bec" && entryId !== "bec-planted") return [UNKNOWN_ENTRY];
  if (!validateReport(report).ok) return [REPORT_INVALID];
  const checked = entryId === "bec" ? checkBecAcceptance(report) : checkPlantedBugAcceptance(report);
  if (checked.ok) return [];
  const names = failedNames(checked.error.details);
  const relevant = entryId === "bec" ? names.filter((n) => n !== BEC_IGNORED_CONDITION) : names;
  // A failure without a readable condition list must not pass.
  return names.length === 0 ? [checked.error.code] : relevant;
}

/** The function to pass as the report cache's `seedCheck` option. */
export function makeSeedCheck(): (entryId: string, report: SeanceReport) => string[] {
  return (entryId, report) => validateSeed(entryId, report);
}
