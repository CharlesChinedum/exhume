import { mkdtemp, mkdir, writeFile, symlink, stat, lstat, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRunDirectory,
  ensureRunTmpRoot,
  removeRunDirectory,
  startupSweep,
  watchRunDirectorySize,
  type CleanupLogger,
} from "../src/cleanup.js";

const ID = "0123456789abcdef0123456789abcdef";
const isWin = process.platform === "win32";

let base: string;
let logger: CleanupLogger & { failed: Record<string, unknown>[]; sweeps: number[] };

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "cleanup-test-"));
  const failed: Record<string, unknown>[] = [];
  const sweeps: number[] = [];
  logger = {
    failed,
    sweeps,
    cleanupFailed: (f) => void failed.push(f),
    startupSweep: (n) => void sweeps.push(n),
  };
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("directories", () => {
  it("creates root and run directory with mode 0700", async () => {
    const root = join(base, "root");
    await ensureRunTmpRoot(root);
    const dir = await createRunDirectory(root, ID);
    expect(dir).toBe(join(root, ID));
    if (!isWin) {
      expect((await stat(root)).mode & 0o777).toBe(0o700);
      expect((await stat(dir)).mode & 0o777).toBe(0o700);
    }
  });

  it.each(["../x", "", ID + "0", "A".repeat(32), `${ID.slice(0, 30)}/.`, "/etc"])(
    "rejects run id %j",
    async (id) => {
      await ensureRunTmpRoot(base);
      await expect(createRunDirectory(base, id)).rejects.toThrow();
    },
  );
});

describe("removeRunDirectory", () => {
  it("retries a failing rm then succeeds", async () => {
    const rmFn = vi
      .fn<(p: string) => Promise<void>>()
      .mockRejectedValueOnce(new Error("busy"))
      .mockRejectedValueOnce(new Error("busy"))
      .mockResolvedValueOnce(undefined);
    const sleep = vi.fn(async () => {});
    const ok = await removeRunDirectory(base, ID, { logger, sleep, rm: rmFn });
    expect(ok).toBe(true);
    expect(rmFn).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls).toEqual([[1000], [1000]]);
    expect(logger.failed).toHaveLength(0);
  });

  it("gives up after 3 tries, logs, and does not throw", async () => {
    const rmFn = vi.fn(async () => {
      throw new Error("busy");
    });
    const sleep = vi.fn(async () => {});
    const ok = await removeRunDirectory(base, ID, { logger, sleep, rm: rmFn });
    expect(ok).toBe(false);
    expect(rmFn).toHaveBeenCalledTimes(3);
    expect(logger.failed).toHaveLength(1);
  });

  it("removes a real directory", async () => {
    const root = join(base, "r");
    await ensureRunTmpRoot(root);
    const dir = await createRunDirectory(root, ID);
    await writeFile(join(dir, "f"), "x");
    expect(await removeRunDirectory(root, ID, { logger })).toBe(true);
    expect(await readdir(root)).toEqual([]);
  });
});

describe("startupSweep", () => {
  it("removes nested content and symlinks without following them", async () => {
    const root = join(base, "root");
    const outside = join(base, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep"), "k");
    await ensureRunTmpRoot(root);
    await mkdir(join(root, "a", "b"), { recursive: true });
    await writeFile(join(root, "a", "b", "f"), "x");
    await writeFile(join(root, "file"), "y");
    if (!isWin) await symlink(outside, join(root, "link"));
    const expected = isWin ? 2 : 3;
    expect(await startupSweep(root, logger)).toBe(expected);
    expect(await readdir(root)).toEqual([]);
    expect(logger.sweeps).toEqual([expected]);
    expect((await lstat(join(outside, "keep"))).isFile()).toBe(true);
  });
});

describe("watchRunDirectorySize", () => {
  it("fires once past the limit and stops polling", async () => {
    let size = 0;
    const du = vi.fn(async () => size);
    const onExceeded = vi.fn();
    const stop = watchRunDirectorySize({ dir: base, limitMb: 1, intervalMs: 5, onExceeded, du });
    await new Promise((r) => setTimeout(r, 30));
    expect(onExceeded).not.toHaveBeenCalled();
    size = 2 * 1024 * 1024;
    await new Promise((r) => setTimeout(r, 40));
    expect(onExceeded).toHaveBeenCalledTimes(1);
    const calls = du.mock.calls.length;
    await new Promise((r) => setTimeout(r, 30));
    expect(du.mock.calls.length).toBe(calls);
    stop();
  });

  it("stop prevents further callbacks; default du counts real files", async () => {
    await writeFile(join(base, "big"), Buffer.alloc(1024 * 1024 + 10));
    const onExceeded = vi.fn();
    const stop = watchRunDirectorySize({ dir: base, limitMb: 1, intervalMs: 50, onExceeded });
    stop();
    await new Promise((r) => setTimeout(r, 120));
    expect(onExceeded).not.toHaveBeenCalled();

    const onExceeded2 = vi.fn();
    const stop2 = watchRunDirectorySize({ dir: base, limitMb: 1, intervalMs: 10, onExceeded: onExceeded2 });
    await new Promise((r) => setTimeout(r, 100));
    stop2();
    expect(onExceeded2).toHaveBeenCalledTimes(1);
  });
});
