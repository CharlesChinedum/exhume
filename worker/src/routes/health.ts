/**
 * GET /healthz and GET /readyz (Requirement 17).
 *
 * `/healthz` is fully synchronous: it reads one boolean (`runManager.active()`), the process
 * uptime, and constants. It never awaits, so it cannot queue behind a Run (17.7). It is exempt
 * from the request limit (12.2) and from the not-ready gate (17.1).
 *
 * `/readyz` serves the results cached at boot and starts no process (17.6).
 */
import { errorBody } from "../errors.js";
import type { Router, RouteContext } from "../router.js";

export function healthHandler(ctx: RouteContext): void {
  const { deps } = ctx;
  ctx.sendJson(200, {
    status: "ok",
    uptimeSeconds: Math.floor(deps.uptimeSeconds()),
    version: deps.version,
    busy: deps.runManager.active() !== undefined,
  });
}

export function readyHandler(ctx: RouteContext): void {
  const snap = ctx.deps.readiness.snapshot();
  if (snap.ready) {
    ctx.sendJson(200, { ready: true, checks: snap.checks });
    return;
  }
  ctx.sendJson(503, errorBody("NOT_READY", "The worker is not ready.", { checks: snap.checks, shuttingDown: snap.shuttingDown }), {
    "Retry-After": "5",
  });
}

export function registerHealthRoutes(router: Router): void {
  router.get("/healthz", healthHandler, { rateLimited: false, requiresReady: false });
  router.get("/readyz", readyHandler, { requiresReady: false });
}
