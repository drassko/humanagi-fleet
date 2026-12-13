import { defineConfig } from "vitest/config";

// Unit tests run in Node (`pnpm test` → --project unit). The Storybook browser
// projects (stories-dark, stories-light) are added in F-01 phase 3.
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["test/**/*.test.ts", "scripts/**/*.test.ts"],
        },
      },
    ],
  },
});
