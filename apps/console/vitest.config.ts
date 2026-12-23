import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { playwright } from "@vitest/browser-playwright";
import { fileURLToPath } from "node:url";
import { searchForWorkspaceRoot } from "vite";
import { defineConfig } from "vitest/config";

// The committed camera samples (F-12, CLAUDE.md §5.2), which the robot page's
// capture fixtures import; outside this package, so Vite must be allowed to serve them.
const SAMPLES = fileURLToPath(
  new URL("../../docs/inputs/sensors/visual-samples/samples", import.meta.url),
);

// Pre-bundled before the first component test runs, as in the design system:
// a dependency found mid-run reloads the page and loads a second React. The
// last three resolve only from the design system, hence the nested form.
const BROWSER_DEPS = [
  "react",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react-dom",
  "react-dom/client",
  "@tanstack/react-router",
  "@tanstack/react-query",
  "lucide-react",
  // F-14a: the map view (mocked in most tests, but its import is still resolved).
  "@deck.gl/core",
  "@deck.gl/layers",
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
    "select",
    "separator",
    "tabs",
    "tooltip",
  ].map((part) => `@base-ui/react/${part}`),
  "@humanagi/design-system > clsx",
  "@humanagi/design-system > class-variance-authority",
  "@humanagi/design-system > tailwind-merge",
];

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: ["src/**/*.test.ts", "scripts/**/*.test.ts", "e2e/auth/**/*.test.ts"],
        },
      },
      {
        plugins: [react(), tailwindcss()],
        optimizeDeps: { include: BROWSER_DEPS },
        server: { fs: { allow: [searchForWorkspaceRoot(process.cwd()), SAMPLES] } },
        test: {
          name: "components",
          include: ["src/**/*.test.tsx"],
          setupFiles: ["src/test/components-setup.ts"],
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
