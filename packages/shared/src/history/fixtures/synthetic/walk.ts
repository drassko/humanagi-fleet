// Synthetic (CLAUDE.md §5.2): generated walks for tests and measurements; not real robot traces.
/**
 * A seeded walk over the site A fixture graph's node coordinates (F-14b plan
 * item 1). Each robot walks straight lines between graph nodes at 0.8 m/s,
 * stands still for the given stops (with jitter), and leaves the given gaps
 * with no samples. Points are map-frame samples at `rateHz`, placed on
 * `mapId` with basis `assumed`. It reads the graph file itself, so it is not
 * browser-safe, and it does not import robot-sim (which depends on this
 * package).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { KeptPoint } from "../../types.js";

const GRAPH = join(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../fixtures/maps/site-a/graph.json",
);

const SPEED_MPS = 0.8;

interface GraphNode {
  x: number;
  y: number;
}

/** The graph file's nodes: `{ graph: [{ id, name, neighbors, pose: { x, y, … } }] }`. */
function graphNodes(): GraphNode[] {
  const raw = JSON.parse(readFileSync(GRAPH, "utf8")) as { graph: { pose: GraphNode }[] };
  const out = raw.graph.map((n) => ({ x: n.pose.x, y: n.pose.y }));
  if (out.length < 2) throw new Error(`site A graph: too few nodes in ${GRAPH}`);
  return out;
}

/** A small seeded generator (mulberry32). */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface WalkOptions {
  robotIds: readonly string[];
  fromMs: number;
  toMs: number;
  /** Stop lengths in ms, placed in order along the period. */
  stopsMs?: readonly number[];
  /** Gap lengths in ms (no samples), placed in order along the period. */
  gapsMs?: readonly number[];
  /** Jitter while standing, in metres. */
  jitterM?: number;
  /** Samples per second (1 for raw stored samples). */
  rateHz?: number;
  mapId?: string;
}

export function syntheticWalk(seed: number, opts: WalkOptions): Map<string, KeptPoint[]> {
  const nodes = graphNodes();
  const rateHz = opts.rateHz ?? 1;
  const stepMs = 1000 / rateHz;
  const out = new Map<string, KeptPoint[]>();
  opts.robotIds.forEach((robotId, r) => {
    const rnd = random(seed + r * 7919);
    const span = opts.toMs - opts.fromMs;
    // Events along the period: each stop and gap starts at an evenly spread time.
    const events = [
      ...(opts.stopsMs ?? []).map((len) => ({ kind: "stop" as const, len })),
      ...(opts.gapsMs ?? []).map((len) => ({ kind: "gap" as const, len })),
    ];
    const starts = events.map((e, i) => ({
      ...e,
      at: opts.fromMs + ((i + 1) * span) / (events.length + 1),
    }));
    const points: KeptPoint[] = [];
    let target = Math.floor(rnd() * nodes.length);
    let x = nodes[target]?.x ?? 0;
    let y = nodes[target]?.y ?? 0;
    for (let t = opts.fromMs; t <= opts.toMs; t += stepMs) {
      const event = starts.find((e) => t >= e.at && t < e.at + e.len);
      if (event?.kind === "gap") continue;
      if (event?.kind === "stop") {
        const j = opts.jitterM ?? 0;
        points.push(point(t, x + (rnd() - 0.5) * 2 * j, y + (rnd() - 0.5) * 2 * j, opts.mapId));
        continue;
      }
      const goal = nodes[target] ?? { x, y };
      const dx = goal.x - x;
      const dy = goal.y - y;
      const dist = Math.hypot(dx, dy);
      const move = SPEED_MPS / rateHz;
      if (dist <= move) {
        x = goal.x;
        y = goal.y;
        target = (target + 1 + Math.floor(rnd() * (nodes.length - 1))) % nodes.length;
      } else {
        x += (dx / dist) * move;
        y += (dy / dist) * move;
      }
      points.push(point(t, x, y, opts.mapId));
    }
    out.set(robotId, points);
  });
  return out;
}

function point(t: number, x: number, y: number, mapId: string | undefined): KeptPoint {
  return {
    t: Math.round(t),
    frame: "map",
    x: Math.round(x * 100) / 100,
    y: Math.round(y * 100) / 100,
    h: 0,
    mapId: mapId ?? "map-1",
    basis: "assumed",
    reason: null,
  };
}
