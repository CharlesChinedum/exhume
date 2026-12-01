import type { NextConfig } from "next";
import path from "node:path";
import { assertWorkerUrl } from "./config/worker-url.ts";

// Next.js sets process.env.NEXT_PHASE only after it has loaded this file during
// `next build`, so the phase argument is the reliable signal here.
export default function config(phase: string): NextConfig {
  assertWorkerUrl(
    process.env.NEXT_PUBLIC_WORKER_URL,
    phase === "phase-production-build" || process.env.NEXT_PHASE === "phase-production-build",
  );
  return {
    outputFileTracingRoot: path.resolve(process.cwd(), ".."),
  };
}
