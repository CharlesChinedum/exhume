import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NOT_READY_DEFAULT_RETRY_SECONDS,
  getEntries,
  getEntryReport,
  getRun,
  startSeance,
} from "./client.ts";

const BASE = "https://worker.example.test";
const COUNTS = { match: 3, "reason-modernised": 1, exorcised: 2, "port-bug": 0 };
const REPORT = {
  schemaVersion: "1",
  contract: "BecToken",
  totalCalls: 6,
  counts: COUNTS,
  firstExorcismFuzzOrdinal: 4,
  exorcisms: [],
  portBugs: [],
};
const ENTRY_REPORT = {
  entryId: "bec",
  generatedAt: "2026-01-01T00:00:00.000Z",
  source: "seed",
  runId: null,
  report: REPORT,
};
const ENTRY = {
  id: "bec",
  name: "BeautyChain",
  description: "d",
  contract: "BecToken",
  address: "0x0",
  network: "mainnet",
  solcVersion: "0.4.19",
  optimizer: false,
  causeOfDeath: "batchOverflow",
  plantedBugDemonstration: false,
  lastReport: {
    available: true,
    generatedAt: "2026-01-01T00:00:00.000Z",
    source: "seed",
    runId: null,
    firstExorcismFuzzOrdinal: 4,
    counts: COUNTS,
  },
  busy: false,
};
const PROGRESS = {
  phase: "discovery",
  elapsedMs: 10,
  calls: 5,
  fuzzCalls: 4,
  counts: COUNTS,
  firstExorcismFuzzOrdinal: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const ALLOWED = [
  /^\/entries$/,
  /^\/entries\/[^/]+\/report$/,
  /^\/seances$/,
  /^\/seances\/[^/]+$/,
  /^\/seances\/[^/]+\/events$/,
];

const SECRET_MESSAGE = "SECRET-ENGINE-TEXT /tmp/path stack";
const SECRET_STATUS_TEXT = "Secret Status Line";

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText: SECRET_STATUS_TEXT,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function errorBody(code: string, extra: Record<string, unknown> = {}, details?: unknown) {
  return { error: { code, message: SECRET_MESSAGE, ...(details ? { details } : {}) }, ...extra };
}

let fetchMock: ReturnType<typeof vi.fn>;

function respond(res: Response | (() => Response | Promise<Response>)) {
  fetchMock.mockImplementation(async () => (typeof res === "function" ? res() : res));
}

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function leaked(result: unknown): boolean {
  const s = JSON.stringify(result);
  return s.includes("SECRET") || s.includes(SECRET_STATUS_TEXT) || s.includes("/tmp/path");
}

describe("worker client success", () => {
  it("getEntries 200", async () => {
    respond(json(200, { entries: [ENTRY] }));
    const r = await getEntries(BASE);
    expect(r).toEqual({ ok: true, value: { entries: [ENTRY] } });
  });

  it("getEntryReport 200", async () => {
    respond(json(200, ENTRY_REPORT));
    const r = await getEntryReport(BASE, "bec");
    expect(r).toEqual({ ok: true, value: ENTRY_REPORT });
  });

  it("startSeance 202", async () => {
    respond(json(202, { id: "run-1", entryId: "bec", extra: "x" }));
    const r = await startSeance(BASE, "bec");
    expect(r).toEqual({ ok: true, value: { id: "run-1", entryId: "bec" } });
  });

  it("getRun 200 for running and terminal runs", async () => {
    respond(json(200, { id: "r", entryId: "bec", status: "running", phase: "discovery", progress: PROGRESS }));
    const running = await getRun(BASE, "r");
    expect(running.ok && running.value.status).toBe("running");

    respond(
      json(200, {
        id: "r",
        entryId: "bec",
        status: "failed",
        phase: null,
        progress: null,
        report: null,
        error: { code: "BUILD_FAILED", message: SECRET_MESSAGE },
      }),
    );
    const failed = await getRun(BASE, "r");
    expect(failed.ok).toBe(true);
    expect(failed.ok && "errorCode" in failed.value && failed.value.errorCode).toBe("BUILD_FAILED");
    expect(leaked(failed)).toBe(false);
  });
});

describe("worker client errors", () => {
  it("BUSY with busy.runId", async () => {
    respond(json(429, errorBody("BUSY", { busy: { runId: "r9" }, cachedReport: ENTRY_REPORT })));
    const r = await startSeance(BASE, "bec");
    expect(r).toMatchObject({
      ok: false,
      error: { kind: "http", status: 429, code: "BUSY", busy: { runId: "r9" }, cachedReport: ENTRY_REPORT },
    });
    expect(leaked(r)).toBe(false);
  });

  it("BUSY without busy.runId", async () => {
    respond(json(429, errorBody("BUSY", { busy: {}, cachedReport: null })));
    const r = await startSeance(BASE, "bec");
    expect(r).toMatchObject({ ok: false, error: { code: "BUSY", busy: { runId: null }, cachedReport: null } });
    expect(leaked(r)).toBe(false);
  });

  it.each([
    ["ip-requests", "ip-requests"],
    ["ip-starts", "ip-starts"],
    ["global-daily", "global-daily"],
    ["sse", "other"],
    ["whatever", "other"],
  ])("RATE_LIMITED scope %s maps to %s", async (scope, expected) => {
    respond(json(429, errorBody("RATE_LIMITED", {}, { scope }), { "Retry-After": "30" }));
    const r = await getEntries(BASE);
    expect(r).toMatchObject({
      ok: false,
      error: { kind: "http", status: 429, code: "RATE_LIMITED", scope: expected, retryAfterSeconds: 30 },
    });
    expect(leaked(r)).toBe(false);
  });

  it("NOT_READY with a valid Retry-After", async () => {
    respond(json(503, errorBody("NOT_READY"), { "Retry-After": "12" }));
    const r = await getRun(BASE, "r");
    expect(r).toMatchObject({ ok: false, error: { code: "NOT_READY", retryAfterSeconds: 12 } });
    expect(leaked(r)).toBe(false);
  });

  it.each([[undefined], ["soon"], [""]])("NOT_READY with Retry-After %s uses the default", async (h) => {
    respond(json(503, errorBody("NOT_READY"), h === undefined ? {} : { "Retry-After": h }));
    const r = await getRun(BASE, "r");
    expect(r).toMatchObject({
      ok: false,
      error: { code: "NOT_READY", retryAfterSeconds: NOT_READY_DEFAULT_RETRY_SECONDS },
    });
  });

  it("network failure", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch SECRET"));
    const r = await getEntries(BASE);
    expect(r).toEqual({ ok: false, error: { kind: "network" } });
  });

  it("body read failure is a network error", async () => {
    respond(() => {
      const res = json(200, {});
      vi.spyOn(res, "text").mockRejectedValue(new Error("SECRET"));
      return res;
    });
    expect(await getEntries(BASE)).toEqual({ ok: false, error: { kind: "network" } });
  });

  it("malformed body on a success status", async () => {
    respond(new Response("<html>SECRET</html>", { status: 200 }));
    const r = await getEntries(BASE);
    expect(r).toEqual({ ok: false, error: { kind: "parse" } });
    respond(json(200, { entries: [{ id: 1 }] }));
    expect(await getEntries(BASE)).toEqual({ ok: false, error: { kind: "parse" } });
    respond(json(200, { id: "" , entryId: "bec" }));
    expect(await startSeance(BASE, "bec")).toEqual({ ok: false, error: { kind: "parse" } });
  });

  it("malformed error body yields UNKNOWN without leaking the body", async () => {
    respond(new Response("SECRET raw body", { status: 500, statusText: SECRET_STATUS_TEXT }));
    const r = await getEntries(BASE);
    expect(r).toEqual({ ok: false, error: { kind: "http", status: 500, code: "UNKNOWN" } });
    expect(leaked(r)).toBe(false);
  });

  it("malformed BUSY body is a parse error", async () => {
    respond(json(429, errorBody("BUSY", { busy: "nope", cachedReport: null })));
    expect(await startSeance(BASE, "bec")).toEqual({ ok: false, error: { kind: "parse" } });
  });

  it("unknown error code becomes UNKNOWN", async () => {
    respond(json(400, errorBody("SOMETHING_NEW")));
    const r = await getEntryReport(BASE, "bec");
    expect(r).toMatchObject({ ok: false, error: { kind: "http", status: 400, code: "UNKNOWN" } });
    expect(leaked(r)).toBe(false);
  });

  it("2xx other than the expected status is a parse error", async () => {
    respond(json(200, { id: "r", entryId: "bec" }));
    expect(await startSeance(BASE, "bec")).toEqual({ ok: false, error: { kind: "parse" } });
  });
});

describe("worker client requests", () => {
  it("only uses the five allowed paths and omits credentials", async () => {
    respond(() => json(404, errorBody("NOT_FOUND")));
    await getEntries(`${BASE}/`);
    await getEntryReport(BASE, "bec");
    await startSeance(BASE, "bec");
    await getRun(BASE, "run-1");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    for (const [url, init] of fetchMock.mock.calls as [string, RequestInit][]) {
      const u = new URL(url);
      expect(u.origin).toBe(BASE);
      expect(u.search).toBe("");
      expect(ALLOWED.some((re) => re.test(u.pathname))).toBe(true);
      expect(init.credentials).toBe("omit");
    }
  });

  it("POST /seances has the exact body and header", async () => {
    respond(json(202, { id: "r", entryId: "bec" }));
    await startSeance(BASE, "bec");
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/seances`);
    expect(init.method).toBe("POST");
    expect(init.body).toBe('{"entryId":"bec"}');
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
    expect(init.credentials).toBe("omit");
  });

  it("encodes path segments", async () => {
    respond(json(404, errorBody("NOT_FOUND")));
    await getRun(BASE, "a/b?c");
    const [url] = fetchMock.mock.calls[0] as [string];
    expect(url).toBe(`${BASE}/seances/a%2Fb%3Fc`);
  });
});
