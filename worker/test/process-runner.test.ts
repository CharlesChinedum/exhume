/**
 * Tests for the Worker process runner (task 16.2; Requirements 14.12, 14.13, 14.15, 14.16, 14.17,
 * 15.3, 16.3, 16.5).
 *
 * Every test uses a stub `forge` script on PATH, so no real forge is needed. The portable suite
 * runs with `oomAdj: false` and passes on any POSIX host. The Linux-only suite
 * (`oom_score_adj`, `/proc/<pid>/limits`) is skipped elsewhere. Both suites contain no host-specific
 * paths, so task 24.3 runs the same file inside the Docker image, where the Linux suite executes.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  ALLOWED_SUBCOMMANDS,
  SCRIPT,
  SCRIPT_NO_OOM,
  WRAPPER_SHELL,
  checkFoundryToml,
  createWorkerProcessRunner,
  type WorkerProcessRunnerConfig,
} from "../src/process-runner.js";

const GOOD_TOML = `[profile.default]
ffi = false
fs_permissions = [{ access = "read", path = "./out" }, { access = "read-write", path = "./seance-out" }]
`;

const MAX_PIDS = 2000;
const MAX_FILES = 777;

let root: string;
let binDir: string;
const cleanups: (() => void)[] = [];

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "pr-test-"));
  binDir = join(root, "bin");
  await mkdir(binDir);
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

async function installForge(body: string): Promise<void> {
  const bin = join(binDir, "forge");
  await writeFile(bin, `#!/bin/sh\n${body}\n`);
  await chmod(bin, 0o755);
}

let counter = 0;
async function newCwd(toml: string | null = GOOD_TOML): Promise<string> {
  const cwd = join(root, `cwd-${counter++}`);
  await mkdir(cwd);
  if (toml !== null) await writeFile(join(cwd, "foundry.toml"), toml);
  return cwd;
}

function makeRunner(extra: Partial<WorkerProcessRunnerConfig> = {}) {
  return createWorkerProcessRunner({
    maxPids: MAX_PIDS,
    maxFiles: MAX_FILES,
    env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: "/home/test", LANG: "C", SEANCE_FORGE_STD_DIR: "/opt/std" },
    oomAdj: false,
    ...extra,
  });
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function waitForFile(path: string, timeoutMs = 5000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const s = (await readFile(path, "utf8")).trim();
      if (s !== "") return s;
    } catch {
      // not there yet
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await sleep(25);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie still answers signal 0; read its state. The slim image has no `ps` (no procps), so on
  // Linux the state comes from /proc/<pid>/stat (the field after the parenthesised command name).
  let state: string;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      state = stat.slice(stat.lastIndexOf(")") + 2).charAt(0);
    } catch {
      return false;
    }
  } else {
    state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  }
  return !state.startsWith("Z");
}
async function waitDead(pid: number, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid)) {
    if (Date.now() > deadline) throw new Error(`pid ${pid} still alive`);
    await sleep(25);
  }
}

/** Stub that records its pid and sleeps. */
const SLEEPER = 'echo $$ > pid\nsleep 300 &\necho $! > gpid\nwait';
/** Stub that ignores SIGTERM, spawns a grandchild, and keeps running. */
const STUBBORN = "trap '' TERM\necho $$ > pid\nsleep 300 &\necho $! > gpid\nwhile :; do sleep 1; done";

describe("refusals start no process", () => {
  it.each([["script"], ["create"], ["clean"], ["--version"], [""]])("subcommand %j", async (sub) => {
    await installForge("echo ran > ran");
    const cwd = await newCwd();
    const calls: string[][] = [];
    const runner = makeRunner({ onInvoke: (a) => calls.push([...a]) });
    const r = await runner.run("forge", [sub, "x"], { cwd, env: {}, timeoutMs: 5000 });
    expect(r).toEqual({ code: null, stdout: "", stderr: expect.stringMatching(/^refused: /), timedOut: false });
    expect(calls).toEqual([]);
    await expect(stat(join(cwd, "ran"))).rejects.toThrow();
  });

  it("no arguments at all", async () => {
    const runner = makeRunner();
    const r = await runner.run("forge", [], { cwd: await newCwd(), env: {}, timeoutMs: 1000 });
    expect(r.code).toBeNull();
    expect(r.stderr).toMatch(/^refused: /);
  });

  it("only build and test are allowed", () => {
    expect([...ALLOWED_SUBCOMMANDS]).toEqual(["build", "test"]);
  });

  it("an executable other than forge", async () => {
    const calls: string[][] = [];
    const runner = makeRunner({ onInvoke: (a) => calls.push([...a]) });
    const r = await runner.run("/bin/sh", ["build"], { cwd: await newCwd(), env: {}, timeoutMs: 1000 });
    expect(r.stderr).toMatch(/^refused: /);
    expect(calls).toEqual([]);
  });

  it("--ffi argument", async () => {
    await installForge("echo ran > ran");
    const cwd = await newCwd();
    const calls: string[][] = [];
    const runner = makeRunner({ onInvoke: (a) => calls.push([...a]) });
    const r = await runner.run("forge", ["test", "--ffi"], { cwd, env: {}, timeoutMs: 5000 });
    expect(r).toEqual({ code: null, stdout: "", stderr: expect.stringMatching(/^refused: .*--ffi/), timedOut: false });
    expect(calls).toEqual([]);
    await expect(stat(join(cwd, "ran"))).rejects.toThrow();
  });

  it("FOUNDRY_FFI environment name", async () => {
    await installForge("echo ran > ran");
    const cwd = await newCwd();
    const runner = makeRunner();
    const r = await runner.run("forge", ["test"], { cwd, env: { FOUNDRY_FFI: "true" }, timeoutMs: 5000 });
    expect(r).toEqual({ code: null, stdout: "", stderr: expect.stringMatching(/^refused: .*FOUNDRY_FFI/), timedOut: false });
    await expect(stat(join(cwd, "ran"))).rejects.toThrow();
  });
});

describe("foundry.toml check happens before the spawn", () => {
  const bad: [string, string | null][] = [
    ["file missing", null],
    ["ffi missing", GOOD_TOML.replace("ffi = false\n", "")],
    ["ffi = true", GOOD_TOML.replace("ffi = false", "ffi = true")],
    ["fs_permissions missing", GOOD_TOML.replace(/fs_permissions.*\n/, "")],
    ["wrong access", GOOD_TOML.replace('access = "read",', 'access = "read-write",')],
    ["wrong path", GOOD_TOML.replace('"./out"', '"./"')],
    [
      "extra entry",
      GOOD_TOML.replace("}]", '}, { access = "read", path = "/etc" }]'),
    ],
    ["extra key in an entry", GOOD_TOML.replace('path = "./out"', 'path = "./out", extra = 1')],
  ];
  it.each(bad)("%s", async (_name, toml) => {
    await installForge("echo ran > ran");
    const cwd = await newCwd(toml);
    const calls: string[][] = [];
    const runner = makeRunner({ onInvoke: (a) => calls.push([...a]) });
    const r = await runner.run("forge", ["test"], { cwd, env: {}, timeoutMs: 5000 });
    expect(r.code).toBeNull();
    expect(r.stderr).toMatch(/^refused: foundry\.toml/);
    expect(calls).toEqual([]);
    await expect(stat(join(cwd, "ran"))).rejects.toThrow();
    expect(await checkFoundryToml(cwd)).toBeTypeOf("string");
  });

  it("a good file passes", async () => {
    await installForge("echo ok");
    const cwd = await newCwd();
    expect(await checkFoundryToml(cwd)).toBeUndefined();
    const r = await makeRunner().run("forge", ["test"], { cwd, env: {}, timeoutMs: 5000 });
    expect(r).toEqual({ code: 0, stdout: "ok\n", stderr: "", timedOut: false });
  });

  it("build does not need a foundry.toml", async () => {
    await installForge("echo ok");
    const r = await makeRunner().run("forge", ["build"], { cwd: await newCwd(null), env: {}, timeoutMs: 5000 });
    expect(r.code).toBe(0);
  });
});

describe("arguments are literal positional parameters", () => {
  it("shell metacharacters reach forge unchanged and nothing is executed", async () => {
    await installForge(': > argv.bin\nfor a in "$@"; do printf \'%s\\0\' "$a" >> argv.bin; done');
    const cwd = await newCwd();
    const marker = join(root, `marker-${counter}`);
    const args = [
      "build",
      `; touch ${marker}`,
      `$(touch ${marker})`,
      `\`touch ${marker}\``,
      `line1\ntouch ${marker}`,
      `"quoted" 'single' \\ $HOME *`,
      `&& touch ${marker} || touch ${marker} | cat > ${marker}`,
      "",
    ];
    const r = await makeRunner().run("forge", args, { cwd, env: {}, timeoutMs: 5000 });
    expect(r.code).toBe(0);
    const raw = await readFile(join(cwd, "argv.bin"), "utf8");
    expect(raw.split("\0").slice(0, -1)).toEqual(args);
    await expect(stat(marker)).rejects.toThrow();
  });

  // Regression (task 24.3): the wrapper ran under /bin/sh, which is dash on Debian. dash rejects
  // `ulimit -u`, so every forge spawn in the image exited 2 before forge started.
  it("the wrapper shell accepts its ulimit flags and forge sees both ceilings", async () => {
    expect(WRAPPER_SHELL).toBe("/bin/bash");
    const bin = join(binDir, "forge");
    await writeFile(bin, '#!/bin/bash\nulimit -u > limits.txt\nulimit -n >> limits.txt\n');
    await chmod(bin, 0o755);
    const cwd = await newCwd();
    const r = await makeRunner().run("forge", ["build"], { cwd, env: {}, timeoutMs: 5000 });
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect((await readFile(join(cwd, "limits.txt"), "utf8")).trim().split("\n")).toEqual([
      String(MAX_PIDS),
      String(MAX_FILES),
    ]);
  });

  it("the wrapper script is constant text", () => {
    expect(SCRIPT).toBe('echo 1000 > /proc/self/oom_score_adj && ulimit -u "$1" && ulimit -n "$2" && shift 2 && exec "$@"');
    expect(SCRIPT_NO_OOM).toBe('ulimit -u "$1" && ulimit -n "$2" && shift 2 && exec "$@"');
  });
});

describe("environment", () => {
  it("contains only the allow-listed names", async () => {
    await installForge("env > env.out");
    const cwd = await newCwd();
    process.env["SECRET_TOKEN"] = "hunter2";
    cleanups.push(() => delete process.env["SECRET_TOKEN"]);
    const runner = createWorkerProcessRunner({
      maxPids: MAX_PIDS,
      maxFiles: MAX_FILES,
      env: {
        PATH: `${binDir}:/usr/bin:/bin`,
        HOME: "/home/test",
        LANG: "C",
        SEANCE_FORGE_STD_DIR: "/opt/std",
        SECRET_TOKEN: "hunter2",
        AWS_ACCESS_KEY_ID: "x",
      },
      oomAdj: false,
    });
    const r = await runner.run("forge", ["build"], {
      cwd,
      env: { SEANCE_RECORD: "1", FOUNDRY_INVARIANT_SHRINK_RUN_LIMIT: "5" },
      timeoutMs: 5000,
    });
    expect(r.code).toBe(0);
    const text = await readFile(join(cwd, "env.out"), "utf8");
    const entries = new Map(
      text
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const),
    );
    // The shell itself adds these; they are not inherited from the Worker.
    for (const shellName of ["PWD", "OLDPWD", "SHLVL", "_"]) entries.delete(shellName);
    expect([...entries.keys()].sort()).toEqual(
      ["FOUNDRY_INVARIANT_SHRINK_RUN_LIMIT", "HOME", "LANG", "PATH", "SEANCE_FORGE_STD_DIR", "SEANCE_RECORD"].sort(),
    );
    expect(entries.get("SEANCE_RECORD")).toBe("1");
    expect(text).not.toContain("hunter2");
  });

  it("refuses any other per-call name", async () => {
    await installForge("echo ran > ran");
    const cwd = await newCwd();
    const r = await makeRunner().run("forge", ["build"], { cwd, env: { SECRET_TOKEN: "x" }, timeoutMs: 5000 });
    expect(r.stderr).toMatch(/^refused: .*SECRET_TOKEN/);
    await expect(stat(join(cwd, "ran"))).rejects.toThrow();
  });
});

describe("process lifecycle (portable, oomAdj: false)", () => {
  it("onInvoke runs before the process is spawned", async () => {
    await installForge("echo $$ > pid");
    const cwd = await newCwd();
    let pidFileExistedAtInvoke: boolean | undefined;
    const runner = makeRunner({
      onInvoke: () => {
        pidFileExistedAtInvoke = existsSync(join(cwd, "pid"));
      },
    });
    await runner.run("forge", ["build"], { cwd, env: {}, timeoutMs: 5000 });
    expect(pidFileExistedAtInvoke).toBe(false);
    expect(await waitForFile(join(cwd, "pid"))).toMatch(/^\d+$/);
  });

  it("timeout: SIGTERM ends a plain sleeper and reports timedOut", async () => {
    await installForge(SLEEPER);
    const cwd = await newCwd();
    const r = await makeRunner().run("forge", ["build"], { cwd, env: {}, timeoutMs: 400 });
    expect(r.timedOut).toBe(true);
    expect(r.code).toBeNull();
    const pid = Number(await waitForFile(join(cwd, "pid")));
    const gpid = Number(await waitForFile(join(cwd, "gpid")));
    await waitDead(pid);
    await waitDead(gpid);
  });

  it("abort signal kills the group without timedOut", async () => {
    await installForge(SLEEPER);
    const cwd = await newCwd();
    const ac = new AbortController();
    const p = makeRunner().run("forge", ["build"], { cwd, env: {}, timeoutMs: 60_000, signal: ac.signal });
    const pid = Number(await waitForFile(join(cwd, "pid")));
    const gpid = Number(await waitForFile(join(cwd, "gpid")));
    ac.abort();
    const r = await p;
    expect(r.timedOut).toBe(false);
    expect(r.code).toBeNull();
    await waitDead(pid);
    await waitDead(gpid);
  });

  it("an already-aborted signal still ends the process", async () => {
    await installForge(SLEEPER);
    const cwd = await newCwd();
    const ac = new AbortController();
    ac.abort();
    const r = await makeRunner().run("forge", ["build"], { cwd, env: {}, timeoutMs: 60_000, signal: ac.signal });
    expect(r.timedOut).toBe(false);
    expect(r.code).toBeNull();
  });

  it("SIGTERM first, SIGKILL after the grace, grandchild in the same group dies too", async () => {
    await installForge(STUBBORN);
    const cwd = await newCwd();
    const grace = 600;
    const ac = new AbortController();
    const started = Date.now();
    const p = makeRunner({ killGraceMs: grace }).run("forge", ["build"], { cwd, env: {}, timeoutMs: 60_000, signal: ac.signal });
    const pid = Number(await waitForFile(join(cwd, "pid")));
    const gpid = Number(await waitForFile(join(cwd, "gpid")));
    ac.abort();
    const abortedAt = Date.now();
    await sleep(grace / 2);
    expect(alive(pid)).toBe(true); // SIGTERM was ignored
    expect(alive(gpid)).toBe(true);
    const r = await p;
    expect(Date.now() - abortedAt).toBeGreaterThanOrEqual(grace - 50);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.code).toBeNull();
    await waitDead(pid);
    await waitDead(gpid);
  });

  it("killAll ends every live group, including ones that ignore SIGTERM", async () => {
    await installForge(STUBBORN);
    const cwdA = await newCwd();
    const cwdB = await newCwd();
    const runner = makeRunner({ killGraceMs: 300 });
    const a = runner.run("forge", ["build"], { cwd: cwdA, env: {}, timeoutMs: 60_000 });
    const b = runner.run("forge", ["build"], { cwd: cwdB, env: {}, timeoutMs: 60_000 });
    const pids: number[] = [];
    for (const cwd of [cwdA, cwdB]) {
      pids.push(Number(await waitForFile(join(cwd, "pid"))), Number(await waitForFile(join(cwd, "gpid"))));
    }
    await runner.killAll("shutdown");
    for (const pid of pids) expect(alive(pid)).toBe(false);
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.code, rb.code, ra.timedOut, rb.timedOut]).toEqual([null, null, false, false]);
  });

  it("killAll with nothing running resolves", async () => {
    await expect(makeRunner().killAll("shutdown")).resolves.toBeUndefined();
  });
});

describe.skipIf(process.platform !== "linux")("Linux sandbox (oom_score_adj and ulimits)", () => {
  it("sets oom_score_adj 1000 and the configured process and file ceilings", async () => {
    await installForge(SLEEPER);
    const cwd = await newCwd();
    const ac = new AbortController();
    const p = makeRunner({ oomAdj: true, killGraceMs: 300 }).run("forge", ["build"], {
      cwd,
      env: {},
      timeoutMs: 60_000,
      signal: ac.signal,
    });
    const pid = Number(await waitForFile(join(cwd, "pid")));
    expect((await readFile(`/proc/${pid}/oom_score_adj`, "utf8")).trim()).toBe("1000");
    const limits = await readFile(`/proc/${pid}/limits`, "utf8");
    expect(limits).toMatch(new RegExp(`Max processes\\s+${MAX_PIDS}\\s+${MAX_PIDS}\\s`));
    expect(limits).toMatch(new RegExp(`Max open files\\s+${MAX_FILES}\\s+${MAX_FILES}\\s`));
    ac.abort();
    await p;
    await waitDead(pid);
  });

  it("oomAdj defaults to on: the default runner sets 1000", async () => {
    await installForge(SLEEPER);
    const cwd = await newCwd();
    const ac = new AbortController();
    const runner = createWorkerProcessRunner({
      maxPids: MAX_PIDS,
      maxFiles: MAX_FILES,
      env: { PATH: `${binDir}:/usr/bin:/bin` },
      killGraceMs: 300,
    });
    const p = runner.run("forge", ["build"], { cwd, env: {}, timeoutMs: 60_000, signal: ac.signal });
    const pid = Number(await waitForFile(join(cwd, "pid")));
    expect((await readFile(`/proc/${pid}/oom_score_adj`, "utf8")).trim()).toBe("1000");
    ac.abort();
    await p;
  });

  it("SIGTERM then SIGKILL ends a stub that ignores SIGTERM and its grandchild; killAll too", async () => {
    await installForge(STUBBORN);
    const cwd = await newCwd();
    const runner = makeRunner({ oomAdj: true, killGraceMs: 300 });
    const p = runner.run("forge", ["build"], { cwd, env: {}, timeoutMs: 60_000 });
    const pid = Number(await waitForFile(join(cwd, "pid")));
    const gpid = Number(await waitForFile(join(cwd, "gpid")));
    await runner.killAll("shutdown");
    await p;
    await waitDead(pid);
    await waitDead(gpid);
  });
});
