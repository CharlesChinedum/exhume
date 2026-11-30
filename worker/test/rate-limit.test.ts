import { describe, expect, it } from "vitest";
import { RateLimiter, clientIp } from "../src/rate-limit.js";

function make(over: Partial<ConstructorParameters<typeof RateLimiter>[0]> = {}) {
  const clock = { t: Date.UTC(2026, 0, 1, 12, 0, 0) };
  const rl = new RateLimiter({
    requestsPerMinute: 3,
    startsPerHour: 2,
    dailyBudget: 3,
    now: () => clock.t,
    ...over,
  });
  return { rl, clock };
}

describe("RateLimiter", () => {
  it("limits requests per IP in a sliding window", () => {
    const { rl, clock } = make();
    for (let i = 0; i < 3; i++) expect(rl.checkRequest("1.1.1.1").allowed).toBe(true);
    const r = rl.checkRequest("1.1.1.1");
    expect(r).toEqual({ allowed: false, scope: "ip-requests", retryAfterSeconds: 60 });
    expect(rl.checkRequest("2.2.2.2").allowed).toBe(true);
    clock.t += 60_000;
    expect(rl.checkRequest("1.1.1.1").allowed).toBe(true);
  });

  it("checkStart does not consume; recordStart does", () => {
    const { rl } = make();
    for (let i = 0; i < 5; i++) expect(rl.checkStart("a").allowed).toBe(true);
    rl.recordStart("a");
    rl.recordStart("a");
    expect(rl.checkStart("a")).toMatchObject({ allowed: false, scope: "ip-starts" });
    expect(rl.checkStart("b").allowed).toBe(true);
  });

  it("applies the global daily budget and resets at the UTC day change", () => {
    const { rl, clock } = make({ startsPerHour: 10 });
    rl.recordStart("a");
    rl.recordStart("b");
    rl.recordStart("c");
    const r = rl.checkStart("d");
    expect(r).toEqual({ allowed: false, scope: "global-daily", retryAfterSeconds: 12 * 3600 });
    clock.t = Date.UTC(2026, 0, 2, 0, 0, 0);
    expect(rl.checkStart("d").allowed).toBe(true);
  });

  it("prefers ip-starts over global-daily", () => {
    const { rl } = make({ dailyBudget: 2 });
    rl.recordStart("a");
    rl.recordStart("a");
    expect(rl.checkStart("a")).toMatchObject({ scope: "ip-starts" });
  });

  it("bounds tracked IPs and evicts the least recently seen", () => {
    const { rl } = make({ maxTrackedIps: 3, requestsPerMinute: 1 });
    rl.checkRequest("a");
    rl.checkRequest("b");
    rl.checkRequest("c");
    rl.checkRequest("a"); // rejected, but refreshes "a"
    rl.checkRequest("d"); // evicts "b"
    expect(rl.trackedIps().requests).toBe(3);
    expect(rl.checkRequest("b").allowed).toBe(true); // forgotten
    expect(rl.checkRequest("a").allowed).toBe(false); // evicted? "a" was refreshed before "c"
  });
});

describe("clientIp", () => {
  it("uses Fly-Client-IP only when trusted and valid", () => {
    const base = { socketAddress: "10.0.0.1", flyClientIpHeader: "203.0.113.5" };
    expect(clientIp({ ...base, trustFlyClientIp: true })).toBe("203.0.113.5");
    expect(clientIp({ ...base, trustFlyClientIp: false })).toBe("10.0.0.1");
    expect(clientIp({ ...base, flyClientIpHeader: "nope", trustFlyClientIp: true })).toBe("10.0.0.1");
    expect(clientIp({ ...base, flyClientIpHeader: "2001:db8::1", trustFlyClientIp: true })).toBe("2001:db8::1");
  });

  it("strips the IPv4-mapped prefix", () => {
    expect(
      clientIp({ socketAddress: "::ffff:192.0.2.1", flyClientIpHeader: undefined, trustFlyClientIp: false }),
    ).toBe("192.0.2.1");
  });
});
