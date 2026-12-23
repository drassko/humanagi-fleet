// Synthetic test data (CLAUDE.md §5.2): robots registered for the stack run's
// synthetic tenant, walking at a synthetic speed; the map is the real fixture
// site A (input 5).
/**
 * The live map against the dev stack (F-14a plan item 52): a robot walking
 * site A's real graph is drawn on it (its popover's x and y lie on the graph's
 * edges within 0.5 m); a new position reaches the popover within 5 s (NFR-02);
 * the fleet overview receives no robot.pose; an offline robot's row shows
 * Offline with its last-seen time; "Open in live map" on the robot page opens
 * the live map with that robot selected; axe in both themes.
 */
import type { Page } from "@playwright/test";
import type { WalkGraph } from "@humanagi/robot-sim";
import { statePath } from "../auth/stack";
import { expect, expectAccessible, test } from "../support/me";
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

/** NFR-02: robot status on screen within 5 s of the robot reporting it. */
const SCREEN_MS = 5_000;

/** The distance from a point to the nearest edge of the graph, in metres. */
function distanceToGraph(g: WalkGraph, x: number, y: number): number {
  let best = Infinity;
  for (const a of g.nodes.values()) {
    for (const id of a.neighbors) {
      const b = g.nodes.get(id);
      if (b === undefined) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / len2));
      best = Math.min(best, Math.hypot(x - (a.x + t * dx), y - (a.y + t * dy)));
    }
  }
  return best;
}

/** The x and y the popover shows ("x 1.23 m · y -0.50 m"), or null. */
async function popoverXY(page: Page, name: string): Promise<[number, number] | null> {
  const dialog = page.getByRole("dialog", { name: `${name} on the map` });
  const text = (await dialog.getByText(/^x -?\d+\.\d\d m · y -?\d+\.\d\d m$/).textContent()) ?? "";
  const m = /^x (-?\d+\.\d\d) m · y (-?\d+\.\d\d) m$/.exec(text);
  return m === null ? null : [Number(m[1]), Number(m[2])];
}

async function useTheme(page: Page, label: "Dark" | "Light") {
  await page.getByRole("button", { name: /account menu for/ }).click();
  await page.getByRole("menuitemradio", { name: label }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", label.toLowerCase());
}

test("a robot walking site A's graph is drawn on it, live, and the fleet overview gets no positions", async ({
  page,
}) => {
  test.setTimeout(300_000);
  // Registering creates the site, then the map is imported there.
  const [walker, gone] = registerRobots(2, "LM");
  if (walker === undefined || gone === undefined) throw new Error("no robots registered");
  const version = await importSiteA(page, SITE_NAME);
  expect(version).toBeGreaterThan(0);
  const graph = siteAGraph();

  const walking = simRobot(walker, {
    graph,
    mapVersion: version,
    positionHz: 2,
    walk: { seed: 3 },
  });
  const leaving = simRobot(gone, { graph, mapVersion: version, positionHz: 2, walk: { seed: 4 } });
  await walking.start();
  await leaving.start();
  try {
    const context = await (async () => {
      await page.goto("/fleet");
      return tenantContext(page);
    })();
    await until(
      async () =>
        (await isOnline(page, context, walker.robotId)) &&
        (await isOnline(page, context, gone.robotId)),
      30_000,
    );
    // A run navigates from waypoint to waypoint (60 s each), walking the graph.
    walking.startManualRun(MISSION.name);

    // The fleet overview asks for no positions: its socket carries no robot.pose.
    const frames: string[] = [];
    page.on("websocket", (ws) => ws.on("framereceived", (f) => frames.push(String(f.payload))));
    await page.goto("/fleet");
    await expect(page.getByText(walker.name, { exact: true }).first()).toBeVisible();
    await page.waitForTimeout(4_000);
    expect(frames.some((f) => f.includes('"robot.pose"'))).toBe(false);

    // The page's position frames for the walking robot, so a failure below
    // says whether positions stopped arriving or the page stopped drawing them.
    const poseFrames: number[] = [];
    page.on("websocket", (ws) =>
      ws.on("framereceived", (f) => {
        const text = String(f.payload);
        if (text.includes('"robot.pose"') && text.includes(walker.robotId))
          poseFrames.push(Date.now());
      }),
    );

    // The live map with the walking robot selected: on the graph, and live.
    await page.goto(`/live-map?site=${walker.siteId}&robot=${walker.robotId}`);
    await expect(page.getByRole("status").getByText("Live", { exact: true })).toBeVisible();
    await expect(page.getByRole("dialog", { name: `${walker.name} on the map` })).toBeVisible({
      timeout: 30_000,
    });
    const first = await popoverXY(page, walker.name);
    expect(first).not.toBeNull();
    if (first === null) return;
    expect(distanceToGraph(graph, first[0], first[1])).toBeLessThanOrEqual(0.5);
    // A new position within 5 s (NFR-02): at 0.8 m/s it moves every frame.
    const changedAt = Date.now();
    try {
      await expect
        .poll(async () => JSON.stringify(await popoverXY(page, walker.name)), {
          timeout: SCREEN_MS,
        })
        .not.toBe(JSON.stringify(first));
    } catch (err) {
      const last = poseFrames.at(-1);
      throw new Error(
        `the popover kept ${JSON.stringify(first)} for ${SCREEN_MS} ms; the page received ` +
          `${poseFrames.length} position frames for ${walker.name}, the last ` +
          `${last === undefined ? "never" : `${Date.now() - last} ms ago`}`,
        { cause: err },
      );
    }
    expect(Date.now() - changedAt).toBeLessThanOrEqual(SCREEN_MS);
    const next = await popoverXY(page, walker.name);
    if (next !== null) expect(distanceToGraph(graph, next[0], next[1])).toBeLessThanOrEqual(0.5);

    // A robot that leaves shows Offline with its last-seen time in the list.
    await leaving.stop();
    const row = page
      .getByRole("region", { name: "Robots on this map" })
      .getByRole("row", { name: new RegExp(gone.name) });
    await expect(row.getByText(/^Offline · /)).toBeVisible({ timeout: 20_000 + SCREEN_MS });
    await expect(row.getByText(/^\d\d:\d\d · \d+ (s|min) ago$/)).toBeVisible();

    await expectAccessible(page);
    await useTheme(page, "Light");
    await expectAccessible(page);
    await useTheme(page, "Dark");

    // From the robot page: "Open in live map" opens it with the robot selected.
    await page.goto(`/fleet/${walker.robotId}`);
    await page.getByRole("link", { name: "Open in live map" }).click();
    await expect(page).toHaveURL(
      new RegExp(`/live-map\\?site=${walker.siteId}&robot=${walker.robotId}$`),
    );
    await expect(page.getByRole("dialog", { name: `${walker.name} on the map` })).toBeVisible({
      timeout: 30_000,
    });
  } finally {
    await walking.stop();
    await leaving.stop();
  }
});
