import { defineConfig, devices } from "@playwright/test";

/**
 * End-to-end tests against the running dev stack (F-04, Technical Plan §14;
 * plan items 31 and 36): real sign-ins through Nginx, the API and Keycloak's
 * pages, and Keycloak's pages in the console's look.
 * Start the stack with `pnpm dev` first. CI trusts the dev CA in Chromium's
 * NSS database; STACK_TRUST_ANY_CERT=1 is for local runs only, where Chromium
 * does not read that database. One worker: TOTP codes are per 30-second step.
 */
const baseURL =
  process.env["STACK_URL"] ?? `https://localhost:${process.env["HTTPS_PORT"] ?? "8443"}`;

export default defineConfig({
  testDir: "e2e",
  testMatch: ["auth/**/*.spec.ts", "keycloak/**/*.spec.ts", "fleet/**/*.spec.ts"],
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
  // The pages' accessibility-tree snapshots, beside the spec (e2e/keycloak/__snapshots__).
  snapshotPathTemplate: "{testDir}/{testFileDir}/__snapshots__/{arg}{ext}",
  projects: [
    { name: "auth", testMatch: "auth/**/*.spec.ts", use: { ...devices["Desktop Chrome"] } },
    // Keycloak's pages in both themes (F-04 §11), after the sign-in scenarios.
    {
      name: "keycloak",
      testMatch: "keycloak/**/*.spec.ts",
      dependencies: ["auth"],
      use: { ...devices["Desktop Chrome"] },
    },
    // F-10: the fleet measures with robot-sim robots (Goals 3, 5, 6, 7).
    {
      name: "fleet",
      testMatch: "fleet/**/*.spec.ts",
      testIgnore: "fleet/status-latency.spec.ts",
      dependencies: ["auth"],
      use: { ...devices["Desktop Chrome"] },
    },
    // F-10 Goal 2: its own project, for one rerun on a shared CI runner.
    {
      name: "fleet-latency",
      testMatch: "fleet/status-latency.spec.ts",
      dependencies: ["auth"],
      retries: 1,
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
