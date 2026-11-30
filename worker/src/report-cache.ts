/**
 * Cached_Report store (Requirements 6 and 7).
 *
 * Layout under `<dataDir>/reports/`:
 *   <entryId>.json        the Séance_Report, exactly `serializeReport(report)` and nothing else
 *   <entryId>.meta.json   sidecar with `generatedAt`, `source`, `runId` (also written atomically)
 *
 * The report file holds no metadata, so storing never changes the report bytes (7.9). Every
 * write goes to `.<name>.tmp-<random>` in the same directory, is fsynced, and is renamed over
 * the target, then the directory is fsynced. The report file is renamed before the sidecar, so
 * a crash between the two leaves a valid report with stale metadata, never a partial document.
 *
 * Reads are served from memory after `loadOrSeed`. Only documents that pass `validateReport`
 * are ever put in memory. The only thing that removes a report file is replacing it; stale
 * `.tmp-` files of an entry are swept at `loadOrSeed` time.
 */
import { randomBytes } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import path from "node:path";

import { parseReport, serializeReport, validateReport, type SeanceReport } from "../../engine/src/seance/index.js";
import { isEntryId, type EntryId } from "./catalogue.js";

export interface CachedReport {
  entryId: EntryId;
  generatedAt: string;
  source: "seed" | "run";
  runId: string | null;
  report: SeanceReport;
}

export interface ReportCache {
  get(entryId: string): CachedReport | undefined;
  replace(entryId: string, report: SeanceReport, runId: string): Promise<void>;
  loadOrSeed(entryId: string): Promise<void>;
}

export interface ReportCacheLogger {
  seedInvalid(fields: { entryId: string; reason: string; failed?: string[] }): void;
  cachedReportUpdated(fields: { entryId: string; source: "seed" | "run"; runId: string | null; generatedAt: string }): void;
}

export type CacheFs = Pick<typeof nodeFs, "mkdir" | "open" | "readFile" | "readdir" | "rename" | "stat" | "unlink">;

export interface ReportCacheHooks {
  /** Called after the temp file is written and fsynced, before the rename. A throw simulates a crash. */
  afterTempWrite?(info: { entryId: EntryId; tempPath: string }): Promise<void> | void;
  /** Called immediately before the rename. A throw simulates a crash. */
  beforeRename?(info: { entryId: EntryId; tempPath: string; targetPath: string }): Promise<void> | void;
}

export interface ReportCacheOptions {
  dataDir: string;
  seedPaths: Record<EntryId, string>;
  logger: ReportCacheLogger;
  fs?: CacheFs;
  hooks?: ReportCacheHooks;
  now?: () => Date;
  /** Report-based Acceptance_Check conditions for seeds (6.13). Returns the failed condition names. */
  seedCheck?(entryId: EntryId, report: SeanceReport): string[];
}

interface Meta {
  generatedAt: string;
  source: "seed" | "run";
  runId: string | null;
}

export function createReportCache(options: ReportCacheOptions): ReportCache {
  const fs: CacheFs = options.fs ?? nodeFs;
  const now = options.now ?? (() => new Date());
  const hooks = options.hooks ?? {};
  const dir = path.join(options.dataDir, "reports");
  const memory = new Map<EntryId, CachedReport>();
  const chains = new Map<EntryId, Promise<unknown>>();

  const reportPath = (id: EntryId): string => path.join(dir, `${id}.json`);
  const metaPath = (id: EntryId): string => path.join(dir, `${id}.meta.json`);

  function requireEntry(entryId: string): EntryId {
    if (!isEntryId(entryId)) throw new Error(`Unknown entry id: ${JSON.stringify(entryId)}`);
    return entryId;
  }

  /** Serialises operations per entry so two writes never interleave. */
  function enqueue<T>(id: EntryId, task: () => Promise<T>): Promise<T> {
    const prev = chains.get(id) ?? Promise.resolve();
    const run = prev.then(task, task);
    chains.set(id, run.catch(() => undefined));
    return run;
  }

  async function fsyncDir(): Promise<void> {
    let handle: Awaited<ReturnType<CacheFs["open"]>> | undefined;
    try {
      handle = await fs.open(dir, "r");
      await handle.sync();
    } catch {
      // Directory fsync is unsupported on some platforms; the file itself was already fsynced.
    } finally {
      await handle?.close().catch(() => undefined);
    }
  }

  async function writeAtomic(id: EntryId, target: string, text: string, withHooks: boolean): Promise<void> {
    await fs.mkdir(dir, { recursive: true });
    const tempPath = path.join(dir, `.${path.basename(target)}.tmp-${randomBytes(8).toString("hex")}`);
    const handle = await fs.open(tempPath, "w");
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (withHooks) {
      await hooks.afterTempWrite?.({ entryId: id, tempPath });
      await hooks.beforeRename?.({ entryId: id, tempPath, targetPath: target });
    }
    await fs.rename(tempPath, target);
    await fsyncDir();
  }

  async function commit(id: EntryId, report: SeanceReport, source: "seed" | "run", runId: string | null): Promise<void> {
    await writeAtomic(id, reportPath(id), serializeReport(report), true);
    const meta: Meta = { generatedAt: now().toISOString(), source, runId };
    memory.set(id, { entryId: id, ...meta, report });
    try {
      await writeAtomic(id, metaPath(id), `${JSON.stringify(meta, null, 2)}\n`, false);
    } catch {
      // Metadata only matters across a restart, and a restart wipes the ephemeral data dir anyway.
    }
    options.logger.cachedReportUpdated({ entryId: id, source, runId, generatedAt: meta.generatedAt });
  }

  async function sweepTemp(id: EntryId): Promise<void> {
    let names: string[];
    try {
      names = (await fs.readdir(dir)) as unknown as string[];
    } catch {
      return;
    }
    const prefixes = [`.${id}.json.tmp-`, `.${id}.meta.json.tmp-`];
    for (const name of names) {
      if (prefixes.some((p) => name.startsWith(p))) {
        await fs.unlink(path.join(dir, name)).catch(() => undefined);
      }
    }
  }

  async function readValid(file: string): Promise<SeanceReport | undefined> {
    let text: string;
    try {
      text = await fs.readFile(file, "utf8");
    } catch {
      return undefined;
    }
    const parsed = parseReport(text);
    return parsed.ok ? parsed.value : undefined;
  }

  async function readMeta(id: EntryId, file: string): Promise<Meta> {
    try {
      const v: unknown = JSON.parse(await fs.readFile(metaPath(id), "utf8"));
      if (typeof v === "object" && v !== null) {
        const m = v as Record<string, unknown>;
        const okSource = m.source === "seed" ? m.runId === null : m.source === "run" && typeof m.runId === "string";
        if (okSource && typeof m.generatedAt === "string" && !Number.isNaN(Date.parse(m.generatedAt))) {
          return { generatedAt: m.generatedAt, source: m.source as "seed" | "run", runId: m.runId as string | null };
        }
      }
    } catch {
      // fall through to the default below
    }
    let generatedAt = now().toISOString();
    try {
      generatedAt = (await fs.stat(file)).mtime.toISOString();
    } catch {
      // keep now()
    }
    return { generatedAt, source: "seed", runId: null };
  }

  async function loadOrSeedNow(id: EntryId): Promise<void> {
    await sweepTemp(id);
    const existing = await readValid(reportPath(id));
    if (existing !== undefined) {
      const meta = await readMeta(id, reportPath(id));
      memory.set(id, { entryId: id, ...meta, report: existing });
      return;
    }
    memory.delete(id);

    let text: string;
    try {
      text = await fs.readFile(options.seedPaths[id], "utf8");
    } catch (e) {
      options.logger.seedInvalid({ entryId: id, reason: `seed unreadable: ${(e as Error).message}` });
      return;
    }
    const parsed = parseReport(text);
    if (!parsed.ok) {
      options.logger.seedInvalid({ entryId: id, reason: parsed.error.message });
      return;
    }
    const failed = options.seedCheck?.(id, parsed.value) ?? [];
    if (failed.length > 0) {
      options.logger.seedInvalid({ entryId: id, reason: "seed fails acceptance conditions", failed });
      return;
    }
    await commit(id, parsed.value, "seed", null);
  }

  return {
    get(entryId: string): CachedReport | undefined {
      return isEntryId(entryId) ? memory.get(entryId) : undefined;
    },

    async replace(entryId: string, report: SeanceReport, runId: string): Promise<void> {
      const id = requireEntry(entryId);
      if (typeof runId !== "string" || runId.length === 0) throw new Error("runId must be a non-empty string");
      const valid = validateReport(report);
      if (!valid.ok) throw new Error(`Report rejected: ${valid.error.message}`);
      return await enqueue(id, () => commit(id, valid.value, "run", runId));
    },

    async loadOrSeed(entryId: string): Promise<void> {
      const id = requireEntry(entryId);
      return await enqueue(id, () => loadOrSeedNow(id));
    },
  };
}
