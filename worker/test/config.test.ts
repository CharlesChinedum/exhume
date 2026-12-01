import { readFileSync } from "node:fs";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig } from "../src/config.js";

/** Variable name -> [config key, default]. */
const DEFAULTS = {
  PORT: ["port", 8080],
  GRAVEYARD_DIR: ["graveyardDir", "/app/graveyard"],
  SEEDS_DIR: ["seedsDir", "/app/seeds"],
  DATA_DIR: ["dataDir", "/data"],
  RUN_TMP_ROOT: ["runTmpRoot", "/tmp/exhume-runs"],
  SEANCE_TIMEOUT_SECONDS: ["seanceTimeoutSeconds", 300],
  SHUTDOWN_GRACE_SECONDS: ["shutdownGraceSeconds", 10],
  MAX_BODY_BYTES: ["maxBodyBytes", 1024],
  RATE_LIMIT_REQUESTS_PER_MINUTE: ["rateLimitRequestsPerMinute", 120],
  RATE_LIMIT_STARTS_PER_HOUR: ["rateLimitStartsPerHour", 5],
  DAILY_RUN_BUDGET: ["dailyRunBudget", 24],
  SSE_MAX_CONNECTIONS: ["sseMaxConnections", 20],
  SSE_MAX_PER_IP: ["sseMaxPerIp", 3],
  RUN_RETENTION_MINUTES: ["runRetentionMinutes", 60],
  MAX_RETAINED_RUNS: ["maxRetainedRuns", 20],
  RUN_DISK_LIMIT_MB: ["runDiskLimitMb", 256],
  RUN_MAX_PIDS: ["runMaxPids", 512],
  RUN_MAX_FILES: ["runMaxFiles", 1024],
  TRUST_FLY_CLIENT_IP: ["trustFlyClientIp", true],
  LOG_CLIENT_IP: ["logClientIp", false],
} as const;

const INT_VARS = Object.entries(DEFAULTS)
  .filter(([, [, d]]) => typeof d === "number")
  .map(([name]) => name);
const PATH_VARS = ["GRAVEYARD_DIR", "SEEDS_DIR", "DATA_DIR", "RUN_TMP_ROOT"];
const BOOL_VARS = ["TRUST_FLY_CLIENT_IP", "LOG_CLIENT_IP"];
const ALL_VARS = [...Object.keys(DEFAULTS), "ALLOWED_ORIGIN"];

function failure(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    return e as ConfigError;
  }
  throw new Error("expected loadConfig to throw");
}

describe("loadConfig defaults", () => {
  it("returns every documented default from an empty environment", () => {
    const c = loadConfig({}) as unknown as Record<string, unknown>;
    for (const [, [key, def]] of Object.entries(DEFAULTS)) expect(c[key]).toEqual(def);
    expect(c.allowedOrigins).toEqual(["http://localhost:3000"]);
  });

  it("treats an empty string as missing for every variable", () => {
    const env = Object.fromEntries(ALL_VARS.map((v) => [v, ""]));
    expect(loadConfig(env)).toEqual(loadConfig({}));
  });

  it("treats undefined values as missing", () => {
    expect(loadConfig({ PORT: undefined })).toEqual(loadConfig({}));
  });

  it("reads valid overrides", () => {
    const c = loadConfig({
      PORT: "9000",
      DATA_DIR: "/var/data/",
      TRUST_FLY_CLIENT_IP: "false",
      LOG_CLIENT_IP: "true",
    });
    expect(c.port).toBe(9000);
    expect(c.dataDir).toBe("/var/data");
    expect(c.trustFlyClientIp).toBe(false);
    expect(c.logClientIp).toBe(true);
  });
});

describe("loadConfig errors name only the variable", () => {
  it.each(INT_VARS)("%s: a bad value yields ConfigError naming the variable, not the value", (name) => {
    const bad = "zzbadvaluezz";
    const e = failure({ [name]: bad });
    expect(e.variable).toBe(name);
    expect(e.message).toContain(name);
    expect(e.message).not.toContain(bad);
    expect(JSON.stringify(e)).not.toContain(bad);
    expect(e.stack ?? "").not.toContain(bad);
  });

  it.each(BOOL_VARS)("%s accepts only true or false", (name) => {
    expect(loadConfig({ [name]: "true" })).toBeDefined();
    expect(loadConfig({ [name]: "false" })).toBeDefined();
    for (const bad of ["TRUE", "False", "1", "0", "yes", " true", "true "]) {
      const e = failure({ [name]: bad });
      expect(e.variable).toBe(name);
      expect(e.message).not.toContain(`"${bad}"`);
    }
  });

  it.each(PATH_VARS)("%s rejects relative paths and .. segments", (name) => {
    for (const bad of ["relative/dir", "/a/../b", "/..", "/a\0b"]) {
      expect(failure({ [name]: bad }).variable).toBe(name);
    }
    expect(failure({ [name]: "secretrelpath" }).message).not.toContain("secretrelpath");
  });

  it("reports the first invalid variable only", () => {
    expect(failure({ PORT: "x", DATA_DIR: "y" }).variable).toBe("PORT");
  });
});

describe("integer format", () => {
  it.each(["1e3", "-1", "3.0", " 5", "5 ", "+5", "0x10", "abc", "1_000", "٣"])("rejects %j", (bad) => {
    expect(failure({ PORT: bad }).variable).toBe("PORT");
  });

  it("rejects out-of-range and unsafe integers", () => {
    expect(failure({ PORT: "0" }).variable).toBe("PORT");
    expect(failure({ PORT: "65536" }).variable).toBe("PORT");
    expect(failure({ PORT: "99999999999999999999" }).variable).toBe("PORT");
  });

  it("accepts the PORT bounds", () => {
    expect(loadConfig({ PORT: "1" }).port).toBe(1);
    expect(loadConfig({ PORT: "65535" }).port).toBe(65535);
  });
});

describe("SEANCE_TIMEOUT_SECONDS", () => {
  it("rejects 29 and 601", () => {
    expect(failure({ SEANCE_TIMEOUT_SECONDS: "29" }).variable).toBe("SEANCE_TIMEOUT_SECONDS");
    expect(failure({ SEANCE_TIMEOUT_SECONDS: "601" }).variable).toBe("SEANCE_TIMEOUT_SECONDS");
  });

  it("accepts 30 and 600", () => {
    expect(loadConfig({ SEANCE_TIMEOUT_SECONDS: "30" }).seanceTimeoutSeconds).toBe(30);
    expect(loadConfig({ SEANCE_TIMEOUT_SECONDS: "600" }).seanceTimeoutSeconds).toBe(600);
  });
});

describe("ALLOWED_ORIGIN", () => {
  it("rejects a wildcard, alone or in a list", () => {
    expect(failure({ ALLOWED_ORIGIN: "*" }).variable).toBe("ALLOWED_ORIGIN");
    expect(failure({ ALLOWED_ORIGIN: "https://a.example,*" }).variable).toBe("ALLOWED_ORIGIN");
    expect(failure({ ALLOWED_ORIGIN: "https://*.example.com" }).variable).toBe("ALLOWED_ORIGIN");
  });

  it.each([
    "https://a.example/path",
    "https://a.example/",
    "https://a.example?x=1",
    "https://a.example#f",
    "https://A.Example",
    "https://a.example:443",
    "http://a.example:80",
    "ftp://a.example",
    "a.example",
    "//a.example",
    "https://user@a.example",
    "https://",
  ])("rejects %j", (bad) => {
    const e = failure({ ALLOWED_ORIGIN: bad });
    expect(e.variable).toBe("ALLOWED_ORIGIN");
    expect(e.message).not.toContain(bad);
  });

  it("rejects empty entries", () => {
    for (const bad of [",", "https://a.example,", ",https://a.example", "https://a.example,,https://b.example", " , "]) {
      expect(failure({ ALLOWED_ORIGIN: bad }).variable).toBe("ALLOWED_ORIGIN");
    }
  });

  it("accepts exact origins with non-default ports and IPv6 hosts", () => {
    expect(loadConfig({ ALLOWED_ORIGIN: "http://localhost:3000" }).allowedOrigins).toEqual(["http://localhost:3000"]);
    expect(loadConfig({ ALLOWED_ORIGIN: "https://a.example:8443" }).allowedOrigins).toEqual(["https://a.example:8443"]);
    expect(loadConfig({ ALLOWED_ORIGIN: "http://[::1]:3000" }).allowedOrigins).toEqual(["http://[::1]:3000"]);
  });

  it("parses lists with surrounding spaces and drops duplicates", () => {
    const c = loadConfig({ ALLOWED_ORIGIN: " https://a.example , https://b.example:8443,https://a.example " });
    expect(c.allowedOrigins).toEqual(["https://a.example", "https://b.example:8443"]);
  });
  it("accepts the ALLOWED_ORIGIN value set in fly.toml", () => {
    const toml = readFileSync(new URL("../fly.toml", import.meta.url), "utf8");
    const value = /^\s*ALLOWED_ORIGIN\s*=\s*"([^"]*)"/m.exec(toml)?.[1];
    expect(value).toBe("https://exhume-ecru.vercel.app,http://localhost:3000");
    expect(loadConfig({ ALLOWED_ORIGIN: value }).allowedOrigins).toEqual([
      "https://exhume-ecru.vercel.app",
      "http://localhost:3000",
    ]);
  });
});

describe("returned config", () => {
  it("is frozen, including the origin list", () => {
    const c = loadConfig({});
    expect(Object.isFrozen(c)).toBe(true);
    expect(Object.isFrozen(c.allowedOrigins)).toBe(true);
    expect(() => {
      (c as { port: number }).port = 1;
    }).toThrow(TypeError);
    expect(c.port).toBe(8080);
  });
});

describe("Property: an invalid value is never echoed", () => {
  // Fixed text of each variable's error message, taken from a known-bad probe.
  const fixedText = new Map<string, string>();
  for (const name of ALL_VARS) fixedText.set(name, failure({ [name]: "~~~" }).message);

  it("loadConfig returns a Config or throws a ConfigError that omits the value", () => {
    fc.assert(
      fc.property(fc.constantFrom(...ALL_VARS), fc.string({ minLength: 4, maxLength: 40 }), (name, value) => {
        let result: unknown;
        try {
          result = loadConfig({ [name]: value });
        } catch (e) {
          expect(e).toBeInstanceOf(ConfigError);
          const err = e as ConfigError;
          expect(err.variable).toBe(name);
          if (!fixedText.get(name)!.includes(value)) {
            expect(err.message).not.toContain(value);
            expect(String(err.expected)).not.toContain(value);
          }
          return;
        }
        expect(Object.isFrozen(result)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });
});
