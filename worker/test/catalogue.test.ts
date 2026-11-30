import { describe, expect, it } from "vitest";
import { catalogue, isEntryId, ENTRY_ID_PATTERN } from "../src/catalogue.js";

const SHARED = {
  contract: "BecToken",
  address: "0xC5d105E63711398aF9bbff092d4B6769C82F793D",
  network: "ethereum-mainnet",
  solcVersion: "0.4.19",
  optimizer: false,
  causeOfDeath: "batchOverflow, 2018",
};

describe("catalogue", () => {
  it("has bec then bec-planted", () => {
    expect(catalogue().map((e) => e.id)).toEqual(["bec", "bec-planted"]);
  });

  it("has the exact field values of bec", () => {
    const [bec] = catalogue();
    expect(bec).toMatchObject({ id: "bec", name: "BeautyChain (BEC)", ...SHARED, plantedBugDemonstration: false });
    expect(bec!.description.length).toBeGreaterThan(0);
  });

  it("has the exact field values of bec-planted", () => {
    const planted = catalogue()[1]!;
    expect(planted).toMatchObject({
      id: "bec-planted",
      name: "BeautyChain (BEC), planted bug",
      ...SHARED,
      plantedBugDemonstration: true,
    });
    expect(planted.description.length).toBeGreaterThan(0);
  });

  it("sets plantedBugDemonstration only on bec-planted", () => {
    expect(catalogue().map((e) => e.plantedBugDemonstration)).toEqual([false, true]);
  });

  it("returns fresh copies on every call", () => {
    const a = catalogue();
    const b = catalogue();
    expect(a).not.toBe(b);
    expect(a[0]).not.toBe(b[0]);
    expect(a).toEqual(b);
  });

  it("gives every id a match for the id pattern", () => {
    for (const e of catalogue()) {
      expect(ENTRY_ID_PATTERN.test(e.id)).toBe(true);
      expect(e.id.length).toBeLessThanOrEqual(32);
    }
  });
});

describe("isEntryId", () => {
  it.each(["bec", "bec-planted"])("accepts %s", (id) => {
    expect(isEntryId(id)).toBe(true);
  });

  it.each([
    ["near miss", "bec-plantd"],
    ["prefix", "bec-"],
    ["trailing space", "bec "],
    ["uppercase", "BEC"],
    ["mixed case", "Bec-planted"],
    ["33 chars", "a".repeat(33)],
    ["33 chars with valid prefix", "bec-" + "a".repeat(29)],
    ["empty", ""],
  ])("rejects %s", (_n, id) => {
    expect(isEntryId(id)).toBe(false);
  });

  it.each([[undefined], [null], [1], [{}], [["bec"]], [true]])("rejects non-string %j", (v) => {
    expect(isEntryId(v)).toBe(false);
  });
});
