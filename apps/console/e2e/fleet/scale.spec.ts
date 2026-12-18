// Synthetic test data (CLAUDE.md §5.2): 50 robots registered for the stack run's synthetic tenant.
/**
 * Goal 7: screen 01 stays within 5 s with 50 robots, 10 of them running,
 * without re-reading every robot on every change. Over 60 s the page may read
 * the whole fleet at load, once per burst of subscribes or resyncs, and every
 * 20 s; otherwise only single robots, at most one read per live event for that
 * robot. Five battery changes during the window each reach their card within 5 s.
 */
import { expect, test } from "@playwright/test";
import type { SimRobot } from "@humanagi/robot-sim";
import { statePath } from "../auth/stack";
import { isOnline, MISSION, registerRobots, simRobot, tenantContext, until } from "./support";

test.use({ storageState: statePath("tenantAdmin") });

const ROBOT_EVENTS = new Set(["robot.state", "robot.command.queued", "robot.command.changed"]);

test("50 robots: the request budget over 60 s, and changes on screen within 5 s", async ({
  page,
}, info) => {
  test.setTimeout(600_000);
  const registered = registerRobots(50, "SCL");
  const robots: SimRobot[] = registered.map((r, i) =>
    simRobot(r, i < 10 ? { waypointMs: 8_000 } : {}),
  );
  await Promise.all(robots.map((r) => r.start()));
  try {
    await page.goto("/fleet");
    const context = await tenantContext(page);
    for (const r of registered) await until(() => isOnline(page, context, r.robotId), 60_000);
    for (const robot of robots.slice(0, 10)) robot.startManualRun(MISSION.name);

    // Count from a fresh load.
    const fleetReads: string[] = [];
    const robotReads = new Map<string, number>();
    const events = new Map<string, number>();
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (url.pathname !== "/v1/fleet") return;
      const robotId = url.searchParams.get("robotId");
      if (robotId === null) fleetReads.push(url.search);
      else robotReads.set(robotId, (robotReads.get(robotId) ?? 0) + 1);
    });
    page.on("websocket", (ws) =>
      ws.on("framereceived", ({ payload }) => {
        try {
          const m = JSON.parse(String(payload)) as { type?: string; robotId?: string };
          if (m.type !== undefined && ROBOT_EVENTS.has(m.type) && m.robotId !== undefined) {
            events.set(m.robotId, (events.get(m.robotId) ?? 0) + 1);
          }
        } catch {
          // Not JSON: ignored.
        }
      }),
    );
    await page.goto("/fleet");
    await expect(page.getByRole("link", { name: /SCL-050/ })).toBeVisible({ timeout: 30_000 });

    const started = Date.now();
    const latencies: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      await page.waitForTimeout(8_000);
      const r = registered[20 + i];
      const robot = robots[20 + i];
      if (r === undefined || robot === undefined) throw new Error("fixture");
      const percent = 31 + i * 7;
      const sent = Date.now();
      robot.setBattery(percent);
      await expect(
        page
          .getByRole("link", { name: new RegExp(r.name) })
          .getByText(`${percent}%`, { exact: true }),
      ).toBeVisible({ timeout: 15_000 });
      latencies.push(Date.now() - sent);
    }
    await page.waitForTimeout(Math.max(0, 60_000 - (Date.now() - started)));

    const overRead = [...robotReads].filter(([id, n]) => n > (events.get(id) ?? 0));
    const result = {
      fleetReads: fleetReads.length,
      robotReads: [...robotReads.values()].reduce((a, b) => a + b, 0),
      robotEvents: [...events.values()].reduce((a, b) => a + b, 0),
      overRead,
      latenciesMs: latencies,
    };
    await info.attach("scale.json", {
      body: JSON.stringify(result, null, 2),
      contentType: "application/json",
    });
    console.log("scale", result);
    // At load, one burst of subscribes, and three 20 s re-reads in 60 s; one more for timing.
    expect(fleetReads.length).toBeLessThanOrEqual(6);
    expect(overRead).toEqual([]);
    for (const ms of latencies) expect(ms).toBeLessThanOrEqual(5_000);
  } finally {
    await Promise.all(robots.map((r) => r.stop()));
  }
});
