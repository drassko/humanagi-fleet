import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests against the running dev stack (F-04, Technical Plan §14;
 * plan item 31): real sign-ins through Nginx, the API and Keycloak's pages.
 * Start the stack with `pnpm dev` first. CI trusts the dev CA in Chromium's
 * NSS database; STACK_TRUST_ANY_CERT=1 is for local runs only, where Chromium
 * does not read that database. One worker: TOTP codes are per 30-second step.
 */
const baseURL =
  process.env["STACK_URL"] ?? `https://localhost:${process.env["HTTPS_PORT"] ?? "8443"}`;

export default defineConfig({
  testDir: "e2e",
  testMatch: ["auth/**/*.spec.ts"],
  globalSetup: "./e2e/auth/global-setup.ts",
  forbidOnly: Boolean(process.env["CI"]),
  retries: 0,
  workers: 1,
  timeout: 120_000,
  reporter: process.env["CI"] ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
    ignoreHTTPSErrors: process.env["STACK_TRUST_ANY_CERT"] === "1",
  },
  projects: [{ name: "auth", use: { ...devices["Desktop Chrome"] } }],
});
