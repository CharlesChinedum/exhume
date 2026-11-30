import { describe, expect, it } from "vitest";

import { Router, compilePattern } from "../src/router.js";
import { pathOf } from "../src/server.js";

const noop = () => undefined;

function make(): Router {
  return new Router()
    .get("/entries", noop)
    .get("/entries/:entryId/report", noop)
    .post("/seances", noop)
    .get("/seances/:id", noop)
    .get("/healthz", noop, { rateLimited: false, requiresReady: false });
}

describe("Router", () => {
  it("matches a static path and a path with a named group", () => {
    const r = make();
    const a = r.match("GET", "/entries");
    expect(a.kind).toBe("ok");
    const b = r.match("GET", "/entries/bec-planted/report");
    expect(b).toMatchObject({ kind: "ok", params: { entryId: "bec-planted" } });
    if (b.kind === "ok") expect(b.route.pattern).toBe("/entries/:entryId/report");
  });

  it("answers an unknown path with not-found", () => {
    const r = make();
    for (const p of ["/", "/nope", "/entries/", "/entries/bec", "/entries/bec/report/x", "/seances/a/b", "\0"]) {
      expect(r.match("GET", p).kind).toBe("not-found");
    }
  });

  it("answers a known path with another method with the allowed methods", () => {
    const r = make();
    expect(r.match("POST", "/entries")).toEqual({ kind: "method-not-allowed", allow: ["GET"], pattern: "/entries" });
    expect(r.match("GET", "/seances")).toEqual({ kind: "method-not-allowed", allow: ["POST"], pattern: "/seances" });
    expect(r.match("DELETE", "/seances/abc")).toMatchObject({ kind: "method-not-allowed", allow: ["GET"] });
    expect(r.match("HEAD", "/healthz").kind).toBe("method-not-allowed");
    expect(r.match("OPTIONS", "/entries").kind).toBe("method-not-allowed");
  });

  it("lists every method of a path in Allow, once", () => {
    const r = new Router().get("/x", noop).post("/x", noop);
    expect(r.match("PUT", "/x")).toMatchObject({ allow: ["GET", "POST"] });
  });

  it("does not decode path parameters and never matches across slashes", () => {
    const r = make();
    expect(r.match("GET", "/seances/a%2Fb")).toMatchObject({ kind: "ok", params: { id: "a%2Fb" } });
    expect(r.match("GET", "/entries/a/b/report").kind).toBe("not-found");
  });

  it("keeps route options, with limiter and gate on by default", () => {
    const r = make();
    const health = r.match("GET", "/healthz");
    const entries = r.match("GET", "/entries");
    expect(health.kind === "ok" && [health.route.rateLimited, health.route.requiresReady]).toEqual([false, false]);
    expect(entries.kind === "ok" && [entries.route.rateLimited, entries.route.requiresReady]).toEqual([true, true]);
  });

  it("rejects duplicate routes and bad patterns", () => {
    expect(() => new Router().get("/a", noop).get("/a", noop)).toThrow();
    expect(() => compilePattern("a")).toThrow();
    expect(() => compilePattern("/a//b")).toThrow();
    expect(() => compilePattern("/a/:1x")).toThrow();
  });

  it("escapes regex characters in literal segments", () => {
    const r = new Router().get("/a.b", noop);
    expect(r.match("GET", "/a.b").kind).toBe("ok");
    expect(r.match("GET", "/axb").kind).toBe("not-found");
  });
});

describe("pathOf", () => {
  it("drops the query string and rejects non-origin-form targets", () => {
    expect(pathOf("/entries?x=1&y=2")).toBe("/entries");
    expect(pathOf("/entries/bec/report?")).toBe("/entries/bec/report");
    expect(pathOf("http://evil/entries")).toBe("\0");
    expect(pathOf("*")).toBe("\0");
    expect(pathOf(undefined)).toBe("\0");
  });
});
