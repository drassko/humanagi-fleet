import { defineConfig, devices } from "@playwright/test";

/**
 * The console's `image` project (F-02, plan item 61): the Nginx image, run on
 * its own (CI's console-image job). BASE_URL names it; NODE_EXTRA_CA_CERTS
 * points at the dev CA, so the `request` fixture verifies TLS. In CI Chromium
 * trusts the CA through its NSS database. IMAGE_TRUST_ANY_CERT=1 is for local
 * runs only, where Chromium does not read that database; CI never sets it.
 */
const baseURL = process.env["BASE_URL"];
if (baseURL === undefined) throw new Error("BASE_URL is required, e.g. https://localhost:8443");

export default defineConfig({
  testDir: "e2e/image",
  forbidOnly: Boolean(process.env["CI"]),
  retries: 0,
  // The first-load test measures; runs must not compete for the CPU.
  workers: 1,
  reporter: process.env["CI"] ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL,
    trace: "retain-on-failure",
    ignoreHTTPSErrors: process.env["IMAGE_TRUST_ANY_CERT"] === "1",
  },
  projects: [{ name: "image", use: { ...devices["Desktop Chrome"] } }],
});
