# ADR-0047: Legacy map import; the platform is the master of maps and route graphs

- **Status:** Accepted
- **Date:** 2026-12-22
- **Decision log:** — (refines D-23; no decision of its own)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **References:** [ADR-0023](0023-map-editor-signed-map-bundles.md)
- **Amended by:** [ADR-0053](0053-generated-graph-files-and-handovers.md) and [ADR-0056](0056-remap-gate.md) (F-15a, 2026-12-26)

## Context

D-23 and ADR-0023 assume the robot uploads a point cloud, an occupancy grid and frame metadata after a mapping run, and that maps are edited in the console. Today's robots (the A2-W's legacy edge stack) make their maps on the robot: an operator maps the site in tiles with the robot's web app, the robot stitches them into one binary PCD, and records a pose graph node by node. Missions on the robot name the `.pcd`, the graph file and integer node ids. Nothing sends a map to any platform; the previous platform refused point clouds, and the edge team's written answers (`NAV_CONTRACT_ANSWERS.md` K1, K2) make the robot's web app the only authoring tool for maps and graphs.

The edge will be reworked to fit this platform later. Until then the platform needs each site's map and route graph for the live map (F-14), the map editor (F-15) and the route planner (F-16). The F-13 design is [`docs/designs/F-13-map-upload.md`](../designs/F-13-map-upload.md).

## Decision

The platform is the master of each site's map and route graph, starting with today's edge.

- **Import.** A tenant admin or site manager imports the robot's stitched `.pcd` and pose graph in the console. The import becomes current only as a whole, after a worker has verified the stored cloud (ADR-0048) and checked that the graph lies in the cloud's frame.
- **One Map per coordinate frame.** An import whose `.pcd` matches the current Map's base adds a version to that Map; any other `.pcd` creates a new Map that replaces the current one. Replaced Maps are kept and can be made current again.
- **Version numbers** count per site across all its Maps and only grow: every change of what is current, import or make-current, takes the next number. A bare `map_version` on the wire then names one Map and version on a site.
- **One graph per Map** in phase 1; a second robot graph on the same robot map is refused.
- **The robot's identity is kept:** node ids, the identity header (`graph_id`, `map_id`, names), `next_node_id`, and `edge_settings` (per-edge `blind` and `speed`, read exactly as the robot's parser reads them). The platform mints no node ids before F-15.
- **Import checks follow the robot.** What the robot itself tolerates is imported with a warning; only what the platform can't represent (duplicate node ids, dangling or one-sided neighbours) is refused.
- **Export.** A version exports the uploaded `.pcd` and graph file byte for byte, under their original names, for a person to copy onto the robot until map bundles reach robots over Robot Link.
- **The edge contract** (`NAV_CONTRACT_ANSWERS.md` K1 and K2) is reversed for maps and graphs; missions are unchanged (D3) until F-18. The edge team is told in writing (`docs/designs/F-13-edge-team-note.md`).

## Options considered

### Option A — Console import, platform as master (chosen)

- Pros: works with today's robots; the platform owns the graph it plans on; the robot's files survive the round trip.
- Cons: a manual copy back to the robot; robot-side edits keep happening until the edge rework and must be imported.

### Option B — The robot uploads maps on `Ingest.Upload` as a run of kind `mapping`

- Pros: no person in the loop.
- Cons: no robot sends maps today, and the edge work isn't planned.
- Why rejected: no producer until the edge rework.

### Option C — The robot's web app stays the master; the platform keeps read-only copies

- Pros: matches the edge contract; nothing changes on the robot.
- Cons: the editor, the planner and dispatch couldn't own the graph they work on.
- Why rejected: the platform must own the route graph.

## Consequences

**Positive**

- Sites get maps on the platform with today's robots; F-14 to F-16 can start.
- Node history never mixes two frames.

**Negative / costs we accept**

- Two places can edit a graph until the edge rework; F-15 adds a reviewed diff for robot-side edits and decides the node-id policy.
- Publishing to a robot is a manual copy (runbook `docs/runbooks/map-copy-to-robot.md`) until map bundles.

**Follow-up work**

- F-15: graph diff for robot-side edits, generating graph files from edited rows, the node-id policy.
- A later item: carrying annotations over a re-map by registration; robot-side drift detection.

## Revisit when

- The reworked edge can send maps and receive bundles.
- A site needs several graphs on one robot map.

## References

- F-13 design, Technical Plan §2–§5, §9, §11, §12
- `NAV_CONTRACT_ANSWERS.md` K1, K2, D3; `EDGE_CHANGES_GRAPH.md`; `graph_identity.hpp`, `edge_settings.hpp` (`Human-AGI/go2w_edge_navigation` at `75c45ca`)

## Amended by ADR-0053 and ADR-0056 (2026-12-26)

F-15a makes the platform write graph files as well as store them. ADR-0053: a published version's file is generated with the platform's stamp, given to one robot at a time with its own node-id window, and a robot's changed graph on the current Map's point cloud is brought back as a robot review onto the draft; the import refuses it (`use_robot_review`) instead of adding a version. ADR-0056: a new point cloud that leaves zones, docks or notes behind needs a confirmation, and the new Map is handed to robots only after a publish acknowledges the old Map's zones.
