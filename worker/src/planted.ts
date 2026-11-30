/**
 * Input loading for the two catalogue entries (Requirements 2.1 to 2.4, 2.7, 3.8, 3.11, 15.5).
 *
 * `bec` loads the graveyard entry as is. `bec-planted` loads the same entry and replaces
 * `portSource` with the output of `plantAllowanceBug`. `loadGraveyardInput` reads
 * `port.golden.sol` from disk on every call, so each call plants from a fresh copy. Nothing
 * here writes a file, and nothing from a request reaches the loader except the validated id.
 */
import { loadGraveyardInput, plantAllowanceBug, type SeanceInput } from "../../engine/src/seance/index.js";
import { isEntryId } from "./catalogue.js";
import { errorBody, sanitizeText, type ErrorBody } from "./errors.js";

/** Name of the graveyard directory both entries load from. */
export const BEC_GRAVEYARD_NAME = "bec";

export interface LoadInputOptions {
  /** Passed to the engine as `timeoutSeconds`. */
  timeoutSeconds?: number;
}

export interface LoadInputFailure {
  /** Error_Body for the client: fixed ASCII message, no paths. */
  body: ErrorBody;
  /** HTTP-style status the caller may use when the failure happens before a Run exists. */
  status: 404 | 500;
  /** Detail for the log only. Never returned to clients. */
  logMessage: string;
}

export type LoadInputResult = { ok: true; input: SeanceInput } | { ok: false; error: LoadInputFailure };

function internal(logMessage: string): LoadInputResult {
  return {
    ok: false,
    error: {
      body: errorBody("INTERNAL", "Internal error."),
      status: 500,
      logMessage: sanitizeLog(logMessage),
    },
  };
}

function sanitizeLog(text: string): string {
  return text.slice(0, 2000);
}

export function loadInputForEntry(entryId: string, graveyardDir: string, opts: LoadInputOptions = {}): LoadInputResult {
  if (!isEntryId(entryId)) {
    return {
      ok: false,
      error: {
        body: errorBody("UNKNOWN_ENTRY", "Unknown entry."),
        status: 404,
        logMessage: `unknown entry id (${sanitizeText(String(entryId), 64)})`,
      },
    };
  }

  const loaded = loadGraveyardInput(graveyardDir, BEC_GRAVEYARD_NAME, {
    ...(opts.timeoutSeconds !== undefined && { timeoutSeconds: opts.timeoutSeconds }),
  });
  if (!loaded.ok) return internal(`graveyard load failed: ${loaded.error.code}: ${loaded.error.message}`);

  if (entryId === "bec") return { ok: true, input: loaded.value };

  // entryId === "bec-planted"
  try {
    const portSource = plantAllowanceBug(loaded.value.portSource);
    return { ok: true, input: { ...loaded.value, portSource } };
  } catch (e) {
    return internal(`planting failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}
