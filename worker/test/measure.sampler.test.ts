import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// Requirements 27.13, 27.14: the sampler parsing runs on canned /proc files.

const here = dirname(fileURLToPath(import.meta.url));
const LIB = join(here, "..", "measure", "sampler-lib.sh");
const MEASURE = join(here, "..", "measure", "measure.sh");
const FIX = join(here, "fixtures", "proc");

const hasBash = spawnSync("bash", ["-c", "exit 0"]).status === 0;
const uid = typeof process.getuid === "function" ? process.getuid() : -1;

function bash(script: string, env: Record<string, string> = {}) {
  const r = spawnSync("bash", ["-c", `. "${LIB}"\n${script}`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", LC_ALL: "C", ...env },
  });
  return { out: r.stdout, err: r.stderr, status: r.status };
}

function lines(out: string): string[] {
  return out.split("\n").filter((l) => l !== "");
}

describe.skipIf(!hasBash)("sampler-lib.sh parsing", () => {
  let state: string;
  beforeEach(() => {
    state = mkdtempSync(join(tmpdir(), "sampler-"));
  });
  afterEach(() => {
    rmSync(state, { recursive: true, force: true });
  });

  const stepAll = (samples: string[], root = FIX) =>
    bash(
      samples.map((s) => `PROC_ROOT="${root}/${s}" sampler_step "${state}"; echo "step=$?"`).join("\n") +
        `\nsummary_lines "${state}"`,
    );

  const summary = (samples: string[]): Map<string, string> => {
    const r = stepAll(samples);
    expect(r.status).toBe(0);
    const m = new Map<string, string>();
    for (const l of lines(r.out)) {
      if (l.startsWith("step=")) {
        expect(l).toBe("step=0");
        continue;
      }
      if (/^[a-z_]+=/.test(l)) m.set(l.split("=")[0]!, l.slice(l.indexOf("=") + 1));
    }
    return m;
  };

  it("meminfo_field reads a key and rejects a line cut mid-number", () => {
    const f = join(FIX, "s2", "meminfo");
    expect(bash(`meminfo_field "${f}" MemAvailable`).out).toBe("150001\n");
    expect(bash(`meminfo_field "${f}" SwapFree`).out).toBe("400000\n");
    const trunc = join(FIX, "s4", "meminfo");
    expect(bash(`meminfo_field "${trunc}" MemTotal`).out).toBe("507904\n");
    expect(bash(`meminfo_field "${trunc}" MemAvailable`).out).toBe("");
  });

  it("keeps the minimum MemAvailable and minimum SwapFree across samples", () => {
    // MemAvailable: 400000, 150001, 200000. SwapFree: 524284, 400000, 450000.
    const m = summary(["s1", "s2", "s3"]);
    expect(m.get("min_mem_available_kb")).toBe("150001");
    expect(m.get("min_swap_free_kb")).toBe("400000");
    expect(m.get("mem_total_kb")).toBe("507904");
    expect(m.get("swap_total_kb")).toBe("524284");
    expect(m.get("samples")).toBe("3");
  });

  it("computes peak_memory_mb and swap_used_mb rounded up", () => {
    const m = summary(["s1", "s2", "s3"]);
    // (507904 - 150001) / 1024 = 349.52 -> 350
    expect(m.get("peak_memory_mb")).toBe("350");
    // (524284 - 400000) / 1024 = 121.37 -> 122
    expect(m.get("swap_used_mb")).toBe("122");
    expect(m.get("mem_total_mb")).toBe("496");
    expect(m.get("swap_total_mb")).toBe("512"); // 511.99 -> 512
    expect(m.get("min_mem_available_mb")).toBe("147"); // 146.48
    expect(m.get("min_swap_free_mb")).toBe("391"); // 390.63
  });

  it("is order independent for the minima", () => {
    const m = summary(["s3", "s2", "s1"]);
    expect(m.get("min_mem_available_kb")).toBe("150001");
    expect(m.get("min_swap_free_kb")).toBe("400000");
  });

  it("retains the VmHWM maximum per pid and reports per-name maxima", () => {
    const r = stepAll(["s1", "s2", "s3", "s4"]);
    const l = lines(r.out);
    const pidLines = l.filter((x) => x.startsWith("vmhwm pid="));
    expect(pidLines).toEqual([
      "vmhwm pid=100 name=forge mb=118", // max(100000, 120000, 90000) = 120000 kB
      "vmhwm pid=101 name=solc-0.8.28 mb=49", // max(50000, 45000) = 50000 kB
      "vmhwm pid=102 name=solc-0.4.19 mb=41", // max(40000, 41000) = 41000 kB
      "vmhwm pid=103 name=node mb=69", // 70000 kB, name from status (no comm file)
      "vmhwm pid=108 name=node mb=30", // vanished after s1, value retained
      "vmhwm pid=110 name=forge mb=196", // max(200000, 150000) = 200000 kB
    ]);
    expect(l.filter((x) => x.startsWith("vmhwm_max "))).toEqual([
      "vmhwm_max name=forge mb=196",
      "vmhwm_max name=node mb=69",
      "vmhwm_max name=solc-0.4.19 mb=41",
      "vmhwm_max name=solc-0.8.28 mb=49",
    ]);
  });

  it("selects only forge, solc* and node processes", () => {
    const r = stepAll(["s1", "s2"]);
    expect(r.out).not.toMatch(/name=(bash|sleep)/);
    for (const [c, want] of [
      ["forge", 0],
      ["node", 0],
      ["solc", 0],
      ["solc-0.4.19", 0],
      ["bash", 1],
      ["sleep", 1],
      ["nodejs", 1],
      ["xforge", 1],
      ["", 1],
    ] as const) {
      expect(bash(`is_tracked_comm "${c}"`).status, c).toBe(want);
    }
  });

  it("proc_comm falls back to the Name of the status file", () => {
    expect(bash(`proc_comm "${join(FIX, "s1", "103")}"`).out).toBe("node\n");
    expect(bash(`proc_comm "${join(FIX, "s1", "100")}"`).out).toBe("forge\n");
    expect(bash(`proc_comm "${join(FIX, "s1", "109")}"`).out).toBe("");
  });

  it("skips a truncated status, a status without VmHWM and an empty status", () => {
    const r = stepAll(["s1"]);
    expect(r.status).toBe(0);
    const names = lines(r.out).filter((x) => x.startsWith("vmhwm pid="));
    expect(names.some((x) => x.includes("pid=106"))).toBe(false); // truncated "VmHWM:\t   55"
    expect(names.some((x) => x.includes("pid=107"))).toBe(false); // no VmHWM
    expect(names.some((x) => x.includes("pid=109"))).toBe(false); // empty file
    expect(names.some((x) => x.includes("pid=100"))).toBe(true);
    for (const p of ["106", "107", "109"]) {
      expect(bash(`status_vmhwm_kb "${join(FIX, "s1", p, "status")}"; echo "rc=$?"`).out).toBe("rc=0\n");
    }
  });

  it("a truncated meminfo does not fail and does not count as a sample", () => {
    const m = summary(["s1", "s4"]);
    expect(m.get("samples")).toBe("1");
    expect(m.get("min_mem_available_kb")).toBe("400000");
  });

  it("a nonexistent PROC_ROOT gives status 0 and NA values", () => {
    const r = bash(`PROC_ROOT=/nonexistent/proc sampler_step "${state}"; echo "rc=$?"\nsummary_lines "${state}"`);
    expect(r.status).toBe(0);
    const l = lines(r.out);
    expect(l[0]).toBe("rc=0");
    expect(l).toContain("peak_memory_mb=NA");
    expect(l).toContain("swap_used_mb=NA");
    expect(l).toContain("min_mem_available_kb=NA");
    expect(l).toContain("samples=0");
    expect(l.some((x) => x.startsWith("vmhwm"))).toBe(false);
  });

  it("a pid directory that vanishes between real samples is tolerated", () => {
    const root = mkdtempSync(join(tmpdir(), "procroot-"));
    try {
      const r = bash(
        [
          `mkdir -p "${root}/50"`,
          `cp "${FIX}/s1/meminfo" "${root}/meminfo"`,
          `cp "${FIX}/s1/100/status" "${root}/50/status"`,
          `echo forge > "${root}/50/comm"`,
          `PROC_ROOT="${root}" sampler_step "${state}"; echo "a=$?"`,
          `rm -rf "${root}/50"`,
          `PROC_ROOT="${root}" sampler_step "${state}"; echo "b=$?"`,
          `summary_lines "${state}"`,
        ].join("\n"),
      );
      expect(r.status).toBe(0);
      expect(r.out).toContain("a=0\nb=0\n");
      expect(r.out).toContain("vmhwm pid=50 name=forge mb=98\n"); // 100000 kB
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("summary_lines prints exactly the documented keys, in order", () => {
    const m = bash(`summary_lines "${state}"`);
    expect(lines(m.out).map((x) => x.split("=")[0])).toEqual([
      "mem_total_kb",
      "swap_total_kb",
      "min_mem_available_kb",
      "min_swap_free_kb",
      "mem_total_mb",
      "swap_total_mb",
      "min_mem_available_mb",
      "min_swap_free_mb",
      "samples",
      "peak_memory_mb",
      "swap_used_mb",
    ]);
    const full = stepAll(["s1", "s2", "s3"]);
    const keys = lines(full.out)
      .filter((x) => !x.startsWith("step="))
      .map((x) => x.split(/[= ]/)[0]);
    expect(new Set(keys)).toEqual(
      new Set([
        "mem_total_kb",
        "swap_total_kb",
        "min_mem_available_kb",
        "min_swap_free_kb",
        "mem_total_mb",
        "swap_total_mb",
        "min_mem_available_mb",
        "min_swap_free_mb",
        "samples",
        "peak_memory_mb",
        "swap_used_mb",
        "vmhwm",
        "vmhwm_max",
      ]),
    );
  });

  it("prints NA for values that were never sampled", () => {
    const l = lines(bash(`summary_lines "${state}"`).out);
    for (const k of [
      "mem_total_kb",
      "swap_total_kb",
      "min_mem_available_kb",
      "min_swap_free_kb",
      "mem_total_mb",
      "swap_total_mb",
      "min_mem_available_mb",
      "min_swap_free_mb",
      "peak_memory_mb",
      "swap_used_mb",
    ]) {
      expect(l, k).toContain(`${k}=NA`);
    }
    expect(l).toContain("samples=0");
  });

  it("min_update and max_update ignore empty and non-numeric sides", () => {
    expect(bash(`min_update "" 5; min_update 7 3; min_update 3 7; min_update 4 x; min_update "" ""`).out).toBe(
      "5\n3\n3\n4\n\n",
    );
    expect(bash(`max_update "" 5; max_update 7 3; max_update 3 7; max_update 4 x`).out).toBe("5\n7\n7\n4\n");
  });

  it("kb_to_mb rounds up", () => {
    const out = bash(`for k in 0 1 1023 1024 1025 2048 2049; do kb_to_mb $k; done; kb_to_mb abc; kb_to_mb ""`).out;
    expect(lines(out)).toEqual(["0", "1", "1", "1", "2", "2", "3"]);
  });

  it("parses a TIMEFORMAT line and adds user and sys CPU time", () => {
    const line = "wall_s=15.678 user_s=12.34 sys_s=1.20";
    expect(bash(`time_field "${line}" wall_s`).out).toBe("15.678\n");
    expect(bash(`time_field "${line}" user_s`).out).toBe("12.34\n");
    expect(bash(`time_field "${line}" sys_s`).out).toBe("1.20\n");
    expect(bash(`time_field "${line}" nope`).out).toBe("");
    expect(bash(`cpu_seconds 12.34 1.20`).out).toBe("13.5\n");
    expect(bash(`cpu_seconds 0.00 0.00`).out).toBe("0.0\n");
    expect(bash(`cpu_seconds 0.10 0.20`).out).toBe("0.3\n");
  });

  it("never reads a cgroup path", () => {
    const src = readFileSync(LIB, "utf8");
    expect(src).not.toContain("memory.peak");
    expect(src).not.toContain("cgroup");
  });
});

describe.skipIf(!hasBash || uid === 10001)("measure.sh refusal", () => {
  it("exits 2 with a message when the uid is not 10001", () => {
    const r = spawnSync("bash", [MEASURE], { encoding: "utf8", timeout: 20000 });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/not uid 10001/);
  });
});
