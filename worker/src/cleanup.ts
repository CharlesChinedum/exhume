/**
 * Temp directory lifecycle for séance runs.
 *
 * RUN_TMP_ROOT is a normal directory on the root file system, not tmpfs.
 * This is the choice for Requirement 14.4: run data does not use RAM.
 */
import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

export interface CleanupLogger {
  cleanupFailed(fields: Record<string, unknown>): void;
  startupSweep(count: number): void;
}

export type SleepFn = (ms: number) => Promise<void>;
export type RmFn = (path: string) => Promise<void>;
export type DuFn = (dir: string) => Promise<number>;

export const REMOVE_MAX_ATTEMPTS = 3;
export const REMOVE_RETRY_INTERVAL_MS = 1000;

const RUN_ID_PATTERN = /^[0-9a-f]{32}$/;

const defaultSleep: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const defaultRm: RmFn = (path) => rm(path, { recursive: true, force: true });

export function assertValidRunId(runId: string): void {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error("invalid run id");
  }
}

/** Creates the root (and parents) and forces mode 0700 regardless of umask. */
export async function ensureRunTmpRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
}

/** Creates root/<runId> with mode 0700 and returns its path. */
export async function createRunDirectory(root: string, runId: string): Promise<string> {
  assertValidRunId(runId);
  const dir = join(root, runId);
  await mkdir(dir, { mode: 0o700 });
  await chmod(dir, 0o700);
  return dir;
}

/** Removes root/<runId>, retrying up to 3 times at 1 s intervals. Never throws. */
export async function removeRunDirectory(
  root: string,
  runId: string,
  opts: { logger: CleanupLogger; sleep?: SleepFn; rm?: RmFn },
): Promise<boolean> {
  const sleep = opts.sleep ?? defaultSleep;
  const remove = opts.rm ?? defaultRm;
  let lastError: unknown;
  try {
    assertValidRunId(runId);
    const dir = join(root, runId);
    for (let attempt = 1; attempt <= REMOVE_MAX_ATTEMPTS; attempt++) {
      try {
        await remove(dir);
        return true;
      } catch (err) {
        lastError = err;
        if (attempt < REMOVE_MAX_ATTEMPTS) await sleep(REMOVE_RETRY_INTERVAL_MS);
      }
    }
  } catch (err) {
    lastError = err;
  }
  try {
    opts.logger.cleanupFailed({
      runId,
      attempts: REMOVE_MAX_ATTEMPTS,
      error: lastError instanceof Error ? lastError.message : String(lastError),
    });
  } catch {
    // never throws
  }
  return false;
}

/** Removes every entry under root (symlinks are unlinked, not followed) and logs the count. */
export async function startupSweep(
  root: string,
  logger: CleanupLogger,
  opts: { rm?: RmFn } = {},
): Promise<number> {
  const remove = opts.rm ?? defaultRm;
  let names: string[] = [];
  try {
    names = await readdir(root);
  } catch {
    names = [];
  }
  let count = 0;
  for (const name of names) {
    const path = join(root, name);
    try {
      await remove(path);
      count++;
    } catch (err) {
      logger.cleanupFailed({
        entry: name,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  logger.startupSweep(count);
  return count;
}

/** Recursive size sum in bytes using lstat, so symlinks are counted but not followed. */
export const directorySizeBytes: DuFn = async (dir) => {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    let st;
    try {
      st = await lstat(current);
    } catch {
      continue;
    }
    total += st.size;
    if (st.isDirectory()) {
      let names: string[];
      try {
        names = await readdir(current);
      } catch {
        continue;
      }
      for (const n of names) stack.push(join(current, n));
    }
  }
  return total;
};

export interface DiskWatcherOptions {
  dir: string;
  limitMb: number;
  intervalMs: number;
  onExceeded: (sizeBytes: number) => void;
  du?: DuFn;
}

/** Polls the run directory size; calls onExceeded once when over the limit. Returns stop(). */
export function watchRunDirectorySize(opts: DiskWatcherOptions): () => void {
  const du = opts.du ?? directorySizeBytes;
  const limitBytes = opts.limitMb * 1024 * 1024;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;

  const tick = async (): Promise<void> => {
    if (stopped) return;
    let size = 0;
    try {
      size = await du(opts.dir);
    } catch {
      size = 0;
    }
    if (stopped) return;
    if (size > limitBytes) {
      stopped = true;
      opts.onExceeded(size);
      return;
    }
    timer = setTimeout(() => void tick(), opts.intervalMs);
  };

  timer = setTimeout(() => void tick(), opts.intervalMs);

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
