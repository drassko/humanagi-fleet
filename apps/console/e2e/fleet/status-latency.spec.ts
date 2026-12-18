// Synthetic test data (CLAUDE.md §5.2): a robot registered for the stack run's synthetic tenant.
/**
 * Goal 2 (NFR-02): a change the robot reports reaches screen 01 within 5 s.
 * A dev-fleet robot changes its battery 20 times; each time the test records
 * when the robot sent it and waits for the card to show it. The 95th
 * percentile must be 5 s or less. Then five changes on screen 02, each within
 * 5 s (the goal names both screens). Its project allows one rerun on a shared
 * CI runner (playwright.stack.config.ts).
 */
import { expect, test } from "@playwright/test";
import { statePath } from "../auth/stack";
import { isOnline, registerRobots, simRobot, tenantContext, until } from "./support";

test.use({ storageState: statePath("tenantAdmin") });

test("a robot's status reaches its fleet card within 5 s (95th percentile of 20 changes)", async ({
  page,
}, info) => {
  test.setTimeout(300_000);
  const [r] = registerRobots(1, "LAT");
  if (r === undefined) throw new Error("no robot registered");
  const robot = simRobot(r);
  await robot.start();
  try {
    await page.goto("/fleet");
    const context = await tenantContext(page);
    await until(() => isOnline(page, context, r.robotId), 30_000);
    const card = page.getByRole("link", { name: new RegExp(r.name) });
    await expect(card).toBeVisible({ timeout: 30_000 });

    const latencies: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const percent = 21 + i * 3;
      const sent = Date.now();
      robot.setBattery(percent);
      await expect(card.getByText(`${percent}%`, { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      latencies.push(Date.now() - sent);
    }
    const sorted = [...latencies].sort((a, b) => a - b);
    const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1] ?? Number.POSITIVE_INFINITY;
    await info.attach("status-latency.json", {
      body: JSON.stringify({ p95Ms: p95, latenciesMs: latencies }, null, 2),
      contentType: "application/json",
    });
    console.log(`status latency: p95 ${String(p95)} ms`, latencies);
    expect(p95).toBeLessThanOrEqual(5_000);

    // Screen 02: the same robot's dashboard.
    await page.goto(`/fleet/${r.robotId}`);
    await expect(page.getByRole("heading", { name: r.name })).toBeVisible();
    const dashboard: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const percent = 90 - i * 7;
      const sent = Date.now();
      robot.setBattery(percent);
      await expect(page.getByText(`${percent}%`, { exact: true }).first()).toBeVisible({
        timeout: 15_000,
      });
      dashboard.push(Date.now() - sent);
    }
    await info.attach("status-latency-dashboard.json", {
      body: JSON.stringify({ latenciesMs: dashboard }, null, 2),
      contentType: "application/json",
    });
    console.log("status latency on screen 02", dashboard);
    for (const ms of dashboard) expect(ms).toBeLessThanOrEqual(5_000);
  } finally {
    await robot.stop();
  }
});
