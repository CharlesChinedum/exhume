/**
 * POST /seances, GET /seances/:id, GET /seances/:id/events (Requirements 3, 4, 5, 9, 11, 12).
 *
 * The server core has already done CORS, `ip-requests`, preflight, the readiness gate, and the
 * method check (Requirement 12.9, steps 1 to 4). `POST /seances` continues here in the fixed order:
 *
 *   content type (415) -> body size (413) -> body validation (400) -> ip-starts and global-daily
 *   (`limiter.checkStart`, non-consuming, 429 RATE_LIMITED) -> busy (`runManager.start`, 429 BUSY)
 *   -> `limiter.recordStart` (only after a Run was created) -> 202.
 *
 * A graveyard or planting load failure is detected inside `runManager.start` (after the busy check,
 * before any Run exists): this handler answers 500 INTERNAL, starts no Run and records no start
 * (Requirement 3.11).
 *
 * No log line written here carries request data: the server core logs the route pattern only.
 */
import type { IncomingMessage } from "node:http";

import { catalogue, ENTRY_ID_PATTERN, type EntryId } from "../catalogue.js";
import { errorBody, fixedMessage } from "../errors.js";
import type { CachedReport } from "../report-cache.js";
import type { RouteContext, Router } from "../router.js";
import { toSseRun, type Run } from "../run-manager.js";
import { serializeReport } from "../../../engine/src/seance/index.js";

export const RUN_ID_PATTERN = /^[0-9a-f]{32}$/;
/** `Retry-After` of a refused Event_Stream, in seconds. */
export const SSE_RETRY_AFTER_SECONDS = 5;
const MAX_REPORTED_FIELDS = 10;

// ---------------------------------------------------------------------------
// Body reading and validation
// ---------------------------------------------------------------------------

export function isJsonContentType(value: string | undefined): boolean {
  if (value === undefined) return false;
  const media = value.split(";")[0] ?? "";
  return media.trim().toLowerCase() === "application/json";
}

export type BodyResult =
  | { kind: "ok"; text: string }
  | { kind: "too-large" }
  | { kind: "invalid-utf8" }
  | { kind: "aborted" };

/** Reads the request body, stopping as soon as more than `maxBytes` arrive. */
export function readBody(req: IncomingMessage, maxBytes: number): Promise<BodyResult> {
  return new Promise((resolve) => {
    const declared = req.headers["content-length"];
    if (declared !== undefined && /^[0-9]+$/.test(declared) && Number(declared) > maxBytes) {
      resolve({ kind: "too-large" });
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    let done = false;
    const finish = (result: BodyResult): void => {
      if (done) return;
      done = true;
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("close", onClose);
      req.off("error", onClose);
      resolve(result);
    };
    const onData = (chunk: Buffer | string): void => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.length;
      if (total > maxBytes) {
        finish({ kind: "too-large" });
        return;
      }
      chunks.push(buf);
    };
    const onEnd = (): void => {
      try {
        finish({ kind: "ok", text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)) });
      } catch {
        finish({ kind: "invalid-utf8" });
      }
    };
    const onClose = (): void => finish({ kind: "aborted" });
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("close", onClose);
    req.on("error", onClose);
  });
}

export type StartBodyResult =
  | { ok: true; entryId: EntryId }
  | { ok: false; code: "INVALID_REQUEST" | "UNKNOWN_ENTRY"; details?: Record<string, unknown> };

/** Requirement 3.3 to 3.7. Pure. The entry id is only ever a key into the catalogue. */
export function validateStartBody(text: string): StartBodyResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: "INVALID_REQUEST" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, code: "INVALID_REQUEST" };
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  const unknown = keys.filter((k) => k !== "entryId");
  const value = Object.prototype.hasOwnProperty.call(obj, "entryId") ? obj["entryId"] : undefined;
  const wellFormed = typeof value === "string" && value.length >= 1 && value.length <= 32 && ENTRY_ID_PATTERN.test(value);

  if (!wellFormed || unknown.length > 0) {
    const fields = [...(wellFormed ? [] : ["entryId"]), ...unknown].slice(0, MAX_REPORTED_FIELDS);
    return { ok: false, code: "INVALID_REQUEST", details: { fields } };
  }
  const known = catalogue().find((e) => e.id === value);
  if (known === undefined) {
    return { ok: false, code: "UNKNOWN_ENTRY", details: { validEntryIds: catalogue().map((e) => e.id) } };
  }
  return { ok: true, entryId: known.id };
}

// ---------------------------------------------------------------------------
// Response shapes
// ---------------------------------------------------------------------------

/** Same bytes as `GET /entries/:entryId/report`: the canonical report text embedded unchanged. */
function cachedReportText(cached: CachedReport): string {
  return (
    `{"entryId":${JSON.stringify(cached.entryId)},"generatedAt":${JSON.stringify(cached.generatedAt)},` +
    `"source":${JSON.stringify(cached.source)},"runId":${JSON.stringify(cached.runId)},` +
    `"report":${serializeReport(cached.report).trimEnd()}}`
  );
}

export function startResponse(run: Run): Record<string, unknown> {
  return {
    id: run.id,
    entryId: run.entryId,
    status: run.status,
    phase: run.phase ?? run.progress.phase,
    startedAt: run.startedAt,
    timeoutSeconds: run.timeoutSeconds,
    links: { self: `/seances/${run.id}`, events: `/seances/${run.id}/events` },
  };
}

export function runStatusResponse(run: Run, nowMs: number): Record<string, unknown> {
  const endMs = run.finishedAt === null ? nowMs : Date.parse(run.finishedAt);
  return {
    id: run.id,
    entryId: run.entryId,
    status: run.status,
    phase: run.phase,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    elapsedMs: Math.max(0, endMs - Date.parse(run.startedAt)),
    timeoutSeconds: run.timeoutSeconds,
    progress: run.progress,
    report: run.report,
    error: run.error,
    cachedReportUpdated: run.cachedReportUpdated,
  };
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/** Sends the error, then closes the connection so an unread body cannot keep it busy. */
function sendErrorAndClose(ctx: RouteContext, status: number, code: "PAYLOAD_TOO_LARGE" | "UNSUPPORTED_MEDIA_TYPE"): void {
  ctx.res.once("finish", () => ctx.req.socket.destroy());
  ctx.sendError(status, code, { headers: { Connection: "close" } });
}

export async function startHandler(ctx: RouteContext): Promise<void> {
  const { config, limiter, runManager, cache, logger } = ctx.deps;
  const now = ctx.deps.now ?? Date.now;

  // content type
  const contentType = ctx.req.headers["content-type"];
  if (!isJsonContentType(contentType)) {
    sendErrorAndClose(ctx, 415, "UNSUPPORTED_MEDIA_TYPE");
    return;
  }

  // body size
  const body = await readBody(ctx.req, config.maxBodyBytes);
  if (body.kind === "aborted") return; // the client is gone; nothing to answer
  if (body.kind === "too-large") {
    sendErrorAndClose(ctx, 413, "PAYLOAD_TOO_LARGE");
    return;
  }

  // body validation
  const checked: StartBodyResult =
    body.kind === "ok" ? validateStartBody(body.text) : { ok: false, code: "INVALID_REQUEST" };
  if (!checked.ok) {
    ctx.sendError(400, checked.code, checked.details === undefined ? {} : { details: checked.details });
    return;
  }

  // ip-starts, global-daily (non-consuming)
  const limit = limiter.checkStart(ctx.ip);
  if (!limit.allowed) {
    logger.rateLimited(limit.scope);
    ctx.sendError(429, "RATE_LIMITED", {
      details: { scope: limit.scope },
      headers: { "Retry-After": String(limit.retryAfterSeconds) },
    });
    return;
  }

  // busy, then start
  const started = runManager.start(checked.entryId);
  if (!started.ok && started.error === "INTERNAL") {
    ctx.sendError(500, "INTERNAL");
    return;
  }
  if (!started.ok) {
    logger.busyRejected();
    const active = started.active;
    const t = now();
    const busy = {
      runId: active.id,
      entryId: active.entryId,
      status: active.status,
      phase: active.phase ?? active.progress.phase,
      startedAt: active.startedAt,
      elapsedMs: Math.max(0, t - Date.parse(active.startedAt)),
      timeoutSeconds: active.timeoutSeconds,
      progress: active.progress,
    };
    const cached = cache.get(checked.entryId);
    const head = JSON.stringify({ ...errorBody("BUSY", fixedMessage("BUSY")), busy });
    const text = `${head.slice(0, -1)},"cachedReport":${cached === undefined ? "null" : cachedReportText(cached)}}`;
    const retryAfter = Math.max(1, Math.ceil((active.deadlineAt - t) / 1000));
    ctx.sendJsonText(429, text, { "Retry-After": String(retryAfter) });
    return;
  }

  limiter.recordStart(ctx.ip);
  ctx.sendJson(202, startResponse(started.value), { Location: `/seances/${started.value.id}` });
}

export function statusHandler(ctx: RouteContext): void {
  const id = ctx.params["id"] ?? "";
  const run = RUN_ID_PATTERN.test(id) ? ctx.deps.runManager.get(id) : undefined;
  if (run === undefined) {
    ctx.sendError(404, "RUN_NOT_FOUND");
    return;
  }
  ctx.sendJson(200, runStatusResponse(run, (ctx.deps.now ?? Date.now)()));
}

export function eventsHandler(ctx: RouteContext): void {
  const id = ctx.params["id"] ?? "";
  const run = RUN_ID_PATTERN.test(id) ? ctx.deps.runManager.get(id) : undefined;
  if (run === undefined) {
    ctx.sendError(404, "RUN_NOT_FOUND");
    return;
  }
  // A stream lives as long as the Run: no idle or response timeout may close it.
  ctx.req.socket.setTimeout(0);
  ctx.req.socket.setNoDelay(true);
  const result = ctx.deps.sse.subscribe({ run: toSseRun(run), ip: ctx.ip, res: ctx.res });
  if (!result.ok) {
    ctx.deps.logger.log("info", "rate-limited", { scope: "sse" });
    ctx.sendError(429, "RATE_LIMITED", {
      details: { scope: "sse" },
      headers: { "Retry-After": String(SSE_RETRY_AFTER_SECONDS) },
    });
  }
  // On success the hub wrote the headers and owns the response; it releases the connection on close
  // and never cancels the Run (Requirement 9.13).
}

export function registerSeanceRoutes(router: Router): void {
  router.post("/seances", startHandler);
  router.get("/seances/:id", statusHandler);
  router.get("/seances/:id/events", eventsHandler);
}
