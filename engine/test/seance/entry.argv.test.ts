/**
 * Task 5.1: the argv sequence of a fake-runner run through the Entry_Point.
 *
 * Pins that `opts.runner` reaches the Runner through `resolveDeps`, and the exact argv shape of every
 * forge phase. The recorded sequence is compared with `test/fixtures/argv/phases.json`, which the
 * worker's argv->phase contract test reads. After a deliberate argv change, regenerate the fixture
 * with `UPDATE_ARGV_FIXTURE=1` (`UPDATE_FIXTURES=1` also works).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { loadAbi } from "../../src/seance/abi.js";
import { resolveDeps, runSeanceEntry } from "../../src/seance/entry.js";
import { planHandlerFunctions } from "../../src/seance/project-generator.js";
import type { ProcessResult, ProcessRunner, ProcessRunOptions } from "../../src/seance/process-runner.js";
import type { RecordLine, SeanceInput } from "../../src/seance/types.js";
import { DOCKER_TOKEN } from "./template-project.js";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "../fixtures/argv/phases.json");
const UPDATE = process.env["UPDATE_ARGV_FIXTURE"] === "1" || process.env["UPDATE_FIXTURES"] === "1";

// ---------------------------------------------------------------------------
// Input and canned forge results (same shapes as runner.run.test.ts)
// ---------------------------------------------------------------------------

const LEGACY_SRC = readFileSync(join(DOCKER_TOKEN, "src/legacy/LegacyToken.sol"), "utf8");
const PORT_SRC = readFileSync(join(DOCKER_TOKEN, "src/port/PortToken.sol"), "utf8");
const FAKE_CODE = "0x608060405234801561001057600080fd5b50";
const EMPTY_AUTOPSY = JSON.stringify({ schemaVersion: "1", contract: "Token", sites: [] });
const SEED = "42";

const input = (over: Record<string, unknown> = {}): SeanceInput =>
  ({
    contractName: "Token",
    legacySource: LEGACY_SRC,
    portSource: PORT_SRC,
    autopsyReport: EMPTY_AUTOPSY,
    legacySolcVersion: "0.4.19",
    legacyOptimizer: false,
    onChainRuntimeCode: FAKE_CODE,
    fuzzSeed: SEED,
    ...over,
  }) as SeanceInput;

const fnAbi = (name: string, params: [string, string][], mut = "nonpayable") => ({
  type: "function",
  name,
  inputs: params.map(([n, t]) => ({ name: n, type: t })),
  outputs: [],
  stateMutability: mut,
});
const ABI_JSON = [
  { type: "constructor", inputs: [], stateMutability: "nonpayable" },
  fnAbi("balanceOf", [["_owner", "address"]], "view"),
  fnAbi("transfer", [
    ["_to", "address"],
    ["_value", "uint256"],
  ]),
  fnAbi("batchTransfer", [
    ["_receivers", "address[]"],
    ["_value", "uint256"],
  ]),
];

type Pair = { fn: string; cls: "exorcised" | "port-bug" };
const PAIRS: Pair[] = [
  { fn: "batchTransfer", cls: "exorcised" },
  { fn: "transfer", cls: "port-bug" },
];

const SENDER = "0x" + "11".repeat(20);
const wire = (success: boolean) => ({ success, data: "0x", logs: [], stateHash: "0x" + "00".repeat(32) });
const rec = (idx: number, fn: string, classification: RecordLine["classification"]): RecordLine => ({
  idx,
  function: fn,
  selector: "0x12345678",
  calldata: "0x12345678" + "00".repeat(32),
  sender: SENDER,
  value: "0",
  legacy: wire(true),
  port: wire(classification !== "exorcised" && classification !== "reason-modernised"),
  classification,
  differingFields: classification === "port-bug" ? ["success"] : [],
  invalidRecord: false,
  afterDivergence: false,
});
const jsonl = (recs: RecordLine[]): string => recs.map((r) => JSON.stringify(r)).join("\n") + "\n";

const discoveryJson = JSON.stringify({
  "test/X.t.sol:SeanceDiscovery": {
    test_results: {
      "invariant_discovery()": {
        status: "Success",
        reason: null,
        counterexample: null,
        kind: { Invariant: { runs: 256, calls: 16384, reverts: 0 } },
      },
    },
  },
});

function handlerCalldata(fn: string): string {
  const abi = loadAbi(ABI_JSON);
  if (!abi.ok) throw new Error(abi.error.message);
  const hs = planHandlerFunctions(abi.value);
  if (!hs.ok) throw new Error(hs.error.message);
  const h = hs.value.find((x) => x.recordName === fn);
  if (!h) throw new Error(`no handler for ${fn}`);
  return h.selector + "00".repeat(32 * h.paramTypes.length);
}

const witnessJson = (k: number, fn: string): string =>
  JSON.stringify({
    [`test/Witness.t.sol:Witness${k}`]: {
      test_results: {
        "invariant_witness()": {
          status: "Failure",
          reason: "witness hit",
          counterexample: { Sequence: [8, [{ func_name: `handler_${fn}`, calldata: handlerCalldata(fn), sender: SENDER }]] },
          kind: { Invariant: { runs: 0, calls: 0, reverts: 0 } },
        },
      },
    },
  });

const put = (cwd: string, rel: string, text: string): void => {
  const p = join(cwd, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
};

// ---------------------------------------------------------------------------
// Recording runner
// ---------------------------------------------------------------------------

interface Recorded {
  cmd: string;
  args: string[];
}

class RecordingRunner implements ProcessRunner {
  calls: Recorded[] = [];
  run(cmd: string, args: string[], opts: ProcessRunOptions): Promise<ProcessResult> {
    this.calls.push({ cmd, args: [...args] });
    const done = (r: Partial<ProcessResult> = {}) =>
      Promise.resolve({ code: 0, stdout: "", stderr: "", timedOut: false, ...r });
    if (args[0] === "build") {
      put(opts.cwd, "out/LegacyToken.sol/Token.json", JSON.stringify({ abi: ABI_JSON, deployedBytecode: { object: FAKE_CODE } }));
      put(opts.cwd, "out/PortToken.sol/Token.json", JSON.stringify({ abi: ABI_JSON, deployedBytecode: { object: "0x6001" } }));
      return done();
    }
    const mc = args[args.indexOf("--match-contract") + 1] ?? "";
    if (mc === "^SeanceDiscovery$") {
      const recs: RecordLine[] = [];
      for (const p of PAIRS) recs.push(rec(0, "balanceOf", "match"), rec(1, p.fn, p.cls));
      put(opts.cwd, "seance-out/records.jsonl", jsonl(recs));
      return done({ stdout: discoveryJson });
    }
    let m = /^\^Witness(\d+)\$$/.exec(mc);
    if (m) return done({ stdout: witnessJson(Number(m[1]), PAIRS[Number(m[1]) - 1]!.fn) });
    m = /^\^SeanceReplay(\d+)\$$/.exec(mc);
    if (m) {
      const k = Number(m[1]);
      const p = PAIRS[k - 1]!;
      put(opts.cwd, `seance-out/replay-${k}.jsonl`, jsonl([rec(0, p.fn, p.cls)]));
      return done();
    }
    throw new Error(`unexpected forge args ${args.join(" ")}`);
  }
}

// ---------------------------------------------------------------------------
// Fixture shape
// ---------------------------------------------------------------------------

type PhaseName = "build" | "discovery" | "witness" | "replay";
interface Entry {
  phase: PhaseName;
  k?: number;
  cmd: string;
  args: string[];
}

function toEntry(c: Recorded): Entry {
  const cmd = basename(c.cmd);
  if (c.args[0] === "build") return { phase: "build", cmd, args: c.args };
  const mc = c.args[c.args.indexOf("--match-contract") + 1] ?? "";
  if (mc === "^SeanceDiscovery$") return { phase: "discovery", cmd, args: c.args };
  let m = /^\^Witness(\d+)\$$/.exec(mc);
  if (m) return { phase: "witness", k: Number(m[1]), cmd, args: c.args };
  m = /^\^SeanceReplay(\d+)\$$/.exec(mc);
  if (m) return { phase: "replay", k: Number(m[1]), cmd, args: c.args };
  throw new Error(`unrecognised argv: ${c.args.join(" ")}`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const cleanup: string[] = [];
afterEach(() => {
  for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true });
});
const mk = (): string => {
  const d = mkdtempSync(join(tmpdir(), "exhume-argv-"));
  cleanup.push(d);
  return d;
};

async function record(over: Record<string, unknown> = {}): Promise<Recorded[]> {
  const runner = new RecordingRunner();
  const r = await runSeanceEntry(input(over), {
    runner,
    tmpRoot: mk(),
    graveyardRoot: mk(),
    solcInstalled: ["0.4.19", "0.8.28"],
    env: {},
  });
  if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  expect(r.value.report.shrinking.pairsShrunk).toBe(2);
  return runner.calls;
}

describe("Entry_Point argv sequence", () => {
  it("resolveDeps passes opts.runner through to the Runner deps", () => {
    const runner = new RecordingRunner();
    expect(resolveDeps({ runner, env: {} }).runner).toBe(runner);
  });

  it("the injected runner receives every forge call, in the pinned shapes", async () => {
    const calls = await record();
    expect(calls.length).toBeGreaterThan(0); // the injected runner, not a real forge, was used
    const entries = calls.map(toEntry);
    expect(entries.map((e) => (e.k === undefined ? e.phase : `${e.phase}${e.k}`))).toEqual([
      "build",
      "discovery",
      "witness1",
      "witness2",
      "replay1",
      "replay2",
    ]);
    for (const e of entries) expect(e.cmd).toBe("forge");

    expect(entries[0]!.args).toEqual(["build", "--offline"]);
    const tests = entries.slice(1);
    for (const e of tests) {
      expect(e.args.slice(0, 3)).toEqual(["test", "--offline", "--json"]);
      expect(e.args.slice(-2)).toEqual(["--fuzz-seed", SEED]);
    }
    expect(entries[1]!.args).toContain("^SeanceDiscovery$");
    for (const e of entries.filter((x) => x.phase === "witness")) {
      expect(e.args).toContain(`^Witness${e.k}$`);
      expect(e.args[e.args.indexOf("--match-test") + 1]).toBe("invariant_witness");
    }
    for (const e of entries.filter((x) => x.phase === "replay")) {
      expect(e.args).toContain(`^SeanceReplay${e.k}$`);
      expect(e.args).not.toContain("--match-test");
    }
    expect(entries[0]!.args).not.toContain("--json");
    expect(entries[0]!.args).not.toContain("--fuzz-seed");
  });

  it("omits --fuzz-seed on every call when no seed is given", async () => {
    const i = input();
    delete (i as { fuzzSeed?: string }).fuzzSeed;
    const runner = new RecordingRunner();
    const r = await runSeanceEntry(i, { runner, tmpRoot: mk(), graveyardRoot: mk(), solcInstalled: ["0.4.19"], env: {} });
    expect(r.ok).toBe(true);
    expect(runner.calls.every((c) => !c.args.includes("--fuzz-seed"))).toBe(true);
  });

  it("matches the argv fixture (regenerate with UPDATE_ARGV_FIXTURE=1)", async () => {
    const entries = (await record()).map(toEntry);
    if (UPDATE) {
      mkdirSync(dirname(FIXTURE), { recursive: true });
      writeFileSync(FIXTURE, JSON.stringify(entries, null, 2) + "\n");
    }
    expect(existsSync(FIXTURE), `missing ${FIXTURE}; run with UPDATE_ARGV_FIXTURE=1`).toBe(true);
    expect(entries).toEqual(JSON.parse(readFileSync(FIXTURE, "utf8")));
  });
});
