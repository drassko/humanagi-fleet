// Which entries of a legacy `measure` step the simulator captures with (F-18b
// §8). A session entry (an action that opens or closes a sensor's session, for
// example luxonis_camera start / stop) never captures; neither do body_tilt and
// gimbal, which only move the robot. Session actions come from the same data
// the compiler uses: the legacy bindings and the launch descriptors.
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parseDescriptor, type SensorType } from "@humanagi/sensor-schema";
import { LAUNCH_DESCRIPTORS_DIR } from "@humanagi/sensor-schema/node";

/** A sensor entry of a legacy `measure` step. */
export interface LegacyEntry {
  sensor?: unknown;
  action?: unknown;
}

const MOVES = new Set(["body_tilt", "gimbal"]);

let sessions: Map<string, Set<string>> | undefined;

/** Legacy sensor name → its session actions (role opens or closes), read once. */
function sessionActions(): Map<string, Set<string>> {
  if (sessions !== undefined) return sessions;
  const bindings = (
    JSON.parse(
      readFileSync(
        createRequire(import.meta.url).resolve("@humanagi/sensor-schema/legacy-bindings.json"),
        "utf8",
      ),
    ) as { bindings: Record<string, string> }
  ).bindings;
  const byType = new Map<string, Set<string>>();
  for (const file of readdirSync(LAUNCH_DESCRIPTORS_DIR).filter((f) => /\.ya?ml$/.test(f))) {
    const d = parseDescriptor(readFileSync(join(LAUNCH_DESCRIPTORS_DIR, file), "utf8")) as
      Partial<SensorType> | undefined;
    if (d?.kind !== "SensorType" || typeof d.id !== "string" || typeof d.version !== "string")
      continue;
    const actions = new Set(
      (d.actions ?? [])
        .filter((a) => a.session?.role === "opens" || a.session?.role === "closes")
        .map((a) => a.id),
    );
    byType.set(`${d.id}@${d.version.split(".")[0]}`, actions);
  }
  sessions = new Map();
  for (const [type, legacy] of Object.entries(bindings)) {
    const actions = byType.get(type);
    if (actions !== undefined && actions.size > 0) sessions.set(legacy, actions);
  }
  return sessions;
}

/** Whether a `measure` entry produces a capture: not a move, not a session entry. */
export function capturesWith(entry: LegacyEntry): boolean {
  if (typeof entry.sensor !== "string" || MOVES.has(entry.sensor)) return false;
  const session = sessionActions().get(entry.sensor);
  return !(session !== undefined && typeof entry.action === "string" && session.has(entry.action));
}
