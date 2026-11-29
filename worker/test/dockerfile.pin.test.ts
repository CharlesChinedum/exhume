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
