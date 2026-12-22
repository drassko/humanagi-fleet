# F-13 Map upload and processing

* **Author:** Dragan Stankovski
* **Date:** 2026-12-21

## Overview

Today's robots build their maps on the robot. An operator drives the A2-W with the robot's own web app. SLAM on PC2 maps the site in tiles, which are stitched by ICP into `<site>.pcd`. The pose graph is captured node by node with `slam_pose`, and missions on the robot name the `.pcd`, the graph file and integer node ids. Nothing sends a map to any platform. The old platform team refused point clouds and left mapping and graph editing to the robot (`NAV_CONTRACT_ANSWERS.md` K1, K2; `EDGE_CHANGES_GRAPH.md` §6; repository `Human-AGI/go2w_edge_navigation`, branch `a2w_edge_navigation` at `75c45ca`).

F-13 makes the platform the master of each site's map and route graph, starting with today's edge:
- A person uploads the robot's stitched `.pcd` and pose-graph JSON in the console. That person is one of the author's engineers, with an ordinary tenant account, or a customer site manager.
- The platform versions the map and imports the graph as the route graph, keeping the robot's node ids.
- It derives a 2D display grid from the point cloud for the live map and the map editor.
- It exports a version back in the robot's own file formats, for a manual copy onto the robot.

F-14 (live map), F-15 (map editor) and F-16 (route planning) build on this.

## Analysis

A seven-lens Goldfish review (`f13_brainstorm_report.md`) found little risk in the processing itself: even site B's 1.7 M points take seconds of numpy work. It found the risk in four places.

**1. No worker or job queue exists yet.**
- `workers/worker` is an empty skeleton, and the compose file has no worker service.
- The Python tenant entry point, the worker's internal TLS and pg-boss all belong to F-20 (ADR-0037, ADR-0010 amendment, backlog F-20).
- ADR-0046's "revisit when a second producer of work appears" trigger fires here. `analysis_ready` can't be reused: it has a foreign key to `captures`.
- Graph import needs no worker. It can run synchronously in `api`.
- Only the grid needs a Python job. So F-13 either waits for part of F-20 or brings that part forward.

**2. F-12's security rules close the browser upload path.**
- Nginx's `/files/` allows only GET and HEAD, and `check-isolation.sh` asserts that.
- Request bodies are limited to 1 MiB, and `api` signs GET links only.
- `ingest`'s sweeper deletes any `staging/` prefix that has no upload row. A map uploaded there would be lost without warning, against rule 9.
- The reviewers converge on two paths:
  - the graph JSON, about 30–100 KB, goes in a REST body;
  - the `.pcd` goes by presigned PUT under a new prefix, through a narrow Nginx PUT location, with the SHA-256 computed in the browser. The worker's full read of the file for the grid doubles as the rule 9 read-back.

**3. The edge already ships identity, and more.**
- Current edge graph files carry `graph_id`, `map_id`, `graph_name`, `map_name` and a persisted `next_node_id` (`graph_identity.hpp`). The July samples predate that.
- The files also carry an `edge_settings` array with per-edge `blind` (obstacle avoidance off) and `speed` (`edge_settings.hpp`).
- An import or export that drops `edge_settings` silently removes speed limits, a rule 6 risk. A site manager who can't see `blind` may publish an edge where nothing stops for an obstacle.
- A re-map restarts node ids at 0 in a new frame.
- The wire's `map_version` is a bare `uint32` with no map id (`pose.proto`, `state.proto`).

**4. Two masters.**
- The robot's web app stays able to add nodes (`slam_pose` allocates from the file's `next_node_id`) and to re-map.
- Once F-15 edits graphs, both sides will hand out the same node id for different places unless the design prevents it.
- The platform can't see robot-side edits, and nothing on the wire reports which map or graph a robot has loaded (F-41 excluded map identity; F-42 isn't done).
- This reverses the edge contract (K1, K2, for maps and graphs; missions stay as D3 says) and ADR-0023 Option C. It needs an ADR and a note to the edge team.

**Contradiction resolved by the author's decisions.** The architecture assumes the robot uploads a planning-grade grid that feeds bundles and blocking validation. F-13 instead derives a display grid on the platform and makes validation against it warnings only. Every document that treats the grid as authoritative needs the same change in the same PR:
- CLAUDE.md §3, §9, §10 and §15;
- the architecture document's maps, map-editor and data-model sections;
- ADR-0023 and ADR-0010;
- the F-12 design's `mapping` forward note;
- the backlog entries for F-13, F-15 and F-16.

**Ideal final result.**
- The map and graph a robot drives on exist in one authored place, identified by content.
- The platform holds immutable bases (the original `.pcd` and its hash) with versioned graphs and annotations on top. Grids, export files and later bundles are reproducible from a base.
- Each robot reports the hashes it has loaded, and a mismatch blocks dispatch.
- Robot-side edits enter only as reviewed proposals.

The phase 1 approximation:
- a person uploads once, and the platform verifies the files and pins their hashes;
- the graph is usable at once, and the 2D layer follows within minutes;
- node ids are allocated in one place and never go backwards;
- export reproduces the robot's files without loss, under the same names, ids and `edge_settings`;
- the grid is labelled as a display raster.

## Goals vs. Non-Goals

* **In-scope goals:**
  - Console upload of a site's stitched `.pcd` and pose-graph JSON by tenant admins and site managers (own sites), through a site-scoped map capability. The `.pcd` goes by a presigned PUT link through a narrow Nginx location; the graph JSON goes in the REST body.
  - Map and version records per site: one Map per coordinate frame, version numbers counted per site across all its Maps, one graph per Map. The original `.pcd` and graph are kept unchanged and their hashes pinned.
  - Making an older version current again (republish), and making a replaced Map the site's current map again; both audited.
  - Graph import as the route graph:
    - the robot's node ids kept;
    - the identity header, `edge_settings` and `next_node_id` kept;
    - 3D positions and full quaternions stored;
    - structural checks only.
  - A 2D display grid derived from the point cloud with ground seeded from the route graph, labelled display-only.
  - A written note to the edge team: the platform is the master of maps and graphs, reversing their K1 and K2 answers for maps and graphs (missions are unchanged).
  - Export of a version in the robot's formats, for a manual copy onto the robot.
  - Reduced fixtures from sample sites A and C.
* **Out-of-scope non-goals:**
  - Robot-initiated map upload; F-12's `kind = 'mapping'` note is closed.
  - Point-cloud tiling and the 3D view (phase 2).
  - A planning-grade traversability grid; the grid in signed bundles.
  - Carrying annotations over on a re-map by point-cloud registration (a later item).
  - Map editing and publishing with blocking validation, and POIs (F-15).
  - Robot-side drift detection on the wire.
  - Graph-only re-import of robot-side edits with a diff a person accepts (a known gap, left to F-15).
  - The node-id policy for platform edits (F-15).
  - The worker runtime and pg-boss (the first half of a split F-20, built before F-13's grid).
  - Vendor-specific account handling: engineers use accounts on the customer's email domain.
  - `map_server` PNG and YAML input (no producer and no sample).
  - LAS and geo-reference.

## Alternatives Weighed

* **Robot uploads the map through `Ingest.Upload` as a run of kind `mapping`.** Rejected by author: no robot sends maps today, and the edge team owns mapping on the robot. The path would wait on edge work that isn't planned. Maps come in by console upload.
* **Robot web app stays the master; the platform keeps read-only copies.** Rejected by author: the platform must own the route graph for the map editor, the route planner and dispatch. The edge will later be rewritten to fit the platform; small edge changes are acceptable now.
* **The author's engineers upload as super admins.** Rejected by author: the super admin acts inside a tenant only through support access (ADR-0031, F-40, not built). Engineers use ordinary tenant accounts, and customer site managers can upload too.
* **A planning-grade traversability grid in F-13.** Rejected by author: nothing on the legacy robot reads a grid, and the planner works on the route graph. Phase 1 needs a display grid, and validation against it is warnings only.
* **Point-cloud tiling in phase 1.** Rejected by author: only the phase 2 3D view would read the tiles, and that viewer's choice would set their format. The original `.pcd` is kept.
* **Carry annotations over on a re-map by registration in F-13.** Rejected by author: a re-map is a new import for now. Registration and carry-over are a later item, worth doing once F-15 has annotations to carry.
* **Keep F-13 independent of F-20 with a state row and a minimal Python poller (ADR-0046 style).** Rejected by author: F-20 is split instead, and its infrastructure half (worker container, Python tenant entry point, internal TLS, pg-boss with a Python client) is built before F-13's grid, so nothing is built twice.
* **A re-map as a new version of the same Map.** Rejected by author: a re-map is a new coordinate frame with node ids restarting at 0, so one Map holds one frame. A re-map creates a new Map that replaces the old one, which is kept and can be made current again.
* **An additive `map_id` field on the wire.** Rejected by author: version numbers count per site across all its Maps, so a bare `map_version` names one Map and version with no proto change.
* **Several robot graphs per Map.** Rejected by author: one graph per Map in phase 1; a second graph for the same map is refused.
* **Imports held to F-15's blocking validation.** Rejected by author: an import is what the robot drives on today and becomes current once its point cloud is verified, with semantic problems (site A's islands, site B's duplicate names) as warnings. F-15's blocking checks apply to versions published from the editor.
* **Graph-only re-import with a diff in F-13.** Rejected by author: F-13 has no platform edits to protect, so it's a known gap left to F-15.
* **Deciding the node-id policy (disjoint range or robot-side freeze) in F-13.** Rejected by author: F-13 mints no ids; F-15 decides.
* **Vendor domain in customer tenants, expiring accounts and a vendor marker.** Rejected by author: until the edge is reworked, the author's engineers use accounts on the customer's email domain; tenant admins and site managers manage maps.
* **A height-and-density raster, or SMRF-style ground filtering.** Rejected by author: the grid seeds ground from the route graph, reliable where the robot drives, unknown far from it.
* **A synthetic ground-truth point cloud for tests.** Rejected by author: tests use the real fixtures A and C only (CLAUDE.md §5.2).
* **Stream the `.pcd` through `api`.** Rejected by author: it would give `api` write access to object storage, which F-12 rejected and F-29 plans against. A presigned PUT through a narrow Nginx location is used instead.
* **Tests read the real sample maps directly.** Rejected: CI doesn't have the git-ignored `sample_maps/`. The author agreed to commit reduced, anonymised copies of sites A and C.

## Key Decisions & Staging for Next Steps

Decided by the author in this brainstorm:
1. The platform is the master of the map and the pose graph, even with today's edge. Small edge changes are acceptable now. Publishing to a robot may be a manual copy at first. A written note tells the edge team (reversing K1 and K2 for maps and graphs).
2. Uploads happen in the console, by tenant admins and site managers (own sites). The author's engineers use accounts on the customer's email domain; nothing vendor-specific is added.
3. Graph import keeps the robot's node ids, the identity header, `edge_settings` and `next_node_id`. F-13 mints no ids; the node-id policy for platform edits is F-15's.
4. The 2D grid is display-only in phase 1, derived with ground seeded from the route graph. Validation against it is warnings only.
5. Export in the robot's formats is part of F-13.
6. No point-cloud tiling in phase 1.
7. One Map = one coordinate frame. A re-map creates a new Map that replaces the old one; the old one is kept, and a person can make it current again. Carry-over by registration comes later.
8. Version numbers count per site across all its Maps; `0` stays "unknown". Rollback within a Map republishes an older version as a new one.
9. One graph per Map in phase 1; a second graph for the same map is refused.
10. An import becomes current as a whole (all or nothing) once the worker has verified the point cloud and the frame, normally within minutes; nothing half-imported is ever current (decided while drafting). Structural checks block; semantic problems are stored as warnings. F-15's blocking checks apply only to versions published from the editor.
11. Robot-side edits after import: until F-15 adds a diff a person reviews, a robot-side graph edit is imported with the same `.pcd` and becomes a new version of the current Map, replacing the graph whole (amended in review, RV1, 2026-12-22; first decided as "a fresh import, which creates a new Map").
12. Reduced copies of sites A and C are committed as fixtures. Tests use real fixtures only, no synthetic clouds.
13. F-20 is split: its infrastructure half (worker container, Python tenant entry point, internal TLS, pg-boss with a Python client) comes before F-13's grid. F-13's graph checks, data model and API can be built in parallel; committing an import needs F-20a (corrected in review, 2026-12-22).
14. The `.pcd` goes by a presigned PUT link through a narrow Nginx location to a key the server picks outside `staging/`; the worker's full read is the rule 9 read-back; `api` stays sign-only. An ADR amends F-12 §9.

For the draft:
- New backlog item for F-20's infrastructure half, ordered before F-13.
- ADRs: legacy map import with the platform as master (notes ADR-0023); the browser PUT path (amends F-12 §9, notes ADR-0030); grid trust and validation severity (amends D-23's validation list). Changes to the architecture document, CLAUDE.md, the backlog (F-13, F-15, F-16, F-20) and ADR-0010 in the same PR.
- Inputs to confirm: the LiDAR's height above the ground on the A2-W (input 4).
- From the review, to carry into the design: store 3D positions and full quaternions; content-addressed bases so a version doesn't copy the 20 MB cloud; export under the robot's original file names with a copy runbook; record the owner's consent for fixtures A and C in `docs/inputs/maps/SOURCE.md`; cut `map_server` PNG and YAML input and POI tables. A semantic graph hash (RFC 8785 canonical JSON) is left to the later robot-side drift-detection item (decided while drafting); F-13 stores the SHA-256 of the uploaded files only.
