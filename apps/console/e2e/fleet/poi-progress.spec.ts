// Synthetic test data (CLAUDE.md §5.2): the site, the robots, the POIs, the route, the map
// registry, the skip reason and the capture bytes of the stack run; the point cloud and graph
// are the real reduced fixture C (packages/shared/fixtures/maps/site-c-header), its map and graph IDs
// replaced with synthetic ones.
/**
 * POI progress against the dev stack (F-18b plan P3, item 29): fixture C at a site of its own,
 * a POI typed with the A2-W kit that captures with `thermal` on node 5 and an untyped POI on
 * node 9, and the route 0 → 5 → 9 → 0 published as r1. The route is dispatched through the API
 * to a simulated robot that takes deliveries and uploads what it captures at stop `measure`
 * steps (MissionUploads); a script skip is recorded for the POI on node 9. The run page then
 * shows the first POI Uploaded and the second Skipped with the robot's reason, "POI 2 of 2",
 * and the robot dashboard's panel shows the same run. Axe in both themes.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import {
  ingestClient,
  loadSigningKey,
  MemoryFileStore,
  MissionUploads,
  ScriptUploads,
  Uploader,
  type SimRobot,
} from "@humanagi/robot-sim";
import { REPO_ROOT, statePath } from "../auth/stack";
import { expect, expectAccessible, test, THEMES } from "../support/me";
import {
  apiCall,
  INGEST_TARGET,
  publishEdit,
  registerRobots,
  robotFiles,
  simRobot,
  untilIngestAccepts,
  type Registered,
} from "./support";

test.use({ storageState: statePath("tenantAdmin") });

const FIXTURES = join(REPO_ROOT, "packages/shared/fixtures/maps");
const SIGNING_KEY = join(REPO_ROOT, "deploy/compose/certs/api-signing/signing-key.pub");
const SITE = `POI progress e2e ${Date.now().toString(36)}`;
const PUMP_NODE = 5;
const TANK_NODE = 9;

let robot: Registered;
let sim: SimRobot | undefined;
let uploader: Uploader | undefined;

test.beforeAll(() => {
  // Two robots, so the first gets a sensor kit (--kits skips the last).
  const registered = registerRobots(2, "POI", { site: SITE, kits: true });
  const first = registered[0];
  if (first === undefined) throw new Error("no robot registered");
  robot = first;
});

test.afterAll(async () => {
  await sim?.stop();
  await uploader?.stop();
});

/** A leg from the stored travel tables, once the worker has built them. */
async function leg(page: Page, siteId: string, version: number, from: number, to: number) {
  for (let i = 0; i < 240; i += 1) {
    const res = await apiCall<Record<string, unknown>>(
      page,
      "GET",
      `/v1/sites/${siteId}/map-versions/${version}/route-leg?from=${from}&to=${to}`,
    );
    if (res.status === 200) {
      const { nodes, anchors, hops, lengthM, timeS } = res.body;
      return { from, to, nodes, anchors, hops, lengthM, timeS };
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`the travel tables of version ${version} are not ready`);
}

test("a dispatched run's POIs show Uploaded and Skipped as the robot uploads", async ({
  page,
}, testInfo) => {
  test.setTimeout(480_000);
  // Fixture C's graph with an identity of its own (synthetic IDs), so this site's Map is not
  // refused as another site's when other specs import fixture C into the same tenant.
  const graph = JSON.parse(
    readFileSync(join(FIXTURES, "site-c-header/graph.json"), "utf8"),
  ) as Record<string, unknown>;
  const graphFile = testInfo.outputPath("graph.json");
  writeFileSync(
    graphFile,
    JSON.stringify({ ...graph, map_id: crypto.randomUUID(), graph_id: crypto.randomUUID() }),
  );

  // Fixture C with its identity header, at a site of its own.
  await page.goto("/maps");
  await page.getByRole("combobox", { name: "Site" }).click();
  await page.getByRole("option", { name: SITE, exact: true }).click();
  await page.getByRole("button", { name: "Import map" }).click();
  const importDialog = page.getByRole("dialog", { name: `Import a map at ${SITE}` });
  await importDialog.getByLabel("Point cloud").setInputFiles(join(FIXTURES, "site-c/cloud.pcd"));
  await importDialog.getByLabel("Pose graph").setInputFiles(graphFile);
  await importDialog.getByRole("button", { name: "Import map" }).click();
  await expect(importDialog.getByText("Map imported as version 1")).toBeVisible({
    timeout: 120_000,
  });
  await importDialog.getByRole("button", { name: "Done" }).click();
  const siteId = /\/maps\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? "";
  expect(siteId).not.toBe("");
  const pumpId = crypto.randomUUID();
  const tankId = crypto.randomUUID();
  const version = await publishEdit(page, siteId, (doc) => ({
    ...doc,
    pois: [
      ...doc.pois,
      {
        id: pumpId,
        nodeId: PUMP_NODE,
        name: "Pump P-5",
        sensorPlatformType: { id: "humanagi.a2w-inspection-kit", major: 1 },
        aim: [{ capture: ["thermal"] }],
        tasks: {},
      },
      {
        id: tankId,
        nodeId: TANK_NODE,
        name: "Tank T-9",
        sensorPlatformType: null,
        aim: [],
        tasks: {},
      },
    ],
  }));
  const maps = await apiCall<{
    currentMapId: string;
    maps: { id: string; robotMapId: string | null }[];
  }>(page, "GET", `/v1/sites/${siteId}/maps`);
  const robotMapId = maps.body.maps.find((m) => m.id === maps.body.currentMapId)?.robotMapId;
  expect(robotMapId).toBeTruthy();

  // The route 0 → 5 → 9 → 0, published as r1 for A2-W robots.
  const created = await apiCall<{ id: string }>(page, "POST", `/v1/sites/${siteId}/routes`, {
    name: "Progress round",
  });
  const routeId = created.body.id;
  const draft = await apiCall<{ revision: number; fencing: number }>(
    page,
    "POST",
    `/v1/sites/${siteId}/routes/${routeId}/draft`,
  );
  const items = [
    await leg(page, siteId, version, 0, PUMP_NODE),
    await leg(page, siteId, version, PUMP_NODE, TANK_NODE),
    await leg(page, siteId, version, TANK_NODE, 0),
  ];
  const saved = await apiCall(page, "PUT", `/v1/sites/${siteId}/routes/${routeId}/draft`, {
    revision: draft.body.revision,
    fencing: draft.body.fencing,
    document: {
      robotModel: "A2-W",
      startNode: 0,
      endNode: 0,
      stops: [{ poiId: pumpId }, { poiId: tankId }],
      plan: null,
      legs: { versionNumber: version, items },
    },
  });
  expect(saved.status).toBe(200);
  const published = await apiCall(
    page,
    "POST",
    `/v1/sites/${siteId}/routes/${routeId}/draft/publish`,
    { fencing: draft.body.fencing },
  );
  expect(published.status).toBe(201);

  // The simulated robot: the dev key, the Map in its registry, ingest; its captures upload.
  await untilIngestAccepts(robot);
  uploader = new Uploader({
    target: INGEST_TARGET,
    ...robotFiles(robot),
    store: new MemoryFileStore(),
    log: () => undefined,
  });
  const uploads = new ScriptUploads(uploader);
  const missionUploads = new MissionUploads(uploads);
  sim = simRobot(robot, {
    waypointMs: 1_500,
    captureMs: 500,
    delivery: {
      keys: loadSigningKey(readFileSync(SIGNING_KEY, "utf8")),
      registry: [{ mapId: robotMapId ?? "", pcdFile: "site-c.pcd", pcdDir: "/home/unitree/map" }],
      ingest: () => ingestClient(INGEST_TARGET, robotFiles(robot)),
    },
    onCaptures: (runId, captures) => missionUploads.captured(runId, captures),
    onRunClosed: (runId) => missionUploads.closed(runId),
  });
  await sim.start();

  // Dispatch r1 through the API once the check sees the robot online and ready.
  let refusals: unknown[] = [];
  for (let i = 0; i < 60; i += 1) {
    const check = await apiCall<{ refusals: unknown[] }>(
      page,
      "GET",
      `/v1/sites/${siteId}/routes/${routeId}/versions/1/dispatch-check?robotId=${robot.robotId}`,
    );
    refusals = check.body.refusals;
    if (check.status === 200 && refusals.length === 0) break;
    await page.waitForTimeout(2_000);
  }
  expect(refusals).toEqual([]);
  const dispatched = await apiCall<{ runId: string }>(
    page,
    "POST",
    `/v1/sites/${siteId}/routes/${routeId}/versions/1/dispatches`,
    { robotId: robot.robotId, requestId: crypto.randomUUID() },
  );
  expect(dispatched.status).toBe(202);
  const runId = dispatched.body.runId;
  // The robot records a skip for the POI on node 9, with its reason (rule 6).
  uploads.uploader.skip(runId, {
    skipId: "skip-tank",
    poi: `poi:${tankId}`,
    slot: "visual",
    reason: "Path blocked (synthetic)",
  });

  await page.goto(`/routes/${siteId}/runs/${runId}`);
  const section = page.getByRole("region", { name: "Points of interest" });
  await expect(section.getByText("Tank T-9")).toBeVisible();
  await expect(section.getByText("Skipped")).toBeVisible({ timeout: 60_000 });
  await expect(section.getByText("Path blocked (synthetic)")).toBeVisible();
  await expect(section.getByText("Uploaded")).toBeVisible({ timeout: 180_000 });
  await expect(section.getByText("Waiting for analysis")).toBeVisible();
  await expect(section.getByText(/POI\s*2\s*of\s*2/)).toBeVisible();
  for (const theme of THEMES) {
    await page.evaluate((t) => {
      document.documentElement.dataset["theme"] = t;
    }, theme);
    await expectAccessible(page);
  }

  // The robot dashboard's panel shows the same run.
  await page.goto(`/fleet/${robot.robotId}`);
  await expect(page.getByRole("link", { name: "Progress round · r1" })).toBeVisible();
  await expect(page.getByText("Pump P-5")).toBeVisible();
});
