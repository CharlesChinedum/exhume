import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { parseReport, serializeReport } from "../../engine/src/seance/index.js";
import { errorBody, fixedMessage } from "../src/errors.js";
import { RateLimiter } from "../src/rate-limit.js";
import type { RouteContext } from "../src/router.js";
import { Router } from "../src/router.js";
import type { Run } from "../src/run-manager.js";
import {
  eventsHandler,
  isJsonContentType,
  registerSeanceRoutes,
  startHandler,
  statusHandler,
  validateStartBody,
} from "../src/routes/seances.js";
import type { ServerDeps } from "../src/server.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const parsedReport = parseReport(readFileSync(path.join(ROOT, "graveyard/bec/seance-report.json"), "utf8"));
if (!parsedReport.ok) throw new Error(parsedReport.error.message);
const report = parsedReport.value;

const NOW = Date.parse("2026-06-01T12:00:10.000Z");
const ID = "0123456789abcdef0123456789abcdef";

function makeRun(over: Partial<Run> = {}): Run {
  return {
    id: ID,
    entryId: "bec",
    status: "running",
    phase: "discovery",
    startedAt: "2026-06-01T12:00:00.000Z",
    finishedAt: null,
    timeoutSeconds: 300,
    deadlineAt: Date.parse("2026-06-01T12:05:00.000Z"),
    progress: {
      phase: "discovery",
      elapsedMs: 10_000,
      calls: 5,
      fuzzCalls: 4,
      counts: { match: 5, "reason-modernised": 0, exorcised: 0, "port-bug": 0 },
      firstExorcismFuzzOrdinal: null,
      updatedAt: "2026-06-01T12:00:10.000Z",
    },
    report: null,
    error: null,
    cachedReportUpdated: false,
    ...over,
  };
}

interface Out {
  status?: number;
  body?: any;
  text?: string;
  headers?: Record<string, string>;
}

function harness(opts: {
  startResult?: ReturnType<ServerDeps["runManager"]["start"]>;
  runs?: Run[];
  cached?: boolean;
  limiter?: RateLimiter;
  subscribe?: ServerDeps["sse"]["subscribe"];
  maxBodyBytes?: number;
}) {
  const limiter = opts.limiter ?? new RateLimiter({ requestsPerMinute: 100, startsPerHour: 5, dailyBudget: 24, now: () => NOW });
  const start = vi.fn(() => opts.startResult ?? { ok: true as const, value: makeRun({ phase: "building" }) });
  const subscribe = vi.fn(opts.subscribe ?? (() => ({ ok: true as const })));
  const logger = { rateLimited: vi.fn(), busyRejected: vi.fn(), log: vi.fn() };
  const deps = {
    config: { maxBodyBytes: opts.maxBodyBytes ?? 1024 },
    logger,
    limiter,
    sse: { subscribe },
    now: () => NOW,
    cache: { get: () => (opts.cached ? { entryId: "bec", generatedAt: "g", source: "seed", runId: null, report } : undefined) },
    runManager: { start, get: (id: string) => (opts.runs ?? []).find((r) => r.id === id) },
  } as unknown as ServerDeps;

  async function call(
    handler: (ctx: RouteContext) => void | Promise<void>,
    req: { headers?: Record<string, string>; body?: string; params?: Record<string, string>; ip?: string },
  ): Promise<Out> {
    const out: Out = {};
    const socket = { destroy: vi.fn(), setTimeout: vi.fn(), setNoDelay: vi.fn() };
    const stream = Readable.from(req.body === undefined ? [] : [Buffer.from(req.body)]) as any;
    stream.headers = req.headers ?? {};
    stream.socket = socket;
    const res = new EventEmitter();
    const ctx = {
      req: stream,
      res,
      ip: req.ip ?? "1.2.3.4",
      params: req.params ?? {},
      deps,
      sendJson(status: number, body: unknown, headers?: Record<string, string>) {
        Object.assign(out, { status, body, headers: headers ?? {} });
        res.emit("finish");
      },
      sendJsonText(status: number, text: string, headers?: Record<string, string>) {
        Object.assign(out, { status, text, body: JSON.parse(text), headers: headers ?? {} });
      },
      sendError(status: number, code: any, o: any = {}) {
        const body = errorBody(code, o.message ?? fixedMessage(code), o.details);
        Object.assign(out, { status, body, headers: o.headers ?? {} });
        res.emit("finish");
      },
    } as unknown as RouteContext;
    await handler(ctx);
    (out as any).socket = socket;
    return out;
  }
  return { call, start, subscribe, logger, limiter };
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

describe("seances routes: registration", () => {
  it("registers the three routes with their exact paths", () => {
    const router = new Router();
    registerSeanceRoutes(router);
    expect(router.list().map((r) => `${r.method} ${r.pattern}`)).toEqual([
      "POST /seances",
      "GET /seances/:id",
      "GET /seances/:id/events",
    ]);
  });
});

describe("validateStartBody / content type", () => {
  it("accepts exactly one entryId in the catalogue", () => {
    expect(validateStartBody('{"entryId":"bec-planted"}')).toEqual({ ok: true, entryId: "bec-planted" });
  });
  it("rejects malformed, non-object, bad and extra properties", () => {
    for (const t of ["", "{", "[]", "null", "3", '"bec"']) expect(validateStartBody(t)).toMatchObject({ ok: false, code: "INVALID_REQUEST" });
    expect(validateStartBody("{}")).toMatchObject({ code: "INVALID_REQUEST", details: { fields: ["entryId"] } });
    expect(validateStartBody('{"entryId":5}')).toMatchObject({ details: { fields: ["entryId"] } });
    expect(validateStartBody('{"entryId":"Bad_ID"}')).toMatchObject({ details: { fields: ["entryId"] } });
    expect(validateStartBody('{"entryId":"bec","x":1,"y":2}')).toMatchObject({ details: { fields: ["x", "y"] } });
    expect(validateStartBody('{"entryId":"nope"}')).toEqual({
      ok: false,
      code: "UNKNOWN_ENTRY",
      details: { validEntryIds: ["bec", "bec-planted"] },
    });
  });
  it("parses the content type with parameters", () => {
    expect(isJsonContentType("Application/JSON; charset=utf-8")).toBe(true);
    expect(isJsonContentType("text/plain")).toBe(false);
    expect(isJsonContentType(undefined)).toBe(false);
  });
});

describe("POST /seances", () => {
  it("answers 202 with the body and Location, and records the start after creation", async () => {
    const h = harness({});
    const spy = vi.spyOn(h.limiter, "recordStart");
    const out = await h.call(startHandler, { headers: JSON_HEADERS, body: '{"entryId":"bec"}' });
    expect(out.status).toBe(202);
    expect(out.body).toEqual({
      id: ID,
      entryId: "bec",
      status: "running",
      phase: "building",
      startedAt: "2026-06-01T12:00:00.000Z",
      timeoutSeconds: 300,
      links: { self: `/seances/${ID}`, events: `/seances/${ID}/events` },
    });
    expect(out.headers).toEqual({ Location: `/seances/${ID}` });
    expect(spy).toHaveBeenCalledWith("1.2.3.4");
  });

  it("answers 415 before reading the body, and 413 over the limit, without a start", async () => {
    const h = harness({ maxBodyBytes: 10 });
    const a = await h.call(startHandler, { headers: { "content-type": "text/plain" }, body: "{}" });
    expect(a.status).toBe(415);
    const b = await h.call(startHandler, { headers: JSON_HEADERS, body: '{"entryId":"bec"}' });
    expect(b.status).toBe(413);
    expect(b.body.error.code).toBe("PAYLOAD_TOO_LARGE");
    expect(h.start).not.toHaveBeenCalled();
  });

  it("answers 400 for a bad body and consumes no start slot", async () => {
    const h = harness({});
    const spy = vi.spyOn(h.limiter, "recordStart");
    for (const body of ["", "{", '{"entryId":"nope"}', '{"entryId":"bec","a":1}']) {
      const out = await h.call(startHandler, { headers: JSON_HEADERS, body });
      expect(out.status).toBe(400);
    }
    expect(h.start).not.toHaveBeenCalled();
    expect(spy).not.toHaveBeenCalled();
  });

  it("answers 429 RATE_LIMITED with scope, Retry-After and no cached report once ip-starts is used up", async () => {
    const limiter = new RateLimiter({ requestsPerMinute: 100, startsPerHour: 1, dailyBudget: 24, now: () => NOW });
    limiter.recordStart("1.2.3.4");
    const h = harness({ limiter, cached: true });
    const out = await h.call(startHandler, { headers: JSON_HEADERS, body: '{"entryId":"bec"}' });
    expect(out.status).toBe(429);
    expect(out.body.error.code).toBe("RATE_LIMITED");
    expect(out.body.error.details.scope).toBe("ip-starts");
    expect(Number(out.headers?.["Retry-After"])).toBeGreaterThanOrEqual(1);
    expect(out.body.cachedReport).toBeUndefined();
    expect(h.start).not.toHaveBeenCalled();
  });

  it("answers 429 BUSY with busy, the requested entry's cachedReport and Retry-After to the deadline; no start counted", async () => {
    const active = makeRun();
    const h = harness({ startResult: { ok: false, error: "BUSY", active }, cached: true });
    const spy = vi.spyOn(h.limiter, "recordStart");
    const out = await h.call(startHandler, { headers: JSON_HEADERS, body: '{"entryId":"bec"}' });
    expect(out.status).toBe(429);
    expect(out.body.error).toMatchObject({ code: "BUSY" });
    expect(out.body.busy).toEqual({
      runId: ID,
      entryId: "bec",
      status: "running",
      phase: "discovery",
      startedAt: active.startedAt,
      elapsedMs: 10_000,
      timeoutSeconds: 300,
      progress: active.progress,
    });
    expect(out.body.cachedReport).toMatchObject({ entryId: "bec", source: "seed", runId: null });
    expect(out.text).toContain(`"report":${serializeReport(report).trimEnd()}`);
    expect(out.headers).toEqual({ "Retry-After": "290" });
    expect(spy).not.toHaveBeenCalled();
    expect(h.logger.busyRejected).toHaveBeenCalled();
  });

  it("answers 500 INTERNAL and records no start when start reports a graveyard load failure", async () => {
    const h = harness({ startResult: { ok: false, error: "INTERNAL" } });
    const spy = vi.spyOn(h.limiter, "recordStart");
    const out = await h.call(startHandler, { headers: JSON_HEADERS, body: '{"entryId":"bec"}' });
    expect(out.status).toBe(500);
    expect(out.body.error.code).toBe("INTERNAL");
    expect(spy).not.toHaveBeenCalled();
    expect(h.logger.busyRejected).not.toHaveBeenCalled();
  });
  it("sets cachedReport to null when the entry has none, and Retry-After to at least 1", async () => {
    const active = makeRun({ deadlineAt: NOW - 5000 });
    const h = harness({ startResult: { ok: false, error: "BUSY", active } });
    const out = await h.call(startHandler, { headers: JSON_HEADERS, body: '{"entryId":"bec-planted"}' });
    expect(out.body.cachedReport).toBeNull();
    expect(out.headers).toEqual({ "Retry-After": "1" });
  });
});

describe("GET /seances/:id", () => {
  it("returns the status object for a running and a finished run", async () => {
    const running = makeRun();
    const done = makeRun({
      id: "f".repeat(32),
      status: "succeeded",
      phase: null,
      finishedAt: "2026-06-01T12:00:08.000Z",
      report,
      cachedReportUpdated: true,
    });
    const h = harness({ runs: [running, done] });
    const a = await h.call(statusHandler, { params: { id: ID } });
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ id: ID, status: "running", phase: "discovery", finishedAt: null, elapsedMs: 10_000, report: null, error: null });
    const b = await h.call(statusHandler, { params: { id: "f".repeat(32) } });
    expect(b.body).toMatchObject({ status: "succeeded", phase: null, elapsedMs: 8000, cachedReportUpdated: true });
    expect(b.body.report).not.toBeNull();
  });

  it("answers 404 RUN_NOT_FOUND for a malformed or unknown id", async () => {
    const h = harness({ runs: [makeRun()] });
    for (const id of ["abc", "G".repeat(32), "0".repeat(32), ID.toUpperCase()]) {
      const out = await h.call(statusHandler, { params: { id } });
      expect(out.status).toBe(404);
      expect(out.body.error.code).toBe("RUN_NOT_FOUND");
    }
  });
});

describe("GET /seances/:id/events", () => {
  it("answers 404 JSON for a bad id and never subscribes", async () => {
    const h = harness({});
    const out = await h.call(eventsHandler, { params: { id: "zz" } });
    expect(out.status).toBe(404);
    expect(out.body.error.code).toBe("RUN_NOT_FOUND");
    expect(h.subscribe).not.toHaveBeenCalled();
  });

  it("subscribes with the client ip, clears the socket timeout, and writes nothing itself", async () => {
    const h = harness({ runs: [makeRun()] });
    const out = await h.call(eventsHandler, { params: { id: ID }, ip: "9.9.9.9" });
    expect(out.status).toBeUndefined();
    expect(h.subscribe).toHaveBeenCalledWith(expect.objectContaining({ ip: "9.9.9.9", run: expect.objectContaining({ id: ID }) }));
    expect((out as any).socket.setTimeout).toHaveBeenCalledWith(0);
  });

  it("answers 429 RATE_LIMITED scope sse when the hub refuses", async () => {
    const h = harness({ runs: [makeRun()], subscribe: () => ({ ok: false, reason: "ip-limit" }) });
    const out = await h.call(eventsHandler, { params: { id: ID } });
    expect(out.status).toBe(429);
    expect(out.body.error).toMatchObject({ code: "RATE_LIMITED", details: { scope: "sse" } });
    expect(Number(out.headers?.["Retry-After"])).toBeGreaterThanOrEqual(1);
  });
});
