import path from "node:path";
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

const configDir = path.join(import.meta.dirname, ".storybook");

/** Every story as a test in Chromium, once per theme, with its play function and axe (F-01, R4). */
function storyProject(theme: "dark" | "light") {
  return {
    extends: true,
    plugins: [storybookTest({ configDir })],
    // The preview reads this to pick the theme; Storybook 11 forbids
    // setProjectAnnotations in Vitest setup files.
    define: { "import.meta.env.HF_STORY_THEME": JSON.stringify(theme) },
    test: {
      name: `stories-${theme}`,
      browser: {
        enabled: true,
        headless: true,
        provider: playwright({}),
        instances: [{ browser: "chromium" as const }],
      },
    },
  };
}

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
      storyProject("dark"),
      storyProject("light"),
    ],
  },
});
