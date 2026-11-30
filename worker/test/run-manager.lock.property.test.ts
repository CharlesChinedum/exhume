/**
 * Property 2: Run lock admits exactly one starter.
 * **Validates: Requirements 5.7, 5.8**
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Result, SeanceRunResult } from "../../engine/src/seance/index.js";
import type { EntryId } from "../src/catalogue.js";
import { createLogger } from "../src/logging.js";
import { createRunManager, type Run, type RunEngine, type StartResult } from "../src/run-manager.js";

const here = path.dirname(fileURLToPath(import.meta.url));

type Outcome = "failure" | "timeout" | "throw";

/** A manager whose engine never returns until `release(outcome)` is called. */
function build() {
  const waiters: Array<(o: Outcome) => void> = [];
  const runEngine: RunEngine = (): Promise<Result<SeanceRunResult>> =>
    new Promise((resolve, reject) => {
      waiters.push((o) => {
        if (o === "throw") reject(new Error("engine exploded"));
        else if (o === "timeout") resolve({ ok: false, error: { code: "TIMEOUT", phase: "discovery", message: "deadline" } });
        else resolve({ ok: false, error: { code: "SEANCE_FAILED", message: "nope" } });
      });
    });
  const mgr = createRunManager({
    config: {
      runTmpRoot: "/nonexistent",
      graveyardDir: path.resolve(here, "../../graveyard"),
      seanceTimeoutSeconds: 300,
      runRetentionMinutes: 60,
      maxRetainedRuns: 20,
      runDiskLimitMb: 256,
    },
    logger: createLogger({ write: () => {} }),
    cache: { replace: async () => {} },
    sse: { publishPhase: () => {}, publishProgress: () => {}, publishDone: () => {} },
    runner: { run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false }), killAll: async () => {} },
    runEngine,
    loadInput: (() => ({ ok: true, input: {} })) as never,
    createRunDirectory: async () => "/nonexistent/dir",
    removeRunDirectory: async () => {},
    watchDisk: (() => () => {}) as never,
  });
  const release = async (o: Outcome): Promise<void> => {
    const w = waiters.shift();
    if (!w) throw new Error("engine was not started");
    w(o);
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  };
  return { mgr, release, pending: () => waiters.length };
}

const entryArb = fc.constantFrom<EntryId>("bec", "bec-planted");
const outcomeArb = fc.constantFrom<Outcome>("failure", "timeout", "throw");

const callersArb = fc.array(fc.record({ entry: entryArb, ticks: fc.integer({ min: 0, max: 8 }) }), {
  minLength: 2,
  maxLength: 50,
});

describe("Property 2: run lock admits exactly one starter", () => {
  it("N concurrent starts yield one Run and N-1 BUSY; the lock reopens after a terminal status", async () => {
    await fc.assert(
      fc.asyncProperty(callersArb, outcomeArb, entryArb, async (callers, outcome, nextEntry) => {
        const { mgr, release } = build();
        try {
          const results = await Promise.all(
            callers.map(async ({ entry, ticks }) => {
              for (let i = 0; i < ticks; i++) await Promise.resolve();
              return mgr.start(entry);
            }),
          );

          const oks = results.filter((r): r is Extract<StartResult, { ok: true }> => r.ok);
          const busy = results.filter((r): r is Extract<StartResult, { ok: false }> => !r.ok);
          expect(oks).toHaveLength(1);
          expect(busy).toHaveLength(callers.length - 1);
          const run: Run = oks[0]!.value;
          for (const b of busy) {
            expect(b.error).toBe("BUSY");
            if (b.error === "BUSY") expect(b.active).toBe(run);
          }
          expect(mgr.active()).toBe(run);
          expect(run.status).toBe("running");

          // Still locked while the engine runs.
          const again = mgr.start(nextEntry);
          expect(again.ok).toBe(false);

          await release(outcome);
          expect(run.status).not.toBe("running");
          expect(run.status).toBe(outcome === "timeout" ? "timed-out" : "failed");
          expect(mgr.active()).toBeUndefined();

          const next = mgr.start(nextEntry);
          expect(next.ok).toBe(true);
          if (!next.ok) throw new Error("unreachable");
          expect(next.value.id).not.toBe(run.id);
          expect(mgr.active()).toBe(next.value);
        } finally {
          await mgr.shutdown();
        }
      }),
      { numRuns: 100 },
    );
  });

  it("start() is synchronous: it returns a plain value, not a promise", async () => {
    await fc.assert(
      fc.asyncProperty(entryArb, entryArb, async (a, b) => {
        const { mgr } = build();
        try {
          const first = mgr.start(a);
          const second = mgr.start(b);
          for (const r of [first, second]) {
            expect(r).not.toBeInstanceOf(Promise);
            expect(typeof (r as unknown as { then?: unknown }).then).toBe("undefined");
          }
          expect(first.ok).toBe(true);
          expect(second.ok).toBe(false);
        } finally {
          await mgr.shutdown();
        }
      }),
      { numRuns: 100 },
    );
  });
});
