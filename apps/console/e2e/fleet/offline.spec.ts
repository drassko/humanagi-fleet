// Synthetic test data (CLAUDE.md §5.2): robots registered for the stack run's synthetic tenant.
/**
 * Goal 3: Offline shows within 20 s of a robot's link dropping and within
 * 65 s of robot-link stopping; a healthy robot never shows Offline. Each
 * bound adds Goal 2's 5 s for the change to reach the screen.
 */
import { expect, test, type Locator } from "@playwright/test";
import { statePath } from "../auth/stack";
import {
  isOnline,
  registerRobots,
  simRobot,
  tenantContext,
  until,
  withRobotLinkFrozen,
} from "./support";

test.use({ storageState: statePath("tenantAdmin") });
test.describe.configure({ mode: "serial" });

const SCREEN_MS = 5_000;

/** How long from `since` until the card shows Offline, in ms. */
async function timeToOffline(
  card: Locator,
  timeoutMs: number,
  since = Date.now(),
): Promise<number> {
  await expect(card.getByText(/^Offline/)).toBeVisible({ timeout: timeoutMs });
  return Date.now() - since;
}

test("a robot whose link drops shows Offline within 20 s", async ({ page }) => {
  test.setTimeout(180_000);
  const [r] = registerRobots(1, "OFF");
  if (r === undefined) throw new Error("no robot registered");
  const robot = simRobot(r, { viaProxy: true });
  await robot.start();
  try {
    await page.goto("/fleet");
    const context = await tenantContext(page);
    await until(() => isOnline(page, context, r.robotId), 30_000);
    const card = page.getByRole("link", { name: new RegExp(r.name) });
    await expect(card.getByText(/^Offline/)).toHaveCount(0, { timeout: 30_000 });
    // The link stalls in both directions: no close, as when a robot leaves coverage.
    const since = Date.now();
    await robot.blackhole(60_000);
    const ms = await timeToOffline(card, 60_000, since);
    console.log(`offline after a dropped link: ${String(ms)} ms`);
    expect(ms).toBeLessThanOrEqual(20_000 + SCREEN_MS);
  } finally {
    await robot.stop();
  }
});

test("every robot shows Offline within 65 s of robot-link stopping (frozen: no lease renewed)", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const [r] = registerRobots(1, "OFF");
  if (r === undefined) throw new Error("no robot registered");
  const robot = simRobot(r);
  await robot.start();
  try {
    await page.goto("/fleet");
    const context = await tenantContext(page);
    await until(() => isOnline(page, context, r.robotId), 30_000);
    const card = page.getByRole("link", { name: new RegExp(r.name) });
    await expect(card.getByText(/^Offline/)).toHaveCount(0, { timeout: 30_000 });
    const ms = await withRobotLinkFrozen((frozenAt) => timeToOffline(card, 120_000, frozenAt));
    console.log(`offline after robot-link froze: ${String(ms)} ms`);
    // It never shows Offline long before the lease runs out (a renewal at most 30 s earlier).
    expect(ms).toBeGreaterThanOrEqual(25_000);
    expect(ms).toBeLessThanOrEqual(65_000 + SCREEN_MS);
  } finally {
    await robot.stop();
  }
});

test("a healthy, quiet robot stays online for 120 s, on screen 01 and screen 02", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const [r] = registerRobots(1, "OFF");
  if (r === undefined) throw new Error("no robot registered");
  const robot = simRobot(r);
  await robot.start();
  try {
    await page.goto("/fleet");
    const context = await tenantContext(page);
    await until(() => isOnline(page, context, r.robotId), 60_000);
    const card = page.getByRole("link", { name: new RegExp(r.name) });
    await expect(card.getByText(/^Offline/)).toHaveCount(0, { timeout: 30_000 });
    // The dashboard in a second tab, watched at the same time.
    const dashboard = await page.context().newPage();
    await dashboard.goto(`/fleet/${r.robotId}`);
    await expect(dashboard.getByRole("heading", { name: r.name })).toBeVisible();
    // Nothing changes: only the 30 s lease renewal (no event) and the 20 s re-read keep it online.
    const end = Date.now() + 120_000;
    while (Date.now() < end) {
      await expect(card.getByText(/^Offline/)).toHaveCount(0);
      await expect(dashboard.getByText(/^Offline/)).toHaveCount(0);
      await page.waitForTimeout(1_000);
    }
    await dashboard.close();
  } finally {
    await robot.stop();
  }
});
