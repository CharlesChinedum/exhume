/**
 * Fixed_Message_Table (Requirements 7.9, 8.1 to 8.4).
 *
 * A literal copy of the run-error entries of `FIXED_MESSAGES` in
 * `worker/src/errors.ts`. It is not imported from the worker, because the
 * browser bundle must not pull in `worker/src`. A test (task 8.3) pins it to
 * the worker's `fixedMessage`.
 */

export const FIXED_MESSAGE_CODES = [
  "TIMEOUT",
  "HANDLER_FAULT",
  "BUILD_FAILED",
  "BYTECODE_MISMATCH",
  "SOLC_MISSING",
  "REPORT_WRITE_FAILED",
  "ACCEPTANCE_FAILED",
  "SEANCE_FAILED",
  "MISSING_INPUT",
  "INVALID_INPUT",
  "AUTOPSY_REJECTED",
  "SHUTTING_DOWN",
  "INTERNAL",
] as const;

export type FixedMessageCode = (typeof FIXED_MESSAGE_CODES)[number];

export const FIXED_MESSAGES: Readonly<Record<FixedMessageCode, string>> = {
  TIMEOUT: "The seance reached its time limit.",
  HANDLER_FAULT: "The seance handler faulted.",
  BUILD_FAILED: "The build failed.",
  BYTECODE_MISMATCH: "The compiled bytecode does not match the original.",
  SOLC_MISSING: "A required compiler version is not installed.",
  REPORT_WRITE_FAILED: "The report could not be written.",
  ACCEPTANCE_FAILED: "The seance report failed the acceptance check.",
  SEANCE_FAILED: "The seance failed.",
  MISSING_INPUT: "The seance input is missing.",
  INVALID_INPUT: "The seance input is invalid.",
  AUTOPSY_REJECTED: "The autopsy report was rejected.",
  SHUTTING_DOWN: "The worker is shutting down.",
  INTERNAL: "Internal error.",
};

/** Shown in addition to the fixed sentence when a run ends with `TIMEOUT` (Requirement 8.4). */
export const TIMEOUT_WARMUP_TEXT = "The worker is warming up, try again in a few minutes.";

function isFixedMessageCode(code: unknown): code is FixedMessageCode {
  return typeof code === "string" && Object.hasOwn(FIXED_MESSAGES, code);
}

/** The fixed sentence for `code`; any code not in the table gets the `INTERNAL` sentence (Requirement 8.3). */
export function messageFor(code: string | null | undefined): string {
  return isFixedMessageCode(code) ? FIXED_MESSAGES[code] : FIXED_MESSAGES.INTERNAL;
}

/** Everything the UI shows for a failed or timed-out run: the fixed sentence, plus the warm-up text for `TIMEOUT`. */
export function runErrorMessages(code: string | null | undefined): string[] {
  const sentence = messageFor(code);
  return code === "TIMEOUT" ? [sentence, TIMEOUT_WARMUP_TEXT] : [sentence];
}
