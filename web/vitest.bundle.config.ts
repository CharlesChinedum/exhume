import { defineConfig } from "vitest/config";

// Only the real-build bundle check; the default run (`pnpm test`) never touches `.next`.
export default defineConfig({
  test: { include: ["src/bundle-check/*.build.ts"] },
});
