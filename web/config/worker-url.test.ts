import { describe, expect, it } from "vitest";
import { assertWorkerUrl } from "./worker-url.ts";

describe("assertWorkerUrl", () => {
  it("throws naming the variable when unset at build", () => {
    expect(() => assertWorkerUrl(undefined, true)).toThrow(/NEXT_PUBLIC_WORKER_URL/);
  });
  it("throws when empty at build", () => {
    expect(() => assertWorkerUrl("", true)).toThrow(/NEXT_PUBLIC_WORKER_URL/);
  });
  it("throws for a non-https URL at build", () => {
    expect(() => assertWorkerUrl("http://x", true)).toThrow(/NEXT_PUBLIC_WORKER_URL/);
  });
  it("accepts an https URL at build", () => {
    expect(() => assertWorkerUrl("https://x", true)).not.toThrow();
  });
  it("accepts unset and invalid values outside build (Static_Only_Mode)", () => {
    expect(() => assertWorkerUrl(undefined, false)).not.toThrow();
    expect(() => assertWorkerUrl("", false)).not.toThrow();
    expect(() => assertWorkerUrl("http://x", false)).not.toThrow();
  });
});
