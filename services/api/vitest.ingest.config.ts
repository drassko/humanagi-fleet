import { defineConfig } from "vitest/config";

// The ingest stack tests (F-12 plan P4, `pnpm test:ingest`), run by the
// ingest-test container on the internal and robot-edge networks against the
// real ingest, PostgreSQL and object store. One file at a time: they restart
// ingest, stop PostgreSQL and share the fault file.
export default defineConfig({
  test: {
    include: ["test/ingest/**/*.ingest.test.ts"],
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 120_000,
  },
});
