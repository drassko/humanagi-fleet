import { defineConfig } from "vitest/config";

// Database tests (`pnpm test:db`), run by the api-test container on the internal
// network. The files share one database, so they run one at a time.
export default defineConfig({
  test: {
    include: ["test/db/**/*.int.test.ts"],
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
