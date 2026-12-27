// Synthetic test data: not real maps, files or hashes (CLAUDE.md §5.2). UI data
// for the Maps page tests; no physics is asserted on it.
import { SITE_A, SITE_B } from "@humanagi/shared/access/fixtures";
import type { SensorPlatformTypeView } from "@humanagi/shared/maps/editor";

export { SITE_A, SITE_B };

export const MAP_CURRENT = "3a000000-0000-4000-8000-000000000001";
export const MAP_OLD = "3a000000-0000-4000-8000-000000000002";
export const IMPORT_ID = "1c000000-0000-4000-8000-000000000001";
export const PERSON = "0e000000-0000-4000-8000-000000000001";

export const site = (id: string, name: string) => ({
  id,
  name,
  timezone: "Europe/Skopje",
  address: null,
  updatedAt: "2026-12-17T10:00:00.000Z",
});

export const SITES = {
  items: [site(SITE_A, "Plant North"), site(SITE_B, "Plant South")],
  nextCursor: null,
};

export const MAP_LIST = {
  currentMapId: MAP_CURRENT,
  maps: [
    {
      id: MAP_CURRENT,
      robotMapId: "6d000000-0000-4000-8000-000000000001",
      robotGraphId: null,
      replacedBy: null,
      currentVersion: 2,
      versions: [
        {
          number: 2,
          origin: "import",
          note: null,
          createdAt: "2026-12-23T09:00:00.000Z",
          createdBy: PERSON,
        },
      ],
    },
    {
      id: MAP_OLD,
      robotMapId: null,
      robotGraphId: null,
      replacedBy: MAP_CURRENT,
      currentVersion: 1,
      versions: [
        {
          number: 1,
          origin: "import",
          note: null,
          createdAt: "2026-12-22T08:30:00.000Z",
          createdBy: PERSON,
        },
      ],
    },
  ],
};

export const VERSION_2 = {
  number: 2,
  mapId: MAP_CURRENT,
  origin: "import",
  madeCurrentFrom: null,
  graphHeader: { graphId: null, graphName: null, mapId: null, mapName: null, nextNodeId: null },
  warnings: [
    {
      code: "identity_missing",
      detail:
        "The platform can't check that this graph belongs to this map; it relies on the point cloud's hash.",
    },
    { code: "graph_islands", detail: "The graph has 2 separate parts.", nodes: [12, 13] },
  ],
  base: { fileName: "plant-north.pcd", size: 1_666_758, sha256: "ab".repeat(32), points: 138_882 },
  grid: {
    state: "ready",
    warnings: [],
    // A data URL: the test opens no object storage.
    url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==",
    width: 1743,
    height: 2379,
    resolutionM: 0.05,
    originX: -25.2,
    originY: -40.4,
  },
  nodeCount: 38,
  edgeCount: 48,
  blindEdges: [{ a: 0, b: 1 }],
  speedEdges: [{ a: 1, b: 2, speed: 0.5 }],
};

/** A synthetic PCD v0.7 binary x y z file with `points` points (zeros). */
export function pcdFile(points = 4, name = "plant-north.pcd", promise = points): File {
  const header = [
    "# .PCD v0.7 - synthetic",
    "VERSION 0.7",
    "FIELDS x y z",
    "SIZE 4 4 4",
    "TYPE F F F",
    "COUNT 1 1 1",
    `WIDTH ${promise}`,
    "HEIGHT 1",
    "VIEWPOINT 0 0 0 1 0 0 0",
    `POINTS ${promise}`,
    "DATA binary",
    "",
  ].join("\n");
  return new File([header, new Uint8Array(points * 12)], name);
}

export function graphFile(name = "plant-north.json"): File {
  return new File([JSON.stringify({ graph: [] })], name, { type: "application/json" });
}

/** F-15b: the A2-W kit as `GET …/sensor-platform-types` serves it (limits from its descriptor; mounts unconfirmed). */
export const A2W_KIT: SensorPlatformTypeView = {
  id: "humanagi.a2w-inspection-kit",
  major: 1,
  version: "1.0",
  held: true,
  slots: ["thermal", "acoustic", "ultrasonic", "visual"].map((slot) => ({
    slot,
    mountParent: null,
    mountConfirmed: false,
  })),
  gimbal: {
    id: "iqr.ptu-2",
    pan: { minDeg: -60, maxDeg: 60, confirmed: true },
    tilt: { minDeg: -60, maxDeg: 60, confirmed: true },
  },
  robotModels: ["A2-W"],
};
