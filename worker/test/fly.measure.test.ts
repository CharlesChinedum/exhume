import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "smol-toml";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const tomlDir = join(here, "..");
const cfg = parse(readFileSync(join(tomlDir, "fly.measure.toml"), "utf8")) as Record<string, unknown>;

describe("worker/fly.measure.toml", () => {
  it("has the top-level app, region and swap keys", () => {
    expect(cfg.app).toBe("exhume-measure");
    expect(cfg.primary_region).toBe("iad");
    expect(cfg.swap_size_mb).toBe(512);
  });

  it("builds the measure target of worker/Dockerfile", () => {
    expect(cfg.build).toEqual({
      dockerfile: "Dockerfile",
      "build-target": "measure",
      ignorefile: "Dockerfile.dockerignore",
    });
  });

  it("resolves dockerfile and ignorefile relative to the toml's directory", () => {
    const build = cfg.build as { dockerfile: string; ignorefile: string };
    expect(existsSync(join(tomlDir, build.dockerfile))).toBe(true);
    expect(existsSync(join(tomlDir, build.ignorefile))).toBe(true);
  });

  it("keeps the Machine alive with sleep infinity", () => {
    expect(cfg.processes).toEqual({ app: "sleep infinity" });
  });

  it("requests one shared-cpu-1x VM with 512mb", () => {
    expect(cfg.vm).toEqual([{ size: "shared-cpu-1x", memory: "512mb" }]);
  });

  it("declares no http_service and no services", () => {
    expect(cfg).not.toHaveProperty("http_service");
    expect(cfg).not.toHaveProperty("services");
  });
});
