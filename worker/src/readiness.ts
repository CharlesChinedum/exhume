/**
 * Readiness (Requirement 17.2 to 17.6, 21.7).
 *
 * The checks run once at boot through `runStartupChecks(probes)`, and their results are
 * cached in a `Readiness` object. `/readyz` and the not-ready gate of the server read that
 * cache. Nothing here runs per request, so no `forge` process starts on `/readyz`.
 *
 * Probes are injected: `main.ts` (task 22.3) builds the real ones, tests pass fakes. A probe
 * passes when it returns anything but `false` and does not throw. Results carry no paths and
 * no process output.
 */

export const CHECK_NAMES = [
  "config",
  "forge",
  "solc",
  "forgeStd",
  "graveyard",
  "dataDir",
  "runTmpRoot",
  "reports",
] as const;
export type CheckName = (typeof CHECK_NAMES)[number];

export type CheckResult = "pass" | "fail" | "pending";
export type CheckResults = Readonly<Record<CheckName, CheckResult>>;

export type Probe = () => boolean | void | Promise<boolean | void>;
export type StartupProbes = Readonly<Record<CheckName, Probe>>;

/** The Foundry version the image pins (Requirement 17.4). */
export const EXPECTED_FORGE_VERSION = "1.5.1";

/** True when `forge --version` output reports exactly Foundry 1.5.1 (same rule as the Dockerfile). */
export function isExpectedForgeVersion(output: string, expected: string = EXPECTED_FORGE_VERSION): boolean {
  const escaped = expected.replace(/\./g, "\\.");
  return new RegExp(`^forge Version: ${escaped}(-|\\s|$)`, "m").test(output);
}

/**
 * Builds the `forge` probe from one injected `forge --version` call.
 * `main.ts` calls this once at boot, so the check starts exactly one process.
 */
export function forgeVersionProbe(runForgeVersion: () => Promise<string>, expected: string = EXPECTED_FORGE_VERSION): Probe {
  return async () => isExpectedForgeVersion(await runForgeVersion(), expected);
}

export interface ReadinessSnapshot {
  readonly ready: boolean;
  readonly shuttingDown: boolean;
  readonly checks: CheckResults;
}

export interface Readiness {
  /** Stores the startup results. Call once, after `runStartupChecks`. */
  setStartupResults(results: CheckResults): void;
  /** Called on SIGTERM/SIGINT. `/readyz` and the gate answer 503 from then on, until exit. */
  markShuttingDown(): void;
  isShuttingDown(): boolean;
  /** True when startup results exist, every check passed, and shutdown has not begun. */
  isReady(): boolean;
  snapshot(): ReadinessSnapshot;
}

function allPending(): CheckResults {
  return Object.freeze(Object.fromEntries(CHECK_NAMES.map((n) => [n, "pending"])) as Record<CheckName, CheckResult>);
}

export function createReadiness(): Readiness {
  let results: CheckResults = allPending();
  let started = false;
  let shuttingDown = false;

  const passed = (): boolean => started && CHECK_NAMES.every((n) => results[n] === "pass");

  return {
    setStartupResults(next) {
      results = Object.freeze({ ...next });
      started = true;
    },
    markShuttingDown() {
      shuttingDown = true;
    },
    isShuttingDown: () => shuttingDown,
    isReady: () => passed() && !shuttingDown,
    snapshot: () => ({ ready: passed() && !shuttingDown, shuttingDown, checks: results }),
  };
}

async function runProbe(probe: Probe): Promise<CheckResult> {
  try {
    return (await probe()) === false ? "fail" : "pass";
  } catch {
    return "fail";
  }
}

/**
 * Runs every probe exactly once, in parallel, and returns the results. When `readiness` is
 * given, the results are also stored in it. Never rejects.
 */
export async function runStartupChecks(probes: StartupProbes, readiness?: Readiness): Promise<CheckResults> {
  const entries = await Promise.all(CHECK_NAMES.map(async (n) => [n, await runProbe(probes[n])] as const));
  const results = Object.freeze(Object.fromEntries(entries) as Record<CheckName, CheckResult>);
  readiness?.setStartupResults(results);
  return results;
}
