/**
 * Method and path table with named groups (design: "HTTP server choice").
 *
 * Matching is pure: `match(method, path)` has no side effects, so the server can
 * look a route up first (to know whether a route is exempt from the request limit)
 * and still apply the checks of Requirement 12.9 in their fixed order.
 *
 * Path parameters match `[^/]+` and are NOT decoded. Handlers validate them against
 * their patterns before any lookup (Requirement 11.7). Percent signs never match
 * those patterns, so encoded ids are simply invalid.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

import type { ErrorCode } from "./errors.js";
import type { ServerDeps } from "./server.js";

export interface RouteContext {
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  /** Route pattern such as `/entries/:entryId/report`. */
  readonly route: string;
  /** Raw (undecoded, unvalidated) path parameters. */
  readonly params: Readonly<Record<string, string>>;
  /** Client_IP per Requirement 12.1. */
  readonly ip: string;
  readonly deps: ServerDeps;
  /** Serialises `body` as JSON and ends the response. CORS headers already set stay set. */
  sendJson(status: number, body: unknown, headers?: Readonly<Record<string, string>>): void;
  /** Ends the response with a pre-serialised JSON text. */
  sendJsonText(status: number, text: string, headers?: Readonly<Record<string, string>>): void;
  /** Ends the response with an Error_Body. `message` defaults to the fixed message of the code. */
  sendError(
    status: number,
    code: ErrorCode,
    options?: {
      readonly details?: Record<string, unknown>;
      readonly headers?: Readonly<Record<string, string>>;
      readonly message?: string;
    },
  ): void;
}

export type RouteHandler = (ctx: RouteContext) => void | Promise<void>;

export interface RouteOptions {
  /** Subject to the `ip-requests` limit. Default true. `GET /healthz` sets false (Requirement 12.2). */
  readonly rateLimited?: boolean;
  /** Answered 503 NOT_READY until the worker is ready. Default true. Health and readiness set false. */
  readonly requiresReady?: boolean;
}

export interface Route {
  readonly method: string;
  readonly pattern: string;
  readonly handler: RouteHandler;
  readonly rateLimited: boolean;
  readonly requiresReady: boolean;
  readonly regex: RegExp;
}

export type MatchResult =
  | { readonly kind: "ok"; readonly route: Route; readonly params: Readonly<Record<string, string>> }
  | { readonly kind: "method-not-allowed"; readonly allow: readonly string[]; readonly pattern: string }
  | { readonly kind: "not-found" };

const PARAM_NAME = /^[A-Za-z][A-Za-z0-9]*$/;

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** `"/entries/:entryId/report"` to an anchored regex with one named group per `:name`. */
export function compilePattern(pattern: string): RegExp {
  if (!pattern.startsWith("/")) throw new Error(`Route pattern must start with "/": ${pattern}`);
  if (pattern === "/") return /^\/$/;
  const parts = pattern.slice(1).split("/").map((segment) => {
    if (segment === "") throw new Error(`Route pattern has an empty segment: ${pattern}`);
    if (!segment.startsWith(":")) return escapeRegex(segment);
    const name = segment.slice(1);
    if (!PARAM_NAME.test(name)) throw new Error(`Invalid parameter name in route pattern: ${pattern}`);
    return `(?<${name}>[^/]+)`;
  });
  return new RegExp(`^/${parts.join("/")}$`);
}

export class Router {
  private readonly routes: Route[] = [];

  add(method: string, pattern: string, handler: RouteHandler, options: RouteOptions = {}): this {
    if (this.routes.some((r) => r.method === method && r.pattern === pattern)) {
      throw new Error(`Route already registered: ${method} ${pattern}`);
    }
    this.routes.push({
      method,
      pattern,
      handler,
      rateLimited: options.rateLimited ?? true,
      requiresReady: options.requiresReady ?? true,
      regex: compilePattern(pattern),
    });
    return this;
  }

  get(pattern: string, handler: RouteHandler, options?: RouteOptions): this {
    return this.add("GET", pattern, handler, options);
  }

  post(pattern: string, handler: RouteHandler, options?: RouteOptions): this {
    return this.add("POST", pattern, handler, options);
  }

  /** The registered routes, in registration order. */
  list(): readonly Route[] {
    return this.routes;
  }

  /**
   * `path` must already be stripped of its query string. Unknown path: `not-found`.
   * Known path with another method: `method-not-allowed` with the methods that path allows.
   */
  match(method: string, path: string): MatchResult {
    const allow: string[] = [];
    let pattern: string | undefined;
    for (const route of this.routes) {
      const m = route.regex.exec(path);
      if (m === null) continue;
      if (route.method === method) {
        return { kind: "ok", route, params: Object.freeze({ ...(m.groups ?? {}) }) };
      }
      pattern ??= route.pattern;
      if (!allow.includes(route.method)) allow.push(route.method);
    }
    if (allow.length === 0 || pattern === undefined) return { kind: "not-found" };
    return { kind: "method-not-allowed", allow, pattern };
  }
}
