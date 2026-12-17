import { defineConfig } from "vitest/config";

// The link stack tests (F-08 §14, `pnpm test:link`), run by the robot-link-test
// container on the internal network against the real robot-link, api and
// PostgreSQL. One file at a time: they restart robot-link and share it.
export default defineConfig({
  test: {
    include: ["test/link/**/*.link.test.ts"],
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 120_000,
  },
});
