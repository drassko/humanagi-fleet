/** The select tool (plan item 34): a click picks the node, edge, zone or note under it, or clears. */
export type Selection =
  | { kind: "node"; id: number }
  | { kind: "edge"; a: number; b: number }
  | { kind: "zone"; id: string }
  | { kind: "note"; id: string }
  | { kind: "poi"; id: string }
  | null;

export interface Pick {
  layer: "node" | "edge" | "zone" | "note" | "poi" | null;
  nodeId?: number;
  edge?: [number, number];
  zoneId?: string;
  noteId?: string;
  poiId?: string;
}

export function select(pick: Pick): Selection {
  switch (pick.layer) {
    case "node":
      return pick.nodeId === undefined ? null : { kind: "node", id: pick.nodeId };
    case "edge":
      return pick.edge === undefined ? null : { kind: "edge", a: pick.edge[0], b: pick.edge[1] };
    case "zone":
      return pick.zoneId === undefined ? null : { kind: "zone", id: pick.zoneId };
    case "note":
      return pick.noteId === undefined ? null : { kind: "note", id: pick.noteId };
    case "poi":
      return pick.poiId === undefined ? null : { kind: "poi", id: pick.poiId };
    default:
      return null;
  }
}
