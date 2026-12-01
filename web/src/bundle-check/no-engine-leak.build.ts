import path from "node:path";
import { describe, expect, it } from "vitest";
import { findLeaks } from "./scanner";

/** Real-build leak check (Requirements 3.8, 9.7, 9.10, 12.9). Run by `pnpm --filter web check:bundle` after `pnpm --filter web build`. */
const webDir = path.resolve(process.cwd());
if (!webDir.endsWith("/web")) throw new Error(`check:bundle must run from web/, got ${webDir}`);

describe("client bundle leak check (real build output)", () => {
  it("web/.next/static contains no planting or server-only code", () => {
    expect(findLeaks(path.join(webDir, ".next", "static"))).toEqual([]);
  });
});
