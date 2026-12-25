// Synthetic test data (CLAUDE.md §5.2): a robot registered for the stack run's
// synthetic tenant, walking at a synthetic speed; the map is the real fixture
// site A (input 5).
/**
 * History mode against the dev stack (F-14b plan item 14): a robot walks site
 * A's graph, pauses its run for 40 s and walks on; an address for the last
 * 15 minutes shows that pause as a stop on the map and in the events table,
 * the robot's timeline, and a slider that moves the moment into the address;
 * axe on the page.
 */
import { expect, expectAccessible, test } from "../support/me";
import { statePath } from "../auth/stack";
import {
  importSiteA,
  isOnline,
  MISSION,
  registerRobots,
  SITE_NAME,
  siteAGraph,
  simRobot,
  tenantContext,
  until,
} from "./support";

test.use({ storageState: statePath("tenantAdmin") });
test.describe.configure({ mode: "serial" });

/** A pause longer than the 30 s a stop needs (F-14b Technical Plan §2). */
const PAUSE_MS = 40_000;

test("a paused run shows as a stop in the robot's history", async ({ page }) => {
  test.setTimeout(300_000);
  const [walker] = registerRobots(1, "HI");
  if (walker === undefined) throw new Error("no robot registered");
  const version = await importSiteA(page, SITE_NAME);
  const robot = simRobot(walker, {
    graph: siteAGraph(),
    mapVersion: version,
    positionHz: 2,
    walk: { seed: 5 },
  });
  await robot.start();
  try {
    await page.goto("/fleet");
    const context = await tenantContext(page);
    await until(() => isOnline(page, context, walker.robotId), 30_000);
    robot.startManualRun(MISSION.name);
    await page.waitForTimeout(15_000);
    robot.pauseRun();
    await page.waitForTimeout(PAUSE_MS);
    robot.resumeRun();
    await page.waitForTimeout(10_000);

    const to = Math.floor(Date.now() / 1000) * 1000;
    const iso = (ms: number) => new Date(ms).toISOString();
    await page.goto(
      `/live-map?site=${walker.siteId}&mode=history&from=${iso(to - 15 * 60_000)}&to=${iso(to)}&at=${iso(to)}&robots=${walker.robotId}&v=1`,
    );
    await expect(page.getByRole("tab", { name: "History", selected: true })).toBeVisible();
    const events = page.getByRole("region", { name: "Events" });
    const stop = events.getByRole("row").filter({ hasText: "Stop" }).first();
    await expect(stop).toBeVisible({ timeout: 30_000 });
    await expect(page.getByLabel(`${walker.name} timeline`)).toBeVisible();
    await expect(page.locator("[data-paths-ready=true]")).toBeVisible({ timeout: 30_000 });

    // Go to the stop: the moment and the event go into the address.
    await stop.getByRole("button", { name: "Go to" }).click();
    await expect(page).toHaveURL(/[?&]event=/);
    // The slider moves the moment with the keyboard; its release keeps it in the address.
    const slider = page.getByRole("slider", { name: "Moment" });
    const before = new URL(page.url()).searchParams.get("at");
    await slider.focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => new URL(page.url()).searchParams.get("at")).not.toBe(before);

    // Reloading the address gives the same view: the moment, the event and the stop.
    const address = page.url();
    await page.reload();
    await expect(stop).toBeVisible({ timeout: 30_000 });
    expect(page.url()).toBe(address);
    await expect(slider).toHaveValue(
      String(Date.parse(new URL(address).searchParams.get("at") ?? "")),
    );

    await expectAccessible(page);
  } finally {
    await robot.stop();
  }
});
