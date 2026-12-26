// Synthetic test data (CLAUDE.md §5.2): the site and the site manager of the
// stack run; the point cloud and graphs are the real reduced fixture C.
/**
 * The Maps page against the dev stack (F-13 plan P6): the site manager of the
 * global setup imports fixture C at "Maps e2e", sees it become current with
 * its warnings and display grid, exports both files byte for byte, sees C's
 * graph with its header on the same cloud switch the dialog to "Robot graph
 * only" (F-15a P5), publishes version 2 from the editor, and rolls back to
 * version 1 through the editor and publishes it as version 3; axe in both
 * themes.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { readPeople, REPO_ROOT, statePath } from "../auth/stack";
import { expect, expectAccessible, test } from "../support/me";

test.use({ storageState: statePath("siteManager") });

const FIXTURES = join(REPO_ROOT, "packages/shared/fixtures/maps");
const CLOUD = join(FIXTURES, "site-c/cloud.pcd");
const GRAPH = join(FIXTURES, "site-c/graph.json");
const GRAPH_HEADER = join(FIXTURES, "site-c-header/graph.json");

async function useTheme(page: Page, label: "Dark" | "Light") {
  await page.getByRole("button", { name: /account menu for/ }).click();
  await page.getByRole("menuitemradio", { name: label }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator("html")).toHaveAttribute("data-theme", label.toLowerCase());
}

async function importMap(page: Page, site: string, graph: string, version: number) {
  await page.getByRole("button", { name: "Import map" }).click();
  const dialog = page.getByRole("dialog", { name: `Import a map at ${site}` });
  await dialog.getByLabel("Point cloud").setInputFiles(CLOUD);
  await dialog.getByLabel("Pose graph").setInputFiles(graph);
  await dialog.getByRole("button", { name: "Import map" }).click();
  await expect(dialog.getByText(`Map imported as version ${version}`)).toBeVisible({
    timeout: 120_000,
  });
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(
    page.getByRole("heading", { name: `Current map · version ${version}` }),
  ).toBeVisible();
}

async function download(page: Page, button: string): Promise<{ bytes: Buffer; name: string }> {
  const [file] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: button }).click(),
  ]);
  return { bytes: readFileSync(await file.path()), name: file.suggestedFilename() };
}

test("a site manager imports a map, sees its grid, exports both files and rolls back to an earlier version", async ({
  page,
}) => {
  test.setTimeout(300_000);
  const { mapsSite } = readPeople();
  await page.goto("/maps");
  await page.getByRole("combobox", { name: "Site" }).click();
  await page.getByRole("option", { name: mapsSite, exact: true }).click();
  await expect(page.getByText(`${mapsSite} has no map yet.`, { exact: false })).toBeVisible();

  await importMap(page, mapsSite, GRAPH, 1);
  // The reduced fixture has no identity header (P1 build note).
  await expect(page.getByText("identity_missing")).toBeVisible();
  await expect(page.getByRole("img", { name: /Display grid of version 1/ })).toBeVisible({
    timeout: 120_000,
  });
  await expectAccessible(page);

  // Both exports are the files as uploaded, under their names.
  const graph = await download(page, "Export pose graph (for viewing)");
  expect(graph.name).toBe("graph.json");
  expect(graph.bytes.equals(readFileSync(GRAPH))).toBe(true);
  const cloud = await download(page, "Export point cloud");
  expect(cloud.name).toBe("cloud.pcd");
  expect(cloud.bytes.equals(readFileSync(CLOUD))).toBe(true);

  // C's graph with its header, on the same cloud: a robot's graph is reviewed, not imported.
  await page.getByRole("button", { name: "Import map" }).click();
  const dialog = page.getByRole("dialog", { name: `Import a map at ${mapsSite}` });
  await dialog.getByLabel("Point cloud").setInputFiles(CLOUD);
  await dialog.getByLabel("Pose graph").setInputFiles(GRAPH_HEADER);
  await dialog.getByRole("button", { name: "Import map" }).click();
  await expect(dialog.getByText("This point cloud is the current map's")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Robot graph only" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expectAccessible(page);
  await dialog.getByRole("button", { name: "Cancel" }).click();

  // Version 2 is published from the editor.
  await page.getByRole("button", { name: "Edit map" }).click();
  await expect(page.getByText("You hold the draft · version 1", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Publish to hand over" }).click();
  const first = page.getByRole("dialog", { name: "Publish to hand over" });
  await first.getByRole("button", { name: "Publish to hand over" }).click();
  await expect(page.getByText("Published as version 2.", { exact: false })).toBeVisible({
    timeout: 120_000,
  });
  await page.getByRole("button", { name: "Back to maps" }).click();
  await expect(page.getByRole("heading", { name: "Current map · version 2" })).toBeVisible();

  // F-15a: version 1 rolled back through the editor and published as version 3.
  await page.getByRole("button", { name: "Roll back to version 1" }).click();
  await page.getByRole("button", { name: "Load version 1" }).click();
  await expect(
    page.getByText("You hold the draft · version 1 (rolled back)", { exact: false }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Publish to hand over" }).click();
  const publish = page.getByRole("dialog", { name: "Publish to hand over" });
  await publish.getByRole("button", { name: "Publish to hand over" }).click();
  await expect(page.getByText("Published as version 3.", { exact: false })).toBeVisible({
    timeout: 120_000,
  });
  await page.getByRole("button", { name: "Back to maps" }).click();
  await expect(page.getByRole("heading", { name: "Current map · version 3" })).toBeVisible();

  await expectAccessible(page);
  await useTheme(page, "Light");
  await expectAccessible(page);
  await useTheme(page, "Dark");
});
