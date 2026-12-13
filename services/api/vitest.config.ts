import { defineConfig } from "vitest/config";

// Unit tests only (`pnpm test`). Database tests live in test/ and run inside the
// Docker network through `pnpm test:db` (vitest.int.config.ts).
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts"],
    exclude: ["test/**", "node_modules/**"],
  },
});
