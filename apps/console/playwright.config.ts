import { defineConfig, devices } from "@playwright/test";

/**
 * The console's `shell` project (F-02, plan item 61): the production build
 * served by `vite preview`, every error and access state, keyboard paths and
 * the theme, with axe in both themes. `/v1/me` is answered by each test.
 * The image tests have their own file, playwright.image.config.ts, because a
 * web server applies to a whole config.
 */
export default defineConfig({
  testDir: "e2e/shell",
  forbidOnly: Boolean(process.env["CI"]),
  retries: 0,
  reporter: process.env["CI"] ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: "http://localhost:4173", trace: "retain-on-failure" },
  projects: [{ name: "shell", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    // Builds once if there is no build; CI builds before this runs.
    command: "sh -c 'test -d dist || pnpm build; pnpm preview'",
    url: "http://localhost:4173",
    reuseExistingServer: !process.env["CI"],
    timeout: 120_000,
  },
});
