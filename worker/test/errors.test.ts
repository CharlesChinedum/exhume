import { describe, expect, it } from "vitest";
import * as fc from "fast-check";
import Ajv from "ajv";
import { SEANCE_ERROR_CODES, type SeanceError } from "../../engine/src/seance/index.js";
import { TIMEOUT_PHASES } from "../../engine/src/seance/types.js";
import {
  ENGINE_CODE_MAP,
  ERROR_BODY_SCHEMA,
  ERROR_CODES,
  errorBody,
  fixedMessage,
  mapSeanceError,
  sanitizeText,
  type ErrorCode,
} from "../src/errors.js";

// The schema declares draft-07, which the default Ajv class supports (Ajv2020 rejects that $schema).
const validate = new Ajv.default({ allErrors: true, strict: true }).compile(ERROR_BODY_SCHEMA);

const counts = { match: 1, "reason-modernised": 2, exorcised: 3, "port-bug": 0 };

function expectValid(body: unknown): void {
  const ok = validate(body);
  expect(ok, JSON.stringify(validate.errors)).toBe(true);
}

function sampleError(code: (typeof SEANCE_ERROR_CODES)[number], message = "engine text"): SeanceError {
  if (code === "TIMEOUT") return { code, message, phase: "discovery", partialCounts: counts };
  if (code === "HANDLER_FAULT") return { code, message, partialCounts: counts };
  return { code, message };
}

describe("busy extension of the schema", () => {
  const base = errorBody("BUSY", "A seance is already running.");
  it("accepts optional top-level busy and cachedReport (object or null)", () => {
    expectValid({ ...base, busy: { runId: "x" }, cachedReport: null });
    expectValid({ ...base, busy: { runId: "x" }, cachedReport: { entryId: "bec" } });
  });
  it("still rejects other top-level keys and wrongly typed busy/cachedReport", () => {
    expect(validate({ ...base, extra: 1 })).toBe(false);
    expect(validate({ ...base, busy: "no" })).toBe(false);
    expect(validate({ ...base, cachedReport: 3 })).toBe(false);
    expect(validate({ error: { ...base.error, extra: 1 } })).toBe(false);
  });
});

describe("error code mapping", () => {
  it("ENGINE_CODE_MAP keys equal the engine's SEANCE_ERROR_CODES", () => {
    expect(Object.keys(ENGINE_CODE_MAP).sort()).toEqual([...SEANCE_ERROR_CODES].sort());
  });

  it("every engine code maps to a documented code", () => {
    for (const code of SEANCE_ERROR_CODES) {
      expect(ERROR_CODES).toContain(ENGINE_CODE_MAP[code]);
    }
  });

  it("emitted codes cover every engine code (Requirement 10.6)", () => {
    const emitted = new Set(SEANCE_ERROR_CODES.map((c) => mapSeanceError(sampleError(c)).error.code));
    for (const c of SEANCE_ERROR_CODES) expect(emitted).toContain(c);
  });

  it("maps MISSING_INPUT, INVALID_INPUT and AUTOPSY_REJECTED to the engine code, fixed message, engine text in logMessage only", () => {
    for (const c of ["MISSING_INPUT", "INVALID_INPUT", "AUTOPSY_REJECTED"] as const) {
      const m = mapSeanceError(sampleError(c, "engine secret text"));
      expect(m.error.code).toBe(c);
      expect(m.error.message).toBe(fixedMessage(c));
      expect(m.error.message).not.toContain("engine secret text");
      expect(m.logMessage).toBe("engine secret text");
      expect(m.status).toBe("failed");
    }
  });

  it("every mapped body is ASCII, at most 500 characters, and schema-valid", () => {
    for (const c of SEANCE_ERROR_CODES) {
      const { error } = mapSeanceError(sampleError(c));
      expect(error.message).toMatch(/^[\x20-\x7E]*$/);
      expect(error.message.length).toBeLessThanOrEqual(500);
      expectValid({ error });
    }
  });

  it("every documented code has a fixed, valid message", () => {
    for (const c of ERROR_CODES) {
      expect(fixedMessage(c).length).toBeGreaterThan(0);
      expectValid(errorBody(c, fixedMessage(c)));
    }
  });
});

describe("mapSeanceError", () => {
  it("TIMEOUT carries phase and partialCounts and status timed-out", () => {
    const m = mapSeanceError({ code: "TIMEOUT", message: "t", phase: "discovery", partialCounts: counts });
    expect(m.status).toBe("timed-out");
    expect(m.error.code).toBe("TIMEOUT");
    expect(m.error.details).toEqual({ phase: "discovery", partialCounts: counts });
  });

  it("TIMEOUT in build has a phase and no partialCounts", () => {
    const m = mapSeanceError({ code: "TIMEOUT", message: "t", phase: "build" });
    expect(m.error.details).toEqual({ phase: "build" });
  });

  it("HANDLER_FAULT keeps partialCounts", () => {
    const m = mapSeanceError({ code: "HANDLER_FAULT", message: "x", partialCounts: counts });
    expect(m.status).toBe("failed");
    expect(m.error.details).toEqual({ partialCounts: counts });
  });

  it("ACCEPTANCE_FAILED keeps details.failed", () => {
    const m = mapSeanceError({ code: "ACCEPTANCE_FAILED", message: "x", details: { failed: ["a", "b"], other: 1 } });
    expect(m.error.details).toEqual({ failed: ["a", "b"] });
  });

  it("BUILD_FAILED text never contains compiler output; it goes to logMessage", () => {
    const raw =
      "Error: Compiler run failed:\nParserError: Expected ';' at /tmp/exhume-abc/src/Port.sol:12:5\n  --> /Users/me/proj/Port.sol";
    const m = mapSeanceError({ code: "BUILD_FAILED", message: raw, details: { tempDir: "/tmp/exhume-abc" } });
    const text = JSON.stringify({ error: m.error });
    for (const frag of ["ParserError", "Compiler run failed", "/tmp", "/Users", "Port.sol", "Expected"]) {
      expect(text).not.toContain(frag);
    }
    expect(m.error.message).toBe(fixedMessage("BUILD_FAILED"));
    expect(m.logMessage).toBe(raw);
    expect(m.logMessage).toContain("ParserError");
  });

  it("SEANCE_FAILED engine text goes to the log only", () => {
    const m = mapSeanceError({ code: "SEANCE_FAILED", message: "secret /var/x stack" });
    expect(m.error.message).toBe(fixedMessage("SEANCE_FAILED"));
    expect(m.logMessage).toBe("secret /var/x stack");
  });

  it("passes through plain engine codes as failed", () => {
    for (const c of ["BYTECODE_MISMATCH", "SOLC_MISSING", "REPORT_WRITE_FAILED"] as const) {
      const m = mapSeanceError({ code: c, message: "x" });
      expect(m.status).toBe("failed");
      expect(m.error.code).toBe(c);
    }
  });
});

describe("scrubbing", () => {
  it("removes absolute paths from messages", () => {
    const s = sanitizeText("failed at /Users/me/x/y.sol and (/tmp/a/b) and path=/etc/passwd");
    expect(s).not.toMatch(/\/(Users|tmp|etc)/);
    expect(s).toContain("<path>");
  });

  it("replaces non-ASCII with '?' and truncates at 500", () => {
    expect(sanitizeText("caf\u00e9\u2603\n")).toBe("caf??" + "?");
    expect(sanitizeText("a".repeat(900))).toHaveLength(500);
  });

  it("drops tempDir and stack keys at any depth and scrubs string details", () => {
    const b = errorBody("INTERNAL", "m", {
      tempDir: "/tmp/x",
      stack: "Error\n    at f (/a/b.js:1:1)",
      nested: { tempDir: "/tmp/y", stack: "s", note: "see /var/log/z", keep: 1 },
      list: [{ stack: "q", ok: true }],
    });
    expect(b.error.details).toEqual({
      nested: { note: "see <path>", keep: 1 },
      list: [{ ok: true }],
    });
    expect(JSON.stringify(b)).not.toMatch(/\/tmp|\/var|\/a\/b/);
    expectValid(b);
  });

  it("scrubs a stack trace passed as the message", () => {
    const b = errorBody("INTERNAL", "Error: boom\n    at run (/srv/app/worker/src/x.ts:10:3)");
    expect(b.error.message).not.toContain("/srv");
    expect(b.error.message).toMatch(/^[\x20-\x7E]*$/);
  });
});

describe("mapping completeness (Requirements 10.2, 10.5, 26.8)", () => {
  it("SEANCE_ERROR_CODES is a subset of the Worker's mapped codes and documented codes", () => {
    const mapped = new Set<string>(Object.values(ENGINE_CODE_MAP));
    const documented = new Set<string>(ERROR_CODES);
    for (const c of SEANCE_ERROR_CODES) {
      expect(mapped.has(c), c).toBe(true);
      expect(documented.has(c), c).toBe(true);
    }
  });

  it("MISSING_INPUT, INVALID_INPUT and AUTOPSY_REJECTED map to themselves (10.6)", () => {
    for (const c of ["MISSING_INPUT", "INVALID_INPUT", "AUTOPSY_REJECTED"] as const) {
      expect(ENGINE_CODE_MAP[c]).toBe(c);
    }
  });

  it("every mapped code is self-mapped by the engine table and has a unique documented entry", () => {
    for (const c of SEANCE_ERROR_CODES) expect(ENGINE_CODE_MAP[c]).toBe(c);
    expect(new Set(ERROR_CODES).size).toBe(ERROR_CODES.length);
  });

  it("TIMEOUT carries phase for every timeout phase, and partialCounts for discovery", () => {
    for (const phase of TIMEOUT_PHASES) {
      const e: SeanceError =
        phase === "build"
          ? { code: "TIMEOUT", message: "t", phase }
          : { code: "TIMEOUT", message: "t", phase, partialCounts: counts };
      const { error, status } = mapSeanceError(e);
      expect(status).toBe("timed-out");
      expect(error.details).toHaveProperty("phase", phase);
      if (phase === "discovery") expect(error.details).toHaveProperty("partialCounts", counts);
      expectValid({ error });
    }
  });

  it("**Validates: Requirements 10.2, 10.9, 10.12** hostile engine text never reaches a mapped body", () => {
    const hostile = fc.string({ unit: "binary", maxLength: 3000 });
    fc.assert(
      fc.property(fc.constantFrom(...SEANCE_ERROR_CODES), hostile, (code, text) => {
        const m = mapSeanceError(sampleError(code, text));
        expect(m.error.message).toBe(fixedMessage(m.error.code));
        expect(m.error.message).toMatch(/^[\x20-\x7E]*$/);
        expect(m.error.message.length).toBeLessThanOrEqual(500);
        expectValid({ error: m.error });
        expect(m.logMessage).toBe(text);
      }),
      { numRuns: 200 },
    );
  });

  it("BUILD_FAILED body is identical whatever the compiler output was", () => {
    const a = mapSeanceError({ code: "BUILD_FAILED", message: "solc: DeclarationError: x\n --> /a/b.sol:1:1" });
    const b = mapSeanceError({ code: "BUILD_FAILED", message: "" });
    expect(a.error).toEqual(b.error);
  });
});

describe("property: errorBody always validates", () => {
  const codeArb = fc.constantFrom<ErrorCode>(...ERROR_CODES);
  const jsonArb = fc.jsonValue({ maxDepth: 5 });
  const detailsArb = fc.dictionary(
    fc.oneof(fc.string(), fc.constantFrom("tempDir", "stack")),
    fc.oneof(jsonArb, fc.string({ unit: "binary" })),
    { maxKeys: 8 },
  );

  it("**Validates: Requirements 10.2, 10.5, 10.12** for arbitrary messages and details", () => {
    fc.assert(
      fc.property(codeArb, fc.string({ unit: "binary", maxLength: 2000 }), fc.option(detailsArb, { nil: undefined }), (code, msg, details) => {
        const body = errorBody(code, msg, details);
        expect(validate(body), JSON.stringify(validate.errors)).toBe(true);
        expect(body.error.message.length).toBeLessThanOrEqual(500);
        expect(JSON.stringify(body)).not.toMatch(/"(tempDir|stack)":/);
      }),
      { numRuns: 200 },
    );
  });
});
