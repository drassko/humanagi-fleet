/**
 * The generated graph file (F-15a design §7; F15a-D8, D10, D18; plan item 16).
 *
 * Written as the robot's own `slam_pose.cpp` writes it: nlohmann::json's
 * `dump(4)`, whose objects keep their keys sorted at every level, so the file
 * reads like one the robot saved (found when the robot source was read for
 * plan item 47; the design's first key order is corrected in its build
 * notes). A header field that is null and an empty `edge_settings` list are
 * left out, as the robot's `graph_identity.hpp` writes only known values. The
 * platform's stamp `humanagi: { map_id, version_id }` names the Map and the
 * version, and robots keep it, as they keep every unknown key.
 */
import { canonicalJson } from "../../canonical-json.js";
import type { MapDocument } from "./document.js";
import { neighboursOf } from "./document.js";
import type { EdgeSettingsEntry } from "./compile.js";

export interface GenerateOptions {
  versionId: string;
  mapId: string;
  /** The file's `next_node_id`: the publish's reserved window, or a robot's handover window. */
  nextNodeId: number;
  edgeSettings: EdgeSettingsEntry[];
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

/** The graph file a version or a handover carries, as bytes (UTF-8, 4-space indentation). */
export function generateGraphFile(doc: MapDocument, o: GenerateOptions): Uint8Array {
  const neighbours = neighboursOf(doc);
  const file: Record<string, unknown> = {};
  for (const [key, value] of doc.extraKeys) file[key] = value;
  const header: [string, string | null][] = [
    ["map_id", doc.header.mapId],
    ["map_name", doc.header.mapName],
    ["graph_id", doc.header.graphId],
    ["graph_name", doc.header.graphName],
  ];
  for (const [key, value] of header) if (value !== null) file[key] = value;
  file.next_node_id = o.nextNodeId;
  file.graph = [...doc.nodes]
    .sort((a, b) => a.id - b.id)
    .map((n) => ({
      id: n.id,
      name: n.name ?? "",
      neighbors: neighbours.get(n.id) ?? [],
      pose: { q_w: n.qW, q_x: n.qX, q_y: n.qY, q_z: n.qZ, x: n.x, y: n.y, z: n.z },
    }));
  if (o.edgeSettings.length > 0) file.edge_settings = o.edgeSettings;
  file.humanagi = { map_id: o.mapId, version_id: o.versionId };
  return new TextEncoder().encode(`${JSON.stringify(sortKeys(file), null, 4)}\n`);
}

/**
 * The file's hash with `next_node_id` set to 0, over its canonical JSON, so a
 * version's stored file and every handover of it share one hash (design §9).
 */
export async function canonicalHash(bytes: Uint8Array): Promise<string> {
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
  parsed.next_node_id = 0;
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(canonicalJson(parsed)),
  );
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
