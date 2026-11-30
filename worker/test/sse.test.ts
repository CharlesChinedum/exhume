import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SseHub, type SseRun, type SseSink } from "../src/sse.js";

class FakeRes implements SseSink {
  status: number | undefined;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  ended = false;
  private closeCbs: Array<() => void> = [];
  writeHead(status: number, headers: Record<string, string>): void {
    this.status = status;
    this.headers = headers;
  }
  write(chunk: string): void {
    if (this.ended) throw new Error("write after end");
    this.chunks.push(chunk);
  }
  end(): void {
    this.ended = true;
  }
  on(_e: "close", cb: () => void): void {
    this.closeCbs.push(cb);
  }
  disconnect(): void {
    this.closeCbs.forEach((cb) => cb());
  }
  get text(): string {
    return this.chunks.join("");
  }
  /** Parsed events (frames after the retry line). */
  get events(): Array<{ id: number; event: string; data: any }> {
    return this.text
      .split("\n\n")
      .filter((f) => f.includes("event:"))
      .map((f) => {
        const m = /^id: (\d+)\nevent: (\w+)\ndata: (.*)$/.exec(f);
        if (!m) throw new Error(`bad frame: ${f}`);
        return { id: Number(m[1]), event: m[2]!, data: JSON.parse(m[3]!) };
      });
  }
}

function run(over: Partial<SseRun> = {}): SseRun {
  return { id: "r1", status: "running", phase: "build", progress: { runs: 0 }, ...over };
}

let hub: SseHub;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  hub = new SseHub({ maxConnections: 4, maxPerIp: 2 });
});
afterEach(() => vi.useRealTimers());

describe("SseHub", () => {
  it("sends headers, retry once, then phase before progress with ids 1, 2", () => {
    const res = new FakeRes();
    expect(hub.subscribe({ run: run(), ip: "1.1.1.1", res })).toEqual({ ok: true });
    expect(res.status).toBe(200);
    expect(res.headers).toEqual({
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    });
    expect(res.text.startsWith("retry: 3000\n\n")).toBe(true);
    expect(res.text.match(/retry:/g)).toHaveLength(1);
    expect(res.events.map((e) => [e.id, e.event])).toEqual([
      [1, "phase"],
      [2, "progress"],
    ]);
    expect(res.events[0]!.data).toEqual({ phase: "build", at: "2026-01-01T00:00:00.000Z" });
    expect(res.events[1]!.data).toEqual({ runs: 0 });
  });

  it("gives a late subscriber the current state only, no replay", () => {
    const a = new FakeRes();
    hub.subscribe({ run: run(), ip: "a", res: a });
    hub.publishPhase(run({ phase: "discovery" }));
    const late = new FakeRes();
    hub.subscribe({ run: run({ phase: "discovery", progress: { runs: 5 } }), ip: "b", res: late });
    expect(late.events.map((e) => [e.id, e.event, e.data.phase ?? e.data.runs])).toEqual([
      [1, "phase", "discovery"],
      [2, "progress", 5],
    ]);
  });

  it("pushes phase changes immediately with ids increasing by 1", () => {
    const res = new FakeRes();
    hub.subscribe({ run: run(), ip: "a", res });
    hub.publishPhase(run({ phase: "discovery" }));
    hub.publishPhase(run({ phase: "discovery" })); // no change, nothing sent
    expect(res.events.map((e) => e.id)).toEqual([1, 2, 3]);
    expect(res.events[2]).toMatchObject({ event: "phase", data: { phase: "discovery" } });
  });

  it("sends done and closes for a finished Run", () => {
    const res = new FakeRes();
    const finished = run({
      status: "succeeded",
      final: { report: { ok: 1 }, error: null, cachedReportUpdated: true },
    });
    expect(hub.subscribe({ run: finished, ip: "a", res })).toEqual({ ok: true });
    expect(res.events).toEqual([
      {
        id: 1,
        event: "done",
        data: { runId: "r1", status: "succeeded", report: { ok: 1 }, error: null, cachedReportUpdated: true },
      },
    ]);
    expect(res.ended).toBe(true);
    expect(hub.connectionCount).toBe(0);
  });

  it("throttles progress to 2 per second and sends only changes", () => {
    const res = new FakeRes();
    hub.subscribe({ run: run(), ip: "a", res });
    hub.publishProgress(run({ progress: { runs: 0 } })); // unchanged
    expect(res.events).toHaveLength(2);

    vi.advanceTimersByTime(100);
    hub.publishProgress(run({ progress: { runs: 1 } })); // within 500 ms: queued
    hub.publishProgress(run({ progress: { runs: 2 } })); // replaces queued
    expect(res.events).toHaveLength(2);
    vi.advanceTimersByTime(399);
    expect(res.events).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(res.events).toHaveLength(3);
    expect(res.events[2]!.data).toEqual({ runs: 2 });

    vi.advanceTimersByTime(1000);
    hub.publishProgress(run({ progress: { runs: 3 } })); // quiet period: immediate
    expect(res.events).toHaveLength(4);
    expect(res.events.filter((e) => e.event === "progress")).toHaveLength(3);
  });

  it("sends a heartbeat after 15 s of silence and restarts the interval on any event", () => {
    const res = new FakeRes();
    hub.subscribe({ run: run(), ip: "a", res });
    vi.advanceTimersByTime(14_999);
    expect(res.events).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(res.events[2]).toMatchObject({ id: 3, event: "heartbeat", data: { t: "2026-01-01T00:00:15.000Z" } });
    vi.advanceTimersByTime(10_000);
    hub.publishPhase(run({ phase: "discovery" }));
    vi.advanceTimersByTime(14_999);
    expect(res.events).toHaveLength(4);
    vi.advanceTimersByTime(1);
    expect(res.events).toHaveLength(5);
  });

  it("sends done to every client, closes them, and sends nothing after", () => {
    const a = new FakeRes();
    const b = new FakeRes();
    hub.subscribe({ run: run(), ip: "a", res: a });
    hub.subscribe({ run: run(), ip: "b", res: b });
    const fin = run({ status: "failed", final: { error: { code: "X" } } });
    hub.publishDone(fin);
    for (const r of [a, b]) {
      expect(r.ended).toBe(true);
      const last = r.events.at(-1)!;
      expect(last).toMatchObject({ event: "done", data: { status: "failed", report: null, error: { code: "X" } } });
      expect(r.events.filter((e) => e.event === "done")).toHaveLength(1);
    }
    const n = a.chunks.length;
    hub.publishPhase(run({ phase: "x" }));
    hub.publishProgress(run({ progress: { runs: 9 } }));
    hub.publishDone(fin);
    vi.advanceTimersByTime(60_000);
    expect(a.chunks).toHaveLength(n);
    expect(hub.connectionCount).toBe(0);
  });

  it("enforces the global and per-IP limits and frees slots", () => {
    const r1 = new FakeRes();
    hub.subscribe({ run: run(), ip: "a", res: r1 });
    hub.subscribe({ run: run(), ip: "a", res: new FakeRes() });
    const denied = new FakeRes();
    expect(hub.subscribe({ run: run(), ip: "a", res: denied })).toEqual({ ok: false, reason: "ip-limit" });
    expect(denied.status).toBeUndefined();
    expect(denied.chunks).toEqual([]);

    hub.subscribe({ run: run(), ip: "b", res: new FakeRes() });
    hub.subscribe({ run: run(), ip: "b", res: new FakeRes() });
    expect(hub.subscribe({ run: run(), ip: "c", res: new FakeRes() })).toEqual({ ok: false, reason: "global-limit" });

    r1.disconnect();
    expect(hub.subscribe({ run: run(), ip: "a", res: new FakeRes() })).toEqual({ ok: true });
  });

  it("releases timers on disconnect without touching other clients", () => {
    const a = new FakeRes();
    const b = new FakeRes();
    hub.subscribe({ run: run(), ip: "a", res: a });
    hub.subscribe({ run: run(), ip: "b", res: b });
    a.disconnect();
    a.disconnect(); // idempotent
    expect(hub.connectionCount).toBe(1);
    const n = a.chunks.length;
    hub.publishPhase(run({ phase: "discovery" }));
    vi.advanceTimersByTime(30_000);
    expect(a.chunks).toHaveLength(n);
    expect(b.events.some((e) => e.event === "phase" && e.data.phase === "discovery")).toBe(true);
    expect(vi.getTimerCount()).toBe(1); // only b's heartbeat
  });

  it("puts only the four event names on the stream", () => {
    const res = new FakeRes();
    hub.subscribe({ run: run(), ip: "a", res });
    vi.advanceTimersByTime(15_000);
    hub.publishDone(run({ status: "succeeded" }));
    const names = new Set(res.events.map((e) => e.event));
    expect([...names].every((n) => ["phase", "progress", "done", "heartbeat"].includes(n))).toBe(true);
  });
});
