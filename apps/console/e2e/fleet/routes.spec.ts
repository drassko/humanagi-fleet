// Synthetic test data (CLAUDE.md §5.2): the site, the robot, the POIs and the route of the stack
// run; the point cloud and graph are the real reduced fixture C.
/**
 * The route planner against the dev stack (F-17a plan item 21; CUJ 1 and CUJ 2's B case): the
 * stored site manager, granted a site of its own in `beforeAll`, imports fixture C there, POIs are
 * published on the fixture's seed nodes, a route is created, auto-planned by the worker (which
 * drops none of them, as the fixture records), reordered by keyboard, validated and published as
 * r1, which is valid on its own map version; a later map edit that moves an anchor makes it need
 * a re-plan, with its reason. F-17b, by keyboard: a lock and a via-point, a stop added, Re-plan
 * unlocked keeping the chain in order, the lock rule's notice and undo, compare with r1, and r2
 * published valid. Axe in both themes on the planner and on compare. The operator journey (CUJ 4) is
 * covered by PlannerPage.test.tsx and the API role tests: the stack has no stored operator
 * session.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { readPeople, REPO_ROOT, sql, statePath } from "../auth/stack";
import { expect, expectAccessible, test } from "../support/me";
import { publishEdit, registerRobots, seedPois } from "./support";

test.use({ storageState: statePath("siteManager") });

const FIXTURES = join(REPO_ROOT, "packages/shared/fixtures/maps");
const SITE = `Routes e2e ${Date.now().toString(36)}`;
/** Fixture C nodes the POIs go on, and the stops a plan over them drops (plan item 12). */
const EDITS = JSON.parse(
  readFileSync(
    join(REPO_ROOT, "packages/shared/fixtures/synthetic/maps/f17a-site-c-edits.json"),
    "utf8",
  ),
) as { seedPoiNodes: number[]; seedPoiDropped: { expect: string[] } };
const POI_NODES = EDITS.seedPoiNodes;

test.beforeAll(() => {
  registerRobots(1, "RTE", { site: SITE });
  // The site manager manages this site too (a synthetic grant, as the global setup's keeper).
  const { siteManager } = readPeople();
  sql(
    [
      "INSERT INTO app.role_grants (tenant_id, person_id, role, site_id)",
      "SELECT s.tenant_id, p.id, 'site_manager', s.id FROM app.sites s",
      `JOIN app.persons p ON p.email = '${siteManager.email}'`,
      `WHERE s.name = '${SITE}';`,
    ].join(" "),
  );
});

async function useTheme(page: Page, label: "Dark" | "Light") {
  await page.getByRole("button", { name: /account menu for/ }).click();
  await page.getByRole("menuitemradio", { name: label }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", label.toLowerCase());
}

/** Focus and Enter: the keyboard's way to press a button or follow a link. */
async function press(target: Locator) {
  await target.focus();
  await target.page().keyboard.press("Enter");
}

/** The planner's stops in order, by node: read from the move-up buttons' names. */
async function stopOrder(page: Page): Promise<number[]> {
  const names = await page
    .getByRole("button", { name: /^Move POI at node \d+ up$/ })
    .evaluateAll((els) => els.map((e) => e.getAttribute("aria-label") ?? ""));
  return names.map((n) => Number(/node (\d+)/.exec(n)?.[1] ?? -1));
}

async function choose(page: Page, field: string, option: RegExp | string) {
  await page.getByRole("combobox", { name: field }).click();
  await page.getByRole("option", { name: option }).first().click();
}

test("a site manager plans, reorders, validates and publishes a route; a map edit flags it", async ({
  page,
}) => {
  test.setTimeout(480_000);

  await page.goto("/maps");
  await page.getByRole("combobox", { name: "Site" }).click();
  await page.getByRole("option", { name: SITE, exact: true }).click();
  await page.getByRole("button", { name: "Import map" }).click();
  const dialog = page.getByRole("dialog", { name: `Import a map at ${SITE}` });
  await dialog.getByLabel("Point cloud").setInputFiles(join(FIXTURES, "site-c/cloud.pcd"));
  await dialog.getByLabel("Pose graph").setInputFiles(join(FIXTURES, "site-c/graph.json"));
  await dialog.getByRole("button", { name: "Import map" }).click();
  await expect(dialog.getByText("Map imported as version 1")).toBeVisible({ timeout: 120_000 });
  await dialog.getByRole("button", { name: "Done" }).click();
  const siteId = /\/maps\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? "";
  expect(siteId).not.toBe("");
  const seeded = await seedPois(page, siteId, POI_NODES);
  expect(seeded).toBe(2);

  // CUJ 1: create, plan, reorder, validate, publish.
  await page.goto(`/routes/${siteId}`);
  await page.getByLabel("New route name").fill("Pump round");
  await page.getByRole("button", { name: "New route" }).click();
  await expect(page.getByRole("heading", { name: "Pump round" })).toBeVisible();
  await choose(page, "Robot model", /^GO2-W/);
  await choose(page, "Start dock", "Node 0 · home");
  await choose(page, "End dock", "Node 0 · home");
  for (const n of POI_NODES) {
    await page.getByRole("checkbox", { name: `Stop at POI at node ${n}` }).click();
  }
  await page.getByRole("button", { name: "Auto-plan" }).click();
  await expect(
    page.getByRole("button", { name: /^Move POI at node \d+ down$/ }).first(),
  ).toBeVisible({
    timeout: 60_000,
  });
  // The stops the plan dropped are listed with their reasons; on fixture C it drops none.
  if (EDITS.seedPoiDropped.expect.length === 0) {
    await expect(page.getByText("The plan dropped some stops")).toHaveCount(0);
  } else {
    for (const message of EDITS.seedPoiDropped.expect) {
      await expect(page.getByText(message)).toBeVisible();
    }
  }
  // A reorder by keyboard: focus the first row's move-down and press Enter.
  const down = page.getByRole("button", { name: /^Move POI at node \d+ down$/ }).first();
  await down.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText(/Travel time/).first()).toBeVisible();

  for (const theme of ["Dark", "Light"] as const) {
    await useTheme(page, theme);
    await expectAccessible(page);
  }

  await page.getByRole("button", { name: "Validate" }).click();
  await expect(page.getByText("Closures are not checked (F-15c).")).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText(/^Blocks:/)).toHaveCount(0);
  await page.getByRole("button", { name: "Publish r1" }).click();
  await expect(page.getByRole("heading", { name: "Pump round · r1" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText("Valid", { exact: true })).toBeVisible();

  // F-17b (G11; CUJ 1–4, 6), keyboard only: a third POI; lock the second stop's leg, add a
  // via-point to it, add the third stop, Re-plan unlocked keeps the chain in order with its
  // via-point; removing the chain's head unlocks the leg with a notice and undo brings it back;
  // compare with r1 under axe in both themes; publish r2.
  await seedPois(page, siteId, [12]);
  await page.goto(`/routes/${siteId}`);
  await press(page.getByRole("link", { name: "Pump round" }));
  await expect(page.getByText("0 legs locked · 0 via-points")).toBeVisible({ timeout: 30_000 });
  // The summary can show before the stop list: read the order once both stops are there.
  await expect(page.getByRole("button", { name: /^Move POI at node \d+ up$/ })).toHaveCount(2);
  const [first, second] = (await stopOrder(page)) as [number, number];
  await press(page.getByRole("button", { name: `Lock the leg to POI at node ${second}` }));
  await expect(page.getByText("1 leg locked · 0 via-points")).toBeVisible();
  await press(page.getByRole("button", { name: "Add via-point" }).nth(1));
  await page.getByLabel("Search nodes").focus();
  await page.keyboard.type("15");
  await press(page.getByRole("button", { name: "node 15", exact: true }));
  await expect(page.getByText("1 leg locked · 1 via-point")).toBeVisible();
  await page.getByRole("checkbox", { name: "Stop at POI at node 12" }).focus();
  await page.keyboard.press("Space");
  await press(page.getByRole("button", { name: "Re-plan unlocked" }));
  await expect(page.getByRole("button", { name: "Move POI at node 12 up" })).toBeVisible({
    timeout: 60_000,
  });
  const order = await stopOrder(page);
  expect(order.indexOf(second)).toBe(order.indexOf(first) + 1);
  await expect(page.getByText("via node 15")).toBeVisible();
  await expect(page.getByText("1 leg locked · 1 via-point")).toBeVisible();
  // CUJ 3: the chain's head goes; the leg into the second stop unlocks, and undo restores it.
  await press(page.getByRole("button", { name: `Remove POI at node ${first}` }));
  await expect(
    page.getByText(
      `Leg into POI at node ${second} unlocked; its via-point at node 15 was removed.`,
    ),
  ).toBeVisible();
  await page.locator("body").focus();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(page.getByText("1 leg locked · 1 via-point")).toBeVisible();
  await press(page.getByRole("button", { name: "Compare with r1" }));
  const compare = page.getByRole("region", { name: "Compare with r1" });
  await expect(compare.getByText("Added: POI at node 12")).toBeVisible();
  for (const theme of ["Dark", "Light"] as const) {
    await useTheme(page, theme);
    await expectAccessible(page);
  }
  await page.keyboard.press("Escape");
  await expect(compare).toHaveCount(0);
  await press(page.getByRole("button", { name: "Publish r2" }));
  await expect(page.getByRole("heading", { name: "Pump round · r2" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText("Valid", { exact: true })).toBeVisible();

  // CUJ 2, B: an edge from home straight to node 3 changes the robot's own search on leg 1.
  await publishEdit(page, siteId, (doc) => ({
    ...doc,
    edges: [
      ...(doc["edges"] as unknown[]),
      { a: 0, b: 3, speed: null, blind: false, direction: "both", costFactor: null },
    ],
  }));
  await page.goto(`/routes/${siteId}`);
  await expect(page.getByText("Needs re-plan")).toBeVisible({ timeout: 120_000 });
  // The reason, on the version page.
  await page.getByRole("link", { name: "Pump round" }).click();
  // The latest version is r2 (F-17b's via-point publish above); its leg 1 is unchanged from r1.
  await page.getByRole("link", { name: "Published r2" }).click();
  await expect(
    page.getByText(/^Leg 1: the robot.s own search would leave the path/).first(),
  ).toBeVisible();
});
