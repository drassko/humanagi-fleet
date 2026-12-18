// Synthetic test data (CLAUDE.md §5.2): robots registered for the stack run's synthetic tenant.
/**
 * Goals 5 and 6 on the real stack: End mission, Stop and Reset on a robot-sim
 * robot from screen 02, each outcome as the server records it and the same in
 * a second session; then a stop sent while the robot is out of coverage, which
 * expires unconfirmed, and the prompt to send a new stop when the robot comes
 * back still running. Commands are sent as the run's tenant admin.
 */
import { expect, test, type Page } from "@playwright/test";
import { statePath } from "../auth/stack";
import { isOnline, MISSION, registerRobots, simRobot, tenantContext, until } from "./support";

test.use({ storageState: statePath("tenantAdmin") });
test.describe.configure({ mode: "serial" });

/** Holds the Stop button for 700 ms with the mouse (the hold is 600 ms). */
async function holdStop(page: Page, name: string) {
  const button = page.getByRole("button", { name: `Stop ${name}` }).first();
  await button.hover();
  await page.mouse.down();
  await page.waitForTimeout(700);
  await page.mouse.up();
}

test("end mission, stop and reset, each outcome the same in a second session", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const [r] = registerRobots(1, "CMD");
  if (r === undefined) throw new Error("no robot registered");
  const robot = simRobot(r);
  await robot.start();
  try {
    await page.goto("/fleet");
    const context = await tenantContext(page);
    await until(() => isOnline(page, context, r.robotId), 30_000);
    robot.startManualRun(MISSION.name);
    await page.goto(`/fleet/${r.robotId}`);
    const bar = page.getByRole("region", { name: "Commands" });

    await bar.getByRole("button", { name: "Return to mission home" }).click();
    await expect(bar.getByText("Done", { exact: true })).toBeVisible({ timeout: 20_000 });

    await holdStop(page, r.name);
    const stopped = `Stopped · ${r.name} holds an error until someone resets it`;
    await expect(bar.getByText(stopped)).toBeVisible({ timeout: 20_000 });

    // A second session for the same person sees the same outcome.
    const second = await browser.newContext({ storageState: statePath("tenantAdmin") });
    try {
      const other = await second.newPage();
      await other.goto(`/fleet/${r.robotId}`);
      await expect(other.getByText(stopped)).toBeVisible({ timeout: 20_000 });
    } finally {
      await second.close();
    }

    await expect(page.getByRole("heading", { name: "Error" })).toBeVisible({ timeout: 20_000 });
    await bar.getByRole("button", { name: `Reset ${r.name}` }).click();
    await page
      .getByRole("checkbox", { name: `I confirm the area around ${r.name} is safe` })
      .click();
    await page
      .getByRole("button", { name: `Reset ${r.name}` })
      .last()
      .click();
    await expect(page.getByRole("heading", { name: "Error" })).toHaveCount(0, { timeout: 20_000 });
  } finally {
    await robot.stop();
  }
});

test("a stop sent out of coverage expires, and the robot back still running prompts a new stop", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const [r] = registerRobots(1, "CMD");
  if (r === undefined) throw new Error("no robot registered");
  const robot = simRobot(r, { viaProxy: true });
  await robot.start();
  try {
    await page.goto("/fleet");
    const context = await tenantContext(page);
    await until(() => isOnline(page, context, r.robotId), 30_000);
    robot.startManualRun(MISSION.name);
    await page.goto(`/fleet/${r.robotId}`);
    const bar = page.getByRole("region", { name: "Commands" });
    await expect(bar.getByRole("button", { name: "Return to mission home" })).toBeEnabled();

    // Out of coverage for 70 s: Offline within about 20 s; the stop (30 s) expires before it is back.
    await robot.blackhole(70_000);
    await until(async () => !(await isOnline(page, context, r.robotId)), 60_000);
    await expect(page.getByText(/^Offline/).first()).toBeVisible({ timeout: 15_000 });
    await holdStop(page, r.name);
    await expect(
      bar.getByText(new RegExp(`^Waiting for ${r.name} · expires \\d\\d:\\d\\d$`)),
    ).toBeVisible({
      timeout: 15_000,
    });
    await expect(bar.getByText(`Not confirmed: ${r.name} did not receive the stop`)).toBeVisible({
      timeout: 60_000,
    });
    await expect(bar.getByRole("button", { name: "Send a new stop" })).toBeVisible();

    // Back in coverage, still running: every operator is asked to send a new stop.
    await expect(page.getByText(`${r.name} is back online and still running`)).toBeVisible({
      timeout: 90_000,
    });
  } finally {
    await robot.stop();
  }
});
