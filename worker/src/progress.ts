// Progress tracking for a running séance. Phase detection is a pure function over the argv
// that the engine's `buildForgeArgs` hands to the ProcessRunner (design.md, "Progress derivation").
import { open, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

import {
  createKeptFilter,
  findTailStart,
  type ClassificationCounts,
  type SeanceReport,
} from "../../engine/src/seance/index.js";

export type RunPhase = "building" | "discovery" | "witness" | "replay";

export interface PhaseInfo {
  phase: RunPhase;
  /** Pair number (the `<k>` in `^Witness<k>$` / `^SeanceReplay<k>$`); absent for building and discovery. */
  k?: number;
}

const WITNESS_RE = /^\^Witness(\d+)\$$/;
const REPLAY_RE = /^\^SeanceReplay(\d+)\$$/;

/**
 * Phase and pair number for a forge argv, or undefined when the argv matches no phase.
 * Total: never throws, whatever the input (non-arrays and non-string elements included).
 */
export function phaseFromArgvWithK(args: readonly string[]): PhaseInfo | undefined {
  if (!Array.isArray(args)) return undefined;
  const argv: readonly unknown[] = args;
  if (argv[0] === "build") return { phase: "building" };
  if (argv[0] !== "test") return undefined;
  const mc = argv.indexOf("--match-contract");
  const pattern = mc === -1 ? undefined : argv[mc + 1];
  if (typeof pattern !== "string") return undefined;
  if (pattern === "^SeanceDiscovery$") return { phase: "discovery" };
  const w = WITNESS_RE.exec(pattern);
  if (w?.[1] !== undefined) return { phase: "witness", k: Number(w[1]) };
  const r = REPLAY_RE.exec(pattern);
  if (r?.[1] !== undefined) return { phase: "replay", k: Number(r[1]) };
  return undefined;
}

export function phaseFromArgv(args: readonly string[]): RunPhase | undefined {
  return phaseFromArgvWithK(args)?.phase;
}

/** The pair number `k` for witness and replay argv, undefined otherwise. */
export function witnessIndexFromArgv(args: readonly string[]): number | undefined {
  return phaseFromArgvWithK(args)?.k;
}

// ---------------------------------------------------------------------------
// Live progress (design.md, "Live reader"; Requirements 8.1 to 8.18, 26.5, 26.9)
// ---------------------------------------------------------------------------

/** Aggregates only: never a record line or calldata (Requirement 8.17). */
export interface Progress {
  phase: RunPhase;
  elapsedMs: number;
  calls: number;
  fuzzCalls: number;
  counts: ClassificationCounts;
  firstExorcismFuzzOrdinal: number | null;
  updatedAt: string; // ISO 8601 UTC
}

export type ProgressAggregate = Pick<Progress, "calls" | "fuzzCalls" | "counts" | "firstExorcismFuzzOrdinal">;

export interface IncrementalJsonlReader {
  /** Feeds newly appended bytes; returns the updated aggregate. Buffers a partial trailing line. */
  push(chunk: string | Uint8Array): ProgressAggregate;
  snapshot(): ProgressAggregate;
  /** Forgets everything (used when the file shrank). */
  reset(): void;
}

const CLASSES = ["match", "reason-modernised", "exorcised", "port-bug"] as const;
type Cls = (typeof CLASSES)[number];
const isCls = (v: unknown): v is Cls => typeof v === "string" && (CLASSES as readonly string[]).includes(v);

const zeroCounts = (): ClassificationCounts => ({ match: 0, "reason-modernised": 0, exorcised: 0, "port-bug": 0 });

export function createIncrementalJsonlReader(runs: number): IncrementalJsonlReader {
  let decoder = new StringDecoder("utf8");
  let buffer = "";
  let idxs: number[] = []; // retained only until the replay tail starts
  let tailStarted = false;
  let kept = createKeptFilter();
  let calls = 0;
  let fuzzCalls = 0;
  let counts = zeroCounts();
  let firstExorcism: number | null = null;

  const snapshot = (): ProgressAggregate => ({
    calls,
    fuzzCalls,
    counts: { ...counts },
    firstExorcismFuzzOrdinal: firstExorcism,
  });

  const reset = (): void => {
    decoder = new StringDecoder("utf8");
    buffer = "";
    idxs = [];
    tailStarted = false;
    kept = createKeptFilter();
    calls = 0;
    fuzzCalls = 0;
    counts = zeroCounts();
    firstExorcism = null;
  };

  function push(chunk: string | Uint8Array): ProgressAggregate {
    if (tailStarted) return snapshot(); // Lines at or after tailStart are never counted.
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    const lastNl = buffer.lastIndexOf("\n");
    if (lastNl === -1) return snapshot();
    const complete = buffer.slice(0, lastNl);
    buffer = buffer.slice(lastNl + 1);

    const first = idxs.length;
    const newCls: Cls[] = [];
    for (const text of complete.split("\n")) {
      let v: unknown;
      try {
        v = JSON.parse(text);
      } catch {
        continue;
      }
      if (typeof v !== "object" || v === null || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      const idx = rec.idx;
      if (typeof idx !== "number" || !Number.isInteger(idx) || idx < -1) continue;
      if (!isCls(rec.classification)) continue;
      idxs.push(idx);
      newCls.push(rec.classification);
    }

    const { tailStart } = findTailStart(idxs, runs);
    for (let i = first; i < tailStart; i++) {
      const idx = idxs[i]!;
      const cls = newCls[i - first]!;
      if (!kept({ idx, classification: cls })) continue;
      calls++;
      counts[cls]++;
      if (idx >= 0) {
        fuzzCalls++;
        if (cls === "exorcised" && firstExorcism === null) firstExorcism = fuzzCalls;
      }
    }
    if (tailStart < idxs.length) {
      tailStarted = true;
      idxs = [];
      buffer = "";
    }
    return snapshot();
  }

  return { push, snapshot, reset };
}

export function buildProgress(
  agg: ProgressAggregate,
  phase: RunPhase,
  elapsedMs: number,
  now: Date = new Date(),
): Progress {
  return {
    phase,
    elapsedMs,
    calls: agg.calls,
    fuzzCalls: agg.fuzzCalls,
    counts: { ...agg.counts },
    firstExorcismFuzzOrdinal: agg.firstExorcismFuzzOrdinal,
    updatedAt: now.toISOString(),
  };
}

/** `succeeded`: the final Progress takes the report's values (Requirement 8.11). */
export function applyFinalReport(
  progress: Progress,
  report: Pick<SeanceReport, "totalCalls" | "setupCalls" | "counts" | "firstExorcismFuzzOrdinal">,
): Progress {
  return {
    ...progress,
    calls: report.totalCalls,
    fuzzCalls: report.totalCalls - report.setupCalls,
    counts: { ...report.counts },
    firstExorcismFuzzOrdinal: report.firstExorcismFuzzOrdinal,
  };
}

/** `failed` / `timed-out`: keep the last live value, or the error's `partialCounts` when present (8.12). */
export function applyPartialCounts(progress: Progress, partialCounts?: ClassificationCounts | null): Progress {
  if (partialCounts === undefined || partialCounts === null) return { ...progress };
  const calls = CLASSES.reduce((n, c) => n + partialCounts[c], 0);
  return { ...progress, calls, counts: { ...partialCounts } };
}

// --- file poller -------------------------------------------------------------

/** Directory prefix the engine's runner passes to `mkdtempSync(join(tmpRoot, ...))`. */
export const SEANCE_DIR_PREFIX = "exhume-seance-";
/** Path of the Record_File relative to the `exhume-seance-*` directory (engine `RECORDS_FILE`). */
export const RECORDS_RELATIVE_PATH = join("seance-out", "records.jsonl");

export interface PollerFs {
  readdir(path: string): Promise<string[]>;
  /** File size, or undefined when the file does not exist. */
  size(path: string): Promise<number | undefined>;
  /** Reads up to `length` bytes at `offset`, read-only. */
  readRange(path: string, offset: number, length: number): Promise<Uint8Array>;
}

export const nodePollerFs: PollerFs = {
  readdir: (p) => readdir(p),
  async size(p) {
    try {
      return (await stat(p)).size;
    } catch {
      return undefined;
    }
  },
  async readRange(p, offset, length) {
    const fh = await open(p, "r");
    try {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, offset);
      return buf.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  },
};

export interface RecordFilePollerOptions {
  runDir: string;
  runs: number;
  intervalMs?: number;
  onProgress: (aggregate: ProgressAggregate) => void;
  fs?: PollerFs;
}

export interface RecordFilePoller {
  start(): void;
  /** Stops the timer; no read happens afterwards (Terminal_Status). */
  stop(): void;
  /** Reads what is appended right now (after any in-flight poll). Resolves with the aggregate. */
  flush(): Promise<ProgressAggregate>;
  snapshot(): ProgressAggregate;
}

const READ_CHUNK = 1 << 20;

export function createRecordFilePoller(opts: RecordFilePollerOptions): RecordFilePoller {
  const fs = opts.fs ?? nodePollerFs;
  const intervalMs = Math.min(opts.intervalMs ?? 500, 500);
  const reader = createIncrementalJsonlReader(opts.runs);
  let offset = 0;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let inflight: Promise<void> = Promise.resolve();
  let lastCalls = -1;
  let lastKey = "";

  async function locate(): Promise<string | undefined> {
    let names: string[];
    try {
      names = await fs.readdir(opts.runDir);
    } catch {
      return undefined; // directory not there yet
    }
    const dirs = names.filter((n) => n.startsWith(SEANCE_DIR_PREFIX)).sort();
    const dir = dirs[0];
    return dir === undefined ? undefined : join(opts.runDir, dir, RECORDS_RELATIVE_PATH);
  }

  async function pollOnce(): Promise<void> {
    if (stopped) return;
    try {
      const file = await locate();
      if (file === undefined) return;
      const size = await fs.size(file);
      if (size === undefined) return;
      if (size < offset) {
        reader.reset();
        offset = 0;
      }
      while (offset < size && !stopped) {
        const bytes = await fs.readRange(file, offset, Math.min(READ_CHUNK, size - offset));
        if (bytes.length === 0) break;
        offset += bytes.length;
        reader.push(bytes);
      }
      const agg = reader.snapshot();
      const key = JSON.stringify(agg);
      if (agg.calls !== lastCalls || key !== lastKey) {
        lastCalls = agg.calls;
        lastKey = key;
        opts.onProgress(agg);
      }
    } catch {
      // A failed read (file vanished, I/O error) is retried at the next tick.
    }
  }

  const schedule = (): Promise<void> => {
    inflight = inflight.then(pollOnce);
    return inflight;
  };

  return {
    start() {
      if (timer !== undefined || stopped) return;
      timer = setInterval(() => void schedule(), intervalMs);
      timer.unref();
    },
    stop() {
      stopped = true;
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
    async flush() {
      await schedule();
      return reader.snapshot();
    },
    snapshot: () => reader.snapshot(),
  };
}
