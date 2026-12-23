// Synthetic test data: invented sites, Maps, a route graph and positions for the
// live map's component tests (CLAUDE.md §5.2). No physics is asserted on them.
import { SITE_A, SITE_B } from "@humanagi/shared/access/fixtures";
import { FLEET_ROBOTS, SITE_NORTH as FLEET_NORTH } from "../../../fleet/fixtures/synthetic/fleet";

/** The access fixtures' sites, so the personas' grants apply: an operator sees Site A only. */
export const SITE_NORTH = SITE_A;
export const SITE_HQ = SITE_B;

export const MAP_NOW = "3a000000-0000-4000-8000-0000000000b1";
export const MAP_BEFORE = "3a000000-0000-4000-8000-0000000000b2";
const PERSON = "0e000000-0000-4000-8000-000000000001";

export const site = (id: string, name: string) => ({
  id,
  name,
  timezone: "Europe/Skopje",
  address: null,
  updatedAt: "2026-12-17T10:00:00.000Z",
});

/** Plant North sorts after HQ by name, so `/live-map` alone opens HQ. */
export const SITES = {
  items: [site(SITE_NORTH, "Plant North (synthetic)"), site(SITE_HQ, "HQ (synthetic)")],
  nextCursor: null,
};

const version = (number: number) => ({
  number,
  origin: "import",
  note: null,
  createdAt: "2026-12-20T08:00:00.000Z",
  createdBy: PERSON,
});

/**
 * Plant North's maps: Map 1 (version 1), replaced by Map 2 (version 2), which
 * became current `remappedHoursAgo` hours ago.
 */
export function mapList(remappedHoursAgo: number) {
  const remapped = new Date(Date.now() - remappedHoursAgo * 3_600_000).toISOString();
  return {
    currentMapId: MAP_NOW,
    periods: [
      { number: 1, mapId: MAP_BEFORE, currentFrom: "2026-12-01T08:00:00.000Z" },
      { number: 2, mapId: MAP_NOW, currentFrom: remapped },
    ],
    maps: [
      {
        id: MAP_NOW,
        robotMapId: null,
        robotGraphId: null,
        replacedBy: null,
        currentVersion: 2,
        versions: [version(2)],
      },
      {
        id: MAP_BEFORE,
        robotMapId: null,
        robotGraphId: null,
        replacedBy: MAP_NOW,
        currentVersion: 1,
        versions: [version(1)],
      },
    ],
  };
}

/** Version 2 without a grid: the map is drawn over a plain background. */
export const VERSION = {
  number: 2,
  mapId: MAP_NOW,
  origin: "import",
  madeCurrentFrom: null,
  graphHeader: { graphId: null, graphName: null, mapId: null, mapName: null, nextNodeId: null },
  warnings: [],
  base: { fileName: "plant-north.pcd", size: 1_200, sha256: "ab".repeat(32), points: 100 },
  grid: null,
  nodeCount: 2,
  edgeCount: 1,
  blindEdges: [],
  speedEdges: [],
};

export const GRAPH = {
  nodes: [
    { id: 0, name: null, x: 0, y: 0, z: 0, heading: 0, qw: 1, qx: 0, qy: 0, qz: 0, neighbors: [1] },
    { id: 1, name: null, x: 6, y: 0, z: 0, heading: 0, qw: 1, qx: 0, qy: 0, qz: 0, neighbors: [0] },
  ],
  edges: [{ a: 0, b: 1, lengthM: 6, blind: false, speed: null }],
};

export const NORTH_ROBOTS = FLEET_ROBOTS.filter((r) => r.siteId === FLEET_NORTH);
/** Q-05 (navigating) is on the Map; Q-01 is on the replaced Map; the rest have no position here. */
export const Q05 = NORTH_ROBOTS.find((r) => r.name === "Q-05")?.id ?? "";
export const Q01 = NORTH_ROBOTS.find((r) => r.name === "Q-01")?.id ?? "";

export function positions() {
  const now = Date.now();
  const latest = (over: Record<string, unknown>) => ({
    at: new Date(now - 2_000).toISOString(),
    frame: "map",
    x: 3.25,
    y: -1.5,
    heading: Math.PI / 2,
    confidence: 0.42,
    mapVersion: 0,
    basis: "assumed",
    onMap: true,
    ...over,
  });
  return {
    serverTime: new Date(now).toISOString(),
    from: new Date(now - 3_600_000).toISOString(),
    robots: NORTH_ROBOTS.map((r) => ({
      robotId: r.id,
      topSpeedMps: null,
      latest:
        r.id === Q05
          ? latest({})
          : r.id === Q01
            ? latest({
                mapVersion: 1,
                basis: "reported",
                onMap: false,
                reason: "replaced_map",
                reasonMapId: MAP_BEFORE,
              })
            : null,
      points:
        r.id === Q05
          ? { t: [3596, 3598], x: [3, 3.25], y: [-1.4, -1.5], h: [1.57, 1.57] }
          : { t: [], x: [], y: [], h: [] },
    })),
  };
}
