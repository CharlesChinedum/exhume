/**
 * Wiring, startup, graceful shutdown and fatal-error tests for `app.ts` (task 22.3).
 * The real graveyard and worker seeds are used, with temporary DATA_DIR and RUN_TMP_ROOT.
 * Everything process-wide (`exit`, timers, `forge --version`, solc listing) is faked.
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ConfigError,
  configSummary,
  createApp,
  formatConfigError,
  installProcessHandlers,
  start,
  type App,
  type AppDeps,
} from "../src/app.js";
import { loadConfig, type Config } from "../src/config.js";
import { createLogger } from "../src/logging.js";
import type { WorkerProcessRunner } from "../src/process-runner.js";
import type { RunManager } from "../src/run-manager.js";
import { SseHub } from "../src/sse.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoGraveyard = path.resolve(here, "../../graveyard");
const repoSeeds = path.resolve(here, "../seeds");

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

interface Harness {
  app: App;
  config: Config;
  lines: Array<Record<string, unknown>>;
  exits: number[];
  root: string;
  forgeCalls: { n: number };
  timers: Array<{ fn: () => void; ms: number; cleared: boolean }>;
}

async function harness(extra: AppDeps = {}, envExtra: Record<string, string> = {}): Promise<Harness> {
  const root = mkdtempSync(path.join(tmpdir(), "exhume-main-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const forgeStd = path.join(root, "forge-std");
  mkdirSync(path.join(forgeStd, "src"), { recursive: true });
  writeFileSync(path.join(forgeStd, "src", "Test.sol"), "// stub");
  const env = {
    DATA_DIR: path.join(root, "data"),
    RUN_TMP_ROOT: path.join(root, "runs"),
    GRAVEYARD_DIR: repoGraveyard,
    SEEDS_DIR: repoSeeds,
    SHUTDOWN_GRACE_SECONDS: "1",
    SEANCE_FORGE_STD_DIR: forgeStd,
    WORKER_VERSION: "1.2.3-test",
    ...envExtra,
  };
  const config: Config = { ...loadConfig(env), port: 0 };
  const lines: Array<Record<string, unknown>> = [];
  const exits: number[] = [];
  const forgeCalls = { n: 0 };
  const timers: Harness["timers"] = [];
  const app = await createApp(config, {
    env,
    logger: createLogger({ write: (l) => lines.push(JSON.parse(l) as Record<string, unknown>) }),
    forgeVersion: async () => (forgeCalls.n++, "forge Version: 1.5.1-stable\n"),
    listSolc: () => ["0.4.19", "0.8.28"],
    exit: (code) => void exits.push(code),
    setTimer: (fn, ms) => {
      const t = { fn, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => void ((h as { cleared: boolean }).cleared = true),
    ...extra,
  });
  cleanups.push(async () => {
    if (app.server.listening) await new Promise<void>((r) => (app.server.closeAllConnections(), app.server.close(() => r())));
  });
  return { app, config, lines, exits, root, forgeCalls, timers };
}

const base = (app: App): string => `http://127.0.0.1:${app.port()}`;

describe("startup wiring", () => {
  it("loads both seeds, passes every check, logs startup, and serves", async () => {
    const h = await harness();
    expect(h.app.startupChecks).toEqual({
      config: "pass",
      forge: "pass",
      solc: "pass",
      forgeStd: "pass",
      graveyard: "pass",
      dataDir: "pass",
      runTmpRoot: "pass",
      reports: "pass",
    });
    expect(h.forgeCalls.n).toBe(1);
    expect(existsSync(path.join(h.config.dataDir, "reports", "bec.json"))).toBe(true);
    expect(existsSync(path.join(h.config.dataDir, "reports", "bec-planted.json"))).toBe(true);
    expect(h.app.cache.get("bec")?.source).toBe("seed");
    expect(h.app.cache.get("bec-planted")?.source).toBe("seed");

    const startup = h.lines.find((l) => l["msg"] === "startup");
    expect(startup).toBeDefined();
    expect(startup?.["version"]).toBe("1.2.3-test");
    expect((startup?.["readiness"] as Record<string, string>)["forge"]).toBe("pass");
    expect((startup?.["config"] as Record<string, unknown>)["shutdownGraceSeconds"]).toBe(1);
    expect(h.lines.filter((l) => l["msg"] === "seed-invalid")).toEqual([]);

    await h.app.listen();
    const ready = await fetch(`${base(h.app)}/readyz`);
    expect(ready.status).toBe(200);
    const health = (await (await fetch(`${base(h.app)}/healthz`)).json()) as Record<string, unknown>;
    expect(health["version"]).toBe("1.2.3-test");
    expect((await fetch(`${base(h.app)}/entries/bec/report`)).status).toBe(200);
  });

  it("uses `dev` when WORKER_VERSION is not set", async () => {
    const h = await harness({}, { WORKER_VERSION: "" });
    expect(h.app.version).toBe("dev");
  });

  it("sweeps leftover run directories and logs the count", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "exhume-sweep-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(path.join(root, "runs", "orphan"), { recursive: true });
    const h = await harness({}, { RUN_TMP_ROOT: path.join(root, "runs") });
    expect(readdirSync(path.join(root, "runs"))).toEqual([]);
    expect(h.lines.find((l) => l["msg"] === "startup-sweep")?.["count"]).toBe(1);
  });

  it("failing probes give /readyz 503 and /healthz still answers", async () => {
    const h = await harness({ forgeVersion: async () => "forge Version: 1.4.0", listSolc: () => ["0.8.28"] });
    expect(h.app.startupChecks.forge).toBe("fail");
    expect(h.app.startupChecks.solc).toBe("fail");
    await h.app.listen();
    const ready = await fetch(`${base(h.app)}/readyz`);
    expect(ready.status).toBe(503);
    const body = JSON.stringify(await ready.json());
    expect(body).toContain("NOT_READY");
    expect((await fetch(`${base(h.app)}/healthz`)).status).toBe(200);
    expect((await fetch(`${base(h.app)}/entries`)).status).toBe(503);
  });

  it("a missing forge-std directory fails only the forgeStd check", async () => {
    const h = await harness({}, { SEANCE_FORGE_STD_DIR: "/nonexistent/forge-std" });
    expect(h.app.startupChecks.forgeStd).toBe("fail");
    expect(h.app.startupChecks.forge).toBe("pass");
  });

  it("an invalid seed is logged and the reports check fails when no entry is available", async () => {
    const seeds = mkdtempSync(path.join(tmpdir(), "exhume-seeds-"));
    const graveyard = mkdtempSync(path.join(tmpdir(), "exhume-gy-"));
    cleanups.push(() => rmSync(seeds, { recursive: true, force: true }), () => rmSync(graveyard, { recursive: true, force: true }));
    mkdirSync(path.join(graveyard, "bec"));
    writeFileSync(path.join(graveyard, "bec", "seance-report.json"), "{}");
    writeFileSync(path.join(seeds, "bec-planted.json"), "not json");
    const h = await harness({}, { GRAVEYARD_DIR: graveyard, SEEDS_DIR: seeds });
    expect(h.lines.filter((l) => l["msg"] === "seed-invalid").map((l) => l["entryId"]).sort()).toEqual(["bec", "bec-planted"]);
    expect(h.app.startupChecks.reports).toBe("fail");
    expect(h.app.startupChecks.graveyard).toBe("fail");
  });

  it("the reports check requires every entry: one unavailable entry gives /readyz 503 and /healthz 200", async () => {
    const seeds = mkdtempSync(path.join(tmpdir(), "exhume-seeds-"));
    cleanups.push(() => rmSync(seeds, { recursive: true, force: true }));
    writeFileSync(path.join(seeds, "bec-planted.json"), "not json");
    const h = await harness({}, { SEEDS_DIR: seeds });
    expect(h.app.cache.get("bec")).toBeDefined();
    expect(h.app.cache.get("bec-planted")).toBeUndefined();
    expect(h.app.startupChecks.reports).toBe("fail");
    await h.app.listen();
    const ready = await fetch(`${base(h.app)}/readyz`);
    expect(ready.status).toBe(503);
    const body = (await ready.json()) as { error: { code: string; details: { checks: Record<string, string> } } };
    expect(body.error.code).toBe("NOT_READY");
    expect(body.error.details.checks["reports"]).toBe("fail");
    expect((await fetch(`${base(h.app)}/healthz`)).status).toBe(200);
  });

  it("configSummary has no object values and joins the origins", () => {
    const s = configSummary(loadConfig({ ALLOWED_ORIGIN: "https://a.example,https://b.example" }));
    expect(s["allowedOrigins"]).toBe("https://a.example,https://b.example");
    expect(Object.values(s).every((v) => ["string", "number", "boolean"].includes(typeof v))).toBe(true);
  });
});

describe("configuration errors", () => {
  it("prints only the variable name and the expected format, never the value", async () => {
    const secretValue = "https://secret-value.example/with/path*";
    let error: unknown;
    try {
      await start({ ALLOWED_ORIGIN: secretValue });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const text = formatConfigError(error as ConfigError);
    expect(text).toContain("ALLOWED_ORIGIN");
    expect(text).not.toContain("secret-value");
    expect(text).not.toContain(secretValue);

    try {
      loadConfig({ PORT: "12345678" });
    } catch (e) {
      const t = formatConfigError(e as ConfigError);
      expect(t).toContain("PORT");
      expect(t).not.toContain("12345678");
    }
  });
});

function fakeRunManager(order: string[], hook?: () => void | Promise<void>): RunManager {
  return {
    start: () => {
      throw new Error("unused");
    },
    get: () => undefined,
    list: () => [],
    active: () => undefined,
    activeRun: () => undefined,
    sweepRetention: () => undefined,
    onChange: () => () => undefined,
    shutdown: async () => {
      order.push("runManager.shutdown");
      await hook?.();
    },
  };
}

describe("graceful shutdown", () => {
  it("stops accepting, marks readiness, shuts the run manager, closes SSE, then exits 0", async () => {
    const order: string[] = [];
    const sse = new SseHub({ maxConnections: 5, maxPerIp: 5 });
    const closeAll = sse.closeAll.bind(sse);
    sse.closeAll = () => {
      order.push("sse.closeAll");
      closeAll();
    };
    let h!: Harness;
    h = await harness({
      sse,
      createRunManager: () =>
        fakeRunManager(order, () => {
          order.push(`listening=${h.app.server.listening}`);
          order.push(`shuttingDown=${h.app.readiness.isShuttingDown()}`);
          expect(h.app.readiness.isReady()).toBe(false);
        }),
      exit: (code) => void (order.push(`exit(${code})`), h.exits.push(code)),
    });
    await h.app.listen();
    const port = h.app.port();
    expect((await fetch(`${base(h.app)}/readyz`)).status).toBe(200);

    await h.app.shutdown("SIGTERM");

    expect(order).toEqual(["runManager.shutdown", "listening=false", "shuttingDown=true", "sse.closeAll", "exit(0)"]);
    expect(h.exits).toEqual([0]);
    expect(h.app.server.listening).toBe(false);
    await expect(fetch(`http://127.0.0.1:${port}/readyz`)).rejects.toThrow();
    // the hard exit timer was armed with the grace period and cleared afterwards
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]?.ms).toBe(1000);
    expect(h.timers[0]?.cleared).toBe(true);
    expect(h.lines.some((l) => l["msg"] === "shutdown" && l["signal"] === "SIGTERM")).toBe(true);
  });

  it("the hard exit timer exits 0 when cleanup hangs", async () => {
    const order: string[] = [];
    const h = await harness({ createRunManager: () => fakeRunManager(order, () => new Promise<void>(() => undefined)) });
    await h.app.listen();
    void h.app.shutdown("SIGINT");
    await vi.waitFor(() => expect(order).toContain("runManager.shutdown"));
    expect(h.exits).toEqual([]);
    expect(h.timers[0]?.ms).toBe(1000);
    h.timers[0]?.fn();
    expect(h.exits).toEqual([0]);
  });

  it("a second signal during shutdown exits immediately with a non-zero code", async () => {
    const order: string[] = [];
    const h = await harness({ createRunManager: () => fakeRunManager(order, () => new Promise<void>(() => undefined)) });
    void h.app.shutdown("SIGTERM");
    await vi.waitFor(() => expect(order).toContain("runManager.shutdown"));
    void h.app.shutdown("SIGTERM");
    expect(h.exits).toEqual([1]);
  });

  it("an active run is ended with SHUTTING_DOWN, its groups are killed, and its directory is removed", async () => {
    const killAll = vi.fn(async () => undefined);
    const runner: WorkerProcessRunner = { run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }), killAll };
    const h = await harness({ runner, runEngine: () => new Promise(() => undefined) });
    await h.app.listen();
    const started = h.app.runManager.start("bec");
    expect(started.ok).toBe(true);
    await vi.waitFor(() => expect(readdirSync(h.config.runTmpRoot)).toHaveLength(1));

    await h.app.shutdown("SIGTERM");

    expect(killAll).toHaveBeenCalledWith("shutdown");
    expect(readdirSync(h.config.runTmpRoot)).toEqual([]);
    expect(h.app.runManager.list()[0]?.error?.code).toBe("SHUTTING_DOWN");
    expect(h.exits).toEqual([0]);
  });
});

describe("fatal errors", () => {
  it("terminates the active run, removes its directory, logs, and exits non-zero", async () => {
    const killAll = vi.fn(async () => undefined);
    const runner: WorkerProcessRunner = { run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }), killAll };
    const h = await harness({ runner, runEngine: () => new Promise(() => undefined) });
    expect(h.app.runManager.start("bec").ok).toBe(true);
    await vi.waitFor(() => expect(readdirSync(h.config.runTmpRoot)).toHaveLength(1));

    await h.app.handleFatal(new Error("boom"), "uncaughtException");

    expect(killAll).toHaveBeenCalledWith("shutdown");
    expect(readdirSync(h.config.runTmpRoot)).toEqual([]);
    expect(h.exits).toEqual([1]);
    const line = h.lines.find((l) => l["msg"] === "fatal-error");
    expect(line?.["level"]).toBe("error");
    expect(String(line?.["error"])).toContain("boom");
    expect(h.timers[0]?.cleared).toBe(true);
  });

  it("exits non-zero when cleanup throws, and a second fatal event exits at once", async () => {
    const h = await harness({
      createRunManager: () =>
        ({
          ...fakeRunManager([]),
          shutdown: async () => {
            throw new Error("cleanup failed");
          },
        }),
    });
    await h.app.handleFatal("rejected", "unhandledRejection");
    expect(h.exits).toEqual([1]);
    await h.app.handleFatal(new Error("again"));
    expect(h.exits).toEqual([1, 1]);
  });

  it("the hard timer exits non-zero when cleanup hangs", async () => {
    const h = await harness({ createRunManager: () => fakeRunManager([], () => new Promise<void>(() => undefined)) });
    void h.app.handleFatal(new Error("x"));
    await vi.waitFor(() => expect(h.timers).toHaveLength(1));
    h.timers[0]?.fn();
    expect(h.exits).toEqual([1]);
  });
});

describe("installProcessHandlers", () => {
  it("routes signals to shutdown and fatal events to handleFatal", () => {
    const handlers = new Map<string, (arg?: unknown) => void>();
    const proc = { on: (event: string, fn: (arg?: unknown) => void) => (handlers.set(event, fn), proc) };
    const shutdown = vi.fn(async () => undefined);
    const handleFatal = vi.fn(async () => undefined);
    installProcessHandlers({ shutdown, handleFatal } as unknown as App, proc as unknown as NodeJS.Process);

    handlers.get("SIGTERM")?.();
    handlers.get("SIGINT")?.();
    const err = new Error("e");
    handlers.get("uncaughtException")?.(err);
    handlers.get("unhandledRejection")?.("why");

    expect(shutdown.mock.calls).toEqual([["SIGTERM"], ["SIGINT"]]);
    expect(handleFatal.mock.calls).toEqual([
      [err, "uncaughtException"],
      ["why", "unhandledRejection"],
    ]);
  });
});
