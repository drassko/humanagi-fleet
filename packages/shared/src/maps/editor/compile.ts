/**
 * Zones compiled into the graph file's `edge_settings` (F-15a design §6;
 * F15a-D3, D13; plan item 15). For each edge whose corridor touches a speed
 * zone (both node heights in the zone's band), the compiled speed is the
 * lowest of the zone limits and the edge's speed, where the edge's speed is
 * its authored speed or the version's assumed robot speed. Walls and no-go
 * zones produce no file content: they act only through blocking findings.
 */
import { EDGE_SPEED_MAX, EDGE_SPEED_MIN } from "../constants.js";
import type { MapDocument, PublishRows } from "./document.js";
import { corridorTouches, type Point } from "./geometry.js";
import { inBand } from "./validate.js";

export type EdgeSettingsEntry = PublishRows["edge_settings"][number];

export interface CompiledEdge {
  a: number;
  b: number;
  blind: boolean;
  /** The speed the robot is given (m/s), or null for its own default. */
  speed: number | null;
  /** The speed zones whose limit set it. */
  zones: string[];
}

export interface CompileResult {
  edgeSettings: EdgeSettingsEntry[];
  edges: CompiledEdge[];
  /** The publish summary (plan item 15). */
  summary: {
    /** Edges a speed zone slowed. */
    compiledEdges: number;
    blindEdges: [number, number][];
    /** Edges whose given speed rose against the base version's. */
    speedsRaised: { a: number; b: number; from: number | null; to: number | null }[];
  };
}

const clamp = (v: number) => Math.min(Math.max(v, EDGE_SPEED_MIN), EDGE_SPEED_MAX);
const round = (v: number) => Math.round(v * 1000) / 1000;

function compileEdges(doc: MapDocument): CompiledEdge[] {
  const nodes = new Map(doc.nodes.map((n) => [n.id, n]));
  const speedZones = doc.zones.filter((z) => z.kind === "speed" && z.speedLimitMps !== null);
  return [...doc.edges]
    .sort(
      (e, f) => Math.min(e.a, e.b) - Math.min(f.a, f.b) || Math.max(e.a, e.b) - Math.max(f.a, f.b),
    )
    .map((edge) => {
      const a = nodes.get(edge.a);
      const b = nodes.get(edge.b);
      const touching =
        a === undefined || b === undefined
          ? []
          : speedZones.filter(
              (z) =>
                inBand(z, a.z) &&
                inBand(z, b.z) &&
                corridorTouches([a.x, a.y] as Point, [b.x, b.y] as Point, z.geometry),
            );
      let speed = edge.speed;
      if (touching.length > 0) {
        const limit = Math.min(...touching.map((z) => z.speedLimitMps as number));
        speed = Math.min(limit, edge.speed ?? doc.settings.assumedRobotSpeedMps);
      }
      return {
        a: Math.min(edge.a, edge.b),
        b: Math.max(edge.a, edge.b),
        blind: edge.blind,
        speed: speed === null ? null : round(clamp(speed)),
        zones: touching.map((z) => z.id),
      };
    });
}

/**
 * The file's `edge_settings`: one entry per edge with `blind` or a speed,
 * `{ nodes: [a, b], blind?, speed? }`, which the robot applies both ways.
 */
export function compileEdgeSettings(doc: MapDocument, base?: MapDocument): CompileResult {
  const edges = compileEdges(doc);
  const before = new Map(
    (base === undefined ? [] : compileEdges(base)).map((e) => [`${e.a}-${e.b}`, e.speed]),
  );
  const edgeSettings: EdgeSettingsEntry[] = [];
  for (const e of edges) {
    if (!e.blind && e.speed === null) continue;
    edgeSettings.push({
      nodes: [e.a, e.b],
      ...(e.blind ? { blind: true as const } : {}),
      ...(e.speed !== null ? { speed: e.speed } : {}),
    });
  }
  const speedsRaised: CompileResult["summary"]["speedsRaised"] = [];
  for (const e of edges) {
    const key = `${e.a}-${e.b}`;
    if (!before.has(key)) continue;
    const from = before.get(key) ?? null;
    // No speed means the robot's default (0.5 m/s), read here as the assumed speed.
    const fromValue = from ?? doc.settings.assumedRobotSpeedMps;
    const toValue = e.speed ?? doc.settings.assumedRobotSpeedMps;
    if (toValue > fromValue) speedsRaised.push({ a: e.a, b: e.b, from, to: e.speed });
  }
  return {
    edgeSettings,
    edges,
    summary: {
      compiledEdges: edges.filter((e) => e.zones.length > 0).length,
      blindEdges: edges.filter((e) => e.blind).map((e) => [e.a, e.b]),
      speedsRaised,
    },
  };
}
