/**
 * First load under 3 s on the site-LAN profile (NFR-01; F-02, Technical Plan
 * §10; plan item 64): 5 ms latency and 100 Mbit/s both ways, cache disabled,
 * CPU slowed 4x, set before navigation. A new browser context per run; one
 * warm-up run discarded; the median of five measured runs must be under
 * 3,000 ms. Measured from navigation start to the later of Largest Contentful
 * Paint and the shell-ready mark. /v1/me and the fleet read (F-10: Fleet is
 * the landing page) are answered by the test without network delay, which
 * skips their 5 ms round trips; the results say so.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { answerFleetApi } from "../support/fleet";
import { answerMe, expect, test } from "../support/me";

const RUNS = 5;
const BUDGET_MS = 3000;

interface Run {
  shellReadyMs: number;
  lcpMs: number;
  loadMs: number;
  bytes: number;
}

test("first load: median of five runs under 3,000 ms", async ({ browser, baseURL }) => {
  test.setTimeout(180_000);
  const runs: Run[] = [];
  for (let i = 0; i <= RUNS; i += 1) {
    const context = await browser.newContext({
      ...(baseURL === undefined ? {} : { baseURL }),
      ignoreHTTPSErrors: process.env["IMAGE_TRUST_ANY_CERT"] === "1",
      serviceWorkers: "block",
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.emulateNetworkConditions", {
      offline: false,
      latency: 5,
      downloadThroughput: 12_500_000,
      uploadThroughput: 12_500_000,
    });
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
    // F-10: the operator lands on Fleet; its read and live socket are answered by the test.
    await answerFleetApi(page);
    await answerMe(page, "operator");

    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1, name: "Fleet" })).toBeVisible();
    const run = await page.evaluate(async () => {
      const mark = "hf:shell-ready";
      while (performance.getEntriesByName(mark).length === 0) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const lcp = await new Promise<number>((resolve) => {
        new PerformanceObserver((list) => {
          const entries = list.getEntries();
          resolve(entries[entries.length - 1]?.startTime ?? 0);
        }).observe({ type: "largest-contentful-paint", buffered: true });
        setTimeout(() => resolve(0), 2000);
      });
      const resources = performance.getEntriesByType("resource") as PerformanceResourceTiming[];
      const navigation = performance.getEntriesByType(
        "navigation",
      )[0] as PerformanceNavigationTiming;
      const shellReady = performance.getEntriesByName(mark)[0]?.startTime ?? 0;
      return {
        shellReadyMs: Math.round(shellReady),
        lcpMs: Math.round(lcp),
        loadMs: Math.round(Math.max(lcp, shellReady)),
        bytes: resources.reduce((sum, r) => sum + r.transferSize, navigation.transferSize),
      };
    });
    await context.close();
    if (i > 0) runs.push(run); // run 0 warms Nginx and the disk, not the browser
  }

  const sorted = runs.map((r) => r.loadMs).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)] ?? Number.POSITIVE_INFINITY;
  const results = {
    profile: { latencyMs: 5, throughputBytesPerSecond: 12_500_000, cpuSlowdown: 4 },
    note: "/v1/me and /v1/fleet answered by the test without network delay (their 5 ms round trips skipped)",
    budgetMs: BUDGET_MS,
    medianMs: median,
    runs,
  };
  const out = path.join(import.meta.dirname, "..", "..", "test-results");
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "first-load.json"), `${JSON.stringify(results, null, 2)}\n`);
  console.log(`first load: median ${String(median)} ms over ${String(RUNS)} runs`, runs);
  expect(median).toBeLessThan(BUDGET_MS);
});
