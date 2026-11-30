import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createWorkerProcessRunner } from "../src/process-runner.js";

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "pr-smoke-"));
  const bin = join(dir, "forge");
  await writeFile(bin, '#!/bin/sh\necho "forge $*"\n');
  await chmod(bin, 0o755);
  const calls: string[][] = [];
  const runner = createWorkerProcessRunner({
    maxPids: 512,
    maxFiles: 1024,
    env: { PATH: `${dir}:/usr/bin:/bin`, HOME: "/home/exhume", LANG: "C" },
    onInvoke: (a) => calls.push([...a]),
  });
  return { dir, runner, calls };
}

describe("worker process runner smoke", () => {
  it("runs forge build through the wrapper", async () => {
    const { dir, runner, calls } = await setup();
    const r = await runner.run("forge", ["build", "--offline"], { cwd: dir, env: { SEANCE_RECORD: "1" }, timeoutMs: 10_000 });
    expect(r).toEqual({ code: 0, stdout: "forge build --offline\n", stderr: "", timedOut: false });
    expect(calls).toEqual([["build", "--offline"]]);
  });

  it("rejects other subcommands without spawning", async () => {
    const { dir, runner, calls } = await setup();
    const r = await runner.run("forge", ["script", "x"], { cwd: dir, env: {}, timeoutMs: 1000 });
    expect(r.code).toBeNull();
    expect(r.stderr).toMatch(/refused/);
    expect(calls).toEqual([]);
  });
});
