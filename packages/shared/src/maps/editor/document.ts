/**
 * The draft document (F-15a design §3, plan item 11): one model for the
 * editor, the api, the publish commit and the tests. Browser-safe: it imports
 * only `../constants.ts`, never the ajv-loading `../index.ts`; its validator
 * is generated ahead of time (`validators.gen.ts`, `gen:validators`).
 */
import type { ExtraKeys, RouteRows } from "../constants.js";

export type ZSource = "robot" | "ground_index";
export type Direction = "both" | "a_to_b" | "b_to_a";
export type ZoneKind = "wall" | "no_go" | "speed";

export interface DocNode {
  id: number;
  name: string | null;
  /** Map frame, metres; z is the robot's own height above the ground (as it records it). */
  x: number;
  y: number;
  z: number;
  zSource: ZSource;
  qW: number;
  qX: number;
  qY: number;
  qZ: number;
  /** An extra dock (F15a-D19); node 0 is always the recovery home and needs no flag. */
  dock: boolean;
}

/** An undirected edge, `a < b`; `direction` and `costFactor` are planning-only (F15a-D4). */
export interface DocEdge {
  a: number;
  b: number;
  /** The authored speed, m/s; null for the robot's default. */
  speed: number | null;
  blind: boolean;
  direction: Direction;
  costFactor: number | null;
}

export interface LineString {
  type: "LineString";
  coordinates: [number, number][];
}
export interface Polygon {
  type: "Polygon";
  /** One outer ring, closed (first point repeated last). */
  coordinates: [number, number][][];
}

export interface DocZone {
  /** Stable across versions (F15a-D3). */
  id: string;
  kind: ZoneKind;
  /** A LineString for a wall, a Polygon otherwise; map frame, metres. */
  geometry: LineString | Polygon;
  /** Speed zones only, m/s. */
  speedLimitMps: number | null;
  /** The optional height band; null means all heights (F15a-D17). */
  zMin: number | null;
  zMax: number | null;
  name: string | null;
}

export interface DocNote {
  id: string;
  x: number;
  y: number;
  text: string;
}

/** One step of a POI's aim (F-15b TP §3), in the stored frame of ADR-0057. */
export interface AimStep {
  /** Whole-robot pitch, degrees, positive nose-down. */
  bodyPitchDeg?: number;
  /** Gimbal angles, degrees: pan positive turns clockwise seen from above, tilt positive looks up. */
  gimbal?: { panDeg: number; tiltDeg: number };
  /** The slots that capture in this position (slot names of the sensor platform type). */
  capture: string[];
}

/** A point of interest (F-15b TP §2): one asset at one route node, with its aim. */
export interface DocPoi {
  /** `poi_id`: stable across versions, one site's. */
  id: string;
  nodeId: number;
  name: string;
  sensorPlatformType: { id: string; major: number } | null;
  aim: AimStep[];
  /** F-15d: changed capture settings per capturing slot (only slots with a changed value). */
  tasks: Record<string, DocTask>;
}

/** A capture setting value (F-15d TP §2). */
export type TaskValue = string | number | boolean | null;

/** One capturing slot's changed capture settings (F-15d TP §2). */
export interface DocTask {
  /** The slot's sensor type's POI action. */
  action: string;
  /** Changed values only; a value equal to the descriptor default is never stored. */
  params: Record<string, TaskValue>;
}

/** One capturing slot's entry in a published version (F-15d TP §3). */
export interface VersionTask {
  action: string;
  /** The draft's changed values. */
  params: Record<string, TaskValue>;
  /** Every parameter of the action (without run-level ones), defaults where unchanged. */
  effective: Record<string, TaskValue>;
  /** The descriptor version the effective values were built from (`major.minor`). */
  sensorType: { id: string; version: string };
}

export interface DocHeader {
  mapId: string | null;
  mapName: string | null;
  graphId: string | null;
  graphName: string | null;
}

export interface MapDocument {
  nodes: DocNode[];
  edges: DocEdge[];
  zones: DocZone[];
  notes: DocNote[];
  /** F-15b: points of interest, at most one per node. */
  pois: DocPoi[];
  settings: { assumedRobotSpeedMps: number };
  /** The robot file's unknown top-level keys, in order (F15a-D18). */
  extraKeys: ExtraKeys;
  header: DocHeader;
}

/** The version read a draft opens from (`GET …/map-versions/{n}/graph`, plan item 6). */
export interface VersionGraphInput {
  nodes: {
    id: number;
    name: string | null;
    x: number;
    y: number;
    z: number;
    qw: number;
    qx: number;
    qy: number;
    qz: number;
    dock: boolean;
    zSource: ZSource;
  }[];
  edges: {
    a: number;
    b: number;
    blind: boolean;
    speed: number | null;
    direction: Direction;
    costFactor: number | null;
  }[];
  settings: { assumedRobotSpeedMps: number };
  header: DocHeader;
  extraKeys: ExtraKeys | null;
}

/** A version's zones and notes, as `GET …/zones` and `…/notes` return them. */
export interface VersionLayersInput {
  zones: DocZone[];
  notes: DocNote[];
  /** F-15b: the version's placements, as `GET …/map-versions/{n}/pois` returns them. */
  pois?: VersionPoi[];
}

/** A placement as the pois read returns it (F-15b TP §8). */
export interface VersionPoi {
  poiId: string;
  nodeId: number;
  name: string;
  sensorPlatformType: { id: string; major: number } | null;
  aim: AimStep[];
  /** F-15d: one entry per capturing slot (none for versions published before F-15d). */
  tasks: Record<string, VersionTask>;
}

const poiFromVersion = (p: VersionPoi): DocPoi => ({
  id: p.poiId,
  nodeId: p.nodeId,
  name: p.name,
  sensorPlatformType: p.sensorPlatformType === null ? null : { ...p.sensorPlatformType },
  aim: p.aim.map((step) => structuredClone(step)),
  // F-15d (TP §3): the draft keeps intent only, the changed values.
  tasks: Object.fromEntries(
    Object.entries(p.tasks ?? {})
      .filter(([, t]) => Object.keys(t.params).length > 0)
      .map(([slot, t]) => [slot, { action: t.action, params: { ...t.params } }]),
  ),
});

/** A document as stored before F-15b (no `pois`) or F-15d (POIs without `tasks`). */
export type StoredDocument = Omit<MapDocument, "pois"> & {
  pois?: (Omit<DocPoi, "tasks"> & { tasks?: DocPoi["tasks"] })[];
};

/**
 * A stored document upgraded to the current shape: `pois` added (F-15b plan
 * item 3) and `tasks: {}` added to every POI without one (F-15d TP §2).
 */
export function upgradeDocument(doc: StoredDocument | MapDocument): MapDocument {
  const pois = Array.isArray(doc.pois) ? doc.pois : [];
  if (Array.isArray(doc.pois) && pois.every((p) => p.tasks !== undefined)) {
    return doc as MapDocument;
  }
  return { ...doc, pois: pois.map((p) => ({ ...p, tasks: p.tasks ?? {} })) };
}

export const DEFAULT_SETTINGS = { assumedRobotSpeedMps: 0.5 } as const;

const byId = <T extends { id: number }>(a: T, b: T) => a.id - b.id;
const byEdge = (e: DocEdge, f: DocEdge) => e.a - f.a || e.b - f.b;

/** A document from a stored version (plan item 11). Refuses a version without its stored keys. */
export function fromVersion(graph: VersionGraphInput, layers: VersionLayersInput): MapDocument {
  if (graph.extraKeys === null) {
    throw new Error("the version's unknown keys aren't stored yet (draft-not-ready)");
  }
  return {
    nodes: graph.nodes
      .map((n) => ({
        id: n.id,
        name: n.name,
        x: n.x,
        y: n.y,
        z: n.z,
        zSource: n.zSource,
        qW: n.qw,
        qX: n.qx,
        qY: n.qy,
        qZ: n.qz,
        dock: n.dock,
      }))
      .sort(byId),
    edges: graph.edges
      .map((e) => ({
        a: e.a,
        b: e.b,
        speed: e.speed,
        blind: e.blind,
        direction: e.direction,
        costFactor: e.costFactor,
      }))
      .sort(byEdge),
    zones: layers.zones.map((z) => ({ ...z })),
    notes: layers.notes.map((n) => ({ ...n })),
    pois: (layers.pois ?? []).map(poiFromVersion),
    settings: { ...graph.settings },
    extraKeys: graph.extraKeys.map(([k, v]) => [k, v]),
    header: { ...graph.header },
  };
}

/**
 * A document from a robot's parsed graph file (its route rows, header and
 * unknown keys), for comparing a robot review (plan item 17). Every node is
 * the robot's own (`zSource: robot`); no docks, zones or notes.
 */
export function fromRouteRows(
  rows: RouteRows,
  header: DocHeader,
  extraKeys: ExtraKeys,
  settings: { assumedRobotSpeedMps: number } = DEFAULT_SETTINGS,
): MapDocument {
  return {
    nodes: rows.nodes
      .map((n) => ({
        id: n.node_id,
        name: n.name,
        x: n.x,
        y: n.y,
        z: n.z,
        zSource: "robot" as const,
        qW: n.q_w,
        qX: n.q_x,
        qY: n.q_y,
        qZ: n.q_z,
        dock: false,
      }))
      .sort(byId),
    edges: rows.edges
      .map((e) => ({
        a: e.node_a,
        b: e.node_b,
        speed: e.speed,
        blind: e.blind,
        direction: "both" as const,
        costFactor: null,
      }))
      .sort(byEdge),
    zones: [],
    notes: [],
    pois: [],
    settings: { ...settings },
    extraKeys: extraKeys.map(([k, v]) => [k, v]),
    header: { ...header },
  };
}

/** The publish's `rows` (design Technical Plan §8 step 4), read by `app.map_publish_commit`. */
export interface PublishRows {
  nodes: {
    node_id: number;
    name: string | null;
    x: number;
    y: number;
    z: number;
    q_w: number;
    q_x: number;
    q_y: number;
    q_z: number;
    neighbors: number[];
    dock: boolean;
    z_source: ZSource;
  }[];
  edges: {
    node_a: number;
    node_b: number;
    length_m: number;
    blind: boolean;
    speed: number | null;
    direction: Direction;
    cost_factor: number | null;
  }[];
  zones: {
    zone_id: string;
    kind: ZoneKind;
    geometry: LineString | Polygon;
    speed_limit_mps: number | null;
    z_min: number | null;
    z_max: number | null;
    name: string | null;
  }[];
  notes: { note_id: string; x: number; y: number; text: string }[];
  /** F-15b: the placements (TP §2), read by `map_publish_commit`. */
  pois: {
    poi_id: string;
    node_id: number;
    name: string;
    sensor_platform_type_id: string | null;
    sensor_platform_type_major: number | null;
    aim: AimStep[];
    /** F-15d (TP §3): one entry per capturing slot; `{}` without a type. */
    tasks: Record<string, VersionTask>;
  }[];
  header: {
    map_id: string | null;
    map_name: string | null;
    graph_id: string | null;
    graph_name: string | null;
  };
  settings: { assumed_robot_speed_mps: number };
  extra_keys: ExtraKeys;
  /** The compiled list (compile.ts), as the generated file carries it. */
  edge_settings: { nodes: [number, number]; blind?: true; speed?: number }[];
}

const flip = (d: Direction): Direction =>
  d === "a_to_b" ? "b_to_a" : d === "b_to_a" ? "a_to_b" : d;

/** Each node's neighbours: every node it shares an edge with, whatever the direction, sorted. */
export function neighboursOf(doc: Pick<MapDocument, "nodes" | "edges">): Map<number, number[]> {
  const out = new Map<number, number[]>(doc.nodes.map((n) => [n.id, []]));
  for (const e of doc.edges) {
    out.get(e.a)?.push(e.b);
    out.get(e.b)?.push(e.a);
  }
  for (const list of out.values()) list.sort((p, q) => p - q);
  return out;
}

/**
 * The publish's rows from a document (plan item 11): neighbours computed from
 * the edges, each edge's length the 3D distance (as the parser computes it),
 * `node_a < node_b` (an edge stored the other way round swaps its direction).
 */
export function toRows(
  doc: MapDocument,
  edgeSettings: PublishRows["edge_settings"],
  /** F-15d (TP §3): each POI's stored tasks, from `poiRowTasks`. */
  taskRows: ReadonlyMap<string, Record<string, VersionTask>>,
): PublishRows {
  const nodes = new Map(doc.nodes.map((n) => [n.id, n]));
  const neighbours = neighboursOf(doc);
  return {
    nodes: [...doc.nodes].sort(byId).map((n) => ({
      node_id: n.id,
      name: n.name,
      x: n.x,
      y: n.y,
      z: n.z,
      q_w: n.qW,
      q_x: n.qX,
      q_y: n.qY,
      q_z: n.qZ,
      neighbors: neighbours.get(n.id) ?? [],
      dock: n.dock,
      z_source: n.zSource,
    })),
    edges: doc.edges
      .map((e) => {
        const swap = e.a > e.b;
        const a = nodes.get(e.a);
        const b = nodes.get(e.b);
        if (a === undefined || b === undefined) {
          throw new Error(`edge ${e.a}-${e.b} names a node that isn't in the document`);
        }
        return {
          node_a: swap ? e.b : e.a,
          node_b: swap ? e.a : e.b,
          length_m: Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z),
          blind: e.blind,
          speed: e.speed,
          direction: swap ? flip(e.direction) : e.direction,
          cost_factor: e.costFactor,
        };
      })
      .sort((e, f) => e.node_a - f.node_a || e.node_b - f.node_b),
    zones: doc.zones.map((z) => ({
      zone_id: z.id,
      kind: z.kind,
      geometry: z.geometry,
      speed_limit_mps: z.speedLimitMps,
      z_min: z.zMin,
      z_max: z.zMax,
      name: z.name,
    })),
    notes: doc.notes.map((n) => ({ note_id: n.id, x: n.x, y: n.y, text: n.text })),
    pois: doc.pois.map((p) => ({
      poi_id: p.id,
      node_id: p.nodeId,
      name: p.name,
      sensor_platform_type_id: p.sensorPlatformType?.id ?? null,
      sensor_platform_type_major: p.sensorPlatformType?.major ?? null,
      aim: p.aim,
      tasks: taskRows.get(p.id) ?? {},
    })),
    header: {
      map_id: doc.header.mapId,
      map_name: doc.header.mapName,
      graph_id: doc.header.graphId,
      graph_name: doc.header.graphName,
    },
    settings: { assumed_robot_speed_mps: doc.settings.assumedRobotSpeedMps },
    extra_keys: doc.extraKeys,
    edge_settings: edgeSettings,
  };
}

/** The document's JSON Schema (plan item 11); `validators.gen.ts` is generated from it. */
export const documentSchema = {
  $id: "https://humanagi.dev/schemas/map-document.json",
  type: "object",
  additionalProperties: false,
  required: ["nodes", "edges", "zones", "notes", "pois", "settings", "extraKeys", "header"],
  properties: {
    nodes: {
      type: "array",
      maxItems: 10_000,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "name", "x", "y", "z", "zSource", "qW", "qX", "qY", "qZ", "dock"],
        properties: {
          id: { type: "integer", minimum: 0, maximum: 2_147_483_647 },
          name: { type: ["string", "null"], maxLength: 200 },
          x: { type: "number" },
          y: { type: "number" },
          z: { type: "number" },
          zSource: { enum: ["robot", "ground_index"] },
          qW: { type: "number" },
          qX: { type: "number" },
          qY: { type: "number" },
          qZ: { type: "number" },
          dock: { type: "boolean" },
        },
      },
    },
    edges: {
      type: "array",
      maxItems: 50_000,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["a", "b", "speed", "blind", "direction", "costFactor"],
        properties: {
          a: { type: "integer", minimum: 0 },
          b: { type: "integer", minimum: 0 },
          speed: { type: ["number", "null"], minimum: 0.1, maximum: 1.0 },
          blind: { type: "boolean" },
          direction: { enum: ["both", "a_to_b", "b_to_a"] },
          costFactor: { type: ["number", "null"], minimum: 1 },
        },
      },
    },
    zones: {
      type: "array",
      maxItems: 2_000,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "kind", "geometry", "speedLimitMps", "zMin", "zMax", "name"],
        properties: {
          id: {
            type: "string",
            pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
          },
          kind: { enum: ["wall", "no_go", "speed"] },
          geometry: {
            oneOf: [
              {
                type: "object",
                additionalProperties: false,
                required: ["type", "coordinates"],
                properties: {
                  type: { const: "LineString" },
                  coordinates: {
                    type: "array",
                    minItems: 2,
                    maxItems: 1_000,
                    items: { $ref: "#/$defs/point" },
                  },
                },
              },
              {
                type: "object",
                additionalProperties: false,
                required: ["type", "coordinates"],
                properties: {
                  type: { const: "Polygon" },
                  coordinates: {
                    type: "array",
                    minItems: 1,
                    maxItems: 1,
                    items: {
                      type: "array",
                      minItems: 4,
                      maxItems: 1_000,
                      items: { $ref: "#/$defs/point" },
                    },
                  },
                },
              },
            ],
          },
          speedLimitMps: { type: ["number", "null"], exclusiveMinimum: 0, maximum: 10 },
          zMin: { type: ["number", "null"] },
          zMax: { type: ["number", "null"] },
          name: { type: ["string", "null"], maxLength: 200 },
        },
      },
    },
    notes: {
      type: "array",
      maxItems: 2_000,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "x", "y", "text"],
        properties: {
          id: {
            type: "string",
            pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
          },
          x: { type: "number" },
          y: { type: "number" },
          text: { type: "string", minLength: 1, maxLength: 2_000 },
        },
      },
    },
    // F-15b (plan item 3): points of interest; a non-empty aim needs a sensor platform type.
    pois: {
      type: "array",
      maxItems: 10_000,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "nodeId", "name", "sensorPlatformType", "aim", "tasks"],
        properties: {
          id: {
            type: "string",
            pattern: "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$",
          },
          nodeId: { type: "integer", minimum: 0, maximum: 2_147_483_647 },
          name: { type: "string", minLength: 1, maxLength: 200 },
          sensorPlatformType: {
            oneOf: [
              { type: "null" },
              {
                type: "object",
                additionalProperties: false,
                required: ["id", "major"],
                properties: {
                  id: { type: "string", minLength: 1, maxLength: 128 },
                  major: { type: "integer", minimum: 0 },
                },
              },
            ],
          },
          aim: {
            type: "array",
            maxItems: 8,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["capture"],
              properties: {
                bodyPitchDeg: { type: "number", minimum: -180, maximum: 180 },
                gimbal: {
                  type: "object",
                  additionalProperties: false,
                  required: ["panDeg", "tiltDeg"],
                  properties: {
                    panDeg: { type: "number", minimum: -180, maximum: 180 },
                    tiltDeg: { type: "number", minimum: -180, maximum: 180 },
                  },
                },
                capture: {
                  type: "array",
                  maxItems: 16,
                  items: { type: "string", pattern: "^[a-z][a-z0-9_]{0,63}$" },
                },
              },
            },
          },
          // F-15d (TP §2): changed capture settings per capturing slot.
          tasks: {
            type: "object",
            maxProperties: 16,
            propertyNames: { pattern: "^[a-z][a-z0-9_]{0,63}$" },
            additionalProperties: {
              type: "object",
              additionalProperties: false,
              required: ["action", "params"],
              properties: {
                action: { type: "string", minLength: 1, maxLength: 64 },
                params: {
                  type: "object",
                  maxProperties: 32,
                  propertyNames: { pattern: "^[a-z][a-z0-9_]{0,63}$" },
                  additionalProperties: {
                    oneOf: [
                      { type: "number" },
                      { type: "boolean" },
                      { type: "null" },
                      { type: "string", maxLength: 256, pattern: "^[\\x20-\\x7E]*$" },
                    ],
                  },
                },
              },
            },
          },
        },
        if: { type: "object", properties: { sensorPlatformType: { type: "null" } } },
        then: { properties: { aim: { type: "array", maxItems: 0 } } },
      },
    },
    settings: {
      type: "object",
      additionalProperties: false,
      required: ["assumedRobotSpeedMps"],
      properties: { assumedRobotSpeedMps: { type: "number", minimum: 0.1, maximum: 1.0 } },
    },
    extraKeys: {
      type: "array",
      maxItems: 100,
      items: { type: "array", minItems: 2, maxItems: 2, prefixItems: [{ type: "string" }, true] },
    },
    header: {
      type: "object",
      additionalProperties: false,
      required: ["mapId", "mapName", "graphId", "graphName"],
      properties: {
        mapId: { type: ["string", "null"] },
        mapName: { type: ["string", "null"], maxLength: 200 },
        graphId: { type: ["string", "null"] },
        graphName: { type: ["string", "null"], maxLength: 200 },
      },
    },
  },
  $defs: {
    point: { type: "array", minItems: 2, maxItems: 2, items: { type: "number" } },
  },
} as const;
