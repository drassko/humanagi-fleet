# Sample maps from the legacy edge stack (input 5, partly; input 9, partly)

**Where the data is:** in `sample_maps/` at the repository root, on the owner's machine. It is git-ignored on purpose: it holds real production maps of customer sites, about 60 MB. This file records its format and what it means for M5, so the backlog and designs can rely on it without the data being committed. The sites are called A–E here. The file names, which are site names, stay in the local folder's `ANALYSIS.md`.

**Origin:** the robots' legacy edge stack (`unitree_slam` on PC2, driven by the navigation stack in `../edge-navigation/`). The files were copied from the robots' `/home/unitree/map`, `/home/unitree/poses` and `/home/unitree/missions` folders (July 2026). Analysed on 2026-12-18.

## What is there

| Folder | Files | Format |
| --- | --- | --- |
| `pcd_maps/` | 5 (one per site) | PCD v0.7, `DATA binary`, fields `x y z` (float32), unorganised (`HEIGHT 1`); 0.48–1.69 M points, 5.8–20 MB each. No intensity, colour or normals |
| `poses/` | 5 | JSON `{"graph": [ { "id", "name", "neighbors": [id…], "pose": { "x","y","z","q_w","q_x","q_y","q_z" } } ] }`: the pose graph the robot navigates on |
| `missions/` | 5 (4 sites; one is a shortened copy) | JSON `{"mission_id", "mission_steps": [...]}`: the robot's mission file |
| `map_images/` | 5 | PNG screenshots (RGBA, 383–1266 px): the point cloud seen from above, with the pose graph drawn on top. **Not occupancy grids:** no `map.yaml`, no resolution or origin, and the graph is burnt in |

**Not there:** a 2D occupancy grid (`map_server` PNG + YAML), frame metadata, a geo-reference, a map or graph identity (no `graph_id` header; see `../edge-comms-agent/docs/EDGE_CHANGES_GRAPH.md`), and a map version.

## The sites

| Site | Points | Cloud extent (m) | Height span of the cloud | Graph nodes / edges | Graph length | Named nodes | Mission |
| --- | --- | --- | --- | --- | --- | --- | --- |
| A | 1.08 M | 130 × 123 | −12.6 … 10.2 m; route nodes −5.6 … 0.0 m | 126 / 151 | 526 m | 26 | 28 stops (2 targets missing from the graph) and a 10-stop copy |
| B | 1.69 M | 123 × 145 | −11.6 … 9.9 m; route nodes −5.2 … 0.0 m | 112 / 139 | 506 m | 21 (3 names used twice) | 23 stops |
| C | 0.48 M | 87 × 118 | −6.0 … 10.7 m | 38 / 48 | 167 m | 10 | 12 stops |
| D | 1.13 M | 131 × 136 | −6.8 … 11.5 m | 59 / 62 | 266 m | 12 | 14 stops |
| E | 0.67 M | 173 × 115 | −6.6 … 10.9 m | 62 / 63 | 218 m | 8 | none |

These are outdoor industrial sites. Each graph node lies inside its cloud's extent, so the cloud and the graph share one map frame, with node 0 ("home") near the origin.

## Formats in detail

**Pose graph**
- `id`: an integer. Ids have gaps (a graph of 126 nodes has ids 0–128).
- `name`: empty or an asset label (`pyro278` for a fire extinguisher, `kinitiras` for a motor, `leak3`, `klivanos1` for a kiln, …). Named nodes are where the robot inspects; unnamed nodes are path waypoints.
- `neighbors`: symmetric adjacency, with no direction, cost or width. Edges are 0.03–9.8 m long, about 3.5 m on average.
- `pose`: a 3D position and a quaternion. The quaternions are near-upright; the heading is the yaw.

**Mission file**, in this step order:
- `stand_up`;
- `relocate` with `map_file`, `graph_file` (absolute robot paths) and `init_node_id`;
- pairs of `navigate {target_node_id}` and `measure {sensors: [...]}`;
- `stand_down`.

Each step has `required`: true for movement, false for `measure`. A stop has 0–2 `measure` steps. The sensors used are:
- `luxonis_camera` with `action` `start`, `capture` or `stop` (one recording opened at the start and closed at the end; stills at stops);
- `gimbal` with `gimbal_pose {pan, tilt}` in degrees (−20 … 40), set before a capture and often reset to 0/0 after;
- `thermal_camera`;
- `sound_imager` (the acoustic camera).

## Findings that matter for the backlog

1. **The robot produces a point cloud and a pose graph, not an occupancy grid.** F-13 assumed a `map_server` PNG + YAML from the robot. With this stack, the 2D grid has to be derived on the platform from the point cloud. These are sloped, multi-level outdoor sites: the route nodes alone span 5–6 m of height. So a single height band does not work; the derivation needs ground estimation (per cell, or along the graph) before obstacles are marked.
2. **The pose graph is the route graph.** It maps directly to F-15's "waypoints and route graph" layer: a node becomes a waypoint with a heading, a neighbour pair an undirected edge, and a named node a POI candidate. The graph carries no edge cost, direction, width or stop/pass-through flag, so the platform's defaults apply (cost = length).
3. **The real data breaks rules the map editor will enforce.** These are useful test cases:
   - site A has 4 isolated nodes (5 connected components): "graph islands", an error;
   - site B uses 3 names twice;
   - site A's mission targets 2 nodes that no longer exist in its graph: the graph was edited 6 days after the mission. This is a real case of a mission running on a newer graph, which map versions and run pinning prevent.
4. **There is no geo-reference and no map identity.** Maps need a platform-assigned version on import, and geo-reference stays optional (D-19).
5. **The missions are today's robot mission format.** F-18 has to produce this format for robots on the legacy stack, via the shim (F-41): `relocate` → map and graph files, `navigate` → node IDs, `measure` → sensor actions with a gimbal aim.
6. **The sensors and actions are real launch-sensor evidence for F-11:**
   - a camera with session actions (start, capture, stop);
   - a pan/tilt gimbal used as the aim of a capture;
   - a thermal camera;
   - an acoustic camera.

   They are not sensor documentation or sample captures (inputs 6 and 7 stay missing).
7. **The screenshots show what the live map and editor base layer look like** for these sites (a top-down raster of the cloud). They are references for F-14 and F-15, not inputs.

## Rules for using this data

**Committed reduced copies (F-13, the owner's consent, 2026-12-21).** Reduced copies of sites A and C are committed under `packages/shared/fixtures/maps/` (`site-a/`, `site-c/`, and `site-c-header/`, site C's graph with an identity header and `edge_settings` added for tests). They were made with `tools/maps/reduce_sample_map.py`: the cloud voxel-downsampled, node and site names replaced, coordinates unchanged; each fixture's `SOURCE.md` records how. The mission files themselves are left out: F-13 doesn't read missions. Since F-16 (the owner's consent, 2026-12-27), sites A and C also carry `stops.json`, the node ids their legacy mission navigates to, in mission order, made with the script's `--mission` option; no asset or site names are written. The samples (July 2026) predate the edge's identity header and `edge_settings`, which current edge graph files carry (`graph_identity.hpp`, `edge_settings.hpp`).

- Do not commit the files as they are. A committed fixture is a reduced copy prepared in the backlog item that needs it (F-13): a downsampled cloud, a graph and a mission, with the site and asset names replaced. It sits under that package's `fixtures/` and follows CLAUDE.md §5.2, which requires real data for maps. Whether reduced copies may be committed is the owner's decision, recorded in F-13's design.
- Tests must not read `sample_maps/` directly: CI does not have it.
