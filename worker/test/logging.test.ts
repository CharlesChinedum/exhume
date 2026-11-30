import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createLogger, sanitizeDetails, truncateAscii, type RunLogFields } from "../src/logging.js";

function setup(options: { logClientIp?: boolean } = {}) {
  const lines: string[] = [];
  const logger = createLogger({
    write: (l) => lines.push(l),
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    ...options,
  });
  const parsed = () => lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  return { lines, logger, parsed };
}

const runFields: RunLogFields = {
  runId: "r1",
  entryId: "bec",
  durationMs: 1234,
  outcome: "succeeded",
  errorCode: null,
  calls: 100,
  counts: { match: 90, exorcised: 10 },
  firstExorcismFuzzOrdinal: 7,
  acceptance: "passed",
  cachedReportUpdated: true,
};

describe("worker logging", () => {
  it("writes one JSON line with ts, level and msg", () => {
    const { logger, lines, parsed } = setup();
    logger.log("info", "hello", { a: 1 });
    expect(lines).toHaveLength(1);
    expect(parsed()[0]).toEqual({ ts: "2026-01-02T03:04:05.000Z", level: "info", msg: "hello", a: 1 });
  });

  it("does not let fields override ts, level or msg", () => {
    const { logger, parsed } = setup();
    logger.log("info", "m", { ts: "x", level: "y", msg: "z" });
    expect(parsed()[0]).toMatchObject({ level: "info", msg: "m", ts: "2026-01-02T03:04:05.000Z" });
  });

  it("omits ip when logClientIp is false and includes it when true", () => {
    const req = { method: "GET", route: "/healthz", status: 200, durationMs: 3, ip: "1.2.3.4" };
    const off = setup({ logClientIp: false });
    off.logger.request(req);
    expect(off.parsed()[0]).not.toHaveProperty("ip");
    const def = setup();
    def.logger.request(req);
    expect(def.parsed()[0]).not.toHaveProperty("ip");
    const on = setup({ logClientIp: true });
    on.logger.request(req);
    expect(on.parsed()[0]?.ip).toBe("1.2.3.4");
  });

  it("request line has method, route, status, durationMs, origin and user-agent length only", () => {
    const { logger, parsed } = setup();
    logger.request({
      method: "POST",
      route: "/seances",
      status: 202,
      durationMs: 5,
      origin: "https://exhume.example",
      userAgentLength: 42,
    });
    expect(Object.keys(parsed()[0]!).sort()).toEqual(
      ["durationMs", "level", "method", "msg", "origin", "route", "status", "ts", "userAgentLength"].sort(),
    );
    expect(parsed()[0]).toMatchObject({ msg: "request", route: "/seances", userAgentLength: 42 });
  });

  it("request line without optional fields has no query, body or header keys", () => {
    const { logger, lines } = setup();
    logger.request({ method: "GET", route: "/seances/:id", status: 200, durationMs: 1, origin: null });
    const o = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(Object.keys(o).sort()).toEqual(["durationMs", "level", "method", "msg", "route", "status", "ts"]);
    expect(lines[0]).not.toContain("?");
  });

  it("run line has the fields of Requirement 18.2", () => {
    const { logger, parsed } = setup();
    logger.run(runFields);
    const o = parsed()[0]!;
    expect(o.msg).toBe("run");
    expect(o).toMatchObject(runFields);
    expect(Object.keys(o).sort()).toEqual(["ts", "level", "msg", ...Object.keys(runFields)].sort());
  });

  it("run line level is info on success and warn otherwise", () => {
    const { logger, parsed } = setup();
    logger.run(runFields);
    logger.run({ ...runFields, outcome: "failed", errorCode: "INTERNAL" });
    expect(parsed().map((o) => o.level)).toEqual(["info", "warn"]);
  });

  it("emits the documented msg name for every helper", () => {
    const { logger, parsed } = setup();
    logger.run(runFields);
    logger.request({ method: "GET", route: "/", status: 200, durationMs: 1 });
    logger.engineError({ runId: "r", code: "C", message: "m" });
    logger.startup({ config: { port: 8080 }, version: "1", readiness: { ok: true } });
    logger.busyRejected();
    logger.rateLimited("ip-requests");
    logger.acceptanceFailed({ runId: "r", entryId: "e", failed: ["a"] });
    logger.runKilled({ runId: "r", reason: "disk" });
    logger.cleanupFailed({ runId: "r", error: new Error("boom") });
    logger.startupSweep(3);
    logger.seedInvalid({ entryId: "e", failed: ["x"] });
    logger.cachedReportUpdated({ entryId: "e", runId: "r" });
    expect(parsed().map((o) => o.msg)).toEqual([
      "run",
      "request",
      "engine-error",
      "startup",
      "busy-rejected",
      "rate-limited",
      "acceptance-failed",
      "run-killed",
      "cleanup-failed",
      "startup-sweep",
      "seed-invalid",
      "cached-report-updated",
    ]);
    const byMsg = Object.fromEntries(parsed().map((o) => [o.msg, o]));
    expect(byMsg["rate-limited"]).toMatchObject({ scope: "ip-requests" });
    expect(byMsg["run-killed"]).toMatchObject({ reason: "disk" });
    expect(byMsg["startup-sweep"]).toMatchObject({ count: 3 });
    expect(byMsg["cleanup-failed"]?.error).toBe("Error: boom");
  });

  it("drops tempDir at any depth in engine details", () => {
    const { logger, parsed, lines } = setup();
    logger.engineError({
      runId: "r",
      code: "C",
      message: "m",
      details: { tempDir: "/tmp/a", keep: 1, nested: { tempDir: "/tmp/b", arr: [{ tempDir: "/tmp/c", x: 2 }] } },
    });
    expect(parsed()[0]?.details).toEqual({ keep: 1, nested: { arr: [{ x: 2 }] } });
    expect(lines[0]).not.toContain("tempDir");
    expect(lines[0]).not.toContain("/tmp/");
  });

  it("truncates a 5,000 character engine message to 2,000 ASCII characters", () => {
    const { logger, parsed } = setup();
    logger.engineError({ runId: "r", code: "C", message: "a".repeat(5000) });
    expect(parsed()[0]?.message).toBe("a".repeat(2000));
  });

  it("replaces non-ASCII with '?' and keeps the 2,000 limit", () => {
    expect(truncateAscii("héllo\n☃")).toBe("h?llo??");
    const { logger, parsed } = setup();
    logger.engineError({ runId: "r", code: "C", message: "é".repeat(5000) });
    expect(parsed()[0]?.message).toBe("?".repeat(2000));
  });

  it("survives cyclic and bigint details", () => {
    const cyc: Record<string, unknown> = { a: 1, big: 10n ** 30n };
    cyc.self = cyc;
    expect(sanitizeDetails(cyc)).toEqual({ a: 1, big: (10n ** 30n).toString(), self: "[circular]" });
    const { logger, lines } = setup();
    expect(() => logger.engineError({ runId: "r", code: "C", message: "m", details: cyc })).not.toThrow();
    expect(lines).toHaveLength(1);
    expect(() => JSON.parse(lines[0]!)).not.toThrow();
  });

  it("bounds very deep details", () => {
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 100; i++) {
      const next: Record<string, unknown> = {};
      deep.n = next;
      deep = next;
    }
    const { logger, lines } = setup();
    expect(() => logger.engineError({ runId: "r", code: "C", message: "m", details: root })).not.toThrow();
    expect(lines[0]).toContain("[truncated]");
  });

  it("ends every line with exactly one newline and has no raw newline inside", () => {
    const { logger, lines } = setup();
    logger.log("info", "multi\nline", { text: "a\nb\r\nc\u2028d" });
    logger.engineError({ runId: "r", code: "C", message: "x\ny\n\n" });
    logger.cleanupFailed({ runId: "r", error: "bad\nthing" });
    for (const l of lines) {
      expect(l.endsWith("\n")).toBe(true);
      expect(l.slice(0, -1)).not.toMatch(/[\r\n]/);
      expect(l.endsWith("\n\n")).toBe(false);
    }
  });

  it("logs no environment values: helpers accept only their named fields", () => {
    const { logger, lines } = setup();
    process.env.EXHUME_TEST_SECRET = "s3cr3t-value";
    try {
      logger.startup({ config: { port: 8080 }, version: "1", readiness: {} });
      logger.run(runFields);
      logger.request({ method: "GET", route: "/", status: 200, durationMs: 1 });
    } finally {
      delete process.env.EXHUME_TEST_SECRET;
    }
    expect(lines.join("")).not.toContain("s3cr3t-value");
  });

  it("property: arbitrary field values always produce a single valid JSON line", () => {
    fc.assert(
      fc.property(
        fc.string(),
        fc.dictionary(fc.string(), fc.jsonValue()),
        fc.constantFrom("debug", "info", "warn", "error"),
        (msg, fields, level) => {
          const { logger, lines } = setup();
          logger.log(level, msg, fields);
          expect(lines).toHaveLength(1);
          const l = lines[0]!;
          expect(l.endsWith("\n")).toBe(true);
          expect(l.slice(0, -1)).not.toMatch(/[\r\n]/);
          const o = JSON.parse(l) as Record<string, unknown>;
          expect(o.msg).toBe(msg);
          expect(o.level).toBe(level);
          expect(typeof o.ts).toBe("string");
        },
      ),
      { numRuns: 200 },
    );
  });

  it("property: engineError output is a single valid JSON line, ASCII message <= 2,000, no tempDir", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 6000 }), fc.jsonValue(), (message, details) => {
        const { logger, lines, parsed } = setup();
        logger.engineError({ runId: "r", code: "C", message, details: { tempDir: "/x", details } });
        expect(lines).toHaveLength(1);
        expect(lines[0]!.slice(0, -1)).not.toMatch(/[\r\n]/);
        const o = parsed()[0]!;
        const m = o.message as string;
        expect(m.length).toBeLessThanOrEqual(2000);
        expect(m).toMatch(/^[\x20-\x7e]*$/);
        expect(Object.keys(o.details as object)).not.toContain("tempDir");
      }),
      { numRuns: 100 },
    );
  });
});
