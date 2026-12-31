// Synthetic test data (CLAUDE.md §5.2): the site, the robot and the zone of the
// stack run; the point cloud and graph are the real reduced fixture C.
/**
 * The map editor against the dev stack (F-15a plan item 37; CUJ 1): the tenant
 * admin imports fixture C at a site of its own, opens the editor, draws a
 * speed zone over the canvas, publishes (the worker's map.publish job), and
 * gives the published version to a robot at the site: the downloaded file
 * carries the platform's stamp and the robot's own next_node_id. F-15b (CUJ 1):
 * a POI added from a named node is published with the version. F-15d (CUJ 1–3):
 * capture settings set from the keyboard, a clamp warning, publish, and the
 * removal notice with undo. Axe in both themes on the editor.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { REPO_ROOT, statePath } from "../auth/stack";
import { expect, expectAccessible, test } from "../support/me";
import { registerRobots, seedTypedPoi } from "./support";

test.use({ storageState: statePath("tenantAdmin") });

const FIXTURES = join(REPO_ROOT, "packages/shared/fixtures/maps");
const CLOUD = join(FIXTURES, "site-c/cloud.pcd");
const GRAPH = join(FIXTURES, "site-c/graph.json");
const SITE = `Editor e2e ${Date.now().toString(36)}`;

async function useTheme(page: Page, label: "Dark" | "Light") {
  await page.getByRole("button", { name: /account menu for/ }).click();
  await page.getByRole("menuitemradio", { name: label }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", label.toLowerCase());
}

test("a tenant admin draws a speed zone, publishes, and gives the version to a robot", async ({
  page,
}) => {
  test.setTimeout(420_000);
  const [robot] = registerRobots(1, "EDT", { site: SITE });
  if (robot === undefined) throw new Error("no robot registered");

  await page.goto("/maps");
  await page.getByRole("combobox", { name: "Site" }).click();
  await page.getByRole("option", { name: SITE, exact: true }).click();
  await page.getByRole("button", { name: "Import map" }).click();
  const dialog = page.getByRole("dialog", { name: `Import a map at ${SITE}` });
  await dialog.getByLabel("Point cloud").setInputFiles(CLOUD);
  await dialog.getByLabel("Pose graph").setInputFiles(GRAPH);
  await dialog.getByRole("button", { name: "Import map" }).click();
  await expect(dialog.getByText("Map imported as version 1")).toBeVisible({ timeout: 120_000 });
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("img", { name: /Display grid of version 1/ })).toBeVisible({
    timeout: 120_000,
  });

  await page.getByRole("button", { name: "Edit map" }).click();
  await expect(page.getByText("You hold the draft", { exact: false })).toBeVisible();
  await expectAccessible(page);

  // A speed zone drawn as four clicks near the canvas's centre, closed on the first.
  await page.getByRole("button", { name: "Draw speed zone" }).click();
  await expect(page.getByRole("button", { name: "Draw speed zone" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  // The draw layer arrives with the next render; a click before it would be lost.
  await page.waitForTimeout(500);
  const canvas = page.getByRole("img", { name: /Map editor canvas/ });
  // The page is long: mouse clicks outside the viewport reach nothing.
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  if (box === null) throw new Error("no canvas");
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  for (const [dx, dy] of [
    [-40, -40],
    [40, -40],
    [40, 40],
    [-40, 40],
    [-40, -40],
  ] as const) {
    await page.mouse.click(cx + dx, cy + dy);
    await page.waitForTimeout(200);
  }
  await page.getByRole("tab", { name: /Zones/ }).click();
  await expect(page.getByRole("cell", { name: "Speed zone", exact: true })).toBeVisible();
  await expect(page.getByText("· saved", { exact: false })).toBeVisible({ timeout: 10_000 });

  // F-15b (CUJ 1): a POI from the robot's named node asset-01 (node 6 of fixture C).
  await page.getByRole("button", { name: "Add POIs from named nodes" }).click();
  const add = page.getByRole("dialog", { name: "Add POIs from named nodes" });
  await add.getByRole("checkbox", { name: "Add node 6 asset-01" }).click();
  await expectAccessible(page);
  await add.getByRole("button", { name: "Add 1 POI" }).click();
  await page.getByRole("tab", { name: /POIs/ }).click();
  await expect(page.getByRole("cell", { name: "asset-01", exact: true })).toBeVisible();
  await expect(page.getByText("· saved", { exact: false })).toBeVisible({ timeout: 10_000 });

  await page.getByRole("button", { name: "Publish to hand over" }).click();
  const publish = page.getByRole("dialog", { name: "Publish to hand over" });
  await expect(publish.getByText("What the robots get")).toBeVisible();
  await expectAccessible(page);
  await publish.getByRole("button", { name: "Publish to hand over" }).click();
  await expect(page.getByText("Published as version 2.", { exact: false })).toBeVisible({
    timeout: 120_000,
  });

  await useTheme(page, "Light");
  await expectAccessible(page);
  await useTheme(page, "Dark");

  await page.getByRole("button", { name: "Back to maps" }).click();
  await expect(page.getByRole("heading", { name: "Current map · version 2" })).toBeVisible();
  await expect(page.getByText("POIs", { exact: true }).locator("xpath=..")).toContainText("1");
  await page.getByRole("combobox", { name: "Robot" }).click();
  await page.getByRole("option", { name: robot.name }).click();
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download version 2 for the robot" }).click(),
  ]);
  expect(file.suggestedFilename()).toMatch(/^map-v2-.+\.json$/);
  const graph = JSON.parse(readFileSync(await file.path(), "utf8")) as {
    humanagi: { map_id: string; version_id: string };
    next_node_id: number;
  };
  expect(graph.humanagi.map_id).toMatch(/^[0-9a-f-]{36}$/);
  expect(graph.next_node_id).toBeGreaterThanOrEqual(1000);
  await expect(page.getByRole("heading", { name: "Version given to each robot" })).toBeVisible();
  await expectAccessible(page);
});

test("a tenant admin sets capture settings by keyboard, publishes, and undoes their removal (F-15d)", async ({
  page,
}) => {
  test.setTimeout(420_000);
  const site = `Settings e2e ${Date.now().toString(36)}`;
  const [robot] = registerRobots(1, "CST", { site, kits: true });
  if (robot === undefined) throw new Error("no robot registered");

  await page.goto("/maps");
  await page.getByRole("combobox", { name: "Site" }).click();
  await page.getByRole("option", { name: site, exact: true }).click();
  await page.getByRole("button", { name: "Import map" }).click();
  const dialog = page.getByRole("dialog", { name: `Import a map at ${site}` });
  await dialog.getByLabel("Point cloud").setInputFiles(CLOUD);
  await dialog.getByLabel("Pose graph").setInputFiles(GRAPH);
  await dialog.getByRole("button", { name: "Import map" }).click();
  await expect(dialog.getByText("Map imported as version 1")).toBeVisible({ timeout: 120_000 });
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("img", { name: /Display grid of version 1/ })).toBeVisible({
    timeout: 120_000,
  });
  // Node 6 of fixture C is the robot's named node asset-01.
  await seedTypedPoi(page, robot.siteId, 6, "Burner pipe");

  // From here on, keyboard only: each control is focused and pressed (F-15d G8).
  const press = async (target: ReturnType<Page["getByRole"]>, key = "Enter") => {
    await target.focus();
    await page.keyboard.press(key);
  };
  await page.goto(`/maps/${robot.siteId}/edit`);
  await expect(page.getByText("You hold the draft", { exact: false })).toBeVisible();
  await press(page.getByRole("tab", { name: /POIs/ }));
  await press(page.getByRole("button", { name: "Select POI" }));
  await expect(page.getByRole("heading", { name: "Capture settings" })).toBeVisible();

  const emissivity = page.getByLabel("Emissivity", { exact: true });
  await emissivity.focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("0.85");
  await page.keyboard.press("Enter");
  await expect(page.getByText("Changed from default (0.95)")).toBeVisible();
  const frames = page.getByLabel("Frames", { exact: true });
  await frames.focus();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("25");
  await page.keyboard.press("Enter");
  await expect(page.getByText(/the robot will use 20/).first()).toBeVisible();
  await expect(page.getByText("· saved", { exact: false })).toBeVisible({ timeout: 10_000 });
  await expectAccessible(page);
  await useTheme(page, "Light");
  await expectAccessible(page);
  await useTheme(page, "Dark");

  // The base is the published version 2, so the editor offers "Publish" (not "to hand over").
  await press(page.getByRole("button", { name: "Publish", exact: true }));
  const publish = page.getByRole("dialog", { name: "Publish the draft" });
  await press(publish.getByRole("button", { name: "Publish", exact: true }));
  await expect(page.getByText("Published as version 3.", { exact: false })).toBeVisible({
    timeout: 120_000,
  });

  await press(page.getByRole("tab", { name: /POIs/ }));
  await press(page.getByRole("button", { name: "Select POI" }));
  const thermal = page.getByRole("checkbox", { name: "Step 1 captures with thermal" });
  await thermal.focus();
  await page.keyboard.press("Space");
  const notice = page.getByText("Thermal capture settings removed. Undo brings them back.");
  await expect(notice).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).focus();
  await page.keyboard.press("Enter");
  await expect(notice).toHaveCount(0);
  await expect(page.getByText("Changed from default (0.95)")).toBeVisible();
});
