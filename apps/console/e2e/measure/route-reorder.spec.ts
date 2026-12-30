// Synthetic test data (CLAUDE.md §5.2): the site, the POIs and the route of the stack run; the
// point cloud and graph are the real reduced fixture C (input 5).
/**
 * The planner's reorder time (F-17a plan item 22), against the dev stack: a route of four POIs
 * on fixture C, reordered 20 times by its move-down buttons; each time is read from the page's
 * `route-reorder-start` and `route-reorder-end` marks; F-17b adds a via-point edit, timed with
 * `route-edit-start` and `route-edit-end`. Neither sets a threshold: each median is logged, and a person records it in the design's "Build notes" as a regression baseline. Run
 * with `pnpm --filter @humanagi/console test:measure`.
 */
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { readPeople, REPO_ROOT, sql, statePath } from "../auth/stack";
import { registerRobots, seedPois } from "../fleet/support";

test.use({ storageState: statePath("siteManager") });

const SITE = `Reorder measure ${Date.now().toString(36)}`;
const RUNS = 20;

test.beforeAll(() => {
  registerRobots(1, "RRM", { site: SITE });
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

test("logs the median time from a reorder to the redrawn route", async ({ page }) => {
  test.setTimeout(600_000);
  await page.goto("/maps");
  await page.getByRole("combobox", { name: "Site" }).click();
  await page.getByRole("option", { name: SITE, exact: true }).click();
  await page.getByRole("button", { name: "Import map" }).click();
  const dialog = page.getByRole("dialog", { name: `Import a map at ${SITE}` });
  const fixtures = join(REPO_ROOT, "packages/shared/fixtures/maps/site-c");
  await dialog.getByLabel("Point cloud").setInputFiles(join(fixtures, "cloud.pcd"));
  await dialog.getByLabel("Pose graph").setInputFiles(join(fixtures, "graph.json"));
  await dialog.getByRole("button", { name: "Import map" }).click();
  await expect(dialog.getByText("Map imported as version 1")).toBeVisible({ timeout: 120_000 });
  await dialog.getByRole("button", { name: "Done" }).click();
  const siteId = /\/maps\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? "";
  const nodes = [5, 9, 12, 15];
  await seedPois(page, siteId, nodes);

  await page.goto(`/routes/${siteId}`);
  await page.getByLabel("New route name").fill("Measure round");
  await page.getByRole("button", { name: "New route" }).click();
  await page.getByRole("combobox", { name: "Start dock" }).click();
  await page.getByRole("option", { name: "Node 0 · home" }).click();
  await page.getByRole("combobox", { name: "End dock" }).click();
  await page.getByRole("option", { name: "Node 0 · home" }).click();
  for (const n of nodes)
    await page.getByRole("checkbox", { name: `Stop at POI at node ${n}` }).click();
  await expect(
    page.getByRole("button", { name: /^Move POI at node \d+ down$/ }).first(),
  ).toBeVisible();

  const times: number[] = [];
  for (let i = 0; i < RUNS; i += 1) {
    await page.evaluate(() => performance.clearMarks());
    await page
      .getByRole("button", { name: /^Move POI at node \d+ down$/ })
      .first()
      .click();
    await page.waitForFunction(() => performance.getEntriesByName("route-reorder-end").length > 0, {
      timeout: 30_000,
    });
    times.push(
      await page.evaluate(() => {
        const start = performance.getEntriesByName("route-reorder-start")[0]?.startTime ?? 0;
        const end = performance.getEntriesByName("route-reorder-end")[0]?.startTime ?? 0;
        return end - start;
      }),
    );
  }
  times.sort((a, b) => a - b);
  const median = times[Math.floor(times.length / 2)] ?? 0;
  console.log(
    `route reorder: median ${median.toFixed(0)} ms over ${RUNS} (min ${times[0]?.toFixed(0)}, max ${times.at(-1)?.toFixed(0)})`,
  );
  expect(times).toHaveLength(RUNS);

  // F-17b (plan item 24): a via-point edit, from the click to the redrawn route, read from the
  // `route-edit-start` and `route-edit-end` marks: add node 15 to the first leg, then remove it.
  const edits: number[] = [];
  const timed = async (action: () => Promise<void>) => {
    await page.evaluate(() => performance.clearMarks());
    await action();
    await page.waitForFunction(() => performance.getEntriesByName("route-edit-end").length > 0, {
      timeout: 30_000,
    });
    edits.push(
      await page.evaluate(() => {
        const start = performance.getEntriesByName("route-edit-start")[0]?.startTime ?? 0;
        const end = performance.getEntriesByName("route-edit-end")[0]?.startTime ?? 0;
        return end - start;
      }),
    );
  };
  for (let i = 0; i < RUNS / 2; i += 1) {
    await timed(async () => {
      await page.getByRole("button", { name: "Add via-point" }).first().click();
      await page.getByLabel("Search nodes").fill("15");
      await page.getByRole("button", { name: "node 15", exact: true }).click();
    });
    await timed(async () => {
      await page.getByRole("button", { name: /^Remove via-point node 15/ }).click();
    });
  }
  edits.sort((a, b) => a - b);
  const editMedian = edits[Math.floor(edits.length / 2)] ?? 0;
  console.log(
    `via-point edit: median ${editMedian.toFixed(0)} ms over ${edits.length} (min ${edits[0]?.toFixed(0)}, max ${edits.at(-1)?.toFixed(0)})`,
  );
  expect(edits).toHaveLength(RUNS);
});
