import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { FIXED_MESSAGE_CODES, FIXED_MESSAGES, TIMEOUT_WARMUP_TEXT, messageFor, runErrorMessages } from "./errors.ts";

/**
 * Reads the worker's FIXED_MESSAGES table from its source text. Importing
 * worker/src/errors.ts would pull engine runtime modules into web's tsc program.
 * Every line of the table must be a plain `CODE: "sentence",` entry, otherwise this throws.
 */
function workerFixedMessages(): Record<string, string> {
  const src = readFileSync(path.join(process.cwd(), "..", "worker", "src", "errors.ts"), "utf8");
  const m = /const FIXED_MESSAGES[^=]*=\s*\{\n([\s\S]*?)\n\};/.exec(src);
  if (m?.[1] === undefined) throw new Error("FIXED_MESSAGES table not found in worker/src/errors.ts");
  const table: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const e = /^\s*([A-Z_]+): "([^"\\]*)",\s*$/.exec(line);
    if (e?.[1] === undefined || e[2] === undefined) throw new Error(`Unparseable FIXED_MESSAGES line: ${line}`);
    table[e[1]] = e[2];
  }
  return table;
}

const workerMessages = workerFixedMessages();
const fixedMessage = (code: string): string => {
  const v = workerMessages[code];
  if (v === undefined) throw new Error(`worker has no fixed message for ${code}`);
  return v;
};

describe("Fixed_Message_Table", () => {
  it("parses at least the 13 codes from the worker source", () => {
    expect(Object.keys(workerMessages).length).toBeGreaterThanOrEqual(13);
  });

  it("has the 13 codes", () => {
    expect(FIXED_MESSAGE_CODES).toHaveLength(13);
  });

  it.each(FIXED_MESSAGE_CODES)("%s equals the worker's fixedMessage", (code) => {
    expect(FIXED_MESSAGES[code]).toBe(fixedMessage(code));
    expect(messageFor(code)).toBe(fixedMessage(code));
  });

  it("returns the INTERNAL sentence for unknown codes", () => {
    for (const code of ["NOPE", "", "toString", "__proto__", null, undefined]) {
      expect(messageFor(code)).toBe(FIXED_MESSAGES.INTERNAL);
    }
  });

  it("adds the warm-up text for TIMEOUT only", () => {
    expect(TIMEOUT_WARMUP_TEXT).toBe("The worker is warming up, try again in a few minutes.");
    expect(runErrorMessages("TIMEOUT")).toEqual([FIXED_MESSAGES.TIMEOUT, TIMEOUT_WARMUP_TEXT]);
    expect(runErrorMessages("BUILD_FAILED")).toEqual([FIXED_MESSAGES.BUILD_FAILED]);
  });
});
