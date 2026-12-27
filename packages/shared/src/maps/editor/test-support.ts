/**
 * Test support for the editor core (F-15a plan items 18 and 19): the real
 * reduced graphs of sites A and C as documents, with the synthetic layers and
 * robot edits of `fixtures/synthetic/maps/` applied. Node-only (reads files);
 * imported by tests, never by the editor module.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { checkPoseGraph } from "../index.js";
import {
  fromRouteRows,
  type DocNote,
  type DocPoi,
  type DocZone,
  type MapDocument,
} from "./document.js";
import type { SensorPlatformTypeView } from "./poi.js";
import { addNode, connect, deleteNode, disconnect, setEdge } from "./edit.js";

const ROOT = fileURLToPath(new URL("../../../fixtures/", import.meta.url));

export type Site = "site-a" | "site-c";

export function graphBytes(site: Site): Uint8Array {
  return readFileSync(`${ROOT}maps/${site}/graph.json`);
}

/** The imported site, as `fromRouteRows` builds it from the parser's output. */
export function siteDocument(site: Site): MapDocument {
  const check = checkPoseGraph(graphBytes(site));
  if (!check.ok) throw new Error(`${site} is refused`);
  return fromRouteRows(
    check.rows,
    {
      mapId: check.header.map_id,
      mapName: check.header.map_name,
      graphId: check.header.graph_id,
      graphName: check.header.graph_name,
    },
    check.extraKeys,
  );
}

interface Layers {
  docks: number[];
  zones: DocZone[];
  notes: DocNote[];
}

function layers(site: Site): Layers {
  return JSON.parse(
    readFileSync(`${ROOT}synthetic/maps/f15a-${site}-zones.json`, "utf8"),
  ) as Layers;
}

/** The site with its synthetic zones, docks and notes. */
export function siteWithLayers(site: Site): MapDocument {
  const doc = siteDocument(site);
  const l = layers(site);
  return {
    ...doc,
    nodes: doc.nodes.map((n) => (l.docks.includes(n.id) ? { ...n, dock: true } : n)),
    zones: l.zones,
    notes: l.notes,
  };
}

type RobotOp =
  | { op: "capture_node"; id: number; x: number; y: number; z: number; connect: number[] }
  | { op: "set_edge"; a: number; b: number; speed?: number; blind?: boolean }
  | { op: "add_edge"; a: number; b: number }
  | { op: "delete_edge"; a: number; b: number }
  | { op: "delete_node"; id: number };

/** A robot's file after its synthetic edits, applied to `base` as the robot would. */
export function robotDocument(base: MapDocument, robot: "q03" | "q04"): MapDocument {
  const edits = JSON.parse(readFileSync(`${ROOT}synthetic/maps/f15a-robot-edits.json`, "utf8")) as {
    robots: Record<string, RobotOp[]>;
  };
  let doc: MapDocument = {
    ...base,
    zones: [],
    notes: [],
    // F-15b: a robot's file carries no POIs.
    pois: [],
    nodes: base.nodes.map((n) => ({ ...n, dock: false })),
  };
  for (const op of edits.robots[robot] ?? []) {
    if (op.op === "capture_node") {
      doc = addNode(doc, () => op.id, { x: op.x, y: op.y, z: op.z, zSource: "robot" }).doc;
      for (const other of op.connect) doc = connect(doc, op.id, other);
    } else if (op.op === "set_edge") {
      doc = setEdge(doc, op.a, op.b, {
        ...(op.speed !== undefined ? { speed: op.speed } : {}),
        ...(op.blind !== undefined ? { blind: op.blind } : {}),
      });
    } else if (op.op === "add_edge") doc = connect(doc, op.a, op.b);
    else if (op.op === "delete_edge") doc = disconnect(doc, op.a, op.b);
    else doc = deleteNode(doc, op.id);
  }
  return doc;
}

/** A synthetic ground index in the file layout of plan item 2. */
export function groundIndexBytes(o: {
  originX: number;
  originY: number;
  cellM: number;
  sensorHeightM: number;
  width: number;
  height: number;
  cells: Record<string, number[]>;
}): ArrayBuffer {
  const records: number[][] = [];
  const offsets = new Uint32Array(o.width * o.height);
  let cursor = 40 + 4 * o.width * o.height;
  for (const [key, heights] of Object.entries(o.cells)) {
    const [col, row] = key.split(",").map(Number) as [number, number];
    offsets[row * o.width + col] = cursor;
    records.push(heights);
    cursor += 1 + 4 * heights.length;
  }
  const buffer = new ArrayBuffer(cursor);
  const view = new DataView(buffer);
  [..."HFGI"].forEach((c, i) => view.setUint8(i, c.charCodeAt(0)));
  view.setUint16(4, 1, true);
  view.setUint16(6, 3, true);
  view.setFloat64(8, o.originX, true);
  view.setFloat64(16, o.originY, true);
  view.setFloat32(24, o.cellM, true);
  view.setFloat32(28, o.sensorHeightM, true);
  view.setUint32(32, o.width, true);
  view.setUint32(36, o.height, true);
  offsets.forEach((v, i) => view.setUint32(40 + 4 * i, v, true));
  let at = 40 + 4 * o.width * o.height;
  for (const heights of records) {
    view.setUint8(at, heights.length);
    heights.forEach((h, i) => view.setFloat32(at + 1 + 4 * i, h, true));
    at += 1 + 4 * heights.length;
  }
  return buffer;
}

/** The site's synthetic POIs (F-15b plan item 7). */
export function sitePois(site: Site): DocPoi[] {
  return (
    JSON.parse(readFileSync(`${ROOT}synthetic/maps/f15b-${site}-pois.json`, "utf8")) as {
      pois: DocPoi[];
    }
  ).pois;
}

/** The A2-W inspection kit as `GET …/sensor-platform-types` serves it today: mounts unconfirmed. */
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
