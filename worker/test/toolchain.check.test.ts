import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = resolve(dirname(fileURLToPath(import.meta.url)), "../docker/check-toolchain.sh");
const hasBash = spawnSync("bash", ["--version"]).status === 0;
// Root can write everywhere, so "not writable" checks are meaningless as uid 0.
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

interface Tree {
  root: string;
  home: string;
  bin: string;
  forgeStd: string;
}

const made: string[] = [];

function file(path: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, mode);
}

/** A tree where everything is as the image leaves it, for the current uid. */
function build(): Tree {
  const root = mkdtempSync(join(tmpdir(), "exhume-check-"));
  made.push(root);
  const t: Tree = {
    root,
    home: join(root, "home"),
    bin: join(root, "bin"),
    forgeStd: join(root, "forge-std"),
  };
  file(join(t.bin, "forge"), 0o555);
  file(join(t.home, ".svm", "0.4.19", "solc-0.4.19"), 0o555);
  file(join(t.home, ".local", "share", "svm", "0.8.28", "solc-0.8.28"), 0o555);
  file(join(t.forgeStd, "src", "Test.sol"), 0o444);
  chmodSync(join(t.home, ".svm", "0.4.19"), 0o555);
  chmodSync(join(t.home, ".svm"), 0o555);
  chmodSync(t.forgeStd, 0o555);
  chmodSync(t.home, 0o555);
  return t;
}

function run(t: Tree): { code: number | null; out: string } {
  const r = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: {
      PATH: `${t.bin}:/usr/bin:/bin`,
      CHECK_HOME: t.home,
      CHECK_FORGE_STD_DIR: t.forgeStd,
    },
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

afterEach(() => {
  for (const d of made.splice(0)) {
    // Restore write bits so rmSync can delete 0o555 directories.
    spawnSync("chmod", ["-R", "u+w", d]);
    rmSync(d, { recursive: true, force: true });
  }
});

describe.skipIf(!hasBash || isRoot)("check-toolchain.sh", () => {
  it("passes every check on a correctly hardened tree and prints the solc paths", () => {
    const t = build();
    const { code, out } = run(t);
    expect(out).not.toMatch(/^FAIL/m);
    expect(code).toBe(0);
    expect(out).toContain(`PASS forge: ${join(t.bin, "forge")}`);
    expect(out).toContain(join(t.home, ".svm", "0.4.19", "solc-0.4.19"));
    expect(out).toContain(join(t.home, ".local", "share", "svm", "0.8.28", "solc-0.8.28"));
    expect(out).toMatch(/PASS forge-std: .*Test\.sol readable/);
    expect(out).toMatch(/PASS home: .*not writable/);
    expect(existsSync(join(t.home, ".probe"))).toBe(false);
  });

  it("fails when forge is writable", () => {
    const t = build();
    chmodSync(join(t.bin, "forge"), 0o755);
    const { code, out } = run(t);
    expect(code).not.toBe(0);
    expect(out).toMatch(/^FAIL forge: writable/m);
  });

  it("fails when forge is not on PATH", () => {
    const t = build();
    rmSync(join(t.bin, "forge"));
    const { code, out } = run(t);
    expect(code).not.toBe(0);
    expect(out).toMatch(/^FAIL forge: not found on PATH/m);
  });

  it("fails when solc-0.8.28 is missing", () => {
    const t = build();
    const dir = join(t.home, ".local", "share", "svm");
    chmodSync(t.home, 0o755);
    spawnSync("chmod", ["-R", "u+w", dir]);
    rmSync(join(dir, "0.8.28"), { recursive: true });
    chmodSync(t.home, 0o555);
    const { code, out } = run(t);
    expect(code).not.toBe(0);
    expect(out).toMatch(/^FAIL solc-0\.8\.28: not found/m);
    expect(out).toMatch(/^PASS solc-0\.4\.19/m);
  });

  it("fails when forge-std/src/Test.sol is missing", () => {
    const t = build();
    chmodSync(t.forgeStd, 0o755);
    rmSync(join(t.forgeStd, "src", "Test.sol"));
    chmodSync(t.forgeStd, 0o555);
    const { code, out } = run(t);
    expect(code).not.toBe(0);
    expect(out).toMatch(/^FAIL forge-std: .*Test\.sol missing or not readable/m);
  });

  it("fails when the forge-std directory is writable", () => {
    const t = build();
    chmodSync(t.forgeStd, 0o755);
    const { code, out } = run(t);
    expect(code).not.toBe(0);
    expect(out).toMatch(/^FAIL forge-std dir: writable/m);
  });

  it("fails when the home directory is writable (touch probe succeeds) and cleans the probe", () => {
    const t = build();
    chmodSync(t.home, 0o755);
    const { code, out } = run(t);
    expect(code).not.toBe(0);
    expect(out).toMatch(/^FAIL home: .*writable/m);
    expect(existsSync(join(t.home, ".probe"))).toBe(false);
  });

  it("reports every failing check and exits non-zero when several fail", () => {
    const t = build();
    chmodSync(join(t.bin, "forge"), 0o755);
    chmodSync(t.home, 0o755);
    const { code, out } = run(t);
    expect(code).not.toBe(0);
    expect(out.match(/^FAIL /gm)?.length).toBe(2);
    expect(out).toContain("2 check(s) failed");
  });
});
