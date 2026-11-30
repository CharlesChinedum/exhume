import { defineConfig } from "vitest/config";
/**
 * Integration tests (task 25): real engine, real forge, Linux only. Run through
 * `worker/scripts/run-integration-docker.sh`. The default `vitest.config.ts` excludes this directory.
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["test/integration/**/*.docker.test.ts"],
    exclude: ["**/node_modules/**"],
    // A séance takes minutes. Each test sets its own budget from SEANCE_TIMEOUT_SECONDS.
    testTimeout: 600_000,
    hookTimeout: 120_000,
    // One Run at a time: the Worker allows a single Active_Run and a Run uses most of the CPU.
    fileParallelism: false,
    maxWorkers: 1,
  },
});
