/**
 * In-memory rate limiter (Requirement 12).
 *
 * Two-phase API for starting a Run, so a rejection for any other reason
 * (validation, busy) never consumes a start slot:
 *
 *   1. `checkRequest(ip)`  for every route except /healthz. Consumes one
 *      `ip-requests` slot when allowed.
 *   2. `checkStart(ip)`    on POST /seances, after validation and before the
 *      busy check. Non-consuming check of `ip-starts` then `global-daily`.
 *   3. `recordStart(ip)`   only after a Run was actually created. Consumes one
 *      `ip-starts` slot and one `global-daily` unit.
 *
 * Scope precedence is ip-requests, ip-starts, global-daily. State is memory only.
 */
import { isIP } from "node:net";

export type RateLimitScope = "ip-requests" | "ip-starts" | "global-daily";

export type RateLimitResult =
  | { allowed: true }
  | { allowed: false; scope: RateLimitScope; retryAfterSeconds: number };

export interface RateLimiterOptions {
  requestsPerMinute: number;
  startsPerHour: number;
  dailyBudget: number;
  /** Maximum tracked IPs per per-IP map. Default 10,000. */
  maxTrackedIps?: number;
  /** Clock in epoch milliseconds. Default `Date.now`. */
  now?: () => number;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export class RateLimiter {
  private readonly requestsPerMinute: number;
  private readonly startsPerHour: number;
  private readonly dailyBudget: number;
  private readonly maxTrackedIps: number;
  private readonly now: () => number;

  private readonly requestWindows = new Map<string, number[]>();
  private readonly startWindows = new Map<string, number[]>();
  private dailyCount = 0;
  private dailyDay: number;

  constructor(options: RateLimiterOptions) {
    this.requestsPerMinute = options.requestsPerMinute;
    this.startsPerHour = options.startsPerHour;
    this.dailyBudget = options.dailyBudget;
    this.maxTrackedIps = options.maxTrackedIps ?? 10_000;
    this.now = options.now ?? Date.now;
    this.dailyDay = Math.floor(this.now() / DAY_MS);
  }

  /** Consuming check of `ip-requests`. Call for every route except /healthz. */
  checkRequest(ip: string): RateLimitResult {
    const now = this.now();
    const times = this.touch(this.requestWindows, ip, now, MINUTE_MS);
    if (times.length >= this.requestsPerMinute) {
      return reject("ip-requests", retryAfter(times, now, MINUTE_MS));
    }
    times.push(now);
    this.evict(this.requestWindows);
    return { allowed: true };
  }

  /** Non-consuming check of `ip-starts`, then `global-daily`. */
  checkStart(ip: string): RateLimitResult {
    const now = this.now();
    const times = this.startWindows.has(ip) ? this.touch(this.startWindows, ip, now, HOUR_MS) : [];
    if (times.length >= this.startsPerHour) {
      return reject("ip-starts", retryAfter(times, now, HOUR_MS));
    }
    this.rollDay(now);
    if (this.dailyCount >= this.dailyBudget) {
      const untilMidnight = (this.dailyDay + 1) * DAY_MS - now;
      return reject("global-daily", Math.max(1, Math.ceil(untilMidnight / 1000)));
    }
    return { allowed: true };
  }

  /** Call only after a Run was created. */
  recordStart(ip: string): void {
    const now = this.now();
    const times = this.touch(this.startWindows, ip, now, HOUR_MS);
    times.push(now);
    this.evict(this.startWindows);
    this.rollDay(now);
    this.dailyCount += 1;
  }

  /** Number of tracked IPs per map, for tests and diagnostics. */
  trackedIps(): { requests: number; starts: number } {
    return { requests: this.requestWindows.size, starts: this.startWindows.size };
  }

  /** Prune the IP's window, mark it most recently seen, and return its timestamps. */
  private touch(map: Map<string, number[]>, ip: string, now: number, windowMs: number): number[] {
    const existing = map.get(ip) ?? [];
    const cutoff = now - windowMs;
    let i = 0;
    while (i < existing.length && existing[i]! <= cutoff) i++;
    const times = i > 0 ? existing.slice(i) : existing;
    map.delete(ip);
    map.set(ip, times);
    return times;
  }

  private evict(map: Map<string, number[]>): void {
    while (map.size > this.maxTrackedIps) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }

  private rollDay(now: number): void {
    const day = Math.floor(now / DAY_MS);
    if (day !== this.dailyDay) {
      this.dailyDay = day;
      this.dailyCount = 0;
    }
  }
}

function reject(scope: RateLimitScope, retryAfterSeconds: number): RateLimitResult {
  return { allowed: false, scope, retryAfterSeconds: Math.max(1, retryAfterSeconds) };
}

/** Seconds until the oldest in-window entry expires. */
function retryAfter(times: number[], now: number, windowMs: number): number {
  const oldest = times[0] ?? now;
  return Math.max(1, Math.ceil((oldest + windowMs - now) / 1000));
}

export interface ClientIpInput {
  socketAddress: string | undefined;
  flyClientIpHeader: string | undefined;
  trustFlyClientIp: boolean;
}

function stripMappedPrefix(address: string): string {
  return /^::ffff:/i.test(address) && isIP(address.slice(7)) === 4 ? address.slice(7) : address;
}

/**
 * Client_IP: `Fly-Client-IP` only when trusted and a valid IPv4/IPv6 literal,
 * otherwise the socket address. A leading `::ffff:` on an IPv4-mapped address is stripped.
 */
export function clientIp(input: ClientIpInput): string {
  if (input.trustFlyClientIp) {
    const header = input.flyClientIpHeader?.trim();
    if (header && !header.includes("%") && isIP(header) !== 0) {
      return stripMappedPrefix(header);
    }
  }
  return stripMappedPrefix(input.socketAddress ?? "unknown");
}
