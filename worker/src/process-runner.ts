/**
 * The Worker's `ProcessRunner` (DD1, Requirements 14.12 to 14.17, 15.3, 15.4, 16.3, 16.5, 20.14).
 *
 * Every `forge` process starts through one constant `sh -c` wrapper that sets `oom_score_adj`,
 * the process-count and open-file ulimits, and then `exec`s forge. The forge binary, the
 * subcommand and every argument reach the wrapper as discrete positional parameters (`"$@"`);
 * nothing is ever concatenated into the script text, so shell metacharacters stay literal.
 *
 * Error results: the engine's interface returns only `ProcessResult`, so a refusal (unknown
 * subcommand, forbidden binary or environment name, `--ffi`, a bad `foundry.toml`) is returned as
 * `{ code: null, stdout: "", stderr: <reason>, timedOut: false }`, which is the interface's
 * documented "could not be started" shape. No process is started in those cases. The engine maps
 * such a result to a failed Run (`SEANCE_FAILED` at the Worker level).
 *
 * Non-Linux hosts: `/proc/self/oom_score_adj` does not exist there, so the `echo` step would make
 * every call fail. `oomAdj` defaults to `true` on Linux and `false` elsewhere (macOS development
 * and unit tests); when false the constant `SCRIPT_NO_OOM` (the same script without the echo)
 * is used. Production (Linux) always uses `SCRIPT`.
 */
import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

import { parse as parseToml } from "smol-toml";

import type { ProcessResult, ProcessRunOptions, ProcessRunner } from "../../engine/src/seance/index.js";
import type { Logger, RunKillReason } from "./logging.js";

/** The wrapper script (Linux). Constant: arguments are only ever positional parameters. */
export const SCRIPT = 'echo 1000 > /proc/self/oom_score_adj && ulimit -u "$1" && ulimit -n "$2" && shift 2 && exec "$@"';
/** The same wrapper without the `oom_score_adj` step, for hosts without `/proc` (macOS). */
export const SCRIPT_NO_OOM = 'ulimit -u "$1" && ulimit -n "$2" && shift 2 && exec "$@"';

/**
 * The shell that runs the wrapper. Not `/bin/sh`: on Debian that is dash, whose `ulimit` has no
 * `-u` (it spells the process limit `-p`), so every forge spawn exited 2 in the image. macOS
 * `/bin/sh` is bash, where `-p` is the read-only pipe size. bash spells it `-u` on both hosts.
 */
export const WRAPPER_SHELL = "/bin/bash";
export const ALLOWED_SUBCOMMANDS: readonly string[] = ["build", "test"];
/** Per-call environment names the engine may add (engine `buildForgeArgs`). */
export const ALLOWED_CALL_ENV: readonly string[] = ["SEANCE_RECORD", "FOUNDRY_INVARIANT_SHRINK_RUN_LIMIT"];
/** Names taken from the Worker's configured environment. */
export const BASE_ENV_NAMES: readonly string[] = ["PATH", "HOME", "SEANCE_FORGE_STD_DIR", "LANG"];

export const DEFAULT_KILL_GRACE_MS = 3_000;
export const FS_PERMISSIONS_EXPECTED: readonly { access: string; path: string }[] = [
  { access: "read", path: "./out" },
  { access: "read-write", path: "./seance-out" },
];

export interface WorkerProcessRunnerConfig {
  maxPids: number;
  maxFiles: number;
  /** Source of PATH, HOME, SEANCE_FORGE_STD_DIR and LANG; other names are ignored. */
  env: Readonly<Record<string, string | undefined>>;
  /** Executable to run instead of the `cmd` the engine passes (its basename must still be `forge`). */
  forgeBin?: string;
  /** Called with the forge argv before every spawn (progress tracker). */
  onInvoke?: (args: readonly string[]) => void;
  killGraceMs?: number;
  logger?: Pick<Logger, "runKilled">;
  /** Set oom_score_adj 1000 in the wrapper. Defaults to true on Linux, false elsewhere. */
  oomAdj?: boolean;
}

export interface WorkerProcessRunner extends ProcessRunner {
  /** SIGTERM every live group, SIGKILL after the grace; resolves when all are gone. */
  killAll(reason: RunKillReason): Promise<void>;
}

function refuse(reason: string): ProcessResult {
  return { code: null, stdout: "", stderr: reason, timedOut: false };
}

/** Returns an error text unless the foundry.toml has `ffi = false` and exactly the two Requirement 15.2 entries. */
export async function checkFoundryToml(cwd: string): Promise<string | undefined> {
  let doc: unknown;
  try {
    doc = parseToml(await readFile(join(cwd, "foundry.toml"), "utf8"));
  } catch (e) {
    return `foundry.toml could not be read: ${(e as Error).message}`;
  }
  const profiles = (doc as { profile?: { default?: Record<string, unknown> } }).profile;
  const def = profiles?.default;
  if (def?.["ffi"] !== false) return "foundry.toml does not contain ffi = false";
  const perms = def["fs_permissions"];
  const ok =
    Array.isArray(perms) &&
    perms.length === FS_PERMISSIONS_EXPECTED.length &&
    FS_PERMISSIONS_EXPECTED.every((want, i) => {
      const got = perms[i] as Record<string, unknown> | undefined;
      return (
        got !== undefined &&
        Object.keys(got).length === 2 &&
        got["access"] === want.access &&
        got["path"] === want.path
      );
    });
  return ok ? undefined : "foundry.toml fs_permissions differs from the allowed value";
}

export function createWorkerProcessRunner(config: WorkerProcessRunnerConfig): WorkerProcessRunner {
  const grace = config.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const script = (config.oomAdj ?? process.platform === "linux") ? SCRIPT : SCRIPT_NO_OOM;
  const baseEnv: Record<string, string> = {};
  for (const name of BASE_ENV_NAMES) {
    const v = config.env[name];
    if (v !== undefined) baseEnv[name] = v;
  }
  baseEnv["HOME"] ??= "/home/exhume";

  const verifiedCwds = new Set<string>();
  /** Live groups: pid -> terminate function (marks worker-sent kill, SIGTERM, schedules SIGKILL). */
  const live = new Map<number, { terminate: () => void; done: Promise<void> }>();

  return {
    async run(cmd: string, args: string[], opts: ProcessRunOptions): Promise<ProcessResult> {
      if (basename(cmd) !== "forge") return refuse(`refused: executable ${basename(cmd)} is not forge`);
      const sub = args[0];
      if (sub === undefined || !ALLOWED_SUBCOMMANDS.includes(sub)) return refuse("refused: forge subcommand is not allowed");
      if (args.some((a) => a === "--ffi")) return refuse("refused: --ffi is not allowed");
      const env: Record<string, string> = { ...baseEnv };
      for (const [k, v] of Object.entries(opts.env)) {
        if (!ALLOWED_CALL_ENV.includes(k)) return refuse(`refused: environment variable ${k} is not allowed`);
        env[k] = v;
      }

      if (sub === "test" && !verifiedCwds.has(opts.cwd)) {
        const problem = await checkFoundryToml(opts.cwd);
        if (problem !== undefined) return refuse(`refused: ${problem}`);
        verifiedCwds.add(opts.cwd);
      }

      config.onInvoke?.(args);

      return new Promise<ProcessResult>((resolve) => {
        const out: Buffer[] = [];
        const err: Buffer[] = [];
        let timedOut = false;
        let settled = false;
        let workerKilled = false;
        let termTimer: NodeJS.Timeout | undefined;
        let killTimer: NodeJS.Timeout | undefined;
        let pid: number | undefined;
        let markDone: () => void = () => {};
        const done = new Promise<void>((r) => (markDone = r));

        let child;
        try {
          child = spawn(
            WRAPPER_SHELL,
            ["-c", script, "forge-wrapper", String(config.maxPids), String(config.maxFiles), config.forgeBin ?? cmd, ...args],
            { cwd: opts.cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true },
          );
        } catch (e) {
          resolve(refuse(`could not start forge: ${(e as Error).message}`));
          return;
        }
        pid = child.pid;

        const signalGroup = (sig: NodeJS.Signals): void => {
          if (pid === undefined) return;
          try {
            process.kill(-pid, sig);
          } catch {
            try {
              child.kill(sig);
            } catch {
              // already gone
            }
          }
        };
        const terminate = (): void => {
          workerKilled = true;
          signalGroup("SIGTERM");
          killTimer ??= setTimeout(() => signalGroup("SIGKILL"), grace);
        };
        const finish = (code: number | null, signal: NodeJS.Signals | null, extraErr = ""): void => {
          if (settled) return;
          settled = true;
          if (termTimer) clearTimeout(termTimer);
          if (killTimer) clearTimeout(killTimer);
          if (workerKilled) signalGroup("SIGKILL"); // reap anything the leader left behind
          opts.signal?.removeEventListener("abort", onAbort);
          if (pid !== undefined) live.delete(pid);
          if (signal === "SIGKILL" && !workerKilled) config.logger?.runKilled({ reason: "memory" });
          markDone();
          resolve({
            code,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: Buffer.concat(err).toString("utf8") + extraErr,
            timedOut,
          });
        };
        const onAbort = (): void => terminate();

        child.stdout?.on("data", (d: Buffer) => out.push(d));
        child.stderr?.on("data", (d: Buffer) => err.push(d));
        child.on("error", (e) => finish(null, null, `could not run forge: ${e.message}`));
        child.on("close", (code, signal) => finish(code, signal));

        if (pid !== undefined) live.set(pid, { terminate, done });
        termTimer = setTimeout(
          () => {
            timedOut = true;
            terminate();
          },
          Math.max(0, opts.timeoutMs),
        );
        if (opts.signal) {
          if (opts.signal.aborted) terminate();
          else opts.signal.addEventListener("abort", onAbort, { once: true });
        }
      });
    },

    async killAll(reason: RunKillReason): Promise<void> {
      const groups = [...live.values()];
      if (groups.length === 0) return;
      config.logger?.runKilled({ reason });
      for (const g of groups) g.terminate();
      await Promise.all(groups.map((g) => g.done));
    },
  };
}
