/**
 * SSE hub (Requirements 9.1, 9.3 to 9.16, 9.19).
 *
 * Per-run subscriber sets, event framing, throttled progress, heartbeat, and
 * connection limits. Decoupled from the run manager: it only needs the minimal
 * `SseRun` snapshot and a writable target (`SseSink`), so tests can fake both.
 *
 * Ids are assigned per connection (1, 2, 3, ...), so every stream a client
 * sees increases by exactly 1 per event, even when progress is throttled
 * differently per client.
 */

/** Run statuses that end a Run (Terminal_Status). */
export const TERMINAL_STATUSES = ["succeeded", "failed", "timed-out"] as const;
export type SseTerminalStatus = (typeof TERMINAL_STATUSES)[number];

export function isTerminalStatus(status: string): status is SseTerminalStatus {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

/** Aggregated Progress only: no record lines, no calldata. */
export type SseProgress = object;

/** Fields of the `done` event beyond `runId` and `status`. */
export interface SseFinal {
  report: unknown;
  error: unknown;
  cachedReportUpdated: boolean;
}

/** Minimal snapshot of a Run that the hub publishes. */
export interface SseRun {
  id: string;
  status: string;
  phase: string;
  progress: SseProgress;
  /** Present once the Run has a Terminal_Status. */
  final?: Partial<SseFinal> | undefined;
}

/** The writable target of one connection (a `ServerResponse` satisfies it). */
export interface SseSink {
  writeHead(status: number, headers: Record<string, string>): unknown;
  write(chunk: string): unknown;
  end(): unknown;
  on(event: "close", cb: () => void): unknown;
}

export interface SseClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const defaultClock: SseClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export const SSE_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Accel-Buffering": "no",
};

export const SSE_RETRY_MS = 3000;
export const SSE_HEARTBEAT_MS = 15_000;
/** At most 2 progress events per second per client. */
export const SSE_PROGRESS_MIN_INTERVAL_MS = 500;

export interface SseHubOptions {
  maxConnections: number;
  maxPerIp: number;
  clock?: SseClock;
}

export type SubscribeResult = { ok: true } | { ok: false; reason: "global-limit" | "ip-limit" };

interface Subscriber {
  readonly res: SseSink;
  readonly ip: string;
  readonly runId: string;
  nextId: number;
  lastPhase: string | undefined;
  lastProgressKey: string | undefined;
  lastProgressAt: number;
  pendingProgress: SseProgress | undefined;
  progressTimer: unknown;
  heartbeatTimer: unknown;
  closed: boolean;
}

export class SseHub {
  private readonly maxConnections: number;
  private readonly maxPerIp: number;
  private readonly clock: SseClock;
  private readonly byRun = new Map<string, Set<Subscriber>>();
  private readonly perIp = new Map<string, number>();
  private total = 0;

  constructor(opts: SseHubOptions) {
    this.maxConnections = opts.maxConnections;
    this.maxPerIp = opts.maxPerIp;
    this.clock = opts.clock ?? defaultClock;
  }

  /** Open connections right now. */
  get connectionCount(): number {
    return this.total;
  }

  subscribe(args: { run: SseRun; ip: string; res: SseSink }): SubscribeResult {
    const { run, ip, res } = args;
    if (this.total >= this.maxConnections) return { ok: false, reason: "global-limit" };
    if ((this.perIp.get(ip) ?? 0) >= this.maxPerIp) return { ok: false, reason: "ip-limit" };

    const sub: Subscriber = {
      res,
      ip,
      runId: run.id,
      nextId: 1,
      lastPhase: undefined,
      lastProgressKey: undefined,
      lastProgressAt: Number.NEGATIVE_INFINITY,
      pendingProgress: undefined,
      progressTimer: undefined,
      heartbeatTimer: undefined,
      closed: false,
    };

    res.writeHead(200, { ...SSE_HEADERS });
    this.raw(sub, `retry: ${SSE_RETRY_MS}\n\n`);

    if (isTerminalStatus(run.status)) {
      // A finished Run: `done` and close. Nothing is registered.
      this.sendDone(sub, run);
      this.close(sub);
      return { ok: true };
    }

    this.total += 1;
    this.perIp.set(ip, (this.perIp.get(ip) ?? 0) + 1);
    let set = this.byRun.get(run.id);
    if (set === undefined) {
      set = new Set();
      this.byRun.set(run.id, set);
    }
    set.add(sub);
    res.on("close", () => this.release(sub));

    this.sendPhase(sub, run.phase);
    this.sendProgress(sub, run.progress);
    return { ok: true };
  }

  /** Call when the Run_Phase of an active Run changes. */
  publishPhase(run: SseRun): void {
    for (const sub of this.subscribers(run.id)) this.sendPhase(sub, run.phase);
  }

  /** Call when the Progress of an active Run may have changed. */
  publishProgress(run: SseRun): void {
    for (const sub of this.subscribers(run.id)) this.offerProgress(sub, run.progress);
  }

  /** Call once when the Run reaches a Terminal_Status. Closes every connection. */
  publishDone(run: SseRun): void {
    for (const sub of this.subscribers(run.id)) {
      this.sendDone(sub, run);
      this.close(sub);
    }
    this.byRun.delete(run.id);
  }

  /** Closes every open connection (shutdown). */
  closeAll(): void {
    for (const set of [...this.byRun.values()]) for (const sub of [...set]) this.close(sub);
    this.byRun.clear();
  }

  // -------------------------------------------------------------------------

  private subscribers(runId: string): Subscriber[] {
    return [...(this.byRun.get(runId) ?? [])];
  }

  private sendPhase(sub: Subscriber, phase: string): void {
    if (sub.closed || sub.lastPhase === phase) return;
    sub.lastPhase = phase;
    this.event(sub, "phase", { phase, at: new Date(this.clock.now()).toISOString() });
  }

  private offerProgress(sub: Subscriber, progress: SseProgress): void {
    if (sub.closed) return;
    const key = JSON.stringify(progress);
    // Compare against what was last sent, or what is already queued.
    const queuedKey = sub.pendingProgress === undefined ? undefined : JSON.stringify(sub.pendingProgress);
    if (queuedKey === undefined ? key === sub.lastProgressKey : key === queuedKey) return;
    if (queuedKey !== undefined) {
      sub.pendingProgress = progress; // the timer is already set; it sends the latest
      return;
    }
    const wait = sub.lastProgressAt + SSE_PROGRESS_MIN_INTERVAL_MS - this.clock.now();
    if (wait <= 0) {
      this.sendProgress(sub, progress);
      return;
    }
    sub.pendingProgress = progress;
    sub.progressTimer = this.clock.setTimeout(() => {
      sub.progressTimer = undefined;
      const p = sub.pendingProgress;
      sub.pendingProgress = undefined;
      if (p !== undefined) this.sendProgress(sub, p);
    }, wait);
  }

  private sendProgress(sub: Subscriber, progress: SseProgress): void {
    if (sub.closed) return;
    const key = JSON.stringify(progress);
    if (key === sub.lastProgressKey) return;
    sub.lastProgressKey = key;
    sub.lastProgressAt = this.clock.now();
    this.event(sub, "progress", progress);
  }

  private sendDone(sub: Subscriber, run: SseRun): void {
    if (sub.closed) return;
    const f = run.final ?? {};
    this.event(sub, "done", {
      runId: run.id,
      status: run.status,
      report: f.report ?? null,
      error: f.error ?? null,
      cachedReportUpdated: f.cachedReportUpdated ?? false,
    });
  }

  private event(sub: Subscriber, name: "phase" | "progress" | "done" | "heartbeat", data: unknown): void {
    const id = sub.nextId++;
    this.raw(sub, `id: ${id}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
    if (name !== "done") this.armHeartbeat(sub);
  }

  private raw(sub: Subscriber, chunk: string): void {
    if (sub.closed) return;
    try {
      sub.res.write(chunk);
    } catch {
      this.release(sub);
    }
  }

  private armHeartbeat(sub: Subscriber): void {
    if (sub.closed) return;
    if (sub.heartbeatTimer !== undefined) this.clock.clearTimeout(sub.heartbeatTimer);
    sub.heartbeatTimer = this.clock.setTimeout(() => {
      sub.heartbeatTimer = undefined;
      if (sub.closed) return;
      this.event(sub, "heartbeat", { t: new Date(this.clock.now()).toISOString() });
    }, SSE_HEARTBEAT_MS);
  }

  /** Ends the response and releases the connection. */
  private close(sub: Subscriber): void {
    if (sub.closed) return;
    this.release(sub);
    try {
      sub.res.end();
    } catch {
      // already gone
    }
  }

  /** Frees timers and counters. Does not touch the Run. Idempotent. */
  private release(sub: Subscriber): void {
    if (sub.closed) return;
    sub.closed = true;
    if (sub.progressTimer !== undefined) this.clock.clearTimeout(sub.progressTimer);
    if (sub.heartbeatTimer !== undefined) this.clock.clearTimeout(sub.heartbeatTimer);
    sub.progressTimer = undefined;
    sub.heartbeatTimer = undefined;
    sub.pendingProgress = undefined;

    const set = this.byRun.get(sub.runId);
    if (set?.delete(sub) === true) {
      this.total -= 1;
      const n = (this.perIp.get(sub.ip) ?? 1) - 1;
      if (n <= 0) this.perIp.delete(sub.ip);
      else this.perIp.set(sub.ip, n);
      if (set.size === 0) this.byRun.delete(sub.runId);
    }
  }
}
