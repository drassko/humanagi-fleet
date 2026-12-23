// Synthetic test data (CLAUDE.md §5.2): the persona, site and Map ids; the
// route graph is the real fixture site A (input 5).
/**
 * The live map on the Nginx image under its production headers (F-14a plan
 * item 53; Technical Plan §7): with the api answered here (site A's real graph,
 * the grid still pending, no robots), deck.gl starts its WebGL2 canvas (the
 * test fails on the no-WebGL2 message) and no Content Security Policy
 * violation is reported. CI's Chromium draws WebGL2 through SwiftShader.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { checkPoseGraph } from "@humanagi/shared/maps";
import { SITE_A } from "@humanagi/shared/access/fixtures";
import { answerMe, expect, test, watchPage } from "../support/me";
import { answerPeopleApi } from "../support/people";

const MAP = "3a000000-0000-4000-8000-0000000000c1";
const GRAPH_FILE = join(
  import.meta.dirname,
  "../../../../packages/shared/fixtures/maps/site-a/graph.json",
);

/** Site A's graph in the shape `GET …/map-versions/{n}/graph` answers. */
function graphAnswer() {
  const checked = checkPoseGraph(readFileSync(GRAPH_FILE));
  if (!checked.ok) throw new Error("fixture site A is refused");
  return {
    nodes: checked.rows.nodes.map((n) => ({
      id: n.node_id,
      name: n.name,
      x: n.x,
      y: n.y,
      z: n.z,
      heading: 0,
      qw: n.q_w,
      qx: n.q_x,
      qy: n.q_y,
      qz: n.q_z,
      neighbors: n.neighbors,
    })),
    edges: checked.rows.edges.map((e) => ({
      a: e.node_a,
      b: e.node_b,
      lengthM: e.length_m,
      blind: e.blind,
      speed: e.speed,
    })),
  };
}

test("the live map draws with deck.gl under the production policy", async ({ page, baseURL }) => {
  const watch = await watchPage(page, new URL(baseURL ?? "").origin);
  await answerMe(page, "tenant-admin");
  await answerPeopleApi(page);
  const site = `**/v1/sites/${SITE_A}`;
  await page.route("**/v1/fleet?*", (route) =>
    route.fulfill({
      json: { serverTime: new Date().toISOString(), sites: [], robots: [], truncated: false },
    }),
  );
  await page.route(`${site}/maps`, (route) =>
    route.fulfill({
      json: {
        currentMapId: MAP,
        periods: [{ number: 1, mapId: MAP, currentFrom: "2026-12-20T08:00:00.000Z" }],
        maps: [
          {
            id: MAP,
            robotMapId: null,
            robotGraphId: null,
            replacedBy: null,
            currentVersion: 1,
            versions: [
              {
                number: 1,
                origin: "import",
                note: null,
                createdAt: "2026-12-20T08:00:00.000Z",
                createdBy: "0e000000-0000-4000-8000-000000000001",
              },
            ],
          },
        ],
      },
    }),
  );
  await page.route(`${site}/map-versions/1`, (route) =>
    route.fulfill({
      json: {
        number: 1,
        mapId: MAP,
        origin: "import",
        madeCurrentFrom: null,
        graphHeader: {
          graphId: null,
          graphName: null,
          mapId: null,
          mapName: null,
          nextNodeId: null,
        },
        warnings: [],
        base: { fileName: "cloud.pcd", size: 1, sha256: "ab".repeat(32), points: 1 },
        grid: {
          state: "pending",
          warnings: [],
          url: null,
          width: null,
          height: null,
          resolutionM: null,
          originX: null,
          originY: null,
        },
        nodeCount: 0,
        edgeCount: 0,
        blindEdges: [],
        speedEdges: [],
      },
    }),
  );
  await page.route(`${site}/map-versions/1/graph`, (route) =>
    route.fulfill({ json: graphAnswer() }),
  );

  await page.goto(`/live-map?site=${SITE_A}`);
  const map = page.getByRole("img", { name: /^Live map of / });
  await expect(map).toBeVisible();
  await expect(map.locator("canvas")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText("This device cannot draw the map", { exact: false })).toHaveCount(0);
  await expect(
    page.getByText("The map's grid is still being prepared", { exact: false }),
  ).toBeVisible();

  expect(await watch.violations()).toEqual([]);
  expect(watch.otherOrigins).toEqual([]);
});
