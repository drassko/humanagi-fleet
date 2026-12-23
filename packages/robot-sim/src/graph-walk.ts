/**
 * A simulated robot walking a real pose graph (F-14a Technical Plan §10, plan
 * item 47). The graph is an F-13 `graph.json`, read with F-13's own check; the
 * motion is synthetic: edge to edge at a fixed speed, the next neighbour picked
 * at random with a fixed seed (never straight back, unless it is a dead end),
 * heading along the edge. The same seed and walking time give the same pose.
 */
import { readFileSync } from "node:fs";
import { checkPoseGraph } from "@humanagi/shared/maps";

export interface WalkNode {
  id: number;
  x: number;
  y: number;
  neighbors: number[];
}

export interface WalkGraph {
  nodes: ReadonlyMap<number, WalkNode>;
  /** The header's `graph_id`, or "" when the file has none. */
  graphId: string;
}

export interface WalkPose {
  x: number;
  y: number;
  /** Radians, counter-clockwise from the map's x axis. */
  heading: number;
}

/** Parses and checks a graph file; refuses one F-13 would refuse, or one without an edge. */
export function parseGraph(bytes: Uint8Array): WalkGraph {
  const checked = checkPoseGraph(bytes);
  if (!checked.ok) {
    throw new Error(`graph refused: ${checked.refusals.map((r) => r.code).join(", ")}`);
  }
  const nodes = new Map<number, WalkNode>(
    checked.rows.nodes.map((n) => [
      n.node_id,
      { id: n.node_id, x: n.x, y: n.y, neighbors: n.neighbors.filter((m) => m !== n.node_id) },
    ]),
  );
  if (![...nodes.values()].some((n) => n.neighbors.length > 0)) {
    throw new Error("graph refused: no edge to walk");
  }
  return { nodes, graphId: checked.header.graph_id ?? "" };
}

export function loadGraph(path: string): WalkGraph {
  return parseGraph(readFileSync(path));
}

/** mulberry32: a small seeded generator, so a robot walks the same way every run. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class GraphWalker {
  private readonly random: () => number;
  private from: WalkNode;
  private to: WalkNode;
  /** Walking time at which the current leg started, and its length in ms. */
  private legStart = 0;
  private legMs: number;

  constructor(
    private readonly graph: WalkGraph,
    private readonly speedMps: number,
    seed: number,
  ) {
    if (!(speedMps > 0)) throw new Error("walk speed must be above 0");
    this.random = seeded(seed);
    const starts = [...graph.nodes.values()]
      .filter((n) => n.neighbors.length > 0)
      .sort((a, b) => a.id - b.id);
    const start = starts[Math.floor(this.random() * starts.length)] as WalkNode;
    this.from = start;
    this.to = this.pick(start, null);
    this.legMs = this.lengthMs(this.from, this.to);
  }

  /** The next node from `at`, not back to `came` unless it is a dead end. */
  private pick(at: WalkNode, came: WalkNode | null): WalkNode {
    const onward = at.neighbors.filter((id) => id !== came?.id && this.graph.nodes.has(id));
    const choices = onward.length > 0 ? onward : came !== null ? [came.id] : at.neighbors;
    const id = choices[Math.floor(this.random() * choices.length)] as number;
    return this.graph.nodes.get(id) as WalkNode;
  }

  private lengthMs(a: WalkNode, b: WalkNode): number {
    return (Math.hypot(b.x - a.x, b.y - a.y) / this.speedMps) * 1000;
  }

  /** The pose after walking for `walkedMs` (only forward: an earlier time gives the current leg's start). */
  at(walkedMs: number): WalkPose {
    // Zero-length edges (two nodes at one place) are stepped over at once.
    let guard = 0;
    while (walkedMs >= this.legStart + this.legMs && guard < 100_000) {
      this.legStart += this.legMs;
      const next = this.pick(this.to, this.from);
      this.from = this.to;
      this.to = next;
      this.legMs = this.lengthMs(this.from, this.to);
      guard += 1;
    }
    const share = this.legMs <= 0 ? 1 : Math.max(0, (walkedMs - this.legStart) / this.legMs);
    return {
      x: this.from.x + (this.to.x - this.from.x) * share,
      y: this.from.y + (this.to.y - this.from.y) * share,
      heading: Math.atan2(this.to.y - this.from.y, this.to.x - this.from.x),
    };
  }
}
