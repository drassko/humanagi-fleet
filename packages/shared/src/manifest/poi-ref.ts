/**
 * The manifest `poi` reference grammar (F-15b TP §7; F-18b §3), in TypeScript.
 * The POI-link sweep parses the same grammar in SQL
 * (db/migrations/20270112100000_map_pois.sql); both are checked against
 * fixtures/synthetic/poi-refs.json. Pure and browser-safe.
 */

/** A parsed reference: a platform POI, a route node (with the graph it names), a label, or none. */
export type PoiRef =
  | { kind: "poi"; poiId: string }
  | { kind: "node"; node: number; graphId: string | null }
  | { kind: "label" }
  | { kind: "none" };

const POI = /^poi:([0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12})$/;
// Greedy, as the SQL: the graph ID is everything before the last colon.
const NODE = /^node:(?:(.+):)?([0-9]{1,9})$/;

/** Parses one manifest `poi` value; a UUID is returned in lower case. */
export function parsePoiRef(ref: string | null): PoiRef {
  if (ref === null) return { kind: "none" };
  const poi = POI.exec(ref);
  if (poi?.[1] !== undefined) return { kind: "poi", poiId: poi[1].toLowerCase() };
  const node = NODE.exec(ref);
  if (node?.[2] !== undefined)
    return { kind: "node", node: Number(node[2]), graphId: node[1] ?? null };
  return { kind: "label" };
}

/** A route stop as the fold sees it. */
export interface RefStop {
  poiId: string;
  nodeId: number;
}

/**
 * The index of the stop a reference names, or -1 (F-18b §3): a POI ID by its
 * stop; a node by its only stop when a given graph ID equals the Map's (case
 * ignored; a Map without one matches no graph ID); a label or none never.
 */
export function resolvePoiRef(
  ref: PoiRef,
  stops: readonly RefStop[],
  mapGraphId: string | null,
): number {
  if (ref.kind === "poi") return stops.findIndex((s) => s.poiId.toLowerCase() === ref.poiId);
  if (ref.kind !== "node") return -1;
  if (
    ref.graphId !== null &&
    (mapGraphId === null || ref.graphId.toLowerCase() !== mapGraphId.toLowerCase())
  ) {
    return -1;
  }
  // F-18b Risks: a node several stops share (possible only once F15b-R3, one POI per node,
  // is dropped) names no one stop, so it is unmatched.
  const at = stops.flatMap((s, i) => (s.nodeId === ref.node ? [i] : []));
  return at.length === 1 ? (at[0] ?? -1) : -1;
}
