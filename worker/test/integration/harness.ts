/**
 * Integration harness (task 25). Starts the real Worker app (real engine, real forge, real process
 * runner and WRAPPER_SHELL) on an ephemeral port with temporary DATA_DIR and RUN_TMP_ROOT.
 * Exports helpers shared by tasks 25.1 to 25.3: `startWorker`, `postSeance`, `followEvents`,
 * `getJson`, `listForgeProcesses`.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createApp, type App } from "../../src/app.js";
import { loadConfig, type Config } from "../../src/config.js";
import { RECORDS_RELATIVE_PATH } from "../../src/progress.js";
import { defaultRunEngine, type RunEngine } from "../../src/run-manager.js";

const here = path.dirname(fileURLToPath(import.meta.url));
/** Repository root: `/repo` in the integration image. */
export const ROOT = path.resolve(here, "../../..");

export interface StartedWorker {
  readonly app: App;
  readonly baseUrl: string;
  readonly config: Config;
  readonly dataDir: string;
  readonly runTmpRoot: string;
  /** Directory that receives a copy of each successful Run's Record_File, named `<n>-records.jsonl`. */
  readonly recordsCopyDir: string;
  /** Contents of the most recently captured Record_File, if any. */
  lastRecords(): string | undefined;
  close(): Promise<void>;
}

export interface StartOptions {
  /** Extra environment variables for `loadConfig` (for example `SEANCE_TIMEOUT_SECONDS`). */
  env?: Record<string, string>;
}

export function assertLinux(): void {
  if (process.platform !== "linux") {
    throw new Error("integration tests must run on Linux (use worker/scripts/run-integration-docker.sh)");
  }
}

/** The real engine, wrapped only to keep a copy of the Record_File before the manager removes the Run_Directory. */
function capturingEngine(copyDir: string): RunEngine {
  let n = 0;
  return async (input, opts) => {
    const result = await defaultRunEngine(input, opts);
    if (result.ok && result.value.tempDir !== undefined) {
      const src = path.join(result.value.tempDir, RECORDS_RELATIVE_PATH);
      if (existsSync(src)) copyFileSync(src, path.join(copyDir, `${++n}-records.jsonl`));
    }
    return result;
  };
}

export async function startWorker(opts: StartOptions = {}): Promise<StartedWorker> {
  assertLinux();
  const base = mkdtempSync(path.join(tmpdir(), "exhume-it-"));
  const dataDir = path.join(base, "data");
  const runTmpRoot = path.join(base, "runs");
  const recordsCopyDir = path.join(base, "records");
  for (const d of [dataDir, runTmpRoot, recordsCopyDir]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const env = {
    ...process.env,
    PORT: "8080", // replaced below: loadConfig has a minimum of 1
    DATA_DIR: dataDir,
    RUN_TMP_ROOT: runTmpRoot,
    GRAVEYARD_DIR: path.join(ROOT, "graveyard"),
    SEEDS_DIR: path.join(ROOT, "worker", "seeds"),
    ...opts.env,
  };
  const config: Config = Object.freeze({ ...loadConfig(env), port: 0 });
  const app = await createApp(config, {
    env,
    runEngine: capturingEngine(recordsCopyDir),
    exit: () => undefined,
  });
  await app.listen();
  const port = app.port();
  if (port === undefined) throw new Error("the Worker is not listening");
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    app,
    baseUrl,
    config,
    dataDir,
    runTmpRoot,
    recordsCopyDir,
    lastRecords() {
      const files = readdirSync(recordsCopyDir).sort((a, b) => parseInt(a) - parseInt(b));
      const last = files[files.length - 1];
      return last === undefined ? undefined : readFileSync(path.join(recordsCopyDir, last), "utf8");
    },
    async close() {
      try {
        await app.runManager.shutdown();
      } finally {
        app.sse.closeAll();
        app.server.closeAllConnections();
        await new Promise<void>((resolve) => app.server.close(() => resolve()));
        rmSync(base, { recursive: true, force: true });
      }
    },
  };
}

export interface JsonResponse<T = unknown> {
  status: number;
  headers: Headers;
  body: T;
}

export async function getJson<T = unknown>(baseUrl: string, p: string): Promise<JsonResponse<T>> {
  const res = await fetch(`${baseUrl}${p}`);
  return { status: res.status, headers: res.headers, body: (await res.json()) as T };
}

export async function postSeance<T = Record<string, unknown>>(baseUrl: string, entryId: string): Promise<JsonResponse<T>> {
  const res = await fetch(`${baseUrl}/seances`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ entryId }),
  });
  return { status: res.status, headers: res.headers, body: (await res.json()) as T };
}

export interface SseEvent {
  id: number | undefined;
  event: string;
  data: any;
  /** ms since the stream was opened. */
  atMs: number;
}

/** Parses one SSE block (text between blank lines). `undefined` for comments and blocks without data. */
function parseBlock(block: string, atMs: number): SseEvent | undefined {
  let event = "message";
  let id: number | undefined;
  const data: string[] = [];
  for (const line of block.split("\n")) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("id:")) id = Number(line.slice(3).trim());
    else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
  }
  if (data.length === 0) return undefined;
  return { id, event, data: JSON.parse(data.join("\n")), atMs };
}

/**
 * Follows `GET /seances/:id/events` until the stream ends (the Worker closes it after `done`) or
 * `timeoutMs` passes. Rejects on timeout. `onEvent` sees each event as it arrives.
 */
export async function followEvents(
  baseUrl: string,
  runId: string,
  opts: { timeoutMs: number; onEvent?: (e: SseEvent) => void },
): Promise<SseEvent[]> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs);
  const t0 = Date.now();
  const events: SseEvent[] = [];
  try {
    const res = await fetch(`${baseUrl}/seances/${runId}/events`, {
      headers: { accept: "text/event-stream" },
      signal: ac.signal,
    });
    if (res.status !== 200 || res.body === null) throw new Error(`events stream answered ${res.status}`);
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, "\n");
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const ev = parseBlock(buf.slice(0, i), Date.now() - t0);
        buf = buf.slice(i + 2);
        if (ev !== undefined) {
          events.push(ev);
          opts.onEvent?.(ev);
        }
      }
    }
    return events;
  } catch (e) {
    if (ac.signal.aborted) throw new Error(`no end of stream within ${opts.timeoutMs} ms (${events.length} events seen)`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** PIDs of processes whose command name is `forge` (reads /proc, no `ps` needed). */
export function listForgeProcesses(): number[] {
  const pids: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^[0-9]+$/.test(name)) continue;
    try {
      if (readFileSync(`/proc/${name}/comm`, "utf8").trim() === "forge") pids.push(Number(name));
    } catch {
      // the process ended
    }
  }
  return pids;
}

/** Entries left in RUN_TMP_ROOT. */
export function listRunDirectories(runTmpRoot: string): string[] {
  return existsSync(runTmpRoot) ? readdirSync(runTmpRoot) : [];
}

/** Polls `cond` every 100 ms until it holds or `timeoutMs` passes. Returns the last value. */
export async function waitUntil(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return cond();
}
