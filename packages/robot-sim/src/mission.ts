// A synthetic mission file for SimRobot (CLAUDE.md §5.2, fixture policy:
// protocol content, no physics): `nodes` navigate steps, each taking the
// robot's waypoint time. Moved here from api's link-test support (F-10), so
// the console's stack tests use the same file.
import { createHash } from "node:crypto";

export function syntheticMission(
  name: string,
  nodes: number,
): { name: string; content: string; sha256: string } {
  const content = JSON.stringify({
    synthetic: true,
    steps: Array.from({ length: nodes }, (_, i) => ({ action: "navigate", node: i + 1 })),
  });
  return { name, content, sha256: createHash("sha256").update(content).digest("hex") };
}
