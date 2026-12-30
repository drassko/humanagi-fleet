/**
 * Travel tables for leg lookups (F-16 TP §3, §7; plan item 13).
 *
 * The worker's `routes.tables` job writes one row per map version; `api` only
 * reads it. A request first reads the row's engine version, status and build
 * time (no blob), and reads and decodes the blob only when the cache misses.
 * A missing or stale row, or a blob format this code does not know, is
 * "pending": the caller enqueues the build and answers 409.
 */
import { inflateSync } from "node:zlib";
import { enqueue } from "@humanagi/db";
import {
  CAVEATS,
  ENGINE_VERSION,
  type Caveat,
  type RouteHop,
  type RouteLeg,
  type RouteWarning,
} from "@humanagi/shared/routes";
import type { Query } from "./index.js";
import { ProblemError } from "../plugins/problem.js";

/** Why a leg lookup's transaction may write: it enqueues derived-data work only. */
export const TABLES_ENQUEUE_EXEMPT = {
  auditExempt: "enqueues derived-data work; no state a person changed",
} as const;

/** Decoded tables kept in memory across requests (TP §7). */
export const CACHE_BYTES = 64 * 1024 * 1024;

const MAGIC = "HFRT";
const FORMAT = 1;
const HEADER_BYTES = 28;
const ARC_BYTES = 24;
const SOURCES = ["edge_setting", "assumed"] as const;

export interface Arc {
  lengthM: number;
  speedMps: number;
  speedSource: (typeof SOURCES)[number];
  blind: boolean;
  oneWay: boolean;
  timeS: number;
}

export interface Tables {
  nodeIds: Int32Array;
  index: Map<number, number>;
  time: Float32Array;
  next: Int16Array;
  bfs: Int16Array;
  /** Keyed by `from index × n + to index`. */
  arcs: Map<number, Arc>;
  hopOverheadS: number;
  navigateOverheadS: number;
  blindFactor: number;
  /** Decoded size, counted against the cache bound. */
  bytes: number;
}

/** Blob format 1 (TP §3). Returns null for a format this code does not know. */
export function decodeTables(blob: Uint8Array): Tables | null {
  let body: Buffer;
  try {
    body = inflateSync(blob);
  } catch {
    return null;
  }
  if (body.length < HEADER_BYTES) return null;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  if (body.toString("latin1", 0, 4) !== MAGIC || view.getUint16(4, true) !== FORMAT) return null;
  const n = view.getUint32(8, true);
  const arcCount = view.getUint32(12, true);
  const size = HEADER_BYTES + 4 * n + 12 * n * n + ARC_BYTES * arcCount;
  if (body.length !== size) return null;
  // Copies, so every array starts at an aligned offset of its own buffer; the
  // blob is little-endian, as are the platforms the images are built for.
  const copy = (offset: number, bytes: number): ArrayBuffer =>
    body.buffer.slice(body.byteOffset + offset, body.byteOffset + offset + bytes) as ArrayBuffer;
  let off = HEADER_BYTES;
  const nodeIds = new Int32Array(copy(off, 4 * n));
  off += 4 * n + 4 * n * n; // the cost array: plans only, a lookup never reads it
  const time = new Float32Array(copy(off, 4 * n * n));
  off += 4 * n * n;
  const next = new Int16Array(copy(off, 2 * n * n));
  off += 2 * n * n;
  const bfs = new Int16Array(copy(off, 2 * n * n));
  off += 2 * n * n;
  const index = new Map<number, number>();
  nodeIds.forEach((id, i) => index.set(id, i));
  const arcs = new Map<number, Arc>();
  for (let k = 0; k < arcCount; k += 1, off += ARC_BYTES) {
    const a = index.get(view.getInt32(off, true));
    const b = index.get(view.getInt32(off + 4, true));
    const source = SOURCES[view.getUint8(off + 16)];
    if (a === undefined || b === undefined || source === undefined) return null;
    arcs.set(a * n + b, {
      lengthM: view.getFloat32(off + 8, true),
      speedMps: view.getFloat32(off + 12, true),
      speedSource: source,
      blind: view.getUint8(off + 17) === 1,
      oneWay: view.getUint8(off + 18) === 1,
      timeS: view.getFloat32(off + 20, true),
    });
  }
  return {
    nodeIds,
    index,
    time,
    next,
    bfs,
    arcs,
    hopOverheadS: view.getFloat32(16, true),
    navigateOverheadS: view.getFloat32(20, true),
    blindFactor: view.getFloat32(24, true),
    bytes: 4 * n + 8 * n * n + 64 * arcCount,
  };
}

/** Rounds as the Python engine's `round(x, 3)` does, for all but exact binary halves. */
function r3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

function path(t: Tables, a: number, b: number): number[] {
  const i = t.index.get(a);
  const j = t.index.get(b);
  if (i === undefined || j === undefined) return [];
  if (i === j) return [a];
  const n = t.nodeIds.length;
  if ((t.next[i * n + j] ?? -1) < 0) return [];
  const out = [a];
  let k = i;
  while (k !== j) {
    k = t.next[k * n + j] ?? -1;
    if (k < 0) return [];
    out.push(t.nodeIds[k] ?? -1);
  }
  return out;
}

/** The anchor walk (TP §4) over the stored legacy BFS parents. */
export function anchorsOf(t: Tables, nodes: readonly number[]): number[] {
  if (nodes.length < 2) return [];
  const n = t.nodeIds.length;
  const idx = (id: number): number => t.index.get(id) ?? -1;
  const out: number[] = [];
  let c = 0;
  while (c < nodes.length - 1) {
    const src = idx(nodes[c] ?? -1);
    let j = c + 1;
    while (j < nodes.length && t.bfs[src * n + idx(nodes[j] ?? -1)] === idx(nodes[j - 1] ?? -1)) {
      j += 1;
    }
    const anchor = j - 1;
    out.push(nodes[anchor] ?? -1);
    c = anchor;
  }
  return out;
}

export function oneWayMessage(label: string, a: number, b: number): string {
  return `${label} uses one-way edge ${a} → ${b}: kept on the planned path, not during the robot's own recovery`;
}

export function blindHopMessage(a: number, b: number): string {
  return `Hop ${a} → ${b} is blind: obstacle avoidance off`;
}

/** The caveats a leg or plan carries (the Python engine's `caveats`). */
export function caveatsOf(t: Tables): Caveat[] {
  const base: Caveat[] = CAVEATS.filter((c) => c !== "navigate_turns_not_estimated");
  return t.navigateOverheadS === 0 ? [...base, "navigate_turns_not_estimated"] : base;
}

/**
 * F-17b (TP §3 step 1): the least-cost path from `a` through each via-point in
 * order to `b`, joined into one node list; [] when any piece is unreachable.
 */
export function joinedPath(t: Tables, a: number, via: readonly number[], b: number): number[] {
  const ends = [a, ...via, b];
  const out: number[] = [];
  for (let k = 0; k + 1 < ends.length; k += 1) {
    const piece = path(t, ends[k] as number, ends[k + 1] as number);
    if (piece.length === 0) return [];
    out.push(...(out.length === 0 ? piece : piece.slice(1)));
  }
  return out;
}

type HopWalk =
  | { ok: false; missing: { a: number; b: number } }
  | { ok: true; hops: RouteHop[]; travelS: number; oneWay: [number, number][] };

/** The hops of a node list from the arc table, or the first hop that is not an arc. */
function hopsOf(t: Tables, nodes: readonly number[]): HopWalk {
  const n = t.nodeIds.length;
  const hops: RouteHop[] = [];
  const oneWay: [number, number][] = [];
  let travelS = 0;
  for (let k = 0; k + 1 < nodes.length; k += 1) {
    const x = nodes[k] ?? -1;
    const y = nodes[k + 1] ?? -1;
    const i = t.index.get(x);
    const j = t.index.get(y);
    const arc = i === undefined || j === undefined ? undefined : t.arcs.get(i * n + j);
    if (arc === undefined) return { ok: false, missing: { a: x, b: y } };
    hops.push({
      a: x,
      b: y,
      lengthM: r3(arc.lengthM),
      speedMps: r3(arc.speedMps),
      speedSource: arc.speedSource,
      blind: arc.blind,
      timeS: r3(arc.timeS),
    });
    travelS += arc.timeS;
    if (arc.oneWay) oneWay.push([x, y]);
  }
  return { ok: true, hops, travelS, oneWay };
}

/**
 * F-17b (TP §3 step 2): hops, warnings, anchors, length and time of a planned
 * node list, as the Python engine's `leg_from_nodes` gives them. The navigate
 * overhead counts once per anchor of the whole list.
 */
export function legFromNodes(t: Tables, nodes: readonly number[]): RouteLeg {
  const caveats = caveatsOf(t);
  if (nodes.length === 0) {
    return {
      nodes: [],
      anchors: [],
      hops: [],
      lengthM: 0,
      timeS: 0,
      anchorCount: 0,
      warnings: [],
      reason: "unreachable",
      caveats,
    };
  }
  const walk = hopsOf(t, nodes);
  if (!walk.ok) throw new Error(`travel tables have no arc ${walk.missing.a} → ${walk.missing.b}`);
  const warnings: RouteWarning[] = walk.oneWay.map(([x, y]) => ({
    code: "one_way_guidance",
    objects: { a: x, b: y },
    message: oneWayMessage(`Hop ${x} → ${y}`, x, y),
  }));
  for (const h of walk.hops) {
    if (!h.blind) continue;
    warnings.unshift({
      code: "blind_edges",
      objects: { a: h.a, b: h.b },
      message: blindHopMessage(h.a, h.b),
    });
  }
  const anchors = anchorsOf(t, nodes);
  const time = walk.travelS + t.navigateOverheadS * anchors.length;
  const length = walk.hops.reduce((s, h) => s + h.lengthM, 0);
  return {
    nodes: [...nodes],
    anchors,
    hops: walk.hops,
    lengthM: r3(length),
    timeS: r3(time),
    anchorCount: anchors.length,
    warnings,
    caveats,
  };
}

/** F-17b: a joined leg from `from` through `via` to `to` (TP §3). */
export function legVia(t: Tables, from: number, via: readonly number[], to: number): RouteLeg {
  return legFromNodes(t, joinedPath(t, from, via, to));
}

/** One leg from node a to node b, as the Python engine's `leg(tables, a, b)` answers it. */
export function legOf(t: Tables, a: number, b: number): RouteLeg {
  return legVia(t, a, [], b);
}

/** F-17a (TP §3): a stored node list walked on a version's tables, never re-planned. */
export type StoredWalk =
  | { ok: false; missing: { a: number; b: number } }
  | { ok: true; hops: RouteHop[]; anchors: number[]; lengthM: number; timeS: number };

/**
 * Walks a stored leg's nodes on these tables: each hop must be an arc in that
 * direction. Hops, length and time are computed as `legFromNodes` computes them,
 * including the navigate overhead per anchor the robot's own search gives.
 */
export function walkStored(t: Tables, nodes: readonly number[]): StoredWalk {
  const walk = hopsOf(t, nodes);
  if (!walk.ok) return walk;
  if (nodes.length === 1 && !t.index.has(nodes[0] ?? -1)) {
    return { ok: false, missing: { a: nodes[0] ?? -1, b: nodes[0] ?? -1 } };
  }
  const anchors = anchorsOf(t, nodes);
  const time = walk.travelS + t.navigateOverheadS * anchors.length;
  const length = walk.hops.reduce((s, h) => s + h.lengthM, 0);
  return { ok: true, hops: walk.hops, anchors, lengthM: r3(length), timeS: r3(time) };
}

interface CacheEntry {
  builtAt: string;
  tables: Tables;
}

/** Decoded tables, least recently used first, bounded by decoded bytes. */
export class TablesCache {
  private readonly entries = new Map<string, CacheEntry>();
  private used = 0;

  constructor(private readonly limit: number = CACHE_BYTES) {}

  static key(tenantId: string, versionId: string, engineVersion: number): string {
    return `${tenantId}:${versionId}:${engineVersion}`;
  }

  get(key: string, builtAt: string): Tables | undefined {
    const e = this.entries.get(key);
    if (e === undefined) return undefined;
    if (e.builtAt !== builtAt) {
      this.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, e);
    return e.tables;
  }

  set(key: string, builtAt: string, tables: Tables): void {
    this.delete(key);
    if (tables.bytes > this.limit) return;
    this.entries.set(key, { builtAt, tables });
    this.used += tables.bytes;
    for (const [k] of this.entries) {
      if (this.used <= this.limit) break;
      this.delete(k);
    }
  }

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.used;
  }

  private delete(key: string): void {
    const e = this.entries.get(key);
    if (e === undefined) return;
    this.entries.delete(key);
    this.used -= e.tables.bytes;
  }
}

export type TablesLookup =
  | { kind: "ready"; tables: Tables }
  | { kind: "pending" }
  | { kind: "too_large" }
  | { kind: "failed" };

interface MetaRow {
  version_id: string;
  engine_version: number | null;
  status: "ready" | "too_large" | "failed" | null;
  built_at: Date | null;
}

/**
 * A version's tables, in the request's tenant transaction (RLS applies).
 * `not-found` for a version the site does not have; a missing or stale row,
 * or a blob this code cannot decode, enqueues `routes.tables` and is pending.
 */
export async function versionTables(
  q: Query,
  cache: TablesCache,
  tenantId: string,
  siteId: string,
  number: number,
): Promise<TablesLookup> {
  const rows = await q.query<MetaRow>(
    `SELECT v.id AS version_id, t.engine_version, t.status, t.built_at
       FROM app.map_versions v
       LEFT JOIN app.route_travel_tables t ON t.tenant_id = v.tenant_id AND t.version_id = v.id
      WHERE v.site_id = $1 AND v.number = $2`,
    [siteId, number],
  );
  const row = rows[0];
  if (row === undefined) throw new ProblemError("not-found");
  const versionId = row.version_id;
  const pending = async (): Promise<TablesLookup> => {
    await enqueue(q, "routes.tables", { versionId }, { uniqueKey: `route-tables:${versionId}` });
    return { kind: "pending" };
  };
  if (row.status === null || row.engine_version === null || row.built_at === null) return pending();
  if (row.engine_version < ENGINE_VERSION) return pending();
  if (row.status === "too_large") return { kind: "too_large" };
  if (row.status === "failed") return { kind: "failed" };
  const key = TablesCache.key(tenantId, versionId, row.engine_version);
  const builtAt = row.built_at.toISOString();
  const hit = cache.get(key, builtAt);
  if (hit !== undefined) return { kind: "ready", tables: hit };
  const blobs = await q.query<{ tables: Buffer | null }>(
    "SELECT tables FROM app.route_travel_tables WHERE version_id = $1 AND engine_version = $2",
    [versionId, row.engine_version],
  );
  const blob = blobs[0]?.tables ?? null;
  const tables = blob === null ? null : decodeTables(blob);
  if (tables === null) return pending();
  cache.set(key, builtAt, tables);
  return { kind: "ready", tables };
}

/** Whether the catalogue has a robot model with this code. */
export async function robotModelExists(q: Query, code: string): Promise<boolean> {
  const rows = await q.query<{ found: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM app.robot_models WHERE code = $1) AS found",
    [code],
  );
  return rows[0]?.found === true;
}
