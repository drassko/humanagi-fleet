// Synthetic test data (CLAUDE.md §5.2): 20 robots registered for the stack
// run's synthetic tenant, with a day of made-up history walking the real graph
// of fixture site A (input 5).
/**
 * The history page's load time (F-14b plan item 17), against the dev stack:
 * 20 robots and 12 hours on the synthetic Map that `load` gives a site without
 * one (current from 30 days back; no grid or graph files, so the paths draw
 * over a plain background), the network throttled to 100 Mbit/s and 2 ms
 * (Chromium's network conditions), from clicking Apply to every timeline's
 * `data-ready` and the map's `data-paths-ready`; five runs, each after a
 * reload. Limit: the slowest run at most 3 s. Run with `pnpm test:measure`.
 */
import { execFileSync } from "node:child_process";
import { expect, test } from "@playwright/test";
import { REPO_ROOT, statePath } from "../auth/stack";
import { registerRobots } from "../fleet/support";

test.use({ storageState: statePath("tenantAdmin") });

const ROBOTS = 20;
const RUNS = 5;
const LIMIT_MS = 3_000;
const HOUR_MS = 3_600_000;

test("20 robots × 12 hours draw within 3 s of Apply", async ({ page }) => {
  test.setTimeout(1_800_000);
  const robots = registerRobots(ROBOTS, "HM");
  const end = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
  execFileSync(
    "pnpm",
    [
      "--silent",
      "--filter",
      "@humanagi/api",
      "exec",
      "tsx",
      "scripts/measure-history.ts",
      "load",
      "--robots",
      robots.map((r) => r.robotId).join(","),
      "--end",
      new Date(end).toISOString(),
    ],
    { cwd: REPO_ROOT, stdio: "inherit" },
  );
  const siteId = robots[0]?.siteId ?? "";
  const iso = (ms: number) => new Date(ms).toISOString();
  // 12 hours ending two hours before the loaded day ends; no robots, so nothing loads before Apply.
  const address = `/live-map?site=${siteId}&mode=history&from=${iso(end - 14 * HOUR_MS)}&to=${iso(end - 2 * HOUR_MS)}&v=1`;

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 2,
    downloadThroughput: 100_000_000 / 8,
    uploadThroughput: 100_000_000 / 8,
  });

  const times: number[] = [];
  for (let run = 0; run < RUNS; run++) {
    await page.goto(address);
    for (const r of robots)
      await page.getByRole("checkbox", { name: `Show ${r.name} in history` }).check();
    const apply = page.getByRole("button", { name: "Apply" });
    await expect(apply).toBeEnabled();
    const started = Date.now();
    await apply.click();
    await expect(page.locator("[data-ready=true]")).toHaveCount(ROBOTS, { timeout: 60_000 });
    await expect(page.locator("[data-paths-ready=true]")).toBeVisible({ timeout: 60_000 });
    times.push(Date.now() - started);
  }
  console.log(`history-load: Apply to drawn, ms: ${times.join(", ")}`);
  expect(Math.max(...times)).toBeLessThanOrEqual(LIMIT_MS);
});
