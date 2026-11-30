import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("worker/Dockerfile forge-std pin", () => {
  it("equals FORGE_STD_PIN in engine/src/seance/forge-std-pin.ts", () => {
    const dockerfile = read("../Dockerfile");
    const pins = [...dockerfile.matchAll(/^ARG FORGE_STD_PIN=(\S+)$/gm)].map((m) => m[1]);
    expect(pins).toHaveLength(1);
    const ts = read("../../engine/src/seance/forge-std-pin.ts");
    const m = /export const FORGE_STD_PIN = "([^"]+)";/.exec(ts);
    expect(m).not.toBeNull();
    expect(pins[0]).toBe(m![1]);
  });
});

describe("worker/Dockerfile WORKER_VERSION", () => {
  const stage = (name: string): string => {
    const df = read("../Dockerfile");
    const re = new RegExp(`^FROM .* AS ${name}\\s*$([\\s\\S]*?)(?=^FROM |(?![\\s\\S]))`, "m");
    const m = re.exec(df);
    expect(m).not.toBeNull();
    return m![1]!;
  };

  it("runtime stage declares ARG (default dev) and sets ENV before USER 10001", () => {
    const rt = stage("runtime");
    const arg = rt.indexOf("ARG WORKER_VERSION=dev\n");
    const env = rt.indexOf("ENV WORKER_VERSION=${WORKER_VERSION}\n");
    const user = rt.indexOf("USER 10001");
    expect(arg).toBeGreaterThanOrEqual(0);
    expect(env).toBeGreaterThan(arg);
    expect(user).toBeGreaterThan(env);
  });

  it("measure stage does not mention WORKER_VERSION", () => {
    expect(stage("measure")).not.toContain("WORKER_VERSION");
  });
});
