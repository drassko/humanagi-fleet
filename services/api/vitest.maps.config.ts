import { defineConfig } from "vitest/config";

// The map import stack tests (F-13 plan P4, `pnpm test:maps`), run by the
// maps-test container on the internal network against the running api, Nginx,
// object storage and worker. One file at a time; each test has its own tenant.
export default defineConfig({
  test: {
    include: ["test/maps/**/*.maps.test.ts"],
    fileParallelism: false,
    testTimeout: 240_000,
    hookTimeout: 120_000,
  },
});
