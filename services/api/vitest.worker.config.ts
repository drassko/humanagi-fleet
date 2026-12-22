import { defineConfig } from "vitest/config";

// The worker stack tests (F-20a item 58, `pnpm test:worker`), run by the
// worker-test container on the internal network against the real worker and
// PostgreSQL. One file at a time: they stop and start the worker.
export default defineConfig({
  test: {
    include: ["test/worker/**/*.stack.test.ts"],
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 120_000,
  },
});
