import { defineConfig, devices } from "@playwright/test";

/**
 * One-off measurements against the running dev stack (F-14b plan item 17),
 * kept out of `test:stack` and CI: each loads data and takes minutes. Start the
 * stack with `pnpm dev` first; STACK_TRUST_ANY_CERT=1 for local runs, as in
 * playwright.stack.config.ts.
 */
const baseURL =
  process.env["STACK_URL"] ?? `https://localhost:${process.env["HTTPS_PORT"] ?? "8443"}`;

export default defineConfig({
  testDir: "e2e",
  testMatch: ["measure/**/*.spec.ts"],
  globalSetup: "./e2e/auth/global-setup.ts",
  retries: 0,
  workers: 1,
  reporter: "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
    actionTimeout: 30_000,
    ignoreHTTPSErrors: process.env["STACK_TRUST_ANY_CERT"] === "1",
  },
  projects: [{ name: "measure", use: { ...devices["Desktop Chrome"] } }],
});
