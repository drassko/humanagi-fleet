/**
 * Pure edits on the draft document (F-15a plan item 12; F15a-D6, D19, D24).
 * Each returns a new document and leaves its input unchanged, so the editor's
 * undo is a list of snapshots. The api applies accepted robot-review changes
 * with the same functions. New node ids come from a supplied allocator (ids
 * the editor reserved from the Map's counter); node 0, the robot's recovery
 * home, can't be deleted, and moves only when confirmed.
 */
import type { DocEdge, DocNode, DocNote, DocZone, MapDocument } from "./document.js";

export type IdAllocator = () => number;

export class EditRefused extends Error {}

const edgeOf = (a: number, b: number) => (e: DocEdge) =>
  (e.a === a && e.b === b) || (e.a === b && e.b === a);

function node(doc: MapDocument, id: number): DocNode {
  const found = doc.nodes.find((n) => n.id === id);
  if (found === undefined) throw new EditRefused(`there is no node ${id}`);
  return found;
}

/** A level orientation facing `heading` (radians, from +x, anticlockwise). */
export function levelFacing(heading: number): Pick<DocNode, "qW" | "qX" | "qY" | "qZ"> {
  return { qW: Math.cos(heading / 2), qX: 0, qY: 0, qZ: Math.sin(heading / 2) };
}

export interface NewNode {
  x: number;
  y: number;
  z: number;
  name?: string | null;
  heading?: number;
  /** Platform-placed nodes carry `ground_index`; a robot's carry `robot` (accepted reviews). */
  zSource?: DocNode["zSource"];
}

export function addNode(
  doc: MapDocument,
  alloc: IdAllocator,
  n: NewNode,
): { doc: MapDocument; id: number } {
  const id = alloc();
  if (doc.nodes.some((m) => m.id === id)) throw new EditRefused(`node ${id} already exists`);
  const added: DocNode = {
    id,
    name: n.name ?? null,
    x: n.x,
    y: n.y,
    z: n.z,
    zSource: n.zSource ?? "ground_index",
    ...levelFacing(n.heading ?? 0),
    dock: false,
  };
  return { doc: { ...doc, nodes: [...doc.nodes, added].sort((a, b) => a.id - b.id) }, id };
}

export function moveNode(
  doc: MapDocument,
  id: number,
  to: { x: number; y: number; z: number },
  options: { confirmed?: boolean; zSource?: DocNode["zSource"] } = {},
): MapDocument {
  node(doc, id);
  if (id === 0 && options.confirmed !== true) {
    throw new EditRefused("moving node 0, the robot's recovery home, needs confirmation");
  }
  return {
    ...doc,
    nodes: doc.nodes.map((n) =>
      n.id === id ? { ...n, ...to, zSource: options.zSource ?? "ground_index" } : n,
    ),
  };
}

export function updateNode(
  doc: MapDocument,
  id: number,
  patch: Partial<Pick<DocNode, "name" | "qW" | "qX" | "qY" | "qZ">>,
): MapDocument {
  node(doc, id);
  return { ...doc, nodes: doc.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) };
}

export function renameNode(doc: MapDocument, id: number, name: string | null): MapDocument {
  return updateNode(doc, id, { name: name === "" ? null : name });
}

/** Deletes a node and its edges. Node 0 can't be deleted (F15a-D19). */
export function deleteNode(doc: MapDocument, id: number): MapDocument {
  if (id === 0) throw new EditRefused("node 0 is the robot's recovery home and can't be deleted");
  node(doc, id);
  const poi = doc.pois.find((p) => p.nodeId === id);
  if (poi !== undefined) throw new EditRefused(`Move or delete POI ${poi.name} first`);
  return {
    ...doc,
    nodes: doc.nodes.filter((n) => n.id !== id),
    edges: doc.edges.filter((e) => e.a !== id && e.b !== id),
  };
}

export function setDock(doc: MapDocument, id: number, dock: boolean): MapDocument {
  node(doc, id);
  return { ...doc, nodes: doc.nodes.map((n) => (n.id === id ? { ...n, dock } : n)) };
}

export function connect(
  doc: MapDocument,
  a: number,
  b: number,
  fields: Partial<Omit<DocEdge, "a" | "b">> = {},
): MapDocument {
  if (a === b) throw new EditRefused("an edge needs two different nodes");
  node(doc, a);
  node(doc, b);
  if (doc.edges.some(edgeOf(a, b)))
    throw new EditRefused(`nodes ${a} and ${b} are already connected`);
  const edge: DocEdge = {
    a: Math.min(a, b),
    b: Math.max(a, b),
    speed: fields.speed ?? null,
    blind: fields.blind ?? false,
    direction: fields.direction ?? "both",
    costFactor: fields.costFactor ?? null,
  };
  return {
    ...doc,
    edges: [...doc.edges, edge].sort((e, f) => e.a - f.a || e.b - f.b),
  };
}

export function disconnect(doc: MapDocument, a: number, b: number): MapDocument {
  if (!doc.edges.some(edgeOf(a, b))) throw new EditRefused(`nodes ${a} and ${b} aren't connected`);
  return { ...doc, edges: doc.edges.filter((e) => !edgeOf(a, b)(e)) };
}

export function setEdge(
  doc: MapDocument,
  a: number,
  b: number,
  patch: Partial<Omit<DocEdge, "a" | "b">>,
): MapDocument {
  if (!doc.edges.some(edgeOf(a, b))) throw new EditRefused(`nodes ${a} and ${b} aren't connected`);
  return { ...doc, edges: doc.edges.map((e) => (edgeOf(a, b)(e) ? { ...e, ...patch } : e)) };
}

export function addZone(doc: MapDocument, zone: DocZone): MapDocument {
  if (doc.zones.some((z) => z.id === zone.id))
    throw new EditRefused(`zone ${zone.id} already exists`);
  return { ...doc, zones: [...doc.zones, zone] };
}

export function updateZone(
  doc: MapDocument,
  id: string,
  patch: Partial<Omit<DocZone, "id">>,
): MapDocument {
  if (!doc.zones.some((z) => z.id === id)) throw new EditRefused(`there is no zone ${id}`);
  return { ...doc, zones: doc.zones.map((z) => (z.id === id ? { ...z, ...patch } : z)) };
}

export function deleteZone(doc: MapDocument, id: string): MapDocument {
  if (!doc.zones.some((z) => z.id === id)) throw new EditRefused(`there is no zone ${id}`);
  return { ...doc, zones: doc.zones.filter((z) => z.id !== id) };
}

export function addNote(doc: MapDocument, note: DocNote): MapDocument {
  if (doc.notes.some((n) => n.id === note.id))
    throw new EditRefused(`note ${note.id} already exists`);
  return { ...doc, notes: [...doc.notes, note] };
}

export function updateNote(
  doc: MapDocument,
  id: string,
  patch: Partial<Omit<DocNote, "id">>,
): MapDocument {
  if (!doc.notes.some((n) => n.id === id)) throw new EditRefused(`there is no note ${id}`);
  return { ...doc, notes: doc.notes.map((n) => (n.id === id ? { ...n, ...patch } : n)) };
}

export function deleteNote(doc: MapDocument, id: string): MapDocument {
  if (!doc.notes.some((n) => n.id === id)) throw new EditRefused(`there is no note ${id}`);
  return { ...doc, notes: doc.notes.filter((n) => n.id !== id) };
}

export function setSettings(
  doc: MapDocument,
  settings: Partial<MapDocument["settings"]>,
): MapDocument {
  return { ...doc, settings: { ...doc.settings, ...settings } };
}

/**
 * The editor's undo and redo: document snapshots (design §3). F-17b: generic,
 * so the route planner keeps its intent snapshots the same way.
 */
export class History<T = MapDocument> {
  private past: T[] = [];
  private future: T[] = [];
  constructor(
    private present: T,
    private readonly limit = 200,
  ) {}

  get current(): T {
    return this.present;
  }

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  apply(next: T): T {
    this.past.push(this.present);
    if (this.past.length > this.limit) this.past.shift();
    this.future = [];
    this.present = next;
    return next;
  }

  undo(): T {
    const previous = this.past.pop();
    if (previous !== undefined) {
      this.future.push(this.present);
      this.present = previous;
    }
    return this.present;
  }

  redo(): T {
    const next = this.future.pop();
    if (next !== undefined) {
      this.past.push(this.present);
      this.present = next;
    }
    return this.present;
  }

  /** Replaces the present without an undo step (a reload after a stale revision). */
  reset(doc: T): void {
    this.past = [];
    this.future = [];
    this.present = doc;
  }
}
