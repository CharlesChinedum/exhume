/**
 * HTTP server core on `node:http` (design: "HTTP server choice").
 *
 * `createServer(deps)` returns an `http.Server` that is not listening yet (`main.ts`, task 22.3,
 * calls `listen`). Routes are registered into one `Router`: the read-only routes here, and any
 * others through `deps.extraRoutes(router)` (task 22.2 registers the seances routes that way).
 *
 * Evaluation order for every request (Requirement 12.9, which fixes the first four steps for
 * `POST /seances`; the later steps of that route live in the route handler):
 *
 *   1. CORS            disallowed Origin -> 403 CORS_ORIGIN_NOT_ALLOWED, no Access-Control-* header
 *   2. ip-requests     429 RATE_LIMITED scope ip-requests (every route except GET /healthz)
 *   3. preflight       an allowed OPTIONS preflight is answered 204 here
 *   4. readiness gate  not ready (startup, failed check, shutdown) -> 503 NOT_READY + Retry-After
 *                      (GET /healthz and GET /readyz are exempt)
 *   5. route           unknown path -> 404 NOT_FOUND; known path, other method -> 405
 *                      METHOD_NOT_ALLOWED + Allow
 *   6. handler         route-specific: content type (415), body size (413), validation (400),
 *                      ip-starts, global-daily, busy, start
 *
 * Route lookup itself is pure and happens before step 1 only to learn whether the route is
 * exempt from steps 2 and 4. It has no side effect.
 */
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { performance } from "node:perf_hooks";

import type { Config } from "./config.js";
import { evaluateCors } from "./cors.js";
import { errorBody, fixedMessage, type ErrorCode } from "./errors.js";
import { truncateAscii, type Logger } from "./logging.js";
import { clientIp, type RateLimiter } from "./rate-limit.js";
import type { Readiness } from "./readiness.js";
import type { ReportCache } from "./report-cache.js";
import { Router, type RouteContext } from "./router.js";
import type { RunManager } from "./run-manager.js";
import { registerEntryRoutes } from "./routes/entries.js";
import { registerHealthRoutes } from "./routes/health.js";
import { registerSeanceRoutes } from "./routes/seances.js";
import type { SseHub } from "./sse.js";

export interface ServerDeps {
  readonly config: Pick<Config, "allowedOrigins" | "trustFlyClientIp" | "maxBodyBytes">;
  readonly logger: Logger;
  readonly limiter: RateLimiter;
  /** SSE hub for `GET /seances/:id/events`. */
  readonly sse: Pick<SseHub, "subscribe">;
  /** ms epoch clock for `elapsedMs` and `Retry-After`. Default `Date.now`. Should match the run manager's clock. */
  readonly now?: () => number;
  readonly readiness: Readiness;
  readonly runManager: RunManager;
  readonly cache: Pick<ReportCache, "get">;
  /** Release identifier of the image, reported by `/healthz`. */
  readonly version: string;
  /** Process uptime in seconds. `main.ts` passes `process.uptime`. */
  readonly uptimeSeconds: () => number;
  /** Registers more routes into the same router (task 22.2: the seances routes). */
  readonly extraRoutes?: (router: Router, deps: ServerDeps) => void;
}

/** Request line plus headers may not exceed 8 KiB (Requirement 11.3). */
export const MAX_HEADER_BYTES = 8 * 1024;
/** Time allowed for the headers, and for the whole request including the body (Requirement 11.4). */
export const REQUEST_TIMEOUT_MS = 10_000;
/** `Retry-After` of a NOT_READY answer, in seconds. */
export const NOT_READY_RETRY_AFTER_SECONDS = 5;

const UNMATCHED_ROUTE = "(unmatched)";
const REJECTED_ROUTE = "(rejected)";

/** Path of a request target without its query string. Absolute-form and `*` targets never match a route. */
export function pathOf(url: string | undefined): string {
  const target = url ?? "";
  const q = target.indexOf("?");
  const path = q === -1 ? target : target.slice(0, q);
  return path.startsWith("/") ? path : "\0";
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v.join(", ") : v;
}

/** Builds the router with the read-only routes and whatever `deps.extraRoutes` adds. */
export function buildRouter(deps: ServerDeps): Router {
  const router = new Router();
  registerHealthRoutes(router);
  registerEntryRoutes(router);
  registerSeanceRoutes(router);
  deps.extraRoutes?.(router, deps);
  return router;
}

function describeException(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ""}` : String(error);
  return truncateAscii(text, 4000);
}

export function createServer(deps: ServerDeps): Server {
  const router = buildRouter(deps);

  const server = createHttpServer(
    {
      maxHeaderSize: MAX_HEADER_BYTES,
      headersTimeout: REQUEST_TIMEOUT_MS,
      requestTimeout: REQUEST_TIMEOUT_MS,
      // Node checks the two timeouts on this interval only; the 30 s default would make 10 s a lie.
      connectionsCheckingInterval: 1000,
    },
    (req, res) => {
      void handle(req, res);
    },
  );

  // Oversized headers get 431, anything else malformed gets 400. Both close the connection.
  server.on("clientError", (error: NodeJS.ErrnoException, socket: Socket) => {
    if (!socket.writable || error.code === "ECONNRESET") {
      socket.destroy();
      return;
    }
    const overflow = error.code === "HPE_HEADER_OVERFLOW";
    const timedOut = error.code === "ERR_HTTP_REQUEST_TIMEOUT";
    const status = overflow ? 431 : timedOut ? 408 : 400;
    const reason = overflow ? "Request Header Fields Too Large" : timedOut ? "Request Timeout" : "Bad Request";
    // 431 and 408 have no Error_Code in the documented set, so they carry no body.
    const body =
      overflow || timedOut ? "" : JSON.stringify(errorBody("INVALID_REQUEST", fixedMessage("INVALID_REQUEST")));
    deps.logger.request({ method: "UNKNOWN", route: REJECTED_ROUTE, status, durationMs: 0 });
    socket.end(
      `HTTP/1.1 ${status} ${reason}\r\nCache-Control: no-store\r\nConnection: close\r\n` +
        (body === "" ? "" : "Content-Type: application/json; charset=utf-8\r\n") +
        `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
    );
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const startedAt = performance.now();
    const method = req.method ?? "GET";
    const origin = header(req, "origin");
    const ip = clientIp({
      socketAddress: req.socket.remoteAddress,
      flyClientIpHeader: header(req, "fly-client-ip"),
      trustFlyClientIp: deps.config.trustFlyClientIp,
    });
    let routeLabel = UNMATCHED_ROUTE;

    res.setHeader("Cache-Control", "no-store");
    req.on("error", () => undefined);

    let logged = false;
    res.on("close", () => {
      if (logged) return;
      logged = true;
      deps.logger.request({
        method,
        route: routeLabel,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - startedAt),
        ip,
        origin: origin ?? null,
        userAgentLength: header(req, "user-agent")?.length ?? 0,
      });
    });

    const sendJsonText: RouteContext["sendJsonText"] = (status, text, headers) => {
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(text),
        ...headers,
      });
      res.end(text);
    };
    const sendJson: RouteContext["sendJson"] = (status, body, headers) => sendJsonText(status, JSON.stringify(body), headers);
    const sendError: RouteContext["sendError"] = (status, code: ErrorCode, options = {}) => {
      sendJson(status, errorBody(code, options.message ?? fixedMessage(code), options.details), options.headers);
    };

    try {
      const path = pathOf(req.url);
      const match = router.match(method, path);
      if (match.kind === "ok") routeLabel = match.route.pattern;
      else if (match.kind === "method-not-allowed") routeLabel = match.pattern;

      // 1. CORS
      const cors = evaluateCors({
        origin,
        method,
        requestedMethod: header(req, "access-control-request-method"),
        allowedOrigins: deps.config.allowedOrigins,
      });
      if (cors.kind === "denied") {
        sendError(cors.status, cors.code);
        return;
      }
      if (cors.kind === "allowed" || cors.kind === "preflight") {
        for (const [name, value] of Object.entries(cors.headers)) res.setHeader(name, value);
      }

      // 2. ip-requests
      const exempt = match.kind === "ok" && !match.route.rateLimited;
      if (!exempt) {
        const limit = deps.limiter.checkRequest(ip);
        if (!limit.allowed) {
          deps.logger.rateLimited(limit.scope);
          sendError(429, "RATE_LIMITED", {
            details: { scope: limit.scope },
            headers: { "Retry-After": String(limit.retryAfterSeconds) },
          });
          return;
        }
      }

      // 3. preflight
      if (cors.kind === "preflight") {
        res.writeHead(cors.status);
        res.end();
        return;
      }

      // 4. readiness gate
      const needsReady = !(match.kind === "ok" && !match.route.requiresReady);
      if (needsReady && !deps.readiness.isReady()) {
        sendError(503, "NOT_READY", { headers: { "Retry-After": String(NOT_READY_RETRY_AFTER_SECONDS) } });
        return;
      }

      // 5. route
      if (match.kind === "not-found") {
        sendError(404, "NOT_FOUND");
        return;
      }
      if (match.kind === "method-not-allowed") {
        sendError(405, "METHOD_NOT_ALLOWED", { headers: { Allow: match.allow.join(", ") } });
        return;
      }

      // 6. handler
      await match.route.handler({
        req,
        res,
        method,
        route: match.route.pattern,
        params: match.params,
        ip,
        deps,
        sendJson,
        sendJsonText,
        sendError,
      });
    } catch (error) {
      deps.logger.log("error", "unhandled-exception", { route: routeLabel, error: describeException(error) });
      if (!res.headersSent) {
        try {
          sendError(500, "INTERNAL");
        } catch {
          res.destroy();
        }
      } else {
        res.destroy();
      }
    }
  }

  return server;
}
