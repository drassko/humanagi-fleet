import path from "node:path";
import { storybookTest } from "@storybook/addon-vitest/vitest-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { playwright } from "@vitest/browser-playwright";
import { defineConfig } from "vitest/config";

const configDir = path.join(import.meta.dirname, ".storybook");

// Pre-bundled before the first story runs. Without this, Vite discovers them
// mid-run, reloads, and the reloaded stories see a second React ("Cannot read
// properties of null (reading 'useContext')"). Add a package here when a
// component imports a new one.
const BROWSER_DEPS = [
  "@base-ui/react",
  ...[
    "alert-dialog",
    "avatar",
    "button",
    "checkbox",
    "csp-provider",
    "dialog",
    "input",
    "menu",
    "scroll-area",
    "select",
    "separator",
    "tabs",
    "tooltip",
  ].map((part) => `@base-ui/react/${part}`),
  "class-variance-authority",
  "clsx",
  "lucide-react",
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-dev-runtime",
  "react/jsx-runtime",
  "tailwind-merge",
];

/** Every story as a test in Chromium, once per theme, with its play function and axe (F-01, R4). */
function storyProject(theme: "dark" | "light") {
  return {
    extends: true,
    plugins: [storybookTest({ configDir })],
    // The preview reads this to pick the theme; Storybook 11 forbids
    // setProjectAnnotations in Vitest setup files.
    define: { "import.meta.env.HF_STORY_THEME": JSON.stringify(theme) },
    optimizeDeps: { include: BROWSER_DEPS },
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
      // Component tests outside Storybook (F-02): the Base UI drift test.
      {
        plugins: [react(), tailwindcss()],
        optimizeDeps: { include: BROWSER_DEPS },
        test: {
          name: "components",
          include: ["src/**/*.test.tsx"],
          setupFiles: ["test/support/components-setup.ts"],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright({}),
            instances: [{ browser: "chromium" as const }],
            viewport: { width: 1280, height: 800 },
          },
        },
      },
    ],
  },
});
