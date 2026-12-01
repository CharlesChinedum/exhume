import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { loadStaticData } from "../data/static-data.ts";
import type { RunPhase, RunProgress, RunState, RateLimitScope } from "../run-tracker/reducer.ts";
import { RUN_PHASES } from "../worker/types.ts";
import { FIXED_MESSAGES, TIMEOUT_WARMUP_TEXT } from "../worker/errors.ts";
import {
  BUSY_TEXT,
  CACHE_UNAVAILABLE_NOTE,
  DURATION_COPY,
  PHASE_LABELS,
  ProgressCounts,
  RATE_LIMIT_TEXT,
  RunStateView,
  SeancePanelView,
  STATIC_ONLY_TEXT,
  UNAVAILABLE_TEXT,
  WATCH_LABEL,
  WORKER_STARTING_TEXT,
  type CacheStatus,
} from "./SeancePanelView.tsx";

const data = loadStaticData();

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/'/g, "&#x27;").replace(/"/g, "&quot;");

const progress = (phase: RunPhase, calls = 1234, fuzzCalls = 987): RunProgress => ({
  phase,
  elapsedMs: 5000,
  calls,
  fuzzCalls,
  counts: { match: 111, "reason-modernised": 222, exorcised: 333, "port-bug": 444 },
  firstExorcismFuzzOrdinal: null,
  updatedAt: "2026-01-01T00:00:00.000Z",
});

function panel(state: RunState, cacheStatus: CacheStatus = "ok", extra: Record<string, unknown> = {}): string {
  return renderToStaticMarkup(
    <SeancePanelView
      state={state}
      staticReport={data.becReport}
      cacheStatus={cacheStatus}
      onHold={() => {}}
      onWatch={() => {}}
      {...extra}
    />,
  );
}

/** The live region's text. */
function live(markup: string): string {
  const m = /<div role="status" aria-live="polite" aria-atomic="true"[^>]*>(.*?)<\/div>/s.exec(markup);
  if (m === null) throw new Error("no live region");
  return m[1]!;
}
/** The run-state block, before the report heading. */
function runBlock(markup: string): string {
  const start = markup.indexOf("<h3>");
  return markup.slice(0, start);
}
const holdButton = (markup: string): string | null => /<button[^>]*>Hold séance<\/button>/.exec(markup)?.[0] ?? null;
const isDisabled = (markup: string): boolean => /disabled/.test(holdButton(markup) ?? "");

const ERR = { runId: "r1" } as const;
const ALL_STATES: RunState[] = [
  { kind: "idle" },
  { kind: "starting" },
  { kind: "busy", activeRunId: "r9", retryAfterSeconds: 7, cachedReport: null },
  { kind: "busy", activeRunId: null, retryAfterSeconds: 7, cachedReport: null },
  { kind: "rateLimited", scope: "ip-requests", retryAfterSeconds: 3 },
  { kind: "notReady", retryAfterSeconds: 5, retriedOnce: false },
  { kind: "running", runId: "r1", phase: null, progress: null, streamState: "open" },
  { kind: "running", runId: "r1", phase: "witness", progress: progress("witness"), streamState: "open" },
  { kind: "reconnecting", runId: "r1", phase: "replay", progress: null, failedAttempts: 1, failedReads: 0, delayMs: 2000 },
  { kind: "polling", runId: "r1", phase: "building", progress: null, failedReads: 0 },
  { kind: "terminal", ...ERR, status: "succeeded", report: null, errorCode: null },
  { kind: "terminal", ...ERR, status: "failed", report: null, errorCode: "Error: secret at /app/dist/x.js:12:3" },
  { kind: "terminal", ...ERR, status: "timed-out", report: null, errorCode: "TIMEOUT" },
  { kind: "unavailable", lastReport: null },
];

describe("SeancePanelView: static report and idle", () => {
  it("shows the static report at once in idle with the saved-report heading", () => {
    const out = panel({ kind: "idle" });
    expect(out).toContain("<h3>Saved report</h3>");
    expect(out).toContain('data-count="match">8081<');
    expect(live(out)).toBe("");
    expect(runBlock(out)).not.toContain(DURATION_COPY);
  });
});

describe("SeancePanelView: button disabled states", () => {
  const enabled: RunState[] = [
    { kind: "idle" },
    { kind: "unavailable", lastReport: null },
    { kind: "terminal", ...ERR, status: "succeeded", report: null, errorCode: null },
    { kind: "terminal", ...ERR, status: "failed", report: null, errorCode: "INTERNAL" },
    { kind: "terminal", ...ERR, status: "timed-out", report: null, errorCode: "TIMEOUT" },
    { kind: "busy", activeRunId: null, retryAfterSeconds: 1, cachedReport: null },
    { kind: "rateLimited", scope: "other", retryAfterSeconds: 1 },
  ];
  const disabled: RunState[] = [
    { kind: "starting" },
    { kind: "notReady", retryAfterSeconds: 5, retriedOnce: false },
    { kind: "running", runId: "r1", phase: null, progress: null, streamState: "open" },
    { kind: "reconnecting", runId: "r1", phase: null, progress: null, failedAttempts: 2, failedReads: 0, delayMs: 4000 },
    { kind: "polling", runId: "r1", phase: null, progress: null, failedReads: 0 },
  ];
  it.each(enabled.map((s) => [s.kind + ("status" in s ? `:${s.status}` : ""), s] as const))(
    "enabled in %s",
    (_n, s) => {
      expect(holdButton(panel(s))).not.toBeNull();
      expect(isDisabled(panel(s))).toBe(false);
    },
  );
  it.each(disabled.map((s) => [s.kind, s] as const))("disabled in %s", (_n, s) => {
    expect(holdButton(panel(s))).not.toBeNull();
    expect(isDisabled(panel(s))).toBe(true);
  });
});

describe("SeancePanelView: static-only mode", () => {
  it("shows no button and the note", () => {
    const out = panel({ kind: "idle" }, "static-only");
    expect(out).not.toContain("Hold séance");
    expect(out).not.toContain("<button");
    expect(out).toContain(esc(STATIC_ONLY_TEXT));
    expect(out).toContain("<h3>Saved report</h3>");
  });
  it("shows the cache-unavailable note only when the cache is unavailable", () => {
    expect(panel({ kind: "idle" }, "unavailable")).toContain(esc(CACHE_UNAVAILABLE_NOTE));
    expect(panel({ kind: "idle" }, "ok")).not.toContain(esc(CACHE_UNAVAILABLE_NOTE));
  });
});

describe("RunStateView: pre-run states", () => {
  const view = (s: RunState, onWatch?: () => void): string => renderToStaticMarkup(<RunStateView state={s} onWatch={onWatch} />);

  it("idle renders nothing, starting renders a status line", () => {
    expect(view({ kind: "idle" })).toBe("");
    expect(view({ kind: "starting" })).toContain("Starting a séance");
  });

  it("busy with a runId shows the watch action; without it does not", () => {
    const withId = view({ kind: "busy", activeRunId: "r9", retryAfterSeconds: 7, cachedReport: null }, () => {});
    expect(withId).toContain(BUSY_TEXT);
    expect(withId).toContain("Try again in 7 seconds.");
    expect(withId).toContain(`>${WATCH_LABEL}</button>`);
    const without = view({ kind: "busy", activeRunId: null, retryAfterSeconds: 1, cachedReport: null }, () => {});
    expect(without).toContain("Try again in 1 second.");
    expect(without).not.toContain(WATCH_LABEL);
    expect(without).not.toContain("<button");
  });

  it.each(["ip-requests", "ip-starts", "global-daily", "other"] as RateLimitScope[])(
    "rateLimited %s shows its sentence and the wait",
    (scope) => {
      const out = view({ kind: "rateLimited", scope, retryAfterSeconds: 42 });
      expect(out).toContain(RATE_LIMIT_TEXT[scope]);
      expect(out).toContain("Try again in 42 seconds.");
    },
  );
  it("the four rate-limit sentences differ", () => {
    expect(new Set(Object.values(RATE_LIMIT_TEXT)).size).toBe(4);
  });

  it("notReady shows 'The worker is starting' with the wait", () => {
    const out = view({ kind: "notReady", retryAfterSeconds: 5, retriedOnce: true });
    expect(out).toContain("The worker is starting");
    expect(WORKER_STARTING_TEXT).toBe("The worker is starting");
    expect(out).toContain("Try again in 5 seconds.");
  });

  it("unavailable shows the note", () => {
    expect(view({ kind: "unavailable", lastReport: null })).toContain(UNAVAILABLE_TEXT);
  });
});

describe("RunStateView: active states", () => {
  const view = (s: RunState): string => renderToStaticMarkup(<RunStateView state={s} />);

  it("pins the duration copy text exactly", () => {
    expect(DURATION_COPY).toBe("A séance usually finishes in under 2 minutes, but it can take longer.");
  });

  it("running with phase null waits for the first update, shows the duration copy and no phase as current", () => {
    const out = view({ kind: "running", runId: "r", phase: null, progress: null, streamState: "open" });
    expect(out).toContain(DURATION_COPY);
    expect(out).toContain("waiting for the first update");
    expect(out).not.toContain("(current)");
    expect(out).not.toContain("(earlier phase)");
    expect(out).not.toContain("calls:");
  });

  it("running with discovery as the first phase claims nothing about building", () => {
    const out = view({ kind: "running", runId: "r", phase: "discovery", progress: null, streamState: "open" });
    expect(out).toContain("discovery<span");
    expect(out).toContain("<strong>discovery</strong>");
    // Position only. Never claims an earlier phase was seen, done or completed.
    expect(out).not.toMatch(/\b(seen|observed|visited|completed|done|finished)\b/i);
  });

  it.each([...RUN_PHASES])("phase %s: labels the current phase and marks only positions", (phase) => {
    const out = view({ kind: "running", runId: "r", phase, progress: null, streamState: "open" });
    expect(out).toContain(`<strong>${PHASE_LABELS[phase]}</strong>`);
    expect(out.match(/\(current\)/g)).toHaveLength(1);
    expect(out.match(/data-position="current"/g)).toHaveLength(1);
    expect(out.match(/data-position="earlier"/g) ?? []).toHaveLength(RUN_PHASES.indexOf(phase));
    expect(out).not.toMatch(/\b(seen|observed|visited|completed|done|finished)\b/i);
  });

  it("reconnecting and polling show their line, phase and duration copy", () => {
    const rec = view({ kind: "reconnecting", runId: "r", phase: "witness", progress: null, failedAttempts: 3, failedReads: 0, delayMs: 8000 });
    expect(rec).toContain("Connection lost, reconnecting");
    expect(rec).toContain("<strong>witness</strong>");
    expect(rec).toContain(DURATION_COPY);
    const poll = view({ kind: "polling", runId: "r", phase: "replay", progress: progress("replay"), failedReads: 0 });
    expect(poll).toContain("Checking the run status");
    expect(poll).toContain("<strong>replay</strong>");
    expect(poll).toContain(DURATION_COPY);
  });

  it("duration copy never promises under 2 minutes in any active state", () => {
    for (const s of ALL_STATES.filter((x) => ["running", "reconnecting", "polling"].includes(x.kind))) {
      const out = view(s);
      // The polling line says "every few seconds" about the check interval, not the run length.
      const withoutCopy = out.replace(DURATION_COPY, "").replace("every few seconds", "");
      expect(withoutCopy).not.toMatch(/second|minute|about \d|\bunder\b|\bwithin\b|\bin \d/i);
    }
  });

  it("ProgressCounts shows calls, fuzzCalls and the four counts", () => {
    const out = renderToStaticMarkup(<ProgressCounts progress={progress("witness")} />);
    expect(out).toContain("calls: <strong>1234</strong>");
    expect(out).toContain("fuzzCalls: <strong>987</strong>");
    for (const n of ["111", "222", "333", "444"]) expect(out).toContain(`<strong>${n}</strong>`);
  });
});

describe("RunStateView: terminal states", () => {
  const term = (status: "succeeded" | "failed" | "timed-out", errorCode: string | null): RunState => ({
    kind: "terminal",
    runId: "r",
    status,
    report: null,
    errorCode,
  });
  const view = (s: RunState): string => renderToStaticMarkup(<RunStateView state={s} />);

  it("succeeded announces completion", () => {
    expect(view(term("succeeded", null))).toContain("Séance finished.");
  });
  it("failed shows the fixed sentence for its code", () => {
    const out = view(term("failed", "HANDLER_FAULT"));
    expect(out).toContain(FIXED_MESSAGES.HANDLER_FAULT);
    expect(out).not.toContain(TIMEOUT_WARMUP_TEXT);
  });
  it("failed with an unknown or null code shows the INTERNAL sentence and no raw text", () => {
    for (const code of ["Error: boom at /srv/app.js:1:2", null]) {
      const out = view(term("failed", code));
      expect(out).toContain(FIXED_MESSAGES.INTERNAL);
      expect(out).not.toContain("boom");
      expect(out).not.toContain("/srv");
    }
  });
  it("timed-out with TIMEOUT shows the fixed sentence and the warm-up text", () => {
    const out = view(term("timed-out", "TIMEOUT"));
    expect(out).toContain(FIXED_MESSAGES.TIMEOUT);
    expect(out).toContain(TIMEOUT_WARMUP_TEXT);
  });
});

describe("SeancePanelView: terminal reports", () => {
  it("succeeded shows the run's own report counts", () => {
    const out = panel({ kind: "terminal", runId: "r", status: "succeeded", report: data.plantedReport, errorCode: null });
    expect(out).toContain("<h3>Report from this séance</h3>");
    expect(out).toContain('data-count="match">7792<');
    expect(out).not.toContain('data-count="match">8081<');
  });
  it("failed and timed-out show the fixed sentence and the saved report", () => {
    const failed = panel({ kind: "terminal", runId: "r", status: "failed", report: null, errorCode: "HANDLER_FAULT" });
    expect(failed).toContain(FIXED_MESSAGES.HANDLER_FAULT);
    expect(failed).toContain("<h3>Saved report</h3>");
    expect(failed).toContain('data-count="match">8081<');
    const timed = panel({ kind: "terminal", runId: "r", status: "timed-out", report: null, errorCode: "TIMEOUT" });
    expect(timed).toContain(TIMEOUT_WARMUP_TEXT);
    expect(timed).toContain('data-count="match">8081<');
  });
  it("busy with a cached report shows it under 'Cached report'", () => {
    const out = panel({ kind: "busy", activeRunId: null, retryAfterSeconds: 2, cachedReport: data.plantedReport });
    expect(out).toContain("<h3>Cached report</h3>");
    expect(out).toContain('data-count="match">7792<');
  });
});

describe("SeancePanelView: live region", () => {
  it("announces a phase change", () => {
    const out = panel({ kind: "running", runId: "r", phase: "witness", progress: null, streamState: "open" });
    expect(live(out)).toBe("Phase: witness.");
  });
  it("is empty while the phase is unknown", () => {
    expect(live(panel({ kind: "running", runId: "r", phase: null, progress: null, streamState: "open" }))).toBe("");
  });
  it.each([
    ["succeeded", null, "Séance finished."],
    ["failed", "INTERNAL", "Séance failed."],
    ["timed-out", "TIMEOUT", "Séance timed out."],
  ] as const)("announces terminal %s", (status, errorCode, text) => {
    expect(live(panel({ kind: "terminal", runId: "r", status, report: null, errorCode }))).toBe(text);
  });
  it("announces the worker starting and unavailability", () => {
    expect(live(panel({ kind: "notReady", retryAfterSeconds: 5, retriedOnce: false }))).toBe(WORKER_STARTING_TEXT);
    expect(live(panel({ kind: "unavailable", lastReport: null }))).toBe(UNAVAILABLE_TEXT);
  });
  it("keeps progress counts outside the live region", () => {
    const out = panel({ kind: "running", runId: "r", phase: "witness", progress: progress("witness"), streamState: "open" });
    const region = live(out);
    expect(region).not.toMatch(/\d/);
    expect(region).not.toContain("calls");
    expect(out).toContain("calls: <strong>1234</strong>");
    expect(out.indexOf("calls: <strong>1234")).toBeGreaterThan(out.indexOf(region));
  });
});

describe("no raw error text in any state", () => {
  const FORBIDDEN = /Error:|\bat \/|stack|\.js:\d|\.ts:\d|HTTP\/|\b50\d\b|Internal Server|\b429\b|secret/i;
  it.each(ALL_STATES.map((s) => [s.kind + ("status" in s ? `:${s.status}` : ""), s] as const))("%s", (_n, s) => {
    const out = runBlock(panel(s));
    expect(out).not.toMatch(FORBIDDEN);
  });
});
