/**
 * Build-time check for NEXT_PUBLIC_WORKER_URL.
 * Throws only when `isBuild` is true and the value is unset, empty, or not https://.
 */
export function assertWorkerUrl(raw: string | undefined, isBuild: boolean): void {
  if (!isBuild) return;
  if (raw === undefined || raw === "") {
    throw new Error(
      "NEXT_PUBLIC_WORKER_URL is not set. `next build` requires an https:// URL (e.g. https://exhume-worker.fly.dev).",
    );
  }
  if (!raw.startsWith("https://") || raw.length === "https://".length) {
    throw new Error(
      `NEXT_PUBLIC_WORKER_URL must be an https:// URL, got ${JSON.stringify(raw)}.`,
    );
  }
}
