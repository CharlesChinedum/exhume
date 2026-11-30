import { describe, expect, it } from "vitest";

import {
  CHECK_NAMES,
  createReadiness,
  forgeVersionProbe,
  isExpectedForgeVersion,
  runStartupChecks,
  type CheckName,
  type StartupProbes,
} from "../src/readiness.js";
import { healthHandler, readyHandler } from "../src/routes/health.js";
import type { RouteContext } from "../src/router.js";
import type { ServerDeps } from "../src/server.js";

const passing = (): StartupProbes =>
  Object.fromEntries(CHECK_NAMES.map((n) => [n, () => true])) as unknown as StartupProbes;

describe("runStartupChecks", () => {
  it("runs every probe once and records pass for all", async () => {
    const calls: string[] = [];
    const probes = Object.fromEntries(
      CHECK_NAMES.map((n) => [n, () => void calls.push(n)]),
    ) as unknown as StartupProbes;
    const readiness = createReadiness();
    const results = await runStartupChecks(probes, readiness);
    expect([...calls].sort()).toEqual([...CHECK_NAMES].sort());
    expect(Object.values(results).every((r) => r === "pass")).toBe(true);
    expect(readiness.isReady()).toBe(true);
  });

  it("is pending and not ready until results are set", () => {
    const readiness = createReadiness();
    expect(readiness.isReady()).toBe(false);
    expect(Object.values(readiness.snapshot().checks).every((r) => r === "pending")).toBe(true);
  });

  it.each(CHECK_NAMES)("fails readiness when only %s fails (false or throw or reject)", async (name: CheckName) => {
    for (const bad of [() => false, () => { throw new Error("/secret/path"); }, () => Promise.reject(new Error("x"))]) {
      const readiness = createReadiness();
      const results = await runStartupChecks({ ...passing(), [name]: bad }, readiness);
      expect(results[name]).toBe("fail");
      expect(CHECK_NAMES.filter((n) => n !== name).every((n) => results[n] === "pass")).toBe(true);
      expect(readiness.isReady()).toBe(false);
    }
  });

  it("turns not ready on shutdown and stays that way", async () => {
    const readiness = createReadiness();
    await runStartupChecks(passing(), readiness);
    expect(readiness.isReady()).toBe(true);
    readiness.markShuttingDown();
    expect(readiness.isReady()).toBe(false);
    expect(readiness.isShuttingDown()).toBe(true);
    expect(readiness.snapshot()).toMatchObject({ ready: false, shuttingDown: true });
  });
});

describe("forge version check", () => {
  it("accepts only 1.5.1", () => {
    expect(isExpectedForgeVersion("forge Version: 1.5.1-stable\nCommit SHA: abc")).toBe(true);
    expect(isExpectedForgeVersion("forge Version: 1.5.1")).toBe(true);
    expect(isExpectedForgeVersion("forge Version: 1.5.10-stable")).toBe(false);
    expect(isExpectedForgeVersion("forge Version: 1.4.1-stable")).toBe(false);
    expect(isExpectedForgeVersion("")).toBe(false);
  });

  it("probe calls the injected runner once", async () => {
    let n = 0;
    const probe = forgeVersionProbe(async () => (n++, "forge Version: 1.5.1-stable"));
    expect(await probe()).toBe(true);
    expect(n).toBe(1);
    expect(await forgeVersionProbe(async () => "forge Version: 1.6.0")()).toBe(false);
  });
});

interface Captured {
  status?: number;
  body?: unknown;
  headers?: Record<string, string> | undefined;
}

function ctxFor(deps: Partial<ServerDeps>): { ctx: RouteContext; out: Captured } {
  const out: Captured = {};
  const ctx = {
    deps: deps as ServerDeps,
    sendJson(status: number, body: unknown, headers?: Record<string, string>) {
      out.status = status;
      out.body = body;
      out.headers = headers;
    },
  } as unknown as RouteContext;
  return { ctx, out };
}

describe("health handlers", () => {
  it("healthz returns status, uptimeSeconds, version and busy synchronously", () => {
    let active: object | undefined;
    const { ctx, out } = ctxFor({
      uptimeSeconds: () => 12.9,
      version: "v1",
      runManager: { active: () => active } as unknown as ServerDeps["runManager"],
    });
    const ret = healthHandler(ctx);
    expect(ret).toBeUndefined();
    expect(out).toMatchObject({ status: 200, body: { status: "ok", uptimeSeconds: 12, version: "v1", busy: false } });
    expect(Object.keys(out.body as object).sort()).toEqual(["busy", "status", "uptimeSeconds", "version"]);
    active = {};
    healthHandler(ctx);
    expect((out.body as { busy: boolean }).busy).toBe(true);
  });

  it("readyz is 200 with checks when ready, 503 NOT_READY with details.checks otherwise", async () => {
    const readiness = createReadiness();
    const a = ctxFor({ readiness });
    readyHandler(a.ctx);
    expect(a.out.status).toBe(503);
    expect(a.out.body).toMatchObject({ error: { code: "NOT_READY", details: { checks: { forge: "pending" } } } });
    expect(a.out.headers).toMatchObject({ "Retry-After": "5" });

    await runStartupChecks({ ...passing(), forge: () => false }, readiness);
    readyHandler(a.ctx);
    expect(a.out.body).toMatchObject({ error: { details: { checks: { forge: "fail", config: "pass" } } } });

    const ok = createReadiness();
    await runStartupChecks(passing(), ok);
    const b = ctxFor({ readiness: ok });
    readyHandler(b.ctx);
    expect(b.out.status).toBe(200);
    expect(b.out.body).toMatchObject({ ready: true });
    ok.markShuttingDown();
    readyHandler(b.ctx);
    expect(b.out.status).toBe(503);
  });
});
