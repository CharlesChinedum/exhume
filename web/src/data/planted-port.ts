import { plantAllowanceBug } from "../../../engine/src/seance/planting.ts";

/**
 * The only module in `web/` with a value import from `engine/`.
 * Returns the Planted_Port text, or throws when the allowance decrement is not found exactly once.
 */
export function plantPort(goldenPort: string): string {
  return plantAllowanceBug(goldenPort);
}
