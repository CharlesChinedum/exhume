/**
 * CORS evaluation (Requirements 13.3 to 13.8). Pure and self-contained.
 *
 * Exact string match of `Origin` against the configured list. Never `*`,
 * never `Access-Control-Allow-Credentials`.
 */

export type CorsHeaders = Readonly<Record<string, string>>;

export interface CorsInput {
  /** Value of the `Origin` request header, or undefined when absent. */
  readonly origin: string | undefined;
  /** HTTP method of the request. */
  readonly method: string;
  /** Value of `Access-Control-Request-Method`, if present. */
  readonly requestedMethod?: string | undefined;
  /** Exact origins from configuration. */
  readonly allowedOrigins: readonly string[];
}

export type CorsResult =
  | { readonly kind: "no-origin" }
  | { readonly kind: "preflight"; readonly status: 204; readonly headers: CorsHeaders }
  | { readonly kind: "allowed"; readonly headers: CorsHeaders }
  | { readonly kind: "denied"; readonly status: 403; readonly code: "CORS_ORIGIN_NOT_ALLOWED" };

const PREFLIGHT_METHODS: ReadonlySet<string> = new Set(["GET", "POST"]);

export function evaluateCors(input: CorsInput): CorsResult {
  const { origin, method, requestedMethod, allowedOrigins } = input;

  if (origin === undefined) return { kind: "no-origin" };

  if (!allowedOrigins.includes(origin)) {
    return { kind: "denied", status: 403, code: "CORS_ORIGIN_NOT_ALLOWED" };
  }

  const base: Record<string, string> = {
    "Access-Control-Allow-Origin": origin,
    Vary: "Origin",
    "Access-Control-Expose-Headers": "Retry-After",
  };

  if (
    method === "OPTIONS" &&
    requestedMethod !== undefined &&
    PREFLIGHT_METHODS.has(requestedMethod.trim().toUpperCase())
  ) {
    return {
      kind: "preflight",
      status: 204,
      headers: {
        ...base,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Last-Event-ID",
        "Access-Control-Max-Age": "600",
      },
    };
  }

  return { kind: "allowed", headers: base };
}
