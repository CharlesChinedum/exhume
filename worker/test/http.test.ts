/**
 * HTTP-level tests (task 22.4): the real `createServer` on an ephemeral port, the real run manager,
 * limiter, SSE hub, router and readiness, with a scripted `runEngine` and a fake process runner.
 * No forge runs.
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import Ajv from "ajv";
import { afterEach, describe, expect, it } from "vitest";

import { parseReport, validateReport, type SeanceError, type SeanceReport } from "../../engine/src/seance/index.js";
import { ERROR_BODY_SCHEMA, fixedMessage } from "../src/errors.js";
import { createLogger } from "../src/logging.js";
import type { ProgressAggregate } from "../src/progress.js";
import { RateLimiter } from "../src/rate-limit.js";
import { CHECK_NAMES, createReadiness, type CheckResults, type Readiness } from "../src/readiness.js";
import type { CachedReport } from "../src/report-cache.js";
import { createRunManager, type RunEngine, type RunManager } from "../src/run-manager.js";
import { createServer } from "../src/server.js";
import { SseHub } from "../src/sse.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, "../..");
const planted = JSON.parse(readFileSync(path.join(ROOT, "worker/seeds/bec-planted.json"), "utf8")) as SeanceReport;
const parsedBec = parseReport(readFileSync(path.join(ROOT, "graveyard/bec/seance-report.json"), "utf8"));
if (!parsedBec.ok) throw new Error(parsedBec.error.message);
const becReport = parsedBec.value;

// The schema declares draft-07, which the default Ajv class supports.
const validateErrorBody = new Ajv.default({ allErrors: true, strict: true }).compile(ERROR_BODY_SCHEMA);

const ALLOWED = "http://localhost:3000";
const ALLOWED_2 = "https://exhume.example";
const DISALLOWED = "http://evil.example";
const START_TIME = Date.parse("2026-06-01T12:00:00.000Z");
const ZERO_COUNTS = { match: 0, "reason-modernised": 0, exorcised: 0, "port-bug": 0 };

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

/** Scripted engine: reports the phases through the manager's runner wrapper, then waits for `release()`. */
class ScriptedEngine {
  calls = 0;
  auto = false;
  /** When set, the engine ends with this error instead of a report. */
  failWith: SeanceError | undefined;
  private readonly pending: Array<() => void> = [];

  readonly run: RunEngine = async (_input, opts) => {
    this.calls += 1;
    const runner = opts.runner!;
    await runner.run("forge", ["build", "--offline"], { cwd: "/x", env: {}, timeoutMs: 1 });
    await runner.run("forge", ["test", "--match-contract", "^SeanceDiscovery$"], { cwd: "/x", env: {}, timeoutMs: 1 });
    if (!this.auto) await new Promise<void>((resolve) => this.pending.push(resolve));
    if (this.failWith !== undefined) return { ok: false, error: this.failWith };
    return { ok: true, value: { report: planted } };
  };

  release(): void {
    this.pending.shift()?.();
  }
  releaseAll(): void {
    while (this.pending.length > 0) this.release();
  }
}

interface Harness {
  port: number;
  engine: ScriptedEngine;
  clock: { t: number; now(): number };
  readiness: Readiness;
  runManager: RunManager;
  /** Progress callbacks of the fake record-file pollers, one per Run that reached discovery. */
  pollers: Array<(agg: ProgressAggregate) => void>;
  close(): Promise<void>;
}

interface HarnessOptions {
  allowedOrigins?: string[];
  requestsPerMinute?: number;
  startsPerHour?: number;
  dailyBudget?: number;
  ready?: boolean;
  autoEngine?: boolean;
  failWith?: SeanceError;
  graveyardDir?: string;
}

const open: Harness[] = [];
afterEach(async () => {
  while (open.length > 0) await open.pop()!.close();
});

function passAll(): CheckResults {
  return Object.fromEntries(CHECK_NAMES.map((n) => [n, "pass"])) as unknown as CheckResults;
}

async function startHarness(o: HarnessOptions = {}): Promise<Harness> {
  const clock = { t: START_TIME, now() { return this.t; } };
  const now = (): number => clock.t;
  const logger = createLogger({ write: () => undefined });
  const engine = new ScriptedEngine();
  engine.auto = o.autoEngine ?? false;
  engine.failWith = o.failWith;
  const readiness = createReadiness();
  if (o.ready !== false) readiness.setStartupResults(passAll());

  const cached = new Map<string, CachedReport>([
    ["bec", { entryId: "bec", generatedAt: "2026-05-01T00:00:00.000Z", source: "seed", runId: null, report: becReport }],
  ]);
  const cache = {
    get: (id: string) => cached.get(id),
    async replace(entryId: string, report: SeanceReport, runId: string) {
      cached.set(entryId, {
        entryId: entryId as CachedReport["entryId"],
        generatedAt: new Date(now()).toISOString(),
        source: "run",
        runId,
        report,
      });
    },
  };

  const sse = new SseHub({ maxConnections: 10, maxPerIp: 5 });
  const pollers: Array<(agg: ProgressAggregate) => void> = [];
  const zero: ProgressAggregate = { calls: 0, fuzzCalls: 0, counts: { ...ZERO_COUNTS }, firstExorcismFuzzOrdinal: null };

  const runManager = createRunManager({
    config: {
      runTmpRoot: "/nonexistent",
      graveyardDir: o.graveyardDir ?? path.join(ROOT, "graveyard"),
      seanceTimeoutSeconds: 300,
      runRetentionMinutes: 60,
      maxRetainedRuns: 20,
      runDiskLimitMb: 256,
    },
    logger,
    cache,
    sse,
    runner: { run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }), killAll: async () => {} },
    runEngine: engine.run,
    now,
    createRunDirectory: async () => "/nonexistent/dir",
    removeRunDirectory: async () => undefined,
    watchDisk: () => () => undefined,
    createPoller: (opts) => {
      pollers.push(opts.onProgress);
      return { start() {}, stop() {}, flush: async () => zero, snapshot: () => zero };
    },
  });

  const limiter = new RateLimiter({
    requestsPerMinute: o.requestsPerMinute ?? 1000,
    startsPerHour: o.startsPerHour ?? 5,
    dailyBudget: o.dailyBudget ?? 24,
    now,
  });

  const server = createServer({
    config: { allowedOrigins: o.allowedOrigins ?? [ALLOWED], trustFlyClientIp: true, maxBodyBytes: 1024 },
    logger,
    limiter,
    sse,
    now,
    readiness,
    runManager,
    cache,
    version: "test-version",
    uptimeSeconds: () => 12.7,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;

  const h: Harness = {
    port,
    engine,
    clock,
    readiness,
    runManager,
    pollers,
    async close() {
      engine.auto = true;
      engine.releaseAll();
      sse.closeAll();
      await runManager.shutdown();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  open.push(h);
  return h;
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: string;
  json: any;
}

interface SendOptions {
  headers?: Record<string, string>;
  body?: string;
  /** Client_IP, sent as Fly-Client-IP (the harness trusts it). */
  ip?: string;
}

/** One request on its own connection. Every reply is checked for `no-store` and, for errors, the Error_Body schema. */
function send(h: Harness, method: string, urlPath: string, o: SendOptions = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: h.port,
        method,
        path: urlPath,
        agent: false,
        headers: { "fly-client-ip": o.ip ?? "10.0.0.1", ...o.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const isJson = (res.headers["content-type"] ?? "").startsWith("application/json");
          const reply: Reply = { status: res.statusCode ?? 0, headers: res.headers, text, json: isJson ? JSON.parse(text) : undefined };
          try {
            expect(reply.headers["cache-control"]).toBe("no-store");
            if (reply.status >= 400 && reply.json !== undefined) {
              // The full body is validated, including the BUSY response's `busy` and `cachedReport`.
              const ok = validateErrorBody(reply.json);
              expect(ok, JSON.stringify(validateErrorBody.errors)).toBe(true);
            }
            resolve(reply);
          } catch (e) {
            reject(e);
          }
        });
      },
    );
    req.on("error", reject);
    req.end(o.body);
  });
}

const get = (h: Harness, p: string, o?: SendOptions): Promise<Reply> => send(h, "GET", p, o);
const post = (h: Harness, body: string | undefined, o: SendOptions = {}): Promise<Reply> =>
  send(h, "POST", "/seances", { ...o, headers: { "content-type": "application/json", ...o.headers }, ...(body === undefined ? {} : { body }) });
const start = (h: Harness, entryId = "bec-planted", o?: SendOptions): Promise<Reply> => post(h, JSON.stringify({ entryId }), o);

async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 3000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error("until: timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

async function waitStatus(h: Harness, id: string, status: string): Promise<any> {
  return until(async () => {
    const r = await get(h, `/seances/${id}`);
    return r.json.status === status ? r.json : undefined;
  });
}

/** Waits until the engine is inside its gate (phase discovery), so the phase is deterministic. */
async function waitDiscovery(h: Harness, id: string): Promise<void> {
  await until(async () => (await get(h, `/seances/${id}`)).json.phase === "discovery");
}

/** Reads the raw response of a hand-written request until the server closes the socket. */
function rawRequest(h: Harness, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(h.port, "127.0.0.1");
    let data = "";
    socket.setEncoding("utf8");
    socket.on("data", (c: string) => (data += c));
    socket.on("close", () => resolve(data));
    socket.on("error", (e: NodeJS.ErrnoException) => (e.code === "ECONNRESET" ? resolve(data) : reject(e)));
    socket.write(request);
  });
}

interface SseEvent {
  id: number;
  event: string;
  data: any;
}

interface SseConn {
  status: number;
  headers: http.IncomingHttpHeaders;
  events: SseEvent[];
  ended: Promise<void>;
  waitFor(pred: (events: SseEvent[]) => boolean, ms?: number): Promise<void>;
}

function openSse(h: Harness, id: string): Promise<SseConn> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: h.port, path: `/seances/${id}/events`, agent: false, headers: { "fly-client-ip": "10.0.0.1", accept: "text/event-stream" } },
      (res) => {
        const events: SseEvent[] = [];
        let buffer = "";
        res.setEncoding("utf8");
        const ended = new Promise<void>((r) => res.on("close", () => r()));
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let i: number;
          while ((i = buffer.indexOf("\n\n")) !== -1) {
            const block = buffer.slice(0, i);
            buffer = buffer.slice(i + 2);
            const field = (name: string): string | undefined =>
              block.split("\n").find((l) => l.startsWith(`${name}: `))?.slice(name.length + 2);
            const event = field("event");
            if (event === undefined) continue; // the `retry:` preamble
            events.push({ id: Number(field("id")), event, data: JSON.parse(field("data") ?? "null") });
          }
        });
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          events,
          ended,
          waitFor: (pred, ms = 4000) => until(() => (pred(events) ? true : undefined), ms).then(() => undefined),
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("GET /entries and the cached report", () => {
  it("lists bec then bec-planted with lastReport and busy", async () => {
    const h = await startHarness();
    const r = await get(h, "/entries");
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(r.json.entries.map((e: any) => e.id)).toEqual(["bec", "bec-planted"]);
    const [bec, plantedEntry] = r.json.entries;
    expect(bec).toMatchObject({ contract: "BecToken", solcVersion: "0.4.19", optimizer: false, plantedBugDemonstration: false, busy: false });
    expect(plantedEntry).toMatchObject({ plantedBugDemonstration: true, busy: false });
    expect(bec.lastReport).toEqual({
      available: true,
      generatedAt: "2026-05-01T00:00:00.000Z",
      source: "seed",
      runId: null,
      firstExorcismFuzzOrdinal: becReport.firstExorcismFuzzOrdinal,
      counts: becReport.counts,
    });
    expect(plantedEntry.lastReport).toEqual({
      available: false,
      generatedAt: null,
      source: null,
      runId: null,
      firstExorcismFuzzOrdinal: null,
      counts: null,
    });
  });

  it("serves the cached report and answers 404 UNKNOWN_ENTRY and NO_CACHED_REPORT", async () => {
    const h = await startHarness();
    const ok = await get(h, "/entries/bec/report");
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ entryId: "bec", source: "seed", runId: null });
    expect(validateReport(ok.json.report).ok).toBe(true);

    const none = await get(h, "/entries/bec-planted/report");
    expect(none.status).toBe(404);
    expect(none.json.error.code).toBe("NO_CACHED_REPORT");

    for (const id of ["nope", "BEC", "bec%2f"]) {
      const unknown = await get(h, `/entries/${id}/report`);
      expect(unknown.status).toBe(404);
      expect(unknown.json.error.code).toBe("UNKNOWN_ENTRY");
    }
  });
});

describe("POST /seances lifecycle", () => {
  it("answers 202 with Location, shows running then succeeded, and updates the cache and entries", async () => {
    const h = await startHarness();
    const r = await start(h);
    expect(r.status).toBe(202);
    const id: string = r.json.id;
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(r.headers.location).toBe(`/seances/${id}`);
    expect(r.json).toMatchObject({
      entryId: "bec-planted",
      status: "running",
      timeoutSeconds: 300,
      links: { self: `/seances/${id}`, events: `/seances/${id}/events` },
    });

    await waitDiscovery(h, id);
    const running = await get(h, `/seances/${id}`);
    expect(running.status).toBe(200);
    expect(running.json).toMatchObject({ id, status: "running", phase: "discovery", finishedAt: null, report: null, error: null });
    const entries = await get(h, "/entries");
    expect(entries.json.entries.map((e: any) => e.busy)).toEqual([false, true]);

    h.clock.t += 7000;
    h.engine.release();
    const done = await waitStatus(h, id, "succeeded");
    expect(done).toMatchObject({ phase: null, error: null, cachedReportUpdated: true });
    expect(validateReport(done.report).ok).toBe(true);
    expect(done.elapsedMs).toBe(7000);

    const cached = await get(h, "/entries/bec-planted/report");
    expect(cached.status).toBe(200);
    expect(cached.json).toMatchObject({ entryId: "bec-planted", source: "run", runId: id });
    const after = await get(h, "/entries");
    expect(after.json.entries.map((e: any) => e.busy)).toEqual([false, false]);
    expect(after.json.entries[1].lastReport).toMatchObject({ available: true, source: "run", runId: id });
  });

  it.each(["MISSING_INPUT", "INVALID_INPUT", "AUTOPSY_REJECTED"] as const)(
    "a Run ending with engine code %s shows that code as error.code (Requirement 10.6)",
    async (code) => {
      const h = await startHarness({ autoEngine: true, failWith: { code, message: "engine detail /secret/path" } });
      const r = await start(h);
      expect(r.status).toBe(202);
      const done = await waitStatus(h, r.json.id, "failed");
      expect(done.error).toEqual({ code, message: fixedMessage(code) });
      expect(done.report).toBeNull();
    },
  );

  it("answers 500 INTERNAL, starts no Run and consumes no start slot when the graveyard input fails to load (Requirement 3.11)", async () => {
    const h = await startHarness({ graveyardDir: "/nonexistent-graveyard", startsPerHour: 1 });
    const r = await start(h);
    expect(r.status).toBe(500);
    expect(r.json.error.code).toBe("INTERNAL");
    expect(h.runManager.list()).toHaveLength(0);
    expect(h.engine.calls).toBe(0);
    // the one start slot of this IP is still unused: a second try is again 500, not RATE_LIMITED
    expect((await start(h)).status).toBe(500);
  });

  it("answers a second start with 429 BUSY, a validating cachedReport (or null) and Retry-After", async () => {
    const h = await startHarness();
    const first = await start(h, "bec-planted");
    expect(first.status).toBe(202);
    await waitDiscovery(h, first.json.id);
    h.clock.t += 10_000;

    const busy = await start(h, "bec");
    expect(busy.status).toBe(429);
    expect(busy.json.error.code).toBe("BUSY");
    expect(busy.json.busy).toMatchObject({ runId: first.json.id, entryId: "bec-planted", status: "running", phase: "discovery", elapsedMs: 10_000, timeoutSeconds: 300 });
    expect(busy.json.cachedReport).toMatchObject({ entryId: "bec", source: "seed", runId: null });
    expect(validateReport(busy.json.cachedReport.report).ok).toBe(true);
    expect(busy.headers["retry-after"]).toBe("290");

    const busyNoCache = await start(h, "bec-planted");
    expect(busyNoCache.status).toBe(429);
    expect(busyNoCache.json.error.code).toBe("BUSY");
    expect(busyNoCache.json.cachedReport).toBeNull();
    expect(h.engine.calls).toBe(1);
  });

  it("answers the sixth start in an hour with 429 RATE_LIMITED scope ip-starts and no cached report", async () => {
    const h = await startHarness({ autoEngine: true, startsPerHour: 5 });
    for (let i = 0; i < 5; i++) {
      const r = await start(h, "bec-planted");
      // Earlier runs cached a report for this entry, so a leak into the RATE_LIMITED answer would show.
      expect(r.status).toBe(202);
      await waitStatus(h, r.json.id, "succeeded");
    }
    const sixth = await start(h, "bec-planted");
    expect(sixth.status).toBe(429);
    expect(sixth.json.error.code).toBe("RATE_LIMITED");
    expect(sixth.json.error.details).toEqual({ scope: "ip-starts" });
    expect(Number(sixth.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(Object.keys(sixth.json)).toEqual(["error"]);
    expect(h.engine.calls).toBe(5);

    // Another client is unaffected, and the first client may start again once the window has passed.
    const other = await start(h, "bec-planted", { ip: "10.0.0.2" });
    expect(other.status).toBe(202);
    await waitStatus(h, other.json.id, "succeeded");
    h.clock.t += 3601 * 1000;
    const later = await start(h, "bec-planted");
    expect(later.status).toBe(202);
  });
});

describe("error table", () => {
  it("400 INVALID_REQUEST for bad JSON, an extra property and a missing entryId", async () => {
    const h = await startHarness();
    for (const body of ["{", "", "[]", '{"entryId":"bec","extra":1}', "{}", '{"entryId":7}']) {
      const r = await post(h, body);
      expect(r.status, body).toBe(400);
      expect(r.json.error.code, body).toBe("INVALID_REQUEST");
    }
    const extra = await post(h, '{"entryId":"bec","extra":1}');
    expect(extra.json.error.details).toEqual({ fields: ["extra"] });
    const missing = await post(h, "{}");
    expect(missing.json.error.details).toEqual({ fields: ["entryId"] });
    expect(h.engine.calls).toBe(0);
  });

  it("400 UNKNOWN_ENTRY lists validEntryIds", async () => {
    const h = await startHarness();
    const r = await post(h, '{"entryId":"nope"}');
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("UNKNOWN_ENTRY");
    expect(r.json.error.details).toEqual({ validEntryIds: ["bec", "bec-planted"] });
  });

  it("404 NOT_FOUND and RUN_NOT_FOUND", async () => {
    const h = await startHarness();
    const nf = await get(h, "/nope");
    expect(nf.status).toBe(404);
    expect(nf.json.error.code).toBe("NOT_FOUND");
    for (const id of ["0".repeat(32), "abc", "G".repeat(32)]) {
      const r = await get(h, `/seances/${id}`);
      expect(r.status).toBe(404);
      expect(r.json.error.code).toBe("RUN_NOT_FOUND");
    }
  });

  it("405 METHOD_NOT_ALLOWED with Allow, before the content type is looked at", async () => {
    const h = await startHarness();
    const a = await send(h, "PUT", "/seances", { headers: { "content-type": "text/plain" }, body: "x" });
    expect(a.status).toBe(405);
    expect(a.json.error.code).toBe("METHOD_NOT_ALLOWED");
    expect(a.headers.allow).toBe("POST");
    const b = await send(h, "POST", "/entries");
    expect(b.status).toBe(405);
    expect(b.headers.allow).toBe("GET");
    const c = await get(h, "/seances");
    expect(c.status).toBe(405);
    expect(c.headers.allow).toBe("POST");
  });

  it("413 PAYLOAD_TOO_LARGE and 415 UNSUPPORTED_MEDIA_TYPE start no Run", async () => {
    const h = await startHarness();
    const big = await post(h, JSON.stringify({ entryId: "bec", pad: "a".repeat(2000) }));
    expect(big.status).toBe(413);
    expect(big.json.error.code).toBe("PAYLOAD_TOO_LARGE");
    const text = await send(h, "POST", "/seances", { headers: { "content-type": "text/plain" }, body: '{"entryId":"bec"}' });
    expect(text.status).toBe(415);
    expect(text.json.error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
    const none = await send(h, "POST", "/seances", { body: '{"entryId":"bec"}' });
    expect(none.status).toBe(415);
    expect(h.engine.calls).toBe(0);
  });

  it("431 for oversized headers on a raw socket, then closes", async () => {
    const h = await startHarness();
    const raw = await rawRequest(h, `GET /healthz HTTP/1.1\r\nHost: x\r\nX-Big: ${"a".repeat(9000)}\r\n\r\n`);
    expect(raw.startsWith("HTTP/1.1 431 ")).toBe(true);
    expect(raw.toLowerCase()).toContain("cache-control: no-store");
    expect(raw.toLowerCase()).toContain("connection: close");
  });

  it("503 NOT_READY with Retry-After during startup and shutdown; /healthz and /readyz stay answerable", async () => {
    const h = await startHarness({ ready: false });
    for (const [method, p] of [["GET", "/entries"], ["GET", "/entries/bec/report"], ["GET", `/seances/${"a".repeat(32)}`]] as const) {
      const r = await send(h, method, p);
      expect(r.status, p).toBe(503);
      expect(r.json.error.code).toBe("NOT_READY");
      expect(r.headers["retry-after"]).toBe("5");
    }
    const startup = await start(h, "bec");
    expect(startup.status).toBe(503);
    expect(startup.json.error.code).toBe("NOT_READY");
    expect((await get(h, "/healthz")).status).toBe(200);
    const readyz = await get(h, "/readyz");
    expect(readyz.status).toBe(503);
    expect(readyz.json.error.code).toBe("NOT_READY");
    expect(readyz.json.error.details.shuttingDown).toBe(false);
    expect(readyz.json.error.details.checks.forge).toBe("pending");
    expect(h.engine.calls).toBe(0);

    h.readiness.setStartupResults(passAll());
    const ready = await get(h, "/readyz");
    expect(ready.status).toBe(200);
    expect(ready.json).toEqual({ ready: true, checks: passAll() });
    expect((await get(h, "/entries")).status).toBe(200);

    h.readiness.markShuttingDown();
    const down = await get(h, "/entries");
    expect(down.status).toBe(503);
    expect(down.json.error.code).toBe("NOT_READY");
    expect(down.headers["retry-after"]).toBe("5");
    const downStart = await start(h, "bec");
    expect(downStart.status).toBe(503);
    const readyzDown = await get(h, "/readyz");
    expect(readyzDown.status).toBe(503);
    expect(readyzDown.json.error.details.shuttingDown).toBe(true);
  });
});

describe("CORS", () => {
  it("answers a disallowed Origin with 403 CORS_ORIGIN_NOT_ALLOWED, no Access-Control-* header and no Run", async () => {
    const h = await startHarness();
    const variants = [DISALLOWED, "HTTP://LOCALHOST:3000", `${ALLOWED}/`, "null"];
    for (const origin of variants) {
      const r = await start(h, "bec", { headers: { origin } });
      expect(r.status, origin).toBe(403);
      expect(r.json.error.code).toBe("CORS_ORIGIN_NOT_ALLOWED");
      expect(Object.keys(r.headers).filter((k) => k.startsWith("access-control-"))).toEqual([]);
    }
    const pre = await send(h, "OPTIONS", "/seances", { headers: { origin: DISALLOWED, "access-control-request-method": "POST" } });
    expect(pre.status).toBe(403);
    expect(Object.keys(pre.headers).filter((k) => k.startsWith("access-control-"))).toEqual([]);
    expect(h.engine.calls).toBe(0);
  });

  it("echoes exactly the allowed Origin with Vary: Origin and exposes Retry-After", async () => {
    const h = await startHarness({ allowedOrigins: [ALLOWED, ALLOWED_2] });
    for (const origin of [ALLOWED, ALLOWED_2]) {
      const r = await get(h, "/entries", { headers: { origin } });
      expect(r.status).toBe(200);
      expect(r.headers["access-control-allow-origin"]).toBe(origin);
      expect(r.headers.vary).toBe("Origin");
      expect(r.headers["access-control-expose-headers"]).toBe("Retry-After");
      expect(r.headers["access-control-allow-credentials"]).toBeUndefined();
    }
    const none = await get(h, "/entries");
    expect(Object.keys(none.headers).filter((k) => k.startsWith("access-control-"))).toEqual([]);
  });

  it("answers an allowed preflight with 204 and the allow headers", async () => {
    const h = await startHarness();
    for (const method of ["POST", "GET"]) {
      const r = await send(h, "OPTIONS", "/seances", { headers: { origin: ALLOWED, "access-control-request-method": method } });
      expect(r.status).toBe(204);
      expect(r.text).toBe("");
      expect(r.headers["access-control-allow-origin"]).toBe(ALLOWED);
      expect(r.headers.vary).toBe("Origin");
      expect(r.headers["access-control-allow-methods"]).toBe("GET, POST, OPTIONS");
      expect(r.headers["access-control-allow-headers"]).toBe("Content-Type, Last-Event-ID");
      expect(r.headers["access-control-max-age"]).toBe("600");
      expect(r.headers["access-control-allow-credentials"]).toBeUndefined();
      expect(Object.values(r.headers)).not.toContain("*");
    }
  });
});

describe("check order (Requirement 12.9)", () => {
  it("runs CORS before the request limit and does not let a CORS rejection consume a request slot", async () => {
    const h = await startHarness({ requestsPerMinute: 2 });
    expect((await get(h, "/entries", { headers: { origin: DISALLOWED } })).status).toBe(403);
    expect((await get(h, "/entries", { headers: { origin: DISALLOWED } })).status).toBe(403);
    expect((await get(h, "/entries")).status).toBe(200);
    expect((await get(h, "/entries")).status).toBe(200);
    const limited = await get(h, "/entries");
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe("RATE_LIMITED");
    expect(limited.json.error.details).toEqual({ scope: "ip-requests" });
    expect(limited.headers["retry-after"]).toBe("60");
    // Exhausted, a disallowed Origin still gets the CORS answer, not the rate limit.
    expect((await get(h, "/entries", { headers: { origin: DISALLOWED } })).status).toBe(403);
  });

  it("exempts /healthz from the request limit and reports its shape", async () => {
    const h = await startHarness({ requestsPerMinute: 1 });
    expect((await get(h, "/entries")).status).toBe(200);
    expect((await get(h, "/entries")).status).toBe(429);
    for (let i = 0; i < 5; i++) {
      const r = await get(h, "/healthz");
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ status: "ok", uptimeSeconds: 12, version: "test-version", busy: false });
    }
  });

  it("does not let a bad body, 413 or 415 consume a start slot", async () => {
    const h = await startHarness({ startsPerHour: 1 });
    for (const body of ["{", "{}", '{"entryId":"nope"}', '{"entryId":"bec","x":1}']) expect((await post(h, body)).status).toBe(400);
    expect((await post(h, JSON.stringify({ entryId: "bec", pad: "a".repeat(2000) }))).status).toBe(413);
    expect((await send(h, "POST", "/seances", { headers: { "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
    const ok = await start(h, "bec");
    expect(ok.status).toBe(202);
    expect(h.engine.calls).toBeLessThanOrEqual(1);
  });

  it("does not let a busy rejection consume a start slot or the daily budget", async () => {
    const h = await startHarness({ startsPerHour: 2, dailyBudget: 2 });
    const first = await start(h, "bec-planted");
    expect(first.status).toBe(202);
    await waitDiscovery(h, first.json.id);
    for (let i = 0; i < 3; i++) {
      const busy = await start(h, "bec-planted");
      expect(busy.status).toBe(429);
      expect(busy.json.error.code).toBe("BUSY");
    }
    h.engine.release();
    await waitStatus(h, first.json.id, "succeeded");

    // Had the busy answers counted, this second start would hit ip-starts (2 per hour) or global-daily (2).
    const second = await start(h, "bec-planted");
    expect(second.status).toBe(202);
    await waitDiscovery(h, second.json.id);
    h.engine.release();
    await waitStatus(h, second.json.id, "succeeded");

    const third = await start(h, "bec");
    expect(third.status).toBe(429);
    expect(third.json.error.details).toEqual({ scope: "ip-starts" });

    // A different client passes ip-starts and meets the daily budget, with no cached report in the body.
    const daily = await start(h, "bec", { ip: "10.0.0.9" });
    expect(daily.status).toBe(429);
    expect(daily.json.error.code).toBe("RATE_LIMITED");
    expect(daily.json.error.details).toEqual({ scope: "global-daily" });
    expect(Number(daily.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    expect(Object.keys(daily.json)).toEqual(["error"]);
  });

  it("gives ip-starts precedence over busy: an exhausted client gets RATE_LIMITED while a Run is active", async () => {
    const h = await startHarness({ startsPerHour: 1 });
    const first = await start(h, "bec-planted");
    expect(first.status).toBe(202);
    await waitDiscovery(h, first.json.id);
    const r = await start(h, "bec");
    expect(r.status).toBe(429);
    expect(r.json.error.code).toBe("RATE_LIMITED");
    expect(r.json.cachedReport).toBeUndefined();
  });
});

describe("GET /seances/:id/events", () => {
  it("delivers phase, then progress, then done for a running Run, with increasing ids", async () => {
    const h = await startHarness();
    const r = await start(h, "bec-planted");
    expect(r.status).toBe(202);
    const id: string = r.json.id;
    await waitDiscovery(h, id);

    const conn = await openSse(h, id);
    expect(conn.status).toBe(200);
    expect(conn.headers["content-type"]).toBe("text/event-stream; charset=utf-8");
    expect(conn.headers["cache-control"]).toBe("no-store");
    await conn.waitFor((ev) => ev.length >= 2);
    expect(conn.events.map((e) => e.event)).toEqual(["phase", "progress"]);
    expect(conn.events[0]!.data.phase).toBe("discovery");

    expect(h.pollers.length).toBe(1);
    h.clock.t += 1000;
    h.pollers[0]!({ calls: 7, fuzzCalls: 7, counts: { ...ZERO_COUNTS, match: 7 }, firstExorcismFuzzOrdinal: null });
    await conn.waitFor((ev) => ev.some((e) => e.event === "progress" && e.data.calls === 7));

    h.engine.release();
    await conn.ended;
    const names = conn.events.map((e) => e.event);
    expect(names.indexOf("phase")).toBeLessThan(names.indexOf("progress"));
    expect(names.lastIndexOf("progress")).toBeLessThan(names.indexOf("done"));
    expect(names[names.length - 1]).toBe("done");
    expect(names.filter((n) => n === "done")).toHaveLength(1);
    conn.events.forEach((e, i) => expect(e.id).toBe(i + 1));
    const done = conn.events[conn.events.length - 1]!.data;
    expect(done).toMatchObject({ runId: id, status: "succeeded", error: null, cachedReportUpdated: true });
    expect(validateReport(done.report).ok).toBe(true);
  });

  it("sends done and closes for a finished Run", async () => {
    const h = await startHarness({ autoEngine: true });
    const r = await start(h, "bec-planted");
    await waitStatus(h, r.json.id, "succeeded");
    const conn = await openSse(h, r.json.id);
    expect(conn.status).toBe(200);
    await conn.ended;
    expect(conn.events.map((e) => e.event)).toEqual(["done"]);
    expect(conn.events[0]!.data).toMatchObject({ runId: r.json.id, status: "succeeded" });
  });

  it("answers a bad or unknown id with JSON 404 RUN_NOT_FOUND", async () => {
    const h = await startHarness();
    for (const id of ["zz", "0".repeat(32)]) {
      const r = await get(h, `/seances/${id}/events`);
      expect(r.status).toBe(404);
      expect(r.json.error.code).toBe("RUN_NOT_FOUND");
    }
  });
});
