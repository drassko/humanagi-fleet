# F-13 Map upload and processing

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-23; built in six phases, a drift report and a manual check, deviations in "Build notes"). Approved (2026-12-22), after the brainstorm, the draft (every section approved by the author, 2026-12-21) and `/egm:egm-review` Stages 5–9
*   **Review history:** Stage 5 (zoom-out, inventive catalyst; 8 major), Stage 6 (comprehension; 6 major), Stage 7 (design, structure, style; 16 major) resolved together in an interactive breakdown with author decisions RV1–RV3; Stage 8 (intermediate zoom-out; 6 major) and Stage 9 round 1 (implementation readiness, codebase details, style; 4 blockers, 22 major) resolved together, with RV4, and the plan rewritten; a Stage 9 re-audit (2 blockers, 19 major) resolved by auto accept, and the review concluded at the re-audit cap by the author's choice. Records: `goldfish_review_report_stage7.md`, `goldfish_review_report_stage9_round1.md`, `goldfish_review_report.md`.
*   **Date:** 2026-12-21
*   **Backlog item:** F-13 (Full), [`docs/backlog.md`](../backlog.md)
*   **Implements:**
    *   the "Maps, localization and live position" section of the [architecture document](../architecture/architecture-design.md), as amended here (see [11. Departures from the architecture, ADRs and documents](#11-departures-from-the-architecture-adrs-and-documents));
    *   UC-15 (site manager uploads and versions maps);
    *   decisions:
        *   D-12: object storage through the S3 API only;
        *   D-14: tenant on every record, row-level security;
        *   D-19: localization on the robot (the platform stores maps, it doesn't localize);
        *   D-23: map editor, versioned maps (the versioning half; the editor, bundles and robot sync stay with F-15 and later);
        *   D-30: TLS 1.3 on every internal hop;
        *   D-37: database roles and the tenant entry point.
*   **Depends on:** F-03 (tenancy), F-12 (signed links, object keys), and **F-20a**, a new item split from F-20 by this design: the worker container, the Python tenant entry point, internal TLS for the worker, and pg-boss with a Python client. The graph checks, the data model and most of the API can be built without F-20a. Committing any import and deriving the grid need it, so F-20a is on F-13's critical path, and through F-13 on F-14, F-15 and F-16. F-13 needs from F-20a: (1) the pg-boss schema and its grants; (2) the database roles `humanagi_worker` (login) and `humanagi_worker_rw` (tenant); (3) a TypeScript `enqueue(q, queue, data, options)` in `@humanagi/db` that inserts a job through the caller's open transaction; (4) the Python job consumer, with retries, job expiry, the tenant entry point and an object-storage client (TLS 1.3); (5) the `worker` compose service; (6) the audit function grant pattern for the worker (`app.audit_append`).
*   **Inputs:**
    *   input 5 (sample maps), partly received: five real sites from the legacy edge stack, described in [`docs/inputs/maps/SOURCE.md`](../inputs/maps/SOURCE.md). Reduced copies of sites A and C are committed as fixtures, with the owner's consent (2026-12-21).
    *   input 4 (robot specs): the A2-W LiDAR's height above the ground. The grid measures it from the cloud; input 4 confirms it (Open Questions).
    *   the legacy edge source, read for this design: `Human-AGI/go2w_edge_navigation`, branch `a2w_edge_navigation` at `75c45ca` (2026-12-03: `graph_identity.hpp`, `edge_settings.hpp`, `graph_loader.cpp`, `docs/SLAM_MAP_STITCHING_WORKFLOW.md`, `NAV_CONTRACT_ANSWERS.md`), and `Human-AGI/humanagi-platform` `main` (`docs/api/EDGE_CHANGES_GRAPH.md`).
*   **Predecessor:** the F-13 brainstorm brief (seven Goldfish lenses; 14 decisions by the author), published with this design as [`RFC-F-13-map-upload.md`](RFC-F-13-map-upload.md). "Brief #n" below refers to its [Key Decisions](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps).
*   **Decisions made in drafting** (2026-12-21, by the author): the route graph is stored as rows per version (§4); an import becomes current only as a whole, after the worker has verified the point cloud (§2); a semantic graph hash is left to the later drift-detection item.
*   **Review decisions** (Stage 7 round 1, 2026-12-22, accepted by the author): RV1, an import whose `.pcd` matches the current Map's base adds a version to that Map (§2, amends brief #11); RV2, the graph export serves the uploaded file (§9); RV3, every change of what is current takes the next version number (§5). Stage 9 rounds 1 and 2 (2026-12-22): RV4, the route rows keep only what F-14, F-15 and F-16 query; the stored graph file holds everything else (§4). The other findings of Stages 5–9 were resolved as proposed (`goldfish_review_report_stage7.md`, `goldfish_review_report_stage9_round1.md`, `goldfish_review_report.md`); round 2's choices: `@noble/hashes` for hashing in the browser, the commit as a SQL function, the graph sent base64-encoded, the fixture script limited to downsampling, and the Maps page at `/maps` with a site picker.

*   **Note from F-20a (2026-12-22).** F-20a replaced pg-boss with job tables of our own ([ADR-0050](../adr/0050-job-queue-in-postgresql.md)) and set the worker's database access ([ADR-0051](../adr/0051-worker-database-access.md)); its design is [`F-20a-worker-runtime.md`](F-20a-worker-runtime.md) (Technical Plan §13). Seven things change here; the passages they touch are marked "(F-20a note)":
    1.  **The needs list.** Need (1), "the pg-boss schema and its grants", is met by ADR-0050's tables and functions. §7's "F-20a's pg-boss grants" means `EXECUTE` on the job functions, granted by F-20a to `humanagi_worker_rw`.
    2.  **The expiry job becomes a loop.** `map.imports.expire` is no longer a job but a worker loop, `maps.imports_sweep`, calling `app.map_imports_sweep` every 60 s. The function takes `pg_try_advisory_xact_lock(hashtextextended('humanagi.maps.imports-sweep', 0))` and marks each import it ends as ended in the same transaction that returns its incoming keys, so each key is handed out once. The loop deletes the objects after the commit; a key stays in a `cleanup_pending` column on `map_imports` until it has been deleted, so a failed delete is retried on the next tick.
    3.  **Closing an import whose job died.** `map_imports` gains `job_id uuid`, set by `POST …/uploaded` from `enqueue`'s result. The sweep ends `verifying` imports whose job `app.job_state` reports as `dead`, with `failure_reason` `processing_error`, or `expired` when the job's `dead_reason` is `expired`. The 30-minute `p_job_ttl` rule stays as a backstop, and the `map.import` enqueue passes `expireInSeconds: 1800`. `app.map_import_commit` refuses an import that is not in `verifying`.
    4.  **§13's "F-20a's stats line"** is the worker's `queue_stats` line. F-13's own counters (imports committed and failed by reason, grid durations) belong to F-13's P4, logged in the same JSON format.
    5.  **Handlers.** `map.import` is `Audited("maps.import.requested")`: its outcome row is written by `app.map_import_commit`, an invoker function that calls the definer `app.audit_append`, which the worker's audit check sees through `app.audit_head_seq`. Because the function is an invoker, F-13's P4 grants `humanagi_worker_rw` the map-table rights in §7 and adds the role to those tables' policies. `map.grid` is `AuditNone("derived display data")` unless P4 decides otherwise. Both fit F-20a's one result transaction per attempt: the commit, or the grid row, is that transaction.
    6.  **Statement timeout.** The worker login's 30 s `statement_timeout` applies to `app.map_import_commit`; a handler that needs longer sets `SET LOCAL statement_timeout` inside its result transaction.
    7.  **The outcome of a dead import job.** When a `map.import` job dies, this design's sweep marks the import `failed` on its next tick; F-13's tests cover it, not F-20a's.

    Retries are F-20a's: 4 attempts, 30, 60 and 120 s apart; a crash of the job's process is reported by F-20a's supervisor at once and counts as an attempt.
--------------------------------------------------------------------------------

## Terms

| Term | Meaning in this design |
| --- | --- |
| Point cloud, `.pcd` | The robot's 3D map of a site: a binary PCD v0.7 file of `x y z` points (float32) in the robot's map frame, stitched on the robot from SLAM tiles. 0.5–1.7 M points, 6–20 MB in the samples. |
| Pose graph | The robot's JSON file of navigation nodes, under its top-level `graph` key. Each node has an integer `id`, an optional `name`, a 3D position and orientation (`pose`), and `neighbors`. Current edge files also carry an identity header, `next_node_id` and `edge_settings` beside `graph`. The platform imports it as the map's **route graph**. |
| Identity header | The pose graph's sibling keys `graph_id`, `graph_name`, `map_id`, `map_name` (UUIDs for the ids) and `next_node_id` (edge `graph_identity.hpp`). `next_node_id` is the robot's counter: the next id it will hand out, so a deleted node's id is never reused. Absent keys mean "unknown". |
| `edge_settings` | A list in the pose graph of per-edge settings: `blind` (the robot's obstacle avoidance is off on that edge) and `speed` (a speed limit for that edge, 0.1–1.0 m/s) (edge `edge_settings.hpp`). The robot ignores a bad entry with a warning; for an edge listed twice, the first entry wins. |
| Map | One coordinate frame of a site: one point cloud and the route graphs built on it, version by version. A re-map produces a new frame, so it creates a **new Map that replaces** the old one. A site has at most one **current** Map; replaced Maps are kept. |
| Map version | One state of a Map's route graph (and, from F-15, its annotations). Numbered **per site** across all the site's Maps, from 1; `0` means "unknown". A version is immutable. One version per Map is **current**. |
| Base | A Map's point cloud as uploaded, stored once under its SHA-256, with what is derived from it (the grid). All versions of a Map share its base. |
| Display grid | A 2D raster derived from the point cloud on the platform, for people to look at (the live map, the map editor). Cells are free, occupied or unknown. F-13 grids have trust level `display`: nothing plans on them and validation against them gives warnings only (§8, ADR-0049). |
| Import | Uploading a site's pose graph with its `.pcd`. If the `.pcd`'s SHA-256 equals the current Map's base, the import adds a version to that Map; if it equals a replaced Map's base, the import is refused (make that Map current first); otherwise it creates a new Map that replaces the current one. |
| Export | Downloading a version as the robot's own files (`.pcd` and pose graph), for a person to copy onto the robot. |
| Vendor engineers | The author's company installs and commissions the robots for its customers. Its engineers hold ordinary accounts in each customer's tenant, on the customer's email domain. |
| Legacy edge | Today's robot software: the navigation stack and its web app on the A2-W, and the Edge Comms Agent. It builds maps and graphs on the robot and reads them from `/home/unitree/maps/` and the poses folder. |
| The shim | F-41's robot-side translator that lets today's Edge Comms Agent reach this platform's Robot Link (the robot-initiated status and command stream). It sends `map_version = 0`. |
| The simulator, the dev fleet | `packages/robot-sim`'s simulated robots, and the scripted set of them that runs against a dev stack (F-10, F-43). They send `map_version = 1` and a made-up `graph_id`. |
| Tenant entry point | The one code path a service uses to touch tenant data. It opens a transaction, switches to the tenant database role and sets the tenant, so row-level security applies (D-37, [ADR-0037](../adr/0037-database-roles-and-tenant-context.md); in TypeScript `@humanagi/db`, ADR-0044; in Python from F-20a). |
| Rules | CLAUDE.md §2, cited by number: **6** a robot never enters keep-out, never exceeds a speed zone, never changes the published map; **9** no silent data loss; **10** object storage only through the S3 API, browsers only get short-lived signed links; **12** nothing changes a published map without a person; **16** every configuration change is audited. |

## Overview

A robot can't patrol a site the platform knows nothing about. The live map (F-14) needs a picture of the site to draw robots on. The map editor (F-15) needs the site's route graph to edit, and the route planner (F-16) needs it to plan on. All of them start from a site's map. F-13 is how a site's map reaches the platform.

On today's robots, maps are made on the robot. An operator walks the A2-W around the site with the robot's own web app, SLAM maps it in tiles, and the robot stitches them into one point cloud, `<site>.pcd`. The operator then drives to each place the robot should stop and records it as a node of the pose graph. Missions on the robot name the `.pcd`, the graph file and node ids. The previous platform never received these files (`NAV_CONTRACT_ANSWERS.md` K1, K2).

F-13 makes the platform the master of each site's map and route graph (brief #1), starting with today's edge:

1.  **Import.** A tenant admin or a site manager uploads the site's pose graph and `.pcd` in the console; usually this is one of the vendor engineers commissioning the site. The `.pcd` goes to object storage through a short-lived signed upload link; the graph goes in the request. A worker verifies the stored cloud, and only then does the import become current, as a whole.
2.  **Route graph.** The pose graph becomes the version's route graph. Node ids stay the robot's own, so missions on the robot stay valid. The identity header, `next_node_id` and `edge_settings` are kept and shown, including which edges are blind and which have a speed limit.
3.  **Display grid.** A worker derives a 2D grid from the point cloud. The sites are sloped and multi-level, so the ground is estimated starting from the route nodes, where the robot is known to have stood. The grid is for display only.
4.  **Versions.** A graph change on the same point cloud adds a version to the current Map; re-mapping a site creates a new Map that replaces the old one. A person can make any earlier version current again.
5.  **Export.** Any version can be downloaded as the robot's own files under their original names, for a person to copy onto the robot, until robots receive maps over Robot Link.

## The Problem

The platform has no map of any site:

*   There are no tables for maps or route graphs. The wire has a `map_version` field on positions and mission progress, but nothing gives it a meaning: the shim sends `0`, and the simulator sends `1` with a made-up graph id.
*   F-14, F-15 and F-16 all need a site's map and route graph before they can do anything.

Today's maps don't fit what the architecture expected:

*   **The robot makes no occupancy grid.** The architecture says the robot uploads a point cloud, a 2D occupancy grid and frame metadata after a mapping run. Today's robots make only a point cloud and a pose graph. The grid has to be derived on the platform, and the sites are sloped, multi-level outdoor plants (route nodes alone span 5–6 m of height), so one height band can't separate ground from obstacles.
*   **The robot sends nothing.** Maps never leave the robot. The previous platform refused point clouds, and the edge team's written answers make the robot's web app "the only authoring tool" for maps and graphs (`NAV_CONTRACT_ANSWERS.md` K1, K2). Making the platform the master reverses that.
*   **The files carry meaning the platform could lose.** Node ids are what missions point at, and a re-map restarts them at 0 in a new frame. `edge_settings` holds per-edge speed limits and marks edges where the robot's obstacle avoidance is off.

Failure modes this design must prevent:

*   **Silent change of what the robot drives on.** An import or export that drops `edge_settings` removes speed limits (rule 6). One that renumbers nodes, or loses `next_node_id`, breaks every mission on the robot, or lets the robot hand out an id that already means another place.
*   **Two frames mixed.** If a re-map's nodes replaced the old ones under the same Map, node 7 before and after would be different places, and anything keyed on a node (measurements, reports, missions) would mix them without a trace.
*   **A grid taken for more than it is.** A grid derived without ground truth can mark some ramps as walls and some gaps as free. If the planner or the validator treated it as fact, they would refuse graphs the robot drives every day, or accept paths that aren't there.
*   **Lost or altered uploads.** A 20 MB file can't go through the API (1 MiB body limit); the only upload area in object storage (`staging/`) is swept by `ingest`, which would delete a map upload it doesn't recognise; and an upload link that stays valid could overwrite a cloud after it was verified.

## Goals

1.  **A site's map can be imported in the console.** A tenant admin, or a site manager on their own sites, uploads a pose graph and a `.pcd`. The request checks the graph and records the import. The version and its route graph (and, for a new frame, the Map) become current together, in one transaction, once the worker has verified the point cloud, within the import target (Non-Functional Requirements). Nothing half-imported is ever current. Acceptance: fixtures A and C are imported end to end through the API and the worker; a stack test uploads through the console.
2.  **What the robot drives on survives the round trip.** Exporting a version returns the `.pcd` and the graph file exactly as uploaded (for a version made current again, as its source version's upload). Acceptance: byte equality of both exports on fixtures A, C and C-with-header.
3.  **Nothing is lost or altered on the way in (rule 9).** A `.pcd` counts only after the worker has copied the uploaded object to its immutable base key and read the base back in full with the SHA-256 the browser computed. Until then the import is pending; a failed check is shown with its reason. Acceptance: a test that corrupts the uploaded object and sees the import fail.
4.  **Import defects are reported by name.** Defects the platform can't represent refuse the import at request time (Technical Plan §3: duplicate node ids, dangling or one-sided neighbours). Defects in the stored cloud fail the import at verification (a malformed `.pcd`, a graph in another frame). Everything the robot itself tolerates is imported and shown as a warning, with what the robot does about it (Technical Plan §3 lists them). Acceptance: fixture A imports with its islands as warnings.
5.  **One frame per Map, with history kept.** A graph change on the same cloud adds a version to the current Map; a re-map creates a new Map that replaces the old one, and the old Map and its versions stay readable. A person can make any earlier version current again, of the current Map or a replaced one; each time, it becomes a new version with the next number. Each change of what is current is audited (rule 16). Acceptance: database tests for the version counter, the one-current-Map rule, make-current and the audit rows.
6.  **Version numbers name one map on a site.** Versions are numbered per site across all its Maps and only grow, so a `map_version` names one Map and version once robots report it (Technical Plan §5). Acceptance: a database test with two Maps on one site.
7.  **A display grid for every Map.** A worker derives the grid from the point cloud with ground seeded from the route graph, within the grid target (Non-Functional Requirements), and stores it as an image with its resolution, origin and parameters, with trust level `display`. Acceptance, on fixtures A and C: every route node lies on a free cell; at least 98 % of samples along graph edges lie on free cells; at least 2 % of the reached area is occupied. The thresholds are checked once against the full sample sites, with a look at each grid beside its `map_images` screenshot, and the results are recorded in the PR.
8.  **Only the right people manage maps.** Importing, exporting the point cloud and making a version current need a new site-scoped capability, `maps.manage`, held by tenant admins and site managers only. Every role that sees the site sees its maps read-only. Acceptance: the permission matrix tests.

## Non-Goals

*   **Robot-initiated map upload.** Maps come in through the console. F-12's forward note about a `mapping` run kind on `Ingest.Upload` is closed.
*   **Sending maps to robots.** Signed map bundles, robot acknowledgements and dispatch checks belong to later items. Until then a person copies an export onto the robot.
*   **Editing.** The map editor, publishing from the editor with blocking validation, POIs, zones and places are F-15's, and so is generating a graph file from edited rows. F-13 creates no POI table; named nodes stay names on the route graph.
*   **Reviewing robot-side edits as a diff.** Until F-15, a robot-side graph change is imported with the same `.pcd`: it becomes a new version of the current Map, replacing the graph whole. A diff a person reviews before accepting is F-15's.
*   **A node-id policy for platform edits.** F-13 mints no node ids. How the platform and the robot avoid handing out the same id is F-15's decision.
*   **Several graphs per Map.** One graph per Map in phase 1; a second graph for the same robot map is refused.
*   **Carrying annotations over on a re-map.** Aligning the old and new point clouds and moving annotations across is a later item.
*   **A planning-grade grid.** F-13 grids are display-only (§8).
*   **Point-cloud tiling and the 3D view.** Phase 2. The original `.pcd` is kept.
*   **Detecting which map a robot has loaded.** Nothing on the wire reports it today; the hashes are stored so a later item can compare.
*   **Other inputs.** No `map_server` PNG and YAML (no producer and no sample), no LAS, no geo-reference.
*   **The worker runtime and the job queue.** F-20a.

## Critical User Journeys (CUJs)

### CUJ 1: A vendor engineer imports a site's map

*   **Given:** a site "Plant A" with no map. Ana, a vendor engineer, holds a site manager grant on it. She has copied `site_a.pcd` (13 MB) and `site_a.json` (the pose graph) off the robot.
*   **When:** on the site's Maps page she chooses Import, picks both files and confirms.
*   **Then:**
    *   The browser computes the `.pcd`'s SHA-256 and checks its header; `api` checks the graph and records the import. The page shows "Uploading", then "Verifying".
    *   The `.pcd` goes to object storage through a signed upload link.
    *   Within the import target the worker has verified it, and every node has ground under it in the cloud. Map 1 and version 1 become current. The page shows the version with its warnings: "4 nodes are not connected to the rest of the graph" and "No identity header: the platform can't check that this graph belongs to this map".
    *   Within the grid target the grid appears. Audit rows record Ana's request and the system's outcome.

### CUJ 2: A corrupted upload is refused, not imported

*   **Given:** as CUJ 1, but the `.pcd` arrives in object storage with different bytes (a proxy fault, a truncated copy).
*   **When:** the worker reads it.
*   **Then:** the SHA-256 differs from the one the browser computed. The import fails with "The stored point cloud doesn't match the file you chose. Upload it again", the uploaded object is deleted, and nothing about the site changes.

### CUJ 3: A graph is edited on the robot, then the site is re-mapped

*   **Given:** Plant A's current Map 1 is at version 1.
*   **When:** someone adds two nodes on the robot's web app; Ana imports the new `site_a.json` with the same `site_a.pcd`.
*   **Then:** the browser's SHA-256 matches Map 1's base, so nothing is uploaded again. After the worker's checks, version 2 of Map 1 becomes current.
*   **Later:** the robot re-maps the plant. The new `.pcd` has a new frame and the new graph's ids start again at 0. Ana imports the new pair; Map 2 is created with version 3 (numbers count per site). It becomes current, and Map 1 is marked "replaced by Map 2". Map 1 and its versions stay readable and exportable; reports from before keep pointing at Map 1.

### CUJ 4: Going back

*   **Given:** Plant A's current version is 4 (on Map 2). It turns out the robot should drive on version 3.
*   **When:** a site manager chooses version 3 and "Make current".
*   **Then:** version 5 is created on Map 2 with version 3's content and the note "Made current again from version 3", and becomes current. Version 4 is kept.
*   **And:** choosing version 2 (on Map 1) and "Make current" creates version 6 on Map 1 and makes Map 1 the site's current Map again; Map 2 is marked replaced by Map 1. The page reminds them that the robot still drives on whatever files it holds, with an Export button.

### CUJ 5: Export for the robot

*   **Given:** Plant A's current version is 6.
*   **When:** Ana chooses Export.
*   **Then:** she downloads `site_a.pcd` and `site_a.json`, each byte for byte the file uploaded for that version. She copies them onto the robot by the runbook and records the version number she copied.

### CUJ 6: A second graph on the same robot map is refused

*   **Given:** Plant A's current Map came from a graph with `map_id` M and `graph_id` G1.
*   **When:** someone imports a graph with `map_id` M and `graph_id` G2, a different graph built on the same robot map.
*   **Then:** the import is refused at once: "This robot map already has a graph on the platform (route_a). Phase 1 keeps one graph per map: merge them on the robot, or import a re-map." Nothing is stored.

## Technical Plan (Architecture)

### 1. Components and data flow

```text
 Browser (Maps page)                      api (Fastify)                 PostgreSQL
 ───────────────────                      ─────────────                 ──────────
 1 pick graph + .pcd
   SHA-256 (8 MiB slices) + header check
 2 POST map-imports ─────────────────────▶ check graph and site, ──────▶ map_imports
   {pcd meta, graph base64}                record; sign one PUT          (awaiting_upload)
                    ◀──────────────────── {importId, upload link | none}
 3 PUT .pcd ──▶ Nginx (PUT on incoming/ only) ──▶ objectstore incoming/{import}.pcd
   (skipped when the SHA-256 equals the current Map's base)
 4 POST …/uploaded ──────────────────────▶ mark verifying, enqueue ────▶ map_imports +
                                           map.import (same tx)          job (ADR-0050)
                                                                              │
 worker (Python, F-20a) ◀─────────────────────────────────────────────────────┘
 5 map.import: read incoming in full, SHA-256, header, frame check; copy to
   bases/{sha256}.pcd and read it back; one transaction (site row locked):
   checks again, Map (if new), base, version, route rows, current pointers,
   audit outcome; enqueue map.grid; then store the graph file, delete incoming
 6 map.grid: ground seeded from the graph, classify cells, PNG + metadata ──▶ map_grids
 7 Browser polls the import; reads versions, graph and grid (signed GET) through api
```

*   **`api`** checks the graph and the site, records imports, signs one upload link per import, enqueues the import job, serves maps, versions, route graphs and exports, and signs download links. It still never connects to object storage.
*   **The worker** (F-20a's container and tenant entry point) does everything that reads the point cloud: the read-back, the copy to the base, the frame check, the commit of an import, and the grid.
*   **Nginx** gains one narrow location that accepts a `PUT` to an import's incoming key and nothing else (§6).
*   **`ingest` and `robot-link`** are untouched. Maps don't travel on Robot Link or `Ingest.Upload` in F-13.

### 2. An import, step by step

An import is a row in `map_imports` with a state:

| State | Meaning | Next |
| --- | --- | --- |
| `awaiting_upload` | The graph and the site passed their checks and the graph is stored on the row; an upload link was signed for the `.pcd` (or none was needed) | `verifying`; `cancelled` by any `maps.manage` holder on the site; `expired` 1 h after the link was signed |
| `verifying` | The browser reported the upload; the `map.import` job is queued or running | `committed`; `failed`, also when the job expires (30 minutes) or exhausts its retries before committing |
| `committed` | The version and its route graph (and a new Map, if any) exist and are current | final |
| `failed` | A check failed; `failure_reason` says which; the uploaded object is deleted | final |
| `cancelled`, `expired` | No upload reported; any uploaded object is deleted | final |

**One import in flight per site.** A partial unique index on `map_imports (tenant_id, site_id)` covers rows in `awaiting_upload` or `verifying`. A second import, and a make-current (§5), are refused with `import_in_progress`, naming who started the import and when. `DELETE …/map-imports/{importId}` cancels one still `awaiting_upload`; any `maps.manage` holder on the site may cancel, and the cancel is audited.

1.  **In the browser.** The page reads the `.pcd`'s header (up to `DATA`) and refuses anything but PCD v0.7 with `DATA binary` and fields exactly `x y z` of type `F`, size 4. It computes the file's SHA-256 incrementally, in 8 MiB slices, with `@noble/hashes` (pure JavaScript: WebCrypto has no incremental digest, and the console's content security policy forbids WebAssembly), so memory stays flat. It reads the graph file as JSON.
2.  **`POST /v1/sites/{siteId}/map-imports`.** The body holds the `.pcd`'s file name, size, SHA-256 and point count from its header, and the graph's file name and the file itself, base64-encoded, `graph_file_base64` (the decoded file at most 4 MiB, checked by the handler; the route's body limit is 6 MiB). File names must match `^[A-Za-z0-9._-]{1,128}\.(pcd|json)$`. `api` decodes and parses the file once, runs the graph checks (§3) and calls the site-check function `app.map_site_checks` (§3). An import in flight answers `409` `import-in-progress` alone; otherwise every refusal found answers `422` `map-import-refused` together; `409` `already-current` comes last. Nothing is stored on a refusal. Otherwise:
    *   if the SHA-256 equals the current Map's base, the import targets that Map, and no upload link is signed;
    *   otherwise it allocates the future Map's ID and signs one `PUT` for `…/maps/{map}/incoming/{import}.pcd` (§6);
    *   it writes the `maps.import.requested` audit row, then (in the audit's after-hook, with its sequence number as `requested_seq`) the import row with the file's raw bytes (`graph_bytes`, with `graph_sha256` over them) and the normalised route rows (`route_rows`, whose shape is a JSON Schema in `packages/shared/src/maps/`: nodes, and edges with `node_a < node_b`, the 3D `length_m` and the effective `blind` and `speed`), and answers `201` with the import's ID, the upload link (or none) and the graph's warnings. TypeScript owns parsing and normalising; the worker only inserts `route_rows`.
3.  **The upload** (when a link was signed). The browser sends the `.pcd` with that link. Object storage refuses a body whose length differs from the signed size.
4.  **`POST …/map-imports/{importId}/uploaded`.** In one transaction, `api` moves the import from `awaiting_upload` to `verifying` and enqueues a `map.import` job (F-20a's `enqueue`, inside the same transaction; 30-minute expiry) carrying the tenant, the import ID, the requester's person ID and the request's correlation ID. A second call is answered with the current state and enqueues nothing. When no upload was needed, the browser calls it at once.
5.  **The `map.import` job** (worker):
    1.  For a new cloud: copies the incoming object server-side (S3 `CopyObject`) to `…/maps/{map}/bases/{declared sha256}.pcd`, then reads the base in one streamed pass that computes its SHA-256 and size, parses it (§3) and runs the ground probe and frame check (§3); it fails if the SHA-256 or size differ from what the browser declared, or the header, point count or frame is wrong. For the current Map's base: the same read of the existing base.
    2.  Writes `…/maps/{map}/graphs/{import}.json` from `graph_bytes`, exactly as uploaded.
    3.  In one transaction, in the job's tenant as the system (F-05), calls the SQL function `app.map_import_commit(p_import, p_base)` (§7), which:
        *   creates the site's `site_maps` row if missing (`INSERT … ON CONFLICT DO NOTHING`), locks it (`FOR UPDATE`) and calls `app.map_site_checks` again, excluding this import; a failed re-check fails the import with the site code as its reason;
        *   creates the Map (for a new cloud) and its base, version N (the site's next number) and the route graph rows from `route_rows`;
        *   makes the version the Map's current version and the Map the site's current Map, marking the previous current Map, if any, as replaced by it; fills a Map's null `robot_*` ids from the graph's header (§4);
        *   inserts the grid's `pending` row, marks the import `committed`, clears `graph_bytes` and `route_rows`, and writes the `succeeded` audit row (actor: the system; `correlates_seq = requested_seq`; `requested_by` in details), returning N; when the re-check fails, it fails the import and returns null.

        In the same transaction the worker enqueues `map.grid` for a new base.
    4.  After the commit: the incoming object is left to the imports sweep, which deletes the incoming objects of every ended import (P4 build note).
    5.  On a failure before the commit: marks the import `failed` with its reason, writes the `failed` audit row the same way, and deletes the incoming object, the graph file and a base this import created that nothing uses.

    The job is idempotent: a retry of a committed import only finishes the clean-up. F-20a's queue retries a job that fails or whose process crashes (4 attempts, ADR-0050) and expires it after 30 minutes (`expireInSeconds: 1800`) (F-20a note); if it never commits, the import is marked `failed` with reason `processing_error`.
6.  **The `map.grid` job** derives the grid (§8) and stores it. A failure marks the grid `failed` with its reason; the Map and version stay current. Grids can be derived again later, for example with a newer method, without a new version.
7.  **The page** polls `GET …/map-imports/{importId}` every 2 s while the import is `awaiting_upload` or `verifying`, and the version while its grid is pending. There is no live event for maps in F-13.

A worker loop, `maps.imports_sweep`, runs every 60 s (F-20a note; it was planned as a pg-boss schedule every 10 minutes) and calls `app.map_imports_sweep('1 hour', '30 minutes')`, a `SECURITY DEFINER` function that visits every tenant (on the pattern of `app.ingest_sweep_stale`): imports still `awaiting_upload` 1 h after their link was signed become `expired`, and imports still `verifying` 30 minutes after `uploaded` become `failed` (`processing_error`); each gets its `failed` audit row (`failure_reason` `expired` or `processing_error`, `correlates_seq = requested_seq`). The function returns the incoming keys of ended imports, and the job deletes those objects.

### 3. Checks

The site checks are one SQL function, `app.map_site_checks(p_site, p_pcd_sha256, p_graph_sha256, p_robot_map_id, p_robot_graph_id, p_exclude_import) RETURNS text[]` (`SECURITY INVOKER`), called by `api` at request time, by make-current (with null hashes and ids: only `import_in_progress` applies), and by the commit (excluding the import being committed), so the rules run identically each time.

**Graph checks** (`api`, at `POST map-imports`). The robot's loader (`graph_loader.cpp`) refuses only unreadable JSON or a file with no `graph` array, and `edge_settings.hpp` ignores a bad entry with a warning. The platform follows it, and refuses only what it can't represent:

| Check | What the robot does | F-13 |
| --- | --- | --- |
| Valid JSON object with a `graph` array; every node has an integer `id` ≥ 0, a `pose` with finite `x y z q_w q_x q_y q_z`, a `neighbors` array of integers, and `name` a string if present | Refuses a file it can't read | Refuse: `graph_invalid` |
| Node ids unique | Keeps the last node with that id, silently | Refuse: `duplicate_node_id` (which place the id means is ambiguous, and missions point at ids) |
| Every neighbour id exists; neighbours are symmetric; no node is its own neighbour | Doesn't check | Refuse: `bad_neighbour`, naming the nodes (the route graph is undirected; the robot's own tools write symmetric lists, SOURCE.md) |
| `next_node_id`, if present, is greater than the highest node id | Uses the highest id + 1 | Warning: `next_node_id_stale` ("the robot will use the highest id + 1") |
| Every `edge_settings` entry is valid as the robot reads it (`parseEdgeSettings`: `nodes` two integers naming an edge, connected if either node lists the other; a non-boolean `blind` counts as false; a non-number `speed` is dropped; an out-of-range `speed` is clamped to 0.1–1.0 and kept; an entry left with no effect is dropped and doesn't count as first) | Applies exactly these rules, with a warning; the first remaining entry per edge wins | Warning: `edge_settings_ignored`, naming the entries and what the robot does; the effective (clamped) `blind` and `speed` are stored on the edge; the list is kept verbatim on the version |
| `graph_id` and `map_id`, if present, are UUIDs | Treats them as opaque | Warning: `identity_invalid`; stored as null |
| At most 10,000 nodes and 50,000 edges, and a decoded graph file of at most 4 MiB | — | Refuse: `graph_too_large` |

**Site checks** (at request and again at commit):

| Check | Refusal reason |
| --- | --- |
| No other import of this site is in flight (also checked for make-current, §5) | `import_in_progress` |
| The graph's `map_id` doesn't belong to a Map of another site of the tenant | `map_on_other_site` |
| Neither the graph's `map_id` nor the `.pcd`'s SHA-256 belongs to a replaced Map of this site | `replaced_map` ("make that Map current first") |
| If the `.pcd`'s SHA-256 equals the current Map's base and that Map has a `robot_map_id`, the graph's `map_id`, if any, is the same | `map_id_conflict` |
| If the current Map came from the same `map_id`, the graph's `graph_id` is the same (one graph per Map) | `second_graph` |
| The `.pcd`'s SHA-256 and the graph file's SHA-256 aren't both those of the current version | `already_current` |

Without a `map_id`, `map_on_other_site`, `second_graph` and the `map_id` half of `replaced_map` are skipped (`replaced_map` still matches by the `.pcd`'s SHA-256); without a `graph_id` on either side, `second_graph` is skipped, and the `identity_missing` warning says so; the `.pcd` SHA-256 rule (§2 step 2) still decides between a new version and a new Map.

**Warnings** (stored on the version with their code, shown on the Maps page):

| Code | Trigger |
| --- | --- |
| `graph_islands` | More than one connected part (each part's size listed) |
| `duplicate_names` | Two or more nodes share a name |
| `identity_missing` | No `graph_id`, `map_id` or `next_node_id`: "the platform can't check that this graph belongs to this map; it relies on the point cloud's hash" |
| `identity_invalid`, `next_node_id_stale`, `edge_settings_ignored` | As in the graph checks |
| `unknown_keys` | Top-level keys the platform doesn't know (kept, and listed) |
| `tilted_nodes` | Nodes whose quaternion is tilted more than 30° from upright |

**Point cloud checks** (worker, in `map.import`):

| Check | Failure reason |
| --- | --- |
| The uploaded object's SHA-256 and size equal what the browser declared; the base read back has the same SHA-256 | `upload_mismatch` |
| PCD v0.7 header; `FIELDS x y z`, `SIZE 4 4 4`, `TYPE F F F`, `COUNT 1 1 1`; `DATA binary`; `POINTS` equals width × height and matches the byte count | `pcd_invalid` |
| No NaN or infinite coordinates; at least 10,000 points | `pcd_invalid` |
| The same frame: the ground probe (below) finds ground under at least 95 % of the nodes | `frame_mismatch` (lists the nodes that fail) |

`binary_compressed` and ASCII PCDs are refused: all five samples are `DATA binary`, and the stitcher's output format is one of the questions for the edge team (§12). **The ground probe**, defined once and used by the frame check and the grid (§8): among the cloud points within 1 m horizontally of a node and from 3 m below to 0.5 m above it, the ground is the highest cluster of at least 20 points within 0.1 m of height; a node with no such cluster has no ground. Its thresholds are stored with each import and grid and checked once against all five sample sites.

### 4. Data model

All tables are tenant-owned, with `tenant_id`, row-level security under the existing policy pattern, composite tenant foreign keys, and cross-tenant tests (CLAUDE.md §5.3: every new table gets these). Geometry is PostGIS in the map frame, metres, SRID 0.

| Table | Key columns | Notes |
| --- | --- | --- |
| `site_maps` | `site_id` (one row per site), `current_map_id`, `next_version` | The site's current Map and its version counter, locked by every change of what is current. Created with the site's first import. |
| `maps` | `id`, `site_id`, `robot_map_id` (`uuid`), `robot_map_name`, `robot_graph_id` (`uuid`), `robot_graph_name`, `current_version_id`, `replaced_by_map_id`, `replaced_at`, `import_id`, `created_by`, `created_at` | One coordinate frame. `robot_*` come from the identity header: null when absent or invalid, filled by the first import that carries them, and never changed afterwards. A Map is current when `site_maps.current_map_id` names it. |
| `map_bases` | `id`, `map_id`, `object_key` (`…/bases/{sha256}.pcd`), `file_name`, `size`, `sha256`, `point_count`, `bounds` (min and max x, y, z), `pcd_header` | The point cloud as uploaded, immutable. One per Map in F-13; F-15's clean-up brush (a later edit of the base itself) may add derived bases. |
| `map_versions` | `id`, `site_id`, `map_id`, `number` (unique per site), `base_id`, `origin` (`import` or `made_current`), `made_current_from`, `graph_file_name`, `graph_file_key`, `graph_file_sha256`, `graph_header` (identity keys and `next_node_id`), `edge_settings` (the list as uploaded, shown in the console), `warnings`, `note`, `created_by`, `created_at` | Immutable once written. A version made current again points at its source's graph file. |
| `route_nodes` | `version_id`, `node_id` (the robot's integer), `name`, `position` (`geometry(PointZ, 0)`), `q_w`, `q_x`, `q_y`, `q_z`, `neighbors` (`int[]`, in file order) | What F-14, F-15 and F-16 query. `heading` (yaw, radians) is a generated column. Everything else in the file (key order, unknown keys) stays in the stored graph file, which F-15's generator reads (RV4). |
| `route_edges` | `version_id`, `node_a`, `node_b` (`node_a < node_b`), `length_m`, `blind`, `speed` | Undirected, as on the robot. `blind` and `speed` are derived from the first valid `edge_settings` entry for the edge, as the robot reads them; the list itself stays on the version. |
| `map_imports` | `id`, `site_id`, `map_id` (allocated up front, or the current Map's), `state`, `pcd_file_name`, `pcd_size`, `pcd_sha256`, `pcd_points`, `incoming_key`, `graph_bytes` (`bytea`), `graph_sha256`, `route_rows` (`jsonb`), `graph_file_name`, `frame_params`, `requested_seq`, `failure_reason`, `failure_detail`, `version_id`, `created_by`, `correlation_id`, `link_signed_at`, `uploaded_at`, `created_at`, `ended_at` | One row per attempt; kept as history. `graph_bytes` and `route_rows` are cleared when the import ends. A partial unique index on `(tenant_id, site_id)` where the state is `awaiting_upload` or `verifying` allows one import in flight per site. |
| `map_grids` | `id`, `base_id`, `trust` (checked to be `display`), `algo_version`, `params`, `state` (`pending`, `ready`, `failed`), `object_key`, `width`, `height`, `resolution_m`, `origin_x`, `origin_y`, `counts`, `warnings`, `failure_reason`, `created_at` | Unique per (base, algorithm version). The commit inserts the `pending` row; `map.grid` fills it. Grid warnings (`sensor_height_differs`) live here, not on the version. |

Node ids are kept exactly; F-13 mints none. The pose graph's `next_node_id` is kept in `graph_header`. Making a version current again copies its rows unchanged under a new number. `map_bases`, `map_versions`, `route_nodes` and `route_edges` are append-only: triggers refuse `UPDATE` and `DELETE` (P0001), on the pattern of `audit_events_append_only_row`. `map_imports.map_id` has no foreign key (the Map doesn't exist yet; `app.map_import_commit` checks it), and `maps.current_version_id` is `DEFERRABLE INITIALLY DEFERRED`. `heading` is `atan2(2(q_w·q_z + q_x·q_y), 1 − 2(q_y² + q_z²))`. The implementation plan gives each table's columns, types and checks.

### 5. Versions and the current map

*   **Numbering.** `site_maps.next_version` starts at 1 and only grows. A version takes the next number when it is written, so failed imports use no number, and **every change of what is current takes a new number**: the site's current number never goes backwards. `map_version` on the wire means this number and names exactly one Map and version on the robot's site; `0` stays "unknown". In F-13 nothing on a robot carries the number: the shim sends `0`, and the export adds no key, since the robot's tools would drop or rewrite it. Per-site numbering fixes its meaning for the items that will send it: map bundles over Robot Link, and the robot-side drift check. The runbook records which version was copied onto which robot. The simulator's made-up `graph_id` goes when the dev fleet follows a real graph (F-14).
*   **Import.** A new cloud creates a new Map, which becomes current; the previous current Map is marked replaced by it. A cloud equal to the current Map's base adds a version to that Map.
*   **Make current.** `POST …/map-versions/{number}/make-current` takes any version of any Map of the site. It copies that version's rows into a new version of the same Map, with the next number, `origin = made_current` and `made_current_from`, and makes it that Map's current version. If that Map isn't the site's current Map, it becomes current, its `replaced_by` is cleared, and the Map that was current is marked replaced by it.
*   **Refusals.** Make-current is refused with `import_in_progress` while an import of the site is in flight, and with `already_current` for the site's current version.
*   **Locking.** Every change of what is current, import or make-current, runs under a lock on the site's `site_maps` row.
*   **Invariant (until F-15).** A Map's current version is its highest-numbered version, and the site's current Map holds the site's highest number. A database test checks it after every import and make-current. F-15's drafts will break the first half, which is why the pointers are stored rather than derived.
*   **Rule 12.** Every change of what is current is a person's action, audited (§10).

### 6. Object storage and the upload link

**Keys** (under F-12's tenant prefix, S3 API only):

```text
t/{tenant}/sites/{site}/maps/{map}/
  incoming/{import}.pcd           an upload in progress; deleted after the import ends
  bases/{sha256}.pcd              the point cloud, verified and immutable
  graphs/{import}.json            a graph file as uploaded (what the export serves)
  grids/{grid}.png                a derived grid
```

Uploads land outside `staging/`, so `ingest`'s sweeper never sees them. The upload link can write only the incoming key, which nothing reads after the import ends, so a late or replayed upload can't change a verified base. Graph files and bases are kept as long as a version refers to them.

**Signing.** `fileSigner` gains:
*   `signUpload(key, size)`: a SigV4 presigned `PUT` with `Content-Length` signed and `Content-Type: application/octet-stream`, valid 15 minutes, returned under `/files/` like a download. The size is the one the browser declared, at most `MAP_MAX_PCD_BYTES` (default 64 MiB, about three times the largest sample). A checksum header isn't signed: RustFS's support for it hasn't been tested (F-30); the worker's read-back is the check.
*   a `fileName` option on `sign`, giving `Content-Disposition: attachment; filename="…"` for exports. Download links keep F-12's lifetime, `SIGNED_LINK_TTL_S` (5 minutes).

**Nginx.** A new location, before the download location:

```nginx
location ~ "^/files/humanagi/t/[0-9a-f-]{36}/sites/[0-9a-f-]{36}/maps/[0-9a-f-]{36}/incoming/[0-9a-f-]{36}\.pcd$" {
    limit_except PUT { deny all; }
    client_max_body_size ${MAP_MAX_PCD_BYTES};   # default 67108864 (64 MiB)
    proxy_request_buffering off;
    # same upstream, TLS 1.3, verification and Host as the download location
}
```

A second new location raises the body limit for the one route that needs it, `^/v1/sites/[0-9a-f-]{36}/map-imports$`, to `client_max_body_size 6m` (a 4 MiB graph file is 5.33 MiB in base64, plus the request's other fields), repeating the `/v1/` proxy settings; every other route keeps the 1 MiB default.

`POST` and `DELETE` stay refused everywhere under `/files/`; `PUT` is accepted only on an incoming key, and object storage refuses it unless the link's signature, expiry and length match. `check-isolation.sh` gains probes for both: a `PUT` elsewhere under `/files/` is refused by Nginx, and an unsigned `PUT` on an incoming key is refused by object storage.

### 7. The worker jobs

F-20a provides the worker container, its tenant entry point, its object-storage client (TLS 1.3) and the job queue (ADR-0050; F-20a note). F-13 adds:

| Queue | Producer | Work |
| --- | --- | --- |
| `map.import` | `api`, in the transaction that marks an import `verifying` | §2 step 5 |
| `map.grid` | the `map.import` commit transaction | §8 |
| `maps.imports_sweep` | Worker loop, every 60 s (F-20a note) | §2 |

The worker runs each job in the job's tenant as the system (F-05: a job acts as the system, never as the person who queued it). Its audit outcome rows are written by the system, with `correlates_seq` pointing at the request's audit row and the requester's ID as `requested_by` in `details` (`on_behalf_of` is reserved for support access). Row-level security needs only the tenant, which the job carries. `maps.manage` isn't checked again at commit: the person was checked when they started the import. The worker connects as `humanagi_worker` and works as `humanagi_worker_rw` (both from F-20a). F-13's worker migration gives `humanagi_worker_rw` `SELECT` on the map tables; `INSERT` on `site_maps`, `maps`, `map_bases`, `map_versions`, `route_nodes`, `route_edges` and `map_grids`; `UPDATE` on `site_maps` (`current_map_id`, `next_version`), `maps` (`current_version_id`, `replaced_by_map_id`, `replaced_at`, the `robot_*` columns), `map_imports` (state, failure and clean-up columns) and `map_grids` (result columns); `EXECUTE` on `app.map_site_checks` and `app.map_import_commit`; `humanagi_worker` gets `EXECUTE` on `app.map_imports_sweep`; `EXECUTE` on the audit function `app.audit_append`, and `EXECUTE` on the job functions granted by F-20a (F-20a note), and adds it to each map table's row-level-security policy, repeating every role (`ALTER POLICY tenant_isolation ON app.<table> TO humanagi_tenant_rw, humanagi_owner, humanagi_worker_rw`); nothing more. The commit logic lives in `app.map_import_commit`, so the database tests exercise it directly; the worker's Python does the storage steps, the probe and the grid.

The PCD reader is the worker's own, with numpy: it reads a binary v0.7 `x y z` float32 file in streamed blocks and refuses anything else (§3). Libraries: numpy, scipy (`ndimage`) and Pillow, pinned. No Open3D or PDAL: large native dependencies for what numpy does here.

### 8. The display grid

The grid is a picture for people. Cells are classified only where the ground height is known from the route graph; elsewhere they are unknown.

1.  **Ground at the nodes, measured.** The ground probe (§3) gives each route node its ground height. The median of (node height − ground) across all nodes is the LiDAR's height above the ground for this map; it and its spread are stored in the grid's `params`. If `MAP_SENSOR_HEIGHT_M` is set and differs by more than 0.15 m, the grid gets the warning `sensor_height_differs`, shown with the grid; without the setting there is no cross-check. Each node's ground is a seed; a node with no ground takes its height minus that median. Along every edge, seeds are added every 0.25 m, with heights interpolated between its nodes.
2.  **Coarse cells.** The cloud is binned into 0.5 m cells, and each cell's points are grouped into height clusters (gaps over 0.1 m separate clusters).
3.  **Growing the ground.** Starting from the seeded cells, ground spreads to a neighbouring cell when that cell has a cluster within 0.25 m of the height carried from the current cell (a step the robot could take); that cluster becomes the cell's ground, and its height is carried on. A walkway over a yard stays on the walkway when the route is on it. Cells the ground never reaches are unknown.
4.  **Classification** at 0.05 m: in a reached cell, a point between 0.15 m and 1.8 m above the local ground is an obstacle point. A fine cell holding one is occupied when its 3 × 3 neighbourhood holds at least 3 obstacle points, so a lone point (dust, a reflection, a person walking beside the robot while it mapped) marks nothing (algorithm version 2, the manual-check build note). Points below 0.15 m are ground; points above 1.8 m (pipe racks, roofs) are ignored. Fine cells in the reached area with no obstacle point are free. Everything else is unknown.
5.  **Output.** An 8-bit greyscale PNG with three values (0 free, 100 occupied, 255 unknown; row 0 at the top, maximum y), and in `map_grids`: trust `display`, resolution, the map-frame position of the image's lower-left corner, size, the algorithm version, every parameter, and the counts of each class. If the cloud's extent exceeds 8,192 cells at 0.05 m (about 410 m), the resolution doubles until it fits.

Every number above is a named parameter, stored with the grid, and checked once against the full sample sites. **Trust:** every F-13 grid has trust level `display`: it isn't put in any map bundle, the planner doesn't plan on it, and F-15's validation against it gives warnings only (ADR-0049, §11).

**Acceptance** (fixtures A and C, real data; settled by the author in P4, see the P4 build note): at least 95 % of route nodes lie on free cells; at least 95 % of samples taken every 0.25 m along graph edges lie on free cells; at least 2 % of the reached area is occupied (these plants have walls, tanks and equipment beside the route). The thresholds are also checked once against the full sample sites on the owner's machine, with a look at each grid beside its `map_images` screenshot, and the results are recorded in the PR.

### 9. Export

*   **The point cloud**: `POST …/map-versions/{number}/export/cloud` writes the `maps.cloud.exported` audit row, then answers a signed download link for the base, named with its original file name. The bytes are exactly the uploaded ones. Needs `maps.manage`. It is a `POST` because it writes an audit row.
*   **The pose graph**: `GET …/map-versions/{number}/export/graph` answers a signed download link for the version's graph file, exactly as uploaded, named with its original file name. Needs `fleet.view`, like the graph read.
*   **Generating a graph file from rows** is F-15's, when its editor creates the first version that wasn't uploaded. Its generator reads the stored graph file for what the rows don't hold (key order, unknown keys).
*   **The runbook** (`docs/runbooks/map-copy-to-robot.md`): where each file goes on the robot, as the edge team confirms; replace atomically, never during a mission; update the robot's map registry if the file name changed (it is keyed by file name); record the version number and the robot's name.

### 10. API, permissions, audit and console

**Capability.** `maps.manage`, at site level, for tenant admins and site managers. Reading maps needs `fleet.view`, which every tenant role holds at its sites (`packages/shared/src/access/capabilities.ts`).

**Endpoints** (in each phase, the schema commit precedes the handler commit; no map route needs a second factor (`mfa`), since these are site actions, not tenant administration; JSON Schemas on every request and response; problem+json errors: `map-import-refused` (422) with a `reasons` array of `{code, detail, nodes?}`, whose codes are §3's snake_case reasons; `import-in-progress` (409); `already-current` (409); worker failures appear as the import's `failure_reason`, not as HTTP errors):

| Method and path | Capability | Audit action | Purpose |
| --- | --- | --- | --- |
| `POST /v1/sites/{siteId}/map-imports` | `maps.manage` | `maps.import.requested` | Check the graph and site, record the import, sign the upload (decoded graph at most 4 MiB; body limit 6 MiB at the route and at Nginx, §6) |
| `POST /v1/sites/{siteId}/map-imports/{importId}/uploaded` | `maps.manage` | `maps.import.uploaded` | Start verification |
| `DELETE /v1/sites/{siteId}/map-imports/{importId}` | `maps.manage` | `maps.import.cancelled` | Cancel an import still awaiting its upload |
| `GET /v1/sites/{siteId}/map-imports/{importId}` | `maps.manage` | none | Import state and failure reason |
| `GET /v1/sites/{siteId}/maps` | `fleet.view` | none | Maps (current first) with their versions |
| `GET /v1/sites/{siteId}/map-versions/{number}` | `fleet.view` | none | A version: header, warnings, base, grid state and warnings, a signed grid link |
| `GET /v1/sites/{siteId}/map-versions/{number}/graph` | `fleet.view` | none | Nodes and edges as JSON (F-14, F-15) |
| `GET /v1/sites/{siteId}/map-versions/{number}/export/graph` | `fleet.view` | none | A signed link to the graph file |
| `POST /v1/sites/{siteId}/map-versions/{number}/export/cloud` | `maps.manage` | `maps.cloud.exported` | A signed link to the `.pcd` |
| `POST /v1/sites/{siteId}/map-versions/{number}/make-current` | `maps.manage` | `maps.version.made_current` | Make any earlier version current again |

**Audit** (new actions in the closed list, `packages/db/src/audit/actions.ts`):

| Action | Target kind | Stages | Details |
| --- | --- | --- | --- |
| `maps.import.requested` | `map_import` | `requested` (by `api`); `succeeded`, `failed` (by the worker or the sweep, as the system, `correlates_seq = requested_seq`) | `site_id`, `pcd_sha256`, `graph_sha256`, `requested_by`; on an outcome: `version_number` or `failure_reason` (including `expired`) |
| `maps.import.uploaded` | `map_import` | `done` | `site_id` |
| `maps.import.cancelled` | `map_import` | `done` | `site_id` |
| `maps.version.made_current` | `map_version` | `done` | `site_id`, `from_number`, `new_number`, `map_id` |
| `maps.cloud.exported` | `map_version` | `done` | `site_id`, `number`, `sha256` |

**Console.** A **Maps** page in the main navigation after Live map: `/maps` shows a site picker and `/maps/$siteId` the site's maps (the Robots page's pattern), shown to `fleet.view`, with import, the point-cloud export and "Make current" shown only to `maps.manage` (hidden, not disabled), and the graph export shown to `fleet.view`:
*   the current Map and version, with the grid as an image, its warnings with their codes, the base's file name, size and SHA-256, and the graph's node and edge counts, blind edges and speed-limited edges listed;
*   replaced Maps, each with its versions;
*   Import: two file pickers, the upload progress, the state, and refusal reasons in plain words;
*   design-system components only (for example DataTable, Button, Field, Select, Notice, Dialog, ProgressBar, FileInput); no reserved status colours.

### 11. Departures from the architecture, ADRs and documents

| Today's text | F-13 | Change |
| --- | --- | --- |
| The robot uploads a point cloud, a 2D occupancy grid and frame metadata after a mapping run (architecture "Maps"; CLAUDE.md §9, maps and the map editor) | A person uploads the robot's `.pcd` and pose graph in the console; the grid is derived on the platform | Both texts, with ADR-0047 |
| A map-processing job tiles the point cloud (architecture; CLAUDE.md §3, the container table, and §15, the data model and storage tree) | No point-cloud tiles in phase 1; one grid image per base | Both texts and the storage tree |
| Re-mapping creates a new version; annotations carry over by registration | A re-map creates a new Map that replaces the old one; a graph change on the same cloud adds a version; carry-over is a later item | Both texts |
| Validation errors block, including occupied-cell checks; the grid goes in the signed bundle | F-13 grids are display-only: grid checks are warnings and grids go in no bundle | Both texts and D-23's validation list, with ADR-0049 |
| The planner falls back to a cost grid (CLAUDE.md §10, the route planner) | Not on a display grid | CLAUDE.md §10 and backlog F-16 |
| Browsers only get signed links; `/files/` is download-only (F-12 §9) | One signed upload to an incoming key, through a narrow `PUT` location | F-12 design note, with ADR-0048 |
| The robot's web app authors maps and graphs (edge contract K1, K2) | The platform is the master of maps and graphs; missions are unchanged | ADR-0047 and the note to the edge team |

**ADRs** (this PR):
*   **ADR-0047, "Legacy map import; the platform is the master of maps and route graphs".** Console import of the robot's files, one Map per frame, a graph change on the same cloud as a new version, per-site version numbers that only grow, one graph per Map, all-or-nothing imports, export of the uploaded files for a manual copy, the edge contract's K1 and K2 reversed for maps and graphs; notes ADR-0023 and D-23.
*   **ADR-0048, "Browser upload of map files by a signed PUT".** Amends F-12 §9; notes ADR-0030 (Nginx as an object-storage client) and the F-29 key scopes (`api` still only signs).
*   **ADR-0049, "Display grids and validation severity".** A grid has a trust level; F-13's are `display`; amends D-23's validation list for grid checks.

**Backlog:** F-13's entry rewritten to match; F-20 split into F-20a (infrastructure: worker container, Python tenant entry point, internal TLS, pg-boss with a Python client, ordered before F-13) and F-20 (the analysers and the `analysis_ready` relay); F-15 loses the legacy graph import (F-13 does it) and gains the graph diff for robot-side edits, generating graph files from edited rows, and the node-id policy; F-16 plans on the route graph only for maps with display grids; F-14 reads F-13's grid and graph.

### 12. The note to the edge team

A short document, `docs/designs/F-13-edge-team-note.md`, sent to the edge team, in the style of `EDGE_CHANGES_GRAPH.md`:
*   the platform is now the master of maps and route graphs (reversing `NAV_CONTRACT_ANSWERS.md` K1 and K2 for maps and graphs); maps are imported in its console and exported for copying onto the robot;
*   missions are unchanged: the robot's web app still authors them (D3) until the platform's dispatch (F-18) replaces it;
*   please keep writing the identity header, `next_node_id` and `edge_settings` in every graph file, and keep unknown keys when reading and writing;
*   graph edits on the robot's web app still happen until the rework; each one must be imported to the platform (with the same `.pcd`), or the robot and the platform will disagree;
*   please confirm the robot folders for the `.pcd` and the graph, the stitcher's PCD output format (`DATA binary`?), and the A2-W LiDAR height.

### 13. Observability

*   **Logs** (structured, with tenant, site, import and correlation ID): `maps.import.requested`, `maps.import.uploaded`, `maps.import.committed`, `maps.import.failed` (with the reason), `maps.import.cancelled`, `maps.grid.ready`, `maps.grid.failed`.
*   **The import row** keeps its state, timestamps and failure reason, so the Maps page and support can see where an import stopped.
*   **Worker counters**, logged by F-13's handlers in the format of F-20a's `queue_stats` line (F-20a note): imports committed and failed by reason, grid durations.

## Alternatives Considered

### Where maps come from

*   **The robot uploads its map on `Ingest.Upload`, as a run of kind `mapping`.**
    *   *Pros:* no person in the loop; F-12's integrity chain, unchanged.
    *   *Cons:* no robot sends maps today. The edge team owns mapping on the robot, and this path waits on edge work nobody has planned.
    *   *Reason for rejection:* Rejected by author ([brief #2](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): no producer until the edge is reworked; maps come in by console upload.
*   **The robot's web app stays the master; the platform keeps read-only copies.**
    *   *Pros:* matches the edge team's written answers (K1, K2); nothing on the robot changes.
    *   *Cons:* the map editor, the route planner and dispatch couldn't own the route graph they work on.
    *   *Reason for rejection:* Rejected by author ([brief #1](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): the platform must own the graph it plans on; the edge is planned to be rewritten to fit the platform, and small edge changes are acceptable now.

### Who uploads

*   **Vendor engineers upload as super admins.**
    *   *Pros:* one account for every customer.
    *   *Cons:* the super admin acts inside a tenant only through support access (ADR-0031, F-40, not built), so it would need a new platform-level right.
    *   *Reason for rejection:* Rejected by author ([brief #2](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): needs a platform right that ADR-0031 forbids; ordinary tenant accounts already work.
*   **Vendor handling for engineers' accounts** (the vendor's email domain added to each tenant, expiring accounts, a "vendor staff" marker).
    *   *Pros:* customers could tell vendor staff apart.
    *   *Cons:* changes to invitations and the console for a temporary arrangement.
    *   *Reason for rejection:* Rejected by author ([brief #2](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): a temporary arrangement; engineers use customer-domain accounts until the edge is reworked.

### How a map is modelled

*   **A re-map as a new version of the same Map.**
    *   *Pros:* "the site's map" stays one object.
    *   *Cons:* a re-map is a new frame and node ids restart at 0, so node 7 before and after would be different places under one Map.
    *   *Reason for rejection:* Rejected by author ([brief #7](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): history keyed on nodes would mix two frames.
*   **Every import as a new Map, a graph change on the same cloud included.**
    *   *Pros:* one rule for every import.
    *   *Cons:* two Maps for one frame, the cloud stored twice, node history split.
    *   *Reason for rejection:* Rejected by author (review decision RV1): it breaks "one Map per frame".
*   **A map id field on the wire next to `map_version`.**
    *   *Pros:* explicit.
    *   *Cons:* a proto change on two messages, the shim and the simulator, for robots that send neither today.
    *   *Reason for rejection:* Rejected by author ([brief #8](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): per-site numbers make a bare number unambiguous with no proto change.
*   **Several robot graphs per Map.**
    *   *Pros:* mirrors the edge model (a map has many graphs).
    *   *Cons:* a graph layer in the data model, editor, planner and export, and the question of which graph a mission uses.
    *   *Reason for rejection:* Rejected by author ([brief #9](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): the samples have one graph per site; the layer costs every later item.
*   **The route graph stored as one JSON document per version.**
    *   *Pros:* faithful by construction; F-13 is smaller.
    *   *Cons:* F-15 would have to create the tables and convert every stored version on live sites, and F-14 would read nodes out of JSON.
    *   *Reason for rejection:* Rejected by author (drafting decision): F-14, F-15 and F-16 need rows; the uploaded file is kept and exported anyway (RV2).
*   **A document as the record, with rows derived from it, that every edit keeps in step.**
    *   *Pros:* faithful and queryable.
    *   *Cons:* two records of one graph that every edit must keep in step.
    *   *Reason for rejection:* Rejected by author (drafting decision; RV4): in F-13 the stored file is the export record and the rows are the query model, both immutable per version, so nothing can drift; F-15's generator reads the file.
*   **The graph export generated from the rows in F-13.**
    *   *Pros:* one export path for every version, edited or not.
    *   *Cons:* the rows would have to reproduce every detail of the file; no F-13 version is edited, so it buys nothing yet.
    *   *Reason for rejection:* Rejected by author (review decision RV2): serving the uploaded file is exact by construction; generation moves to F-15.

### How an import becomes current

*   **Graph first, point cloud verified later.**
    *   *Pros:* the graph is usable at once and needs no worker.
    *   *Cons:* a Map can be current with a point cloud that later fails its read-back or comes from another frame.
    *   *Reason for rejection:* Rejected by author (drafting decision): a frame mismatch could only be a warning after the fact.
*   **The graph and the point cloud as two separate steps.**
    *   *Pros:* each step stands alone; resending only the cloud is natural.
    *   *Cons:* "a Map with no point cloud" becomes a normal state that F-14 and F-15 must handle, and people forget the second step.
    *   *Reason for rejection:* Rejected by author (drafting decision): every reader would have to handle a Map without a cloud.
*   **Imports held to F-15's blocking validation.**
    *   *Pros:* only clean graphs on the platform.
    *   *Cons:* site A, which the robot drives every day, could never be imported (graph islands).
    *   *Reason for rejection:* Rejected by author ([brief #10](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): an import records what the robot drives; its problems are warnings.
*   **Refusing everything the robot's parser only warns about.**
    *   *Pros:* stricter data.
    *   *Cons:* refuses graphs the robot loads and drives.
    *   *Reason for rejection:* Rejected in review (Stage 7 round 1): the platform refuses only what it can't represent (§3).
*   **A graph diff a person reviews, in F-13.**
    *   *Pros:* robot-side edits reviewed before they count.
    *   *Cons:* F-13 has no platform edits to protect, so the diff matters only once F-15 edits.
    *   *Reason for rejection:* Rejected by author ([brief #11](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): a known gap, left to F-15.
*   **Deciding the node-id policy (a separate platform range, or freezing robot-side edits) in F-13.**
    *   *Pros:* the data model would fit it from the start.
    *   *Cons:* F-13 mints no ids; the clash starts with F-15's edits.
    *   *Reason for rejection:* Rejected by author ([brief #3](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): no ids are minted before F-15.
*   **Switching back to a replaced Map by reusing its old version number.**
    *   *Pros:* no new version row.
    *   *Cons:* the site's current number would go backwards, which later readers of `map_version` can't rely on.
    *   *Reason for rejection:* Rejected by author (review decision RV3): every change of what is current takes the next number.

### How the job runs

*   **Keep F-13 independent of F-20 with an ADR-0046-style state row** (a row written in the same transaction, picked up by a minimal Python poller, as F-12's `analysis_ready` rows are).
    *   *Pros:* F-13 needs no new predecessor.
    *   *Cons:* it still needs the worker container and the Python tenant entry point, so part of F-20 moves into F-13, and F-20 later relays these rows into pg-boss.
    *   *Reason for rejection:* Rejected by author ([brief #13](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): nothing is built twice when F-20's infrastructure half comes first.
*   **Derive the grid in TypeScript inside `api` or `ingest`.**
    *   *Pros:* no Python worker needed.
    *   *Cons:* CLAUDE.md §3 gives map processing to the worker; `api` never connects to object storage; `ingest` serves robots.
    *   *Reason for rejection:* Rejected in drafting: it contradicts the container responsibilities in CLAUDE.md §3.

### How the file travels

*   **Stream the `.pcd` through `api`.**
    *   *Pros:* no new Nginx location.
    *   *Cons:* `api` would gain write access to object storage, which F-12 rejected and F-29 plans against, and large files would pass through the process that serves REST and live updates.
    *   *Reason for rejection:* Rejected by author ([brief #14](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): `api` stays sign-only.
*   **Upload under `staging/`, as F-12's chunks do.**
    *   *Pros:* one upload area.
    *   *Cons:* `ingest`'s sweeper deletes any `staging/` prefix with no upload row of its own.
    *   *Reason for rejection:* Rejected in drafting: a map upload would be lost without a trace (rule 9).
*   **Upload straight to the base's final key.**
    *   *Pros:* no copy.
    *   *Cons:* a still-valid upload link could overwrite the cloud after it was verified.
    *   *Reason for rejection:* Rejected in review (Stage 7 round 1): uploads go to an incoming key and are copied to an immutable base (§6).

### The grid and the tests

*   **A planning-grade traversability grid.**
    *   *Pros:* the planner and validation could rely on it.
    *   *Cons:* nothing on the legacy robot reads a grid, the planner works on the route graph, and there is no ground truth to check a planning grade against.
    *   *Reason for rejection:* Rejected by author ([brief #4](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): no reader needs it in phase 1.
*   **A height-and-density raster with no ground estimation.**
    *   *Pros:* has no ground model, so slopes don't affect it.
    *   *Cons:* can't say free or occupied; it's a picture of the cloud from above.
    *   *Reason for rejection:* Rejected by author ([brief #4](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): the live map and the editor need free and occupied cells.
*   **SMRF-style ground filtering over the whole cloud.**
    *   *Pros:* the standard method for aerial survey clouds; covers the whole site.
    *   *Cons:* needs tuning per site; its behaviour on overlapping levels, ramps and racks was not tested here.
    *   *Reason for rejection:* Rejected by author ([brief #4](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): seeding from the graph uses where the robot actually stood.
*   **The LiDAR height as a fixed setting.**
    *   *Pros:* simple.
    *   *Cons:* it comes from a missing input, and a wrong value shifts every seed.
    *   *Reason for rejection:* Rejected in review (Stage 7 round 1): the grid measures it from the cloud and uses the setting as a cross-check.
*   **Point-cloud tiling in phase 1.**
    *   *Pros:* ready for a 3D view.
    *   *Cons:* only the phase 2 3D view would read the tiles, and its viewer would set their format.
    *   *Reason for rejection:* Rejected by author ([brief #6](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): no phase 1 reader.
*   **Carrying annotations over on a re-map by registration in F-13.**
    *   *Pros:* a re-map keeps the platform's work.
    *   *Cons:* F-13 has no annotations of its own to carry.
    *   *Reason for rejection:* Rejected by author ([brief #7](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): a later item, once F-15 has annotations.
*   **A synthetic ground-truth point cloud for the grid tests.**
    *   *Pros:* exact expected results.
    *   *Cons:* CLAUDE.md §5.2 requires real data for anything physical.
    *   *Reason for rejection:* Rejected by author ([brief #12](RFC-F-13-map-upload.md#key-decisions--staging-for-next-steps)): real fixtures A and C only.
*   **Accepting a `map_server` PNG and YAML.**
    *   *Pros:* the architecture's original input.
    *   *Cons:* no robot produces it and there is no sample to test with.
    *   *Reason for rejection:* Rejected in brainstorming ([RFC, Goals vs. Non-Goals](RFC-F-13-map-upload.md#goals-vs-non-goals)): untestable without a producer or a sample.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security and privacy.**
    *   The point cloud is a customer's plant layout. It is stored only under the tenant's prefix and leaves only through a 5-minute signed download link to a person with `maps.manage`; each cloud export is audited.
    *   Upload links are signed for one incoming key, one size and 15 minutes.
    *   `api` still never connects to object storage; the worker's role reaches the map tables only (§7).
*   **Integrity (rule 9).** A `.pcd` counts only after a full read-back of its immutable base with a matching SHA-256; nothing is current before that.
*   **Performance** (targets on the reference server, the minimum self-hosted specification, measured in the PR):
    *   The graph checks answer within 1 s for 10,000 nodes.
    *   **Import target:** `map.import` commits within 60 s of "uploaded" for a cloud of up to 20 MB, with the worker idle (the copy, one full read with the checks, and the commit).
    *   **Grid target:** `map.grid` is ready within 2 minutes, measured on site B, the most points (1.69 M; 123 × 145 m, about 2,460 × 2,900 cells at 0.05 m), and site E, the widest (0.67 M; 173 × 115 m, about 3,460 × 2,300 cells).
*   **Capacity.** `.pcd` at most 64 MiB (`MAP_MAX_PCD_BYTES`), graph file at most 4 MiB, 10,000 nodes, 50,000 edges, a grid image at most 8,192 cells a side. The browser hashes in 8 MiB slices, so it never holds the whole file; the worker reads in streamed blocks into one buffer and holds the points once (the probe and the grid need every point), about 64 MiB at the cap.
*   **Rollout and rollback.**
    *   Additive tables and endpoints; no existing behaviour changes except the new Nginx `PUT` location.
    *   Forward-only migration (ADR-0025). Disabling imports means removing the Nginx location and the capability grant; stored maps stay readable.

## Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| The robot's web app keeps editing graphs and re-mapping, so the robot and the platform drift apart (two masters) | The edge team note (§12); every robot-side change must come in as an import; F-15 adds the graph diff; later items compare the robot's loaded files with the stored hashes |
| A manual copy puts the wrong file on the robot, or under the wrong name | The export uses the uploaded file names; the runbook; the version copied is recorded; the cloud export is audited |
| The grid misleads someone into trusting it | Trust level `display`, shown in the console; never in a bundle or the planner (ADR-0049) |
| The grid's parameters don't suit some site | All parameters stored per grid; the LiDAR height is measured per map; a grid can be derived again without a new version |
| An upload is abandoned halfway | Imports expire 1 h after their link was signed, or any `maps.manage` holder cancels them; their incoming objects are deleted |
| An import blocks a site because its job never runs | The job expires after 30 minutes and the import fails with `processing_error`, freeing the site |
| Someone writes arbitrary objects through the public `PUT` location | Nginx accepts `PUT` only on `…/maps/{uuid}/incoming/{uuid}.pcd`; object storage accepts it only with a valid signature for that key, that exact size and an unexpired link (15 minutes); `check-isolation.sh` probes a `PUT` elsewhere and an unsigned `PUT` |
| A leaked or reused upload link overwrites data | It can write only that import's incoming key; verified clouds live under `bases/{sha256}`, copied and read back by the worker; the incoming key is deleted when the import ends, and nothing reads it |
| A site's plant layout leaves through an export | The cloud export needs `maps.manage`, uses a 5-minute link and is audited as a data export; graph reads follow `fleet.view`, like every other site view |
| F-20a slips | The graph checks, data model and API are built first; no import can commit until F-20a lands, so F-14, F-15 and F-16 wait with it |

## Open Questions

*   **The A2-W LiDAR's height above the ground.** The grid measures it from the cloud at each route node (§8) and warns when the configured `MAP_SENSOR_HEIGHT_M` differs. `MAP_SENSOR_HEIGHT_M` is optional; once input 4 (robot specs) confirms the value, it is set, and the PR records where it came from.
*   **Which robot folders the export maps to.** The samples were copied from `/home/unitree/map` and `/home/unitree/poses`; the navigation stack's documents say the stitched map lives at `/home/unitree/maps/<site>.pcd` on PC2 (the robot's SLAM computer) and the graph on the NX (the computer running the navigation stack). The copy runbook must use the folders the edge team confirms (§12).

## Future Improvements

*   **Robot-side drift detection.** The robot reports the hashes of the map and graph it loaded; a mismatch blocks dispatch. That item adds a semantic graph hash (RFC 8785 canonical JSON, `packages/shared/src/canonical-json.ts` as reference), since the robot's tools rewrite graph files on every save; F-13 stores the SHA-256 of the uploaded files only.
*   **Map bundles over Robot Link**, replacing the manual copy, and carrying the version number to the robot.
*   **Carry-over on a re-map** by registering the old and new clouds.
*   **A planning-grade grid**, with an ADR raising its trust level.
*   **A ground-height raster** for F-15 to place new nodes at the right height.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

The implementer builds F-13 in six phases, each one PR that passes CI on its own. "§n" in this plan means Technical Plan §n of this design.

| Phase | Builds | Needs |
| --- | --- | --- |
| P1 | Documents, ADRs, backlog, fixtures, the shared graph contract, the capability, the audit actions | — |
| P2 | The main migration (tables, triggers, `app.map_site_checks`, `app.map_import_commit`, `api` grants); `services/api/src/db/maps.ts` reads, `recordImport`, `cancelImport` | P1 |
| P3 | `POST map-imports`, `DELETE` import, `GET` import, `GET maps`, `GET version`, `GET graph`, `GET export/graph`; signing; the two Nginx locations | P2 |
| P4 | The worker migration; `POST …/uploaded` with the enqueue; the three jobs and `app.map_imports_sweep`; the `test:maps` stack test (import and commit) | P3 and F-20a |
| P5 | `POST make-current`, `POST export/cloud`; their tests; the export assertions in `test:maps` | P4 |
| P6 | The console Maps page, its import dialog and the stack spec | P5 (and so F-20a) |

In each phase that adds routes, the commit that adds the request and response schemas precedes the commit that adds the handlers, and the implementer regenerates `services/api/openapi/v1.json` with `pnpm --filter @humanagi/api openapi:update` (contract first, CLAUDE.md §5.3).

### Phase P1: documents, contracts and fixtures

#### `docs/adr/0047-legacy-map-import-platform-master.md` (Create)
*   **Scope:** ADR.
*   **Changes:** §11's ADR-0047: console import of the robot's files; one Map per frame; a graph change on the same cloud as a new version; per-site version numbers that only grow; one graph per Map; all-or-nothing imports; export of the uploaded files for a manual copy; `NAV_CONTRACT_ANSWERS.md` K1 and K2 reversed for maps and graphs, missions unchanged (D3). References ADR-0023 and D-23.

#### `docs/adr/0048-browser-upload-of-map-files.md` (Create)
*   **Scope:** ADR.
*   **Changes:** the signed `PUT` to an incoming key through a narrow Nginx location and the copy to an immutable base (§6); the graph sent base64-encoded in `POST map-imports`, with a decoded limit of 4 MiB (`api` handler) and a body limit of 6 MiB (route and Nginx). Amends F-12 §9; references ADR-0030 and the F-29 key scopes.

#### `docs/adr/0049-display-grids-and-validation-severity.md` (Create)
*   **Scope:** ADR.
*   **Changes:** grids carry a trust level (`map_grids.trust`); F-13's are `display`: excluded from map bundles and from route planning, and grid checks are warnings. Amends D-23's validation list.

#### `docs/adr/README.md`, `docs/adr/0023-map-editor-signed-map-bundles.md` (Modify)
*   **Scope:** ADR index and note.
*   **Changes:** list ADR-0047, 0048 and 0049; add a dated note to ADR-0023 pointing to ADR-0047 and ADR-0049.

#### `CLAUDE.md` (Modify)
*   **Scope:** project instructions; each item names its heading and the new text.
*   **Changes:**
    1.  "3. Architecture at a glance", container table: the `worker` row says "map processing (display grids)"; the `objectstore` row replaces "map tiles" with "map point clouds, graph files and grid images".
    2.  "9. Maps, map editor and live position": the upload paragraph becomes "A person imports the robot's point cloud and pose graph in the console; a worker derives a 2D display grid (ADR-0047, ADR-0049)"; the map-editor table's "Base map" row reads "Point cloud and a derived display grid"; the validation paragraph adds "grid-based checks are warnings while grids are `display` (ADR-0049)".
    3.  "10. Route planner (D-24)", step 1: "a cost grid from a grid of trust `planning`; with display grids, the route graph only".
    4.  "15. Data model and storage": the Map and MapVersion rows, and new rows for MapBase, RouteNode, RouteEdge, MapImport and MapGrid, as in §4's table; the storage tree's `maps/{map_id}/` part as in §6.
    5.  "17. Decision log": the D-23 row gains "(display grids: ADR-0049)".
    6.  "Reference material", the `docs/adr/` line: "ADR-0047, ADR-0048 and ADR-0049 in F-13".

#### `docs/architecture/architecture-design.md` (Modify)
*   **Scope:** the Architecture Design Document; one item per heading.
*   **Changes:**
    1.  "System architecture", container table: the `worker` and `objectstore` rows, same text as CLAUDE.md item 1.
    2.  "Maps, localization and live position": same text as CLAUDE.md item 2's upload paragraph, and "a re-map creates a new Map that replaces the old one; a graph change on the same cloud adds a version; carry-over by registration is a later item".
    3.  "Map editor": the base map row, the validation paragraph (CLAUDE.md item 2), and the sync paragraph's note that F-13 grids go in no bundle.
    4.  "Route planning": step 1, same text as CLAUDE.md item 3.
    5.  "Data model and storage layout": the rows as in CLAUDE.md item 4, and the storage tree's `maps/{map_id}/` part as in §6.
*   **Then:** the implementer runs `pnpm check:docs`, which must pass. The author makes the same edits in the claude.ai original, and the P1 PR description records it.

#### `docs/backlog.md` (Modify)
*   **Scope:** backlog entries.
*   **Changes:**
    *   **F-20a** (new, Full, before F-13): the worker container and compose service; the Python tenant entry point; internal TLS; pg-boss with its schema and grants, a TypeScript `enqueue(q, queue, data, options)` in `@humanagi/db` inside the caller's transaction, and the Python consumer with retries and job expiry; the roles `humanagi_worker` and `humanagi_worker_rw`; the worker's grant pattern for `app.audit_append`.
    *   **F-20**: keeps the analysers and the `analysis_ready` relay; depends on F-20a.
    *   **F-13**: rewritten to this design; depends on F-20a.
    *   **F-14**: reads F-13's grid and graph (`GET …/graph`); the dev fleet follows a fixture's graph.
    *   **F-15**: loses the legacy graph import; gains the graph diff for robot-side edits, generating graph files from edited rows (reading the stored file for what the rows don't hold), and the node-id policy.
    *   **F-16**: plans on the route graph only while grids are `display`.

#### `docs/designs/F-12-upload-integrity.md` (Modify)
*   **Scope:** design note.
*   **Changes:** a dated note closing the `mapping` forward note and pointing §9 at ADR-0048.

#### `docs/designs/F-13-edge-team-note.md` (Create)
*   **Scope:** note for the edge team.
*   **Changes:** §12's note.

#### `docs/runbooks/map-copy-to-robot.md` (Create)
*   **Scope:** runbook.
*   **Changes:** §9's runbook; the robot folders stay marked "to confirm" until the edge team answers.

#### `docs/inputs/maps/SOURCE.md` (Modify)
*   **Scope:** input record.
*   **Changes:** under "Rules for using this data": the owner's consent (2026-12-21) to commit reduced copies of sites A and C, how they were made, and where they are; the mission files are left out because F-13 doesn't read missions; current edge graph files carry the identity header and `edge_settings`, which the samples predate.

#### `tools/maps/reduce_sample_map.py` (Create)
*   **Scope:** a script the author runs by hand: `uv run --with numpy python tools/maps/reduce_sample_map.py --source <dir with pcd_maps/ and poses/> --site <name> --out <fixture dir>`. Never run in CI.
*   **Changes:** voxel-downsamples the cloud at 0.10 m (at most 2 MiB out); replaces node names with `asset-NN` (numbered in order of first appearance) and the site name with `site-a` or `site-c`, coordinates unchanged; writes `cloud.pcd`, `graph.json` and `SOURCE.md` (voxel size, point counts before and after, what was renamed); for site C also writes `site-c-header/graph.json`, the graph with an identity header (fresh UUIDs), `next_node_id` and two `edge_settings` entries, marked as added in its `SOURCE.md`. It runs no probe or grid code: P4's tests check the fixtures, and if they fail, the author regenerates the fixture at a finer voxel size and records it in its `SOURCE.md`.

#### `packages/shared/fixtures/maps/site-a/`, `packages/shared/fixtures/maps/site-c/`, `packages/shared/fixtures/maps/site-c-header/` (Create)
*   **Scope:** real-data fixtures (CLAUDE.md §5.2: real data for anything physical), produced by the script above. Site A keeps its islands.
*   **Changes:** `cloud.pcd`, `graph.json`, `SOURCE.md` in each.

#### `.prettierignore` (Modify)
*   **Scope:** formatting.
*   **Changes:** excludes `packages/shared/fixtures/maps/`, so `prettier --check .` passes and nothing rewrites the bytes the export tests compare.

#### `packages/shared/src/maps/` (Create)
*   **Scope:** shared TypeScript contract.
*   **Changes:**
    *   `pose-graph.schema.json`: the legacy pose graph (nodes, identity header, `next_node_id`, `edge_settings`, unknown keys allowed);
    *   `route-rows.schema.json` and `warnings.schema.json`: the shapes of `map_imports.route_rows` and of every `warnings` element (`{code, detail, nodes?}`), loaded by `api` and by the worker;
    *   `index.ts` (server-only, uses ajv): `checkPoseGraph(bytes)`, returning §3's graph refusals and warnings, and `routeRows(graph)`: nodes, and edges with `node_a < node_b`, the 3D `length_m`, and `blind` and `speed` derived exactly as the robot's `parseEdgeSettings` (`edge_settings.hpp`) does: `nodes` two integers naming an edge, connected if either node lists the other; a non-boolean `blind` counts as false; a non-number `speed` is dropped; an out-of-range `speed` is clamped to 0.1–1.0 and kept; an entry left with no effect is dropped and doesn't count as first; the first remaining entry per edge wins;
    *   `pcd-header.ts` (browser-safe, no ajv): `readPcdHeader(bytes)`;
    *   `maps.test.ts`: the checks and `routeRows` on fixtures A, C and C-with-header; each §3 refusal and warning; one case per `edge_settings` rule above.
*   **Also:** `packages/shared/package.json` gains `./maps` and `./maps/pcd-header`.

#### `eslint.config.js` (Modify)
*   **Scope:** lint rule.
*   **Changes:** `@humanagi/shared/maps` goes into the console's restricted `paths` (exact match, so `@humanagi/shared/maps/pcd-header` stays allowed), and `pcd-header.ts` joins the browser-safe block.

#### `packages/shared/src/access/capabilities.ts`, `packages/shared/src/access/access.test.ts`, `packages/shared/src/access/fixtures/synthetic/me.ts`, `apps/console/src/shell/registry.test.ts` (Modify)
*   **Scope:** capabilities.
*   **Changes:** `maps.manage` goes last in `CAPABILITIES` and after `robots.command` in `SITE_LEVEL` (tenant admins and site managers); the tests' expected lists and the synthetic `me` fixtures follow.

#### `packages/db/src/audit/actions.ts` and its test (Modify)
*   **Scope:** audit actions.
*   **Changes:** §10's five actions with their target kinds, stages and TypeBox `details` schemas.

### Phase P2: data model

#### `db/migrations/20261226100000_maps.sql` (Create)
*   **Scope:** forward-only migration.
*   **Changes:** these tables, all with `tenant_id uuid NOT NULL`, row-level security, the existing policy pattern and composite tenant foreign keys:

    | Table | Columns (type, null, check or default) |
    | --- | --- |
    | `site_maps` | `site_id uuid` PK with tenant (FK `sites`); `current_map_id uuid NULL` (FK `maps`, deferrable); `next_version int NOT NULL DEFAULT 1 CHECK (> 0)` |
    | `maps` | `id uuid` PK; `site_id uuid NOT NULL`; `robot_map_id uuid NULL`; `robot_map_name text NULL`; `robot_graph_id uuid NULL`; `robot_graph_name text NULL`; `current_version_id uuid NULL` (FK `map_versions`, `DEFERRABLE INITIALLY DEFERRED`); `replaced_by_map_id uuid NULL` (FK `maps`); `replaced_at timestamptz NULL`; `import_id uuid NOT NULL`; `created_by uuid NOT NULL`; `created_at timestamptz NOT NULL DEFAULT now()` |
    | `map_bases` | `id uuid` PK; `map_id uuid NOT NULL`; `object_key text NOT NULL`; `file_name text NOT NULL`; `size bigint NOT NULL CHECK (> 0)`; `sha256 bytea NOT NULL CHECK (length = 32)`; `point_count int NOT NULL`; `bounds jsonb NOT NULL`; `pcd_header jsonb NOT NULL`; unique `(tenant_id, map_id, sha256)` |
    | `map_versions` | `id uuid` PK; `site_id`, `map_id`, `base_id uuid NOT NULL`; `number int NOT NULL CHECK (> 0)`; `origin text NOT NULL CHECK (IN ('import','made_current'))`; `made_current_from int NULL`; `graph_file_name text NOT NULL`; `graph_file_key text NOT NULL`; `graph_file_sha256 bytea NOT NULL`; `graph_header jsonb NOT NULL`; `edge_settings jsonb NULL`; `warnings jsonb NOT NULL DEFAULT '[]'`; `note text NULL`; `created_by uuid NOT NULL`; `created_at timestamptz NOT NULL DEFAULT now()`; unique `(tenant_id, site_id, number)` |
    | `route_nodes` | `version_id uuid NOT NULL`; `node_id int NOT NULL CHECK (>= 0)`; `name text NULL`; `position geometry(PointZ, 0) NOT NULL`; `q_w`, `q_x`, `q_y`, `q_z float8 NOT NULL`; `neighbors int[] NOT NULL`; `heading float8 GENERATED ALWAYS AS (atan2(2*(q_w*q_z + q_x*q_y), 1 - 2*(q_y*q_y + q_z*q_z))) STORED`; unique `(tenant_id, version_id, node_id)` |
    | `route_edges` | `version_id uuid NOT NULL`; `node_a`, `node_b int NOT NULL CHECK (node_a < node_b)`; `length_m float8 NOT NULL CHECK (>= 0)`; `blind boolean NOT NULL DEFAULT false`; `speed real NULL CHECK (BETWEEN 0.1 AND 1.0)`; unique `(tenant_id, version_id, node_a, node_b)` |
    | `map_imports` | `id uuid` PK; `site_id uuid NOT NULL`; `map_id uuid NOT NULL` (no FK: the Map may not exist yet); `state text NOT NULL CHECK (IN ('awaiting_upload','verifying','committed','failed','cancelled','expired'))`; `pcd_file_name text NOT NULL`; `pcd_size bigint NOT NULL`; `pcd_sha256 bytea NOT NULL`; `pcd_points int NOT NULL`; `incoming_key text NULL`; `graph_bytes bytea NULL`; `graph_sha256 bytea NOT NULL`; `route_rows jsonb NULL`; `graph_file_name text NOT NULL`; `frame_params jsonb NULL`; `requested_seq bigint NOT NULL`; `failure_reason text NULL`; `failure_detail jsonb NULL`; `version_id uuid NULL`; `created_by uuid NOT NULL`; `correlation_id text NOT NULL`; `link_signed_at timestamptz NULL`; `uploaded_at timestamptz NULL`; `created_at timestamptz NOT NULL DEFAULT now()`; `ended_at timestamptz NULL` |
    | `map_grids` | `id uuid` PK; `base_id uuid NOT NULL`; `trust text NOT NULL DEFAULT 'display' CHECK (= 'display')`; `algo_version int NOT NULL`; `params jsonb NOT NULL`; `state text NOT NULL CHECK (IN ('pending','ready','failed'))`; `object_key text NULL`; `width`, `height int NULL`; `resolution_m float8 NULL`; `origin_x`, `origin_y float8 NULL`; `counts jsonb NULL`; `warnings jsonb NOT NULL DEFAULT '[]'`; `failure_reason text NULL`; `created_at timestamptz NOT NULL DEFAULT now()`; unique `(tenant_id, base_id, algo_version)` |

*   **Indexes:** `map_imports (tenant_id, site_id)` unique where `state IN ('awaiting_upload', 'verifying')`; `map_imports (tenant_id, state, created_at)`.
*   **Triggers:** append-only (refuse `UPDATE` and `DELETE`, P0001) on `map_bases`, `map_versions`, `route_nodes` and `route_edges`, on the pattern of `audit_events_append_only_row`.
*   **Functions** (`SECURITY INVOKER`): `app.map_site_checks(p_site uuid, p_pcd_sha256 bytea, p_graph_sha256 bytea, p_robot_map_id uuid, p_robot_graph_id uuid, p_exclude_import uuid) RETURNS text[]`, §3's site checks; `app.map_import_commit(p_import uuid, p_base jsonb) RETURNS int`, §2 step 5.3, returning the new version number.
*   **Grants to `humanagi_tenant_rw` (`api`):** `SELECT` on every map table; `INSERT`, `UPDATE` on `map_imports` (for recording and cancelling); `INSERT`, `UPDATE` on `site_maps` and `maps`, and `INSERT` on `map_versions`, `route_nodes` and `route_edges` (for make-current); no write grants on `map_bases` and `map_grids`; `EXECUTE` on `app.map_site_checks`. `app.map_import_commit` is granted only to the worker (P4) and to the test role.

#### `services/api/src/db/maps.ts`, `packages/db/src/index.ts` (Create, Modify as needed)
*   **Scope:** `api`'s database methods (ADR-0044: one service's methods stay in the service).
*   **Changes:** `recordImport`, `cancelImport`, `importState`, `listMaps`, `versionDetail`, `versionGraph`, `graphFile`. Every write (`recordImport`, `cancelImport`) writes its audit row in the same transaction; `recordImport` inserts the import in `q.afterAudit` with `tail.seqOf(ref)` as `requested_seq`, as `services/api/src/routes/commands.ts` does.

#### `services/api/test/db/maps.int.test.ts` (Create)
*   **Scope:** database tests, against the real database.
*   **Changes:** cross-tenant reads and writes refused; append-only refusals; every reason of `app.map_site_checks` (`import_in_progress`, `map_on_other_site`, `replaced_map` by `map_id` and by base, `map_id_conflict`, `second_graph`, `already_current`) and its 409/422 precedence; `app.map_import_commit` (called as the test role) for numbering per site across two Maps, Map creation, `replaced_by`, the pointer swap, filling `robot_*`, a failed re-check, and §5's invariant.

#### `services/api/test/db/catalog.int.test.ts`, `services/api/test/db/cross-tenant.int.test.ts`, `services/api/test/db/fixtures/synthetic/tenants.ts`, `services/api/test/db/fail-closed.int.test.ts` (Modify)
*   **Scope:** tenancy tests.
*   **Changes:** the catalog lists the new tables, functions and grants; in `cross-tenant`, all eight map tables join `NO_DELETE`, `map_bases`, `map_versions`, `route_nodes`, `route_edges` and `map_grids` join `NO_UPDATE`, `KEY` gains `site_maps: "site_id"`, `route_nodes: "version_id"` and `route_edges: "version_id"`, and eight `rowBuilders` entries are added; `tenants.ts` gains `seedMaps`, called from the cross-tenant `beforeEach` and from `fail-closed`'s `seedAll`.

### Phase P3: `api`, the upload link and Nginx

#### `packages/shared/src/files.ts` (Modify)
*   **Scope:** shared constants.
*   **Changes:** `UPLOAD_LINK_TTL_S = 900` beside `SIGNED_LINK_TTL_S`.

#### `services/api/src/storage/sign.ts`, `services/api/src/storage/sign.test.ts` (Modify)
*   **Scope:** signer.
*   **Changes:** `signUpload(key, size)` (a presigned `PUT` with `Content-Length` signed, `Content-Type: application/octet-stream`, `UPLOAD_LINK_TTL_S`); a `fileName` option on `sign` giving `Content-Disposition: attachment; filename="…"` (file names were checked at import); tests for both.

#### `services/api/src/routes/maps.ts`, `services/api/src/routes/map-schemas.ts` (Create)
*   **Scope:** routes.
*   **Changes:** the seven P3 routes, with §10's capabilities and audit actions, no `mfa`, a 6 MiB `bodyLimit` on `POST map-imports` only, and these schemas:

    | Route | Request | Response (content type) |
    | --- | --- | --- |
    | `POST map-imports` | `{pcd: {fileName, size, sha256 (hex), points}, graph: {fileName, fileBase64}}`; file names `^[A-Za-z0-9._-]{1,128}\.(pcd|json)$` | `201 {importId, state, upload: {url, method: "PUT", headers} \| null, warnings[]}` (`application/json`) |
    | `DELETE map-imports/{id}` | — | `204` |
    | `GET map-imports/{id}` | — | `200 {importId, state, failureReason, failureDetail, versionNumber}` |
    | `GET maps` | — | `200 {currentMapId, maps: [{id, robotMapId, robotGraphId, replacedBy, currentVersion, versions: [{number, origin, createdAt, createdBy}]}]}` |
    | `GET map-versions/{n}` | — | `200 {number, mapId, origin, madeCurrentFrom, graphHeader, warnings[], base: {fileName, size, sha256, points}, grid: {state, warnings[], url, width, height, resolutionM, originX, originY} \| null, nodeCount, edgeCount, blindEdges[], speedEdges[]}` |
    | `GET map-versions/{n}/graph` | — | `200 {nodes: [{id, name, x, y, z, heading, qw, qx, qy, qz, neighbors}], edges: [{a, b, lengthM, blind, speed}]}` (for F-14 and F-15) |
    | `GET map-versions/{n}/export/graph` | — | `200 {url}`; the link serves `application/json` as an attachment with the graph's file name |

#### `services/api/src/plugins/problem.ts`, `services/api/src/server.test.ts` (Modify)
*   **Scope:** problem types.
*   **Changes:** `map-import-refused` (422), `import-in-progress` (409), `already-current` (409); `reasons?: {code, detail, nodes?}[]` carried through `Problem`, `problem()`, `ProblemError` and `handleError`; tests in `server.test.ts`.

#### `services/api/src/server.ts`, `services/api/src/index.ts`, `services/api/src/config.ts`, `services/api/src/config.test.ts` (Modify)
*   **Scope:** wiring and configuration.
*   **Changes:** register the map routes; `MAP_MAX_PCD_BYTES` (default 67,108,864) in the config, `ServerOptions` and `buildServer`'s call in `index.ts`, with tests.

#### `services/api/src/routes/maps.test.ts` (Create)
*   **Scope:** route tests (`FakeDb`).
*   **Changes:** the request shape and file-name rule; the graph refusals and warnings on fixtures A and C; a decoded graph of exactly 4 MiB accepted and one byte more refused (`graph_too_large`); each `app.map_site_checks` reason mapped to its problem type; the signed upload's key and size; no upload link when the base already exists.

#### `services/api/test/db/support/audit-drivers.ts`, `services/api/test/auth/sessions.int.test.ts`, `services/api/openapi/v1.json` (Modify)
*   **Scope:** coverage tests and contract.
*   **Changes:** drivers for `POST map-imports` and `DELETE` import; permission-matrix entries for the seven routes; `v1.json` regenerated.

#### `deploy/compose/nginx/default.conf.template`, `deploy/compose/nginx/Dockerfile`, `deploy/compose/docker-compose.yml`, `deploy/compose/.env.example` (Modify)
*   **Scope:** deployment.
*   **Changes:** §6's two locations (the `PUT` on incoming keys with `client_max_body_size ${MAP_MAX_PCD_BYTES}`, and the `map-imports` route with `client_max_body_size 6m`); `MAP_MAX_PCD_BYTES` added to the Nginx Dockerfile's envsubst filter and `ENV` default, to `NGINX_ENVSUBST_FILTER`, and as `MAP_MAX_PCD_BYTES: ${MAP_MAX_PCD_BYTES:-67108864}` in both the `nginx` and `api` services (on the `KEYCLOAK_LOGIN_RATE_PER_MIN` precedent); `.env.example` documents it.

#### `deploy/compose/scripts/check-isolation.sh` (Modify)
*   **Scope:** isolation probes.
*   **Changes:** a `PUT` elsewhere under `/files/` is refused by Nginx; an unsigned `PUT` on an incoming key is refused by object storage.

### Phase P4: the worker jobs (needs F-20a)

#### `db/migrations/<timestamp>_maps_worker.sql` (Create)
*   **Scope:** forward-only migration. The implementer names it at build time with the first timestamp after both F-20a's role migration and the newest migration on `main`.
*   **Changes:** first, a check that raises if `humanagi_worker_rw` doesn't exist; §7's grants to `humanagi_worker_rw`; `ALTER POLICY tenant_isolation ON app.<table> TO humanagi_tenant_rw, humanagi_owner, humanagi_worker_rw` on each map table; `EXECUTE` on `app.map_site_checks` and `app.map_import_commit`; the `SECURITY DEFINER` function `app.map_imports_sweep(p_link_ttl interval, p_job_ttl interval)` (§2), on the pattern of `app.ingest_sweep_stale`, granted to `humanagi_worker` only; `EXECUTE` on `app.audit_append` with its `-- audit-reviewed:` marker.

#### `services/api/test/db/catalog.int.test.ts`, `services/api/test/db/maps.int.test.ts` (Modify)
*   **Scope:** database tests.
*   **Changes:** the catalog allows `humanagi_worker_rw` in the map tables' policies, adds a rule that it reaches the map tables only, and lists the new audit-function grantee; `maps.int.test.ts` tests `app.map_imports_sweep` (expiry, failure on job timeout, the audit rows, the returned keys).

#### `services/api/src/db/maps.ts`, `services/api/src/routes/maps.ts`, `services/api/src/routes/maps.test.ts`, `services/api/test/db/support/audit-drivers.ts`, `services/api/test/auth/sessions.int.test.ts`, `services/api/openapi/v1.json` (Modify)
*   **Scope:** the upload step.
*   **Changes:** `markUploaded` (the state change, the `maps.import.uploaded` audit row and F-20a's `enqueue` of `map.import` with a 30-minute expiry, in one transaction) and `POST …/uploaded` (`200 {importId, state}`); its driver and matrix entry; `v1.json` regenerated.

#### `workers/worker/src/humanagi_worker/maps/` (Create)
*   **Scope:** worker modules, registered in F-20a's handler registry and loop registry (F-20a note).
*   **Changes:**
    *   `pcd.py`: the streamed PCD reader and its refusals (§3, §7);
    *   `probe.py`: the ground probe and the frame check (§3);
    *   `import_job.py`: the `map.import` job (§2 step 5): the storage steps, then `app.map_import_commit`, then the enqueue of `map.grid`;
    *   `grid.py`: the `map.grid` job (§8);
    *   `expire.py`: the `maps.imports_sweep` loop (§2; F-20a note), calling `app.map_imports_sweep` and deleting the returned keys, with `cleanup_pending` for deletes that failed.

#### `workers/worker/pyproject.toml`, `workers/worker/uv.lock` (Modify)
*   **Scope:** Python dependencies.
*   **Changes:** numpy, scipy and Pillow at exact versions the implementer chooses in P4, each at least two weeks old; a mypy override (`module = ["scipy.*"]`, `ignore_missing_imports = true`); `uv.lock` regenerated with `uv lock`.

#### `workers/worker/tests/conftest.py`, `workers/worker/tests/maps/` (Create)
*   **Scope:** worker unit tests (files and fakes only; run by the CI `python` job).
*   **Changes:**
    *   `conftest.py` resolves `Path(__file__).parents[3] / "packages/shared/fixtures/maps"`;
    *   `fakes.py`: an in-memory store and a recording database;
    *   `test_pcd.py`: fixtures A and C read; each §3 point-cloud row fails with its reason (ASCII and compressed, wrong fields, `POINTS` ≠ width × height, a byte-count mismatch, NaN or infinite values, fewer than 10,000 points: `pcd_invalid`; a corrupted upload: `upload_mismatch`);
    *   `test_probe.py`: every node of A and C finds ground; a graph shifted by 500 m fails with `frame_mismatch`;
    *   `test_grid.py`: §8's acceptance on A and C; the measured sensor height stored; `sensor_height_differs` raised for a difference above 0.15 m and not at or below it;
    *   `test_import_job.py`: the step order, the failure clean-up, and the clean-up retry after commit, against the fakes;
    *   `test_expire.py`: the sweep's returned keys deleted, against the fakes.

#### The `test:maps` stack test (Create and Modify)
*   **Scope:** stack test, wired like F-12's `ingest-test`.
*   **Changes:**
    *   `services/api/Dockerfile` (Modify): a `maps-test` target;
    *   `services/api/vitest.maps.config.ts`, `services/api/test/maps/import.maps.test.ts` (Create): with a session from `services/api/test/support/sessions.ts`, imports fixtures A, C and C-with-header through `https://nginx` (internal CA) with a real signed `PUT` and the worker, and checks each commit, the grid, a corrupted upload (`upload_mismatch`), the retry of a committed import, a re-check failing at commit (two sites importing the same `map_id`; the second fails with `map_on_other_site`), and a 4 MiB graph reaching `api`;
    *   `services/api/package.json` and the root `package.json` (Modify): the `test:maps` scripts;
    *   `deploy/compose/docker-compose.yml` (Modify): a `maps-test` service from the `maps-test` target, `depends_on` `postgres`, `objectstore`, `keycloak`, `api`, `nginx` and `worker`, with the environment, volumes and networks `ingest-test` uses; the worker's environment gains `MAP_SENSOR_HEIGHT_M` (optional, no default);
    *   `deploy/compose/scripts/dev-certs.sh` (Modify): `nginx` added to the Nginx certificate's names;
    *   `deploy/compose/.env.example` (Modify): `MAP_SENSOR_HEIGHT_M` documented;
    *   `.github/workflows/ci.yml` (Modify): `pnpm test:maps` in the `robot-link-stack` job, after `pnpm test:ingest`.

### Phase P5: versions and export

#### `services/api/src/db/maps.ts`, `services/api/src/routes/maps.ts`, `services/api/src/routes/maps.test.ts` (Modify)
*   **Scope:** make-current and the cloud export.
*   **Changes:** `makeCurrent` (any version of the site; the next number; `import_in_progress` and `already_current`; under the `site_maps` lock; `maps.version.made_current`) and `POST …/make-current` (`200 {number}`); `exportCloud` (`maps.cloud.exported`, then a signed link) and `POST …/export/cloud` (`200 {url}`; the link serves `application/octet-stream` with the base's file name); route tests.

#### `services/api/test/db/maps.int.test.ts` (Modify)
*   **Scope:** database tests.
*   **Changes:** make-current on a version of the current Map and of a replaced Map, the swap of the current Map and `replaced_by`, both refusals, and §5's invariant after every make-current.

#### `services/api/test/maps/import.maps.test.ts`, `services/api/test/db/support/audit-drivers.ts`, `services/api/test/auth/sessions.int.test.ts`, `services/api/openapi/v1.json` (Modify)
*   **Scope:** tests and contract.
*   **Changes:** both exports equal their inputs byte for byte on A, C and C-with-header, with their file names; drivers and matrix entries for the two routes; `v1.json` regenerated.

### Phase P6: console

#### `apps/console/src/features.ts`, `apps/console/src/features.test.ts`, `apps/console/src/shell/registry.test.ts` (Modify)
*   **Scope:** page registration.
*   **Changes:** a descriptor: id `maps`, path `/maps` (a site picker) with the child `/maps/$siteId`, capability `fleet.view`, icon `map`, in the main navigation group after Live map; the tests' expected lists follow.

#### `apps/console/src/pages/maps/` (Create)
*   **Scope:** the Maps page.
*   **Changes:**
    *   `maps-api.ts`: `startImport`, `uploadCloud` (the `PUT`, with progress), `markUploaded`, `cancelImport`, `importState` (polled every 2 s), `listMaps`, `versionDetail`, `versionGraph`, `exportGraph`, `exportCloud`, `makeCurrent`;
    *   `MapsPage.tsx`, `ImportDialog.tsx`: §10's page; the header check, the base64 graph and the incremental hashing in 8 MiB slices before the upload; import, the point-cloud export and make-current shown only with `maps.manage`, the graph export with `fleet.view`;
    *   `MapsPage.test.tsx`, `ImportDialog.test.tsx`: component tests in both themes with axe;
    *   `fixtures/synthetic/maps.ts`: UI data.

#### `pnpm-workspace.yaml`, `apps/console/package.json` (Modify)
*   **Scope:** dependency.
*   **Changes:** `@noble/hashes` (pure-JavaScript incremental SHA-256; the console's content security policy forbids WebAssembly) at an exact version, at least two weeks old, in the catalog and the console.

#### `apps/console/e2e/auth/global-setup.ts`, `apps/console/e2e/auth/stack.ts`, `apps/console/e2e/auth/invite.ts`, `apps/console/e2e/auth/onboarding.spec.ts`, `apps/console/e2e/fleet/maps.spec.ts` (Modify, Modify, Create, Modify, Create)
*   **Scope:** console stack spec, in the existing `fleet` project.
*   **Changes:** the invite helper moves from `onboarding.spec.ts` to `invite.ts`; in global setup, the tenant admin creates one site, "Maps e2e", and invites a site manager on it, saved as `siteManager.json`, and `stack.ts` gains `siteManager`; the spec uses that site, imports fixture C, sees it become current with its warnings and grid, exports both files, ends with a make-current so a rerun isn't refused as `already_current`, and runs axe in both themes.

### Verification Plan

*   **Static checks:** `pnpm lint`, `pnpm typecheck`, `pnpm check:docs`, `pnpm check:migrations`, `pnpm check:audit-migrations`; in `workers/worker`: `uv run ruff check`, `uv run mypy src`.
*   **Unit:** `pnpm test`; in `workers/worker`: `uv run pytest`.
*   **Database:** `pnpm test:db`.
*   **Stack:** `pnpm test:maps`, `pnpm test:stack`, `pnpm test:e2e`, `deploy/compose/scripts/check-isolation.sh`.
*   **Manual** (the author, on the reference server, the minimum self-hosted specification; each result recorded in the PR with the server's specification):
    *   import the full sample sites A–E, and record for each the frame check, the measured sensor height, the grid acceptance figures, and "grid matches the `map_images` screenshot: yes / no, with a note";
    *   measure the three NFR targets: the graph checks on a 10,000-node graph built by tiling fixture C's graph (used only to time the checks; its results aren't asserted); the import of site B's full cloud (about 20 MB); the grid on sites B and E.

### Definition of done

| Goal | Test |
| --- | --- |
| 1 Import in the console | `apps/console/e2e/fleet/maps.spec.ts`; `services/api/test/maps/import.maps.test.ts` |
| 2 Byte-exact exports | `services/api/test/maps/import.maps.test.ts` (P5) |
| 3 Nothing lost or altered | `workers/worker/tests/maps/test_pcd.py`; `services/api/test/maps/import.maps.test.ts` (corrupted upload) |
| 4 Refusals, failures and warnings | `packages/shared/src/maps/maps.test.ts`; `services/api/src/routes/maps.test.ts`; `services/api/test/db/maps.int.test.ts`; `workers/worker/tests/maps/test_probe.py` |
| 5 One frame per Map, history kept | `services/api/test/db/maps.int.test.ts` (`app.map_import_commit`, make-current) |
| 6 Per-site numbers | `services/api/test/db/maps.int.test.ts` (`app.map_import_commit`) |
| 7 Display grid | `workers/worker/tests/maps/test_grid.py` |
| 8 Permissions | `services/api/test/auth/sessions.int.test.ts` |
| NFR performance targets | The three measurements recorded in the PR; a miss becomes a build note with the decision taken |

*   Every test above passes in CI, and the author records the manual results in the PR.
*   The implementer sets F-13 to `done` in `docs/backlog.md` and records any deviation as a build note in this design.
*   The author runs `/egm:egm-drift-report docs/designs/F-13-map-upload.md` after P6, and the implementer resolves its findings.

--------------------------------------------------------------------------------

*Drafted with EGM*

## Build notes

### P1 (2026-12-23)

*   **Fixture voxel size 0.25 m and a 4 MiB budget (instead of 0.10 m and 2 MiB).** At 0.10 m the reduced clouds were 10.2 MiB (site A, 887,864 points) and 4.5 MiB (site C); fitting site A in 2 MiB needs about 0.35 m, where the ground probe's 1 m radius holds only about 25 voxels against the 20 points it needs. At 0.25 m: site A 320,333 points (3.7 MiB), site C 138,882 (1.6 MiB). The script's default and limit changed to match; each fixture's `SOURCE.md` records it.
*   **The July samples carry only the `graph` key:** no `next_node_id`, no identity header and no other top-level keys (the copies in the edge repository are newer). So fixtures A and C import with `identity_missing` and `next_node_id` null; `site-c-header` is the only fixture with a header and `edge_settings`, and it computes `next_node_id` as the highest id + 1 (38).
*   **Node names:** every non-empty name except `home` is replaced with `asset-NN`, in order of first appearance; site A had 25, site C 9. No original site or asset name remains in the fixtures.
*   **`routeRows` and JSON numbers:** `JSON.parse` can't tell `1` from `1.0`, which the robot's parser treats as a non-integer id in `edge_settings`; both count as integers on the platform. Noted in the code.

### P2 (2026-12-23)

*   **`map_imports` carries `graph_header jsonb NOT NULL`, `edge_settings jsonb NULL` and `warnings jsonb NOT NULL DEFAULT '[]'`** beyond the table in §7. The request-time check reads them from the graph file; `app.map_import_commit` copies them into the new `map_versions` row and reads the robot map and graph ids and names from `graph_header`, so the commit doesn't parse `graph_bytes` again.
*   **`app.map_import_commit` has no grant yet.** The database tests call it as `humanagi_owner` (the superuser connection with `SET LOCAL ROLE`, and `app.tenant_id`, `app.actor_kind = system` and `app.request_id` set), so no test role is needed; P4's worker migration grants it to `humanagi_worker_rw`.

### P3 (2026-12-23)

*   **A point cloud over `MAP_MAX_PCD_BYTES` is refused at `POST map-imports` with the reason `pcd_too_large`** (422 `map-import-refused`, beside the other refusals), so the browser never gets a link that Nginx would refuse. §3 lists no code for it.
*   **Without object storage configured, `POST map-imports` for a new cloud and `GET …/export/graph` answer 503** (`service-unavailable`, "Object storage is not configured."); nothing is recorded. An import of the current Map's cloud needs no link and still works. The version read gives a null grid link, as F-12's capture reads do.
*   **The `import-in-progress` detail is "Started by {name} at {UTC time}."**, the name read through `app.tenant_people()`; the console shows the time in the site's timezone. The site refusals carry fixed sentences (`SITE_REASON_DETAIL` in `routes/maps.ts`).
*   **The audit-coverage server and the permission-matrix server get synthetic object-store settings**, so map imports can sign (signing opens no connection). The cancel driver records its own import at the tenant's second site, so it never meets the import driver's in flight.
*   **`check-isolation.sh` checks both `/files/` locations** (download and upload) for TLS 1.3 with verification, matching each block by a fixed string; before, its pattern would have matched the new upload block first.
*   **The signer's download names allow up to 255 characters** of `[A-Za-z0-9._-]`; the import rule (128 characters plus the extension) stays within that.
*   **P2's migration gained two `-- audit-reviewed:` markers** on its `app.audit_append` calls, which CI's `check-audit-migrations.sh` requires and the P2 run missed; comments only, no schema change.

### P4 (2026-12-23)

*   **Grid acceptance, settled by the author.** §8's figures failed on fixture A with the algorithm as written: 4 of 126 nodes on occupied cells and 96.4 % of edge samples free. The cause is real points 0.2–1.9 m above the ground within 0.1 m of the route at 29 nodes, probably something transient during mapping, such as the operator walking beside the robot. No obstacle band meets all three figures. The author chose to keep §8 as written and relax the acceptance to at least 95 % of nodes and 95 % of edge samples on free cells, with at least 2 % occupied. Measured: A 96.8 % / 96.4 % / 3.1 %; C 100 % / 98.8 % / 2.4 %. Clearing a corridor along the route was rejected, because it would make the node and edge checks pass by construction. §8 is updated.
*   **The ground probe on the fixtures:** every node of A and C finds ground. The measured LiDAR height is 0.446 m (A) and 0.430 m (C). A graph moved by 500 m finds none.
*   **Only the sweep deletes incoming objects.** A trigger, `app.map_imports_end_cleanup`, copies an ended import's incoming key into a new column, `cleanup_pending`, on every path that ends it: commit, failure, `api`'s cancel and the sweep. The sweep returns every pending key, at most 500 a tick, deletes the objects after its commit, and hands the deleted ones back to `app.map_imports_cleaned`, which clears them. A failed delete is handed out again on the next tick. §2 step 5.4 had the job delete the object after the commit; one deleter is simpler, and `api`'s cancel needed it anyway.
*   **`app.map_import_fail(p_import, p_reason, p_detail)`** is a new invoker function. It fails a verifying import with its reason and writes the failed outcome row, as `app.map_import_commit` does for a site check. It returns false, and changes nothing, for an import that has already ended.
*   **The sweep reads each job's state through `app.job_state`,** in the tenant it is visiting. ADR-0051 lets only the job functions read the slot table, and the catalog test checks it. A dead job ends its import as `failed`, with `processing_error`, or with `expired` when the job's `dead_reason` is `expired`.
*   **`map_imports.job_id`** is set by `POST …/uploaded`. The job carries `{importId, requestedBy}`, with the unique key `map-import:<importId>`. The route is registered after the cancel route, so the audit-coverage drivers, which share one database and run in registration order, free site 2 before the upload driver records there.
*   **A retry of an ended import only completes the job.** A result transaction that runs only `app.job_complete` still writes, so an `Audited` queue's audit check would refuse it. F-20a's `JobContext` gains `complete_only()`, the attempt's result transaction with nothing but `app.job_complete`, exempt as job bookkeeping.
*   **The import's failure reasons:**
    *   a missing incoming object is `upload_mismatch`;
    *   the SHA-256 and the size are compared before a parse refusal counts, so a corrupted upload is always `upload_mismatch`;
    *   a cloud whose point count differs from the browser's declaration is `pcd_invalid`;
    *   any other error (object storage, the database) raises, and the queue retries.
*   **The grid:**
    *   the image covers the cloud's x/y extent;
    *   a coarse cell's cluster height is its lowest point;
    *   a seed cell with no cluster near its seed keeps the seed's height;
    *   the seeds come from the newest version on the base;
    *   the job is `maps/grid_job.py`, beside the algorithm in `maps/grid.py`.
*   **The worker's counters are event lines:** `maps.import.committed`, `maps.import.failed` (with its reason), `maps.grid.ready` (with `duration_ms`) and `maps.grid.failed`, one per outcome. There is no aggregated counter.
*   **`MAP_SENSOR_HEIGHT_M`** is optional and checked to be 0.05–3.0 m.
*   **Dependencies:** numpy 2.5.5, Pillow 13.0.0 and scipy 1.18.1, resolved with a cut-off of 2026-12-08, so each is at least two weeks old.
*   **The TypeScript database tests of the worker's functions pass the fixture exemption.** The TypeScript entry point's audit check counts only queued entries, while the worker's Python check also counts the rows these functions append. The tests read the audit rows directly, and the stack test runs the real worker.
*   **`test:maps`:**
    *   it sends `x-hf-context: tenant:<id>` as the console does;
    *   `maps-test` carries the Keycloak settings `api-test` has;
    *   the Nginx certificate now names `nginx`. On an existing dev checkout, delete `deploy/compose/certs/nginx/tls.*` so `dev-certs.sh` reissues it.

    It covers fixtures A and C, C with its header on the same cloud (a new version, no upload), a corrupted upload, the retry of a committed import's job, `map_on_other_site` at commit, and a graph file of almost 4 MiB through Nginx.

### P5 (2026-12-23)

*   **Make-current runs in `api`'s tenant transaction, as queries, not as a SQL function.** In order, it:
    1.  locks the site's `site_maps` row (`FOR UPDATE`; a site with no maps is `not-found`);
    2.  reads the source version;
    3.  runs `app.map_site_checks` with null hashes, for `import-in-progress`;
    4.  refuses the site's current version (`already-current`);
    5.  copies the version row, its route nodes and its edges under the next number, with `origin = made_current` and `made_current_from` set to the source's number (the column holds a number);
    6.  moves the pointers as §5 says.

    The new version points at the source's graph file and base, so the graph export of a version made current serves the same bytes.
*   **The cloud export checks for object storage before it writes its audit row.** Without object storage it answers 503 and records nothing.
*   **A base keeps the file name of the import that created it.** A later import on the same cloud under another `.pcd` name adds a version, but the cloud export still names the original file. The stack test checks this.
*   **The audit-coverage harness gains `seedMapSite()`:** a new site of tenant A with versions 1 and 2, committed as the worker commits (`test/db/support/maps.ts`). The two P5 drivers each use a site of their own, because the other map drivers leave imports in flight at the tenant's two seeded sites.
*   **Tests:**
    *   route tests: make-current, both refusals, not-found, the cloud export's link and its 503;
    *   database tests: a version of the current Map, a replaced Map made current again and back, both refusals, not-found, and §5's invariant after each;
    *   `test:maps`: both exports byte for byte on A, C and C with its header, with their file names, and make-current through the stack.

### P6 (2026-12-23)

*   **A new design-system component, FileInput, chosen by the author.** The design system had no file control and nothing in the console chose files. FileInput is a secondary-Button trigger, labelling a visually hidden native input, with the chosen name and size beside it. It joins a Field like the other controls. It has a guideline (`docs/design-system/components/FileInput.md` and the claude.ai original) and three stories with axe in both themes, and uses only the secondary Button's colour pairs, so the contrast guard needed no new pair. A page-local picker was rejected: it would put a control outside the design system, to be repeated by the next item that chooses files.
*   **Warning codes are plain text, not Tag.** `Tag` renders account states only, so each warning shows its code in data style, then its sentence and its nodes. No reserved colour is used.
*   **Maps sits in the main navigation with order 3,** after Fleet, since there is no Live map yet; 2 is left for it. `/maps` and `/maps/$siteId` load the same page, which shows the site picker on both.
*   **`maps-api.ts`:**
    *   has no `versionGraph`: the page reads the edge lists and counts from the version;
    *   `startImport` reads the `reasons` of `map-import-refused` into an `ImportRefused` error;
    *   `prepareImport` refuses in the browser, before anything is sent: a file name the platform won't accept, a header that isn't PCD v0.7 binary x y z, a file shorter or longer than its header promises, and a graph file over 4 MiB;
    *   the upload is an `XMLHttpRequest`, for its progress, leaving `Content-Length` to the browser.
*   **The dialog cancels an import it recorded but never uploaded** when it closes, so the site isn't left with an import in flight. Its last button is "Done", because the dialog's × is already named "Close".
*   **axe in the console's component tests.** `apps/console/src/test/axe.ts` runs axe-core 4.14.1, the version already in the lockfile through `@axe-core/playwright`, now a catalog dev dependency. It waits for running animations first, because a dialog fading in is half-transparent and fails the contrast check.
*   **Dependencies:** `@noble/hashes` 2.5.0, published 2026-12-06, the newest 2.x at least two weeks old.
*   **The e2e setup:**
    *   `invite.ts` holds `addSite` and `invite`, moved from `onboarding.spec.ts`;
    *   `invite` handles the tenant admin's multi-site "Sites" field (untick "All sites", tick one) as well as the single "Site" a site manager sees;
    *   the global setup creates `Maps e2e <run>` and its site manager, saved as `siteManager.json`.

    The site's name carries the run's suffix, because every run creates a new tenant, so a rerun never meets an earlier version. The spec still ends with a make-current, as the plan asks.
*   **`maps.spec.ts`:**
    *   imports fixture C, then fixture C's header graph (version 2, with no upload);
    *   checks the grid image and `identity_missing`;
    *   downloads both exports and compares them byte for byte, with their names;
    *   makes version 1 current as version 3;
    *   runs axe in both themes.
*   **Tests:**
    *   21 component tests for the Maps page and the dialog, in both themes with axe;
    *   3 FileInput stories in both themes;
    *   the `auth` stack project (13 specs, onboarding included) and the console's 45 shell specs still pass;
    *   the bundle budget holds, with Maps in its own route chunk.
*   **Not yet done for F-13:** the definition of done also needs the author's manual results on the reference server (sites A–E, the three NFR measurements) and `/egm:egm-drift-report`. F-13 stays `building` until then.

### Drift report (2026-12-22)

`/egm:egm-drift-report` on this design after P6 found 27 differences (`2026-12-22_DRIFT_REPORT.md`). They were resolved as follows.

*   **Code changes:**
    *   the Maps page shows any version for reading and export ("Show version N", then "Show the current version"), names Maps "Map 1", "Map 2" in the order they were created, and heads a replaced Map "Map 1 · replaced by Map 2" (CUJ 3, CUJ 5);
    *   make-current writes the note "Made current again from version N" on the new version; `GET …/maps` lists each version's `note` (additive), and the page shows it;
    *   after make-current, the page shows "Version N is current" with the reminder that the robots still drive on the files they hold, above the export buttons (CUJ 4);
    *   speed limits are shown in m/s;
    *   the pose-graph schema no longer types `next_node_id`, `graph_name` and `map_name`: a bad value is an `identity_invalid` warning and is stored as unknown, as §3 says;
    *   a `speed: null` entry and an entry left with no effect are named in `edge_settings_ignored`;
    *   migration `20261229100000_maps_drift_fixes.sql`: `app.map_site_checks` reads the current Map's base through its current version (so do `api`'s `currentBase`), and `app.map_imports_sweep` also returns the imports it ended, `ended: [{tenant_id, site_id, import_id, correlation_id, state, reason}]`;
    *   the worker logs one `maps.import.failed` line per import the sweep ends; a site check failing at commit is logged with the site's code; the worker's import and grid lines carry `site_id`, and `api`'s cancel line `tenant_id`;
    *   the race path of `import-in-progress` (two imports recorded at once) also names who started the import and when;
    *   the PCD reader no longer copies the points (`np.frombuffer` over the read buffer);
    *   CUJ 2's sentence is the console's text;
    *   tests: the node and edge limits of `graph_too_large`; §5's invariant after every commit in the database tests; the base lookup with an older base on the Map; the sweep's `ended` list; the worker's new log lines; the page's version view and reminder; the stack spec checks the reminder and the note.
*   **Design corrections** (the text above changed where marked; the rest is recorded here):
    *   §4 lists `map_imports`' time columns as P2 has them; there is no `expires_at`;
    *   §3: `replaced_map` matches by the cloud's SHA-256 whatever the `map_id`; `second_graph` needs a `graph_id` on both sides;
    *   §2 step 5.3: `app.map_import_commit` returns null when the re-check fails;
    *   an import that needed no upload link expires 1 h after it was recorded (`coalesce(link_signed_at, created_at)`);
    *   the NFR capacity line: the worker holds the points once;
    *   §10's component list was illustrative; the page also uses Select, ConfirmDialog, Dialog, ProgressBar and FileInput, and plain `img`, `dl` and `ul` markup;
    *   the `requested` audit row has no `requested_by`: its actor is the requester; the outcome rows carry it;
    *   the worker's `EXECUTE` on `app.audit_append` comes from F-20a's `20261227100000_worker_roles.sql`, not from P4's migration;
    *   the 409/422 order is decided in TypeScript and tested in `routes/maps.test.ts`;
    *   the migrations add constraints P2's table doesn't list: foreign keys from `route_edges` to `route_nodes`, defaults on `map_imports.state`, `map_grids.params` and `map_grids.state`, name and size checks, state consistency checks, `map_bases.created_at`, and indexes for the site, the robot map, the base hash and the sweep;
    *   `site-c-header/` holds only its graph and uses `../site-c/cloud.pcd`; its identity UUIDs are fixed UUIDv5 values, so the fixture is reproducible (its `SOURCE.md` says so);
    *   the worker's test fakes are `tests/maps/maps_fakes.py` with `map_data.py`, and the corrupted-upload case is in `test_import_job.py`, since the PCD reader never sees the declared hash;
    *   `maps-test` needs only the `internal` network and its own certificate volume, not `ingest-test`'s robot network and fault volume.
*   **Still owed for done:** the author's manual results on the reference server (sites A–E, the three NFR measurements, among them the 1 s graph-check target).

### Manual check (2026-12-23)

The author ran the Verification Plan's manual check on the reference machine. For now that is the author's Mac: Apple M4 Pro, 14 cores, 24 GB, macOS 27.0.1, with Docker given 14 CPUs and 7.65 GiB. It used the dev stack at `726034f` and the full sample sites A–E. Two helper scripts were added under `tools/maps/`, run by hand and never in CI:
*   `site_report.py` runs the worker's own code on each full site and prints the frame check, the measured LiDAR height, the grid acceptance figures and the build time, and writes each grid image;
*   `tile_graph.py` builds the 10,000-node graph from fixture C's graph.

*   **Performance targets: all met.**

    | Target | Limit | Measured |
    | --- | --- | --- |
    | Graph checks, 10,000 nodes | 1 s | 29 ms (server response to `POST map-imports`) |
    | Import of site B (20.3 MB) | 60 s | 1.3 s from "uploaded" to committed |
    | Grid, site B | 2 min | 1.6 s |
    | Grid, site E | 2 min | 0.7 s |

*   **Imports:** every site was committed with its warnings. Every node of every site found ground in the frame check. The measured LiDAR height is 0.36–0.41 m.
*   **The grid acceptance failed on sites A, D and E with algorithm version 1.**
    *   The figures (nodes free / edge samples free / occupied):
        *   A: 94.4 / 93.9 / 7.1 %;
        *   D: 89.8 / 95.5 / 7.9 %;
        *   E: 95.2 / 93.1 / 4.2 %.
    *   The cause: single stray points. One obstacle point in a 5 cm cell marked it occupied, and on these sites isolated points lie on the route.
    *   Requiring 2 points in the cell removed them, but thinned walls, which leave about one point per cell when seen from a distance.
    *   Version 2 requires at least 3 obstacle points in the cell's 3 × 3 neighbourhood. Walls and equipment stay; isolated points go.
    *   With version 2, every site passes:

        | Site | Nodes free | Edge samples free | Occupied |
        | --- | --- | --- | --- |
        | A | 96.8 % | 96.9 % | 5.5 % |
        | B | 97.3 % | 97.9 % | 4.6 % |
        | C | 97.4 % | 99.3 % | 5.3 % |
        | D | 98.3 % | 98.3 % | 6.3 % |
        | E | 98.4 % | 97.4 % | 3.2 % |

    *   The reduced fixtures keep one point per 0.25 m voxel, too few for any 3 × 3 rule. Their CI acceptance test runs with one point enough (`obstacle_min_points_3x3=1`). A second test, on fixture C, checks that the rule only removes isolated cells and leaves them free. The full-density rule is checked here, by hand.
    *   Grids already stored keep version 1. A new import derives version 2.
*   **The ground probe finds a layer above the node at some nodes.**
    *   §3's window reaches 0.5 m above the node, and the probe takes the highest dense layer. Beside a wall or a bush, that layer is the wall or the bush, not the ground.
    *   On sites A, B, D and E this spreads the measured LiDAR height over about 0.9 m. The median is unaffected.
    *   Limiting the window to below the node cuts the spread to about 0.3 m. With display grids that made the acceptance figures slightly worse, so the window is unchanged. Revisit it with a planning-grade grid.
*   **Grid against screenshot:** the author compared each site's grid with its `map_images` screenshot. All five match (A–E: yes). The grid shows only the ground reached from the route, so building interiors and roofs are unknown, and the route graph isn't drawn on it.
*   **Done (2026-12-23):** CI passed, the drift report is resolved and the manual results are recorded, so F-13 is `done`.
*   **The Maps page showed the stored grid image as it is,** codes 0, 100 and 255 as greys. The grid's free area was black and obstacles barely visible, in both themes. The page now paints each cell with the theme's map tokens (`--map-free`, `--map-obstacle`, `--map-unknown`) on a canvas, and repaints it when the theme changes (`GridCanvas.tsx`).

### Note from F-15a (2026-12-27)

The drift report of 2026-12-27 found that F-15a (ADR-0053, ADR-0056) changed two parts of this design. The text above is kept as approved; these replace it.

- **A graph on the current Map's point cloud no longer adds a version** (Goal 5, CUJ 3, §5). An import whose cloud's SHA-256 equals the current Map's base is refused with `use_robot_review` (or `edits_present` while the draft has changes), unless it is the current version itself (`already_current`). A robot's changed graph on the same cloud is reviewed onto the draft instead (`POST …/robot-reviews`, F-15a §10, ADR-0053), and versions come from publishing the draft. An import with a different cloud still creates a new Map, now behind F-15a's re-map gate (ADR-0056).
- **Make current is replaced by rollback** (CUJ 4, §5, the endpoint table, the console). `POST …/make-current` stays in `/v1` but answers `409 map-make-current-replaced`, and the console no longer offers "Make current". Going back to an earlier version is a rollback: the draft is reset to that version and published as a new one (F-15a §11).

### Drift report (2026-12-28)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `ac22266`. The text above is kept as approved.

- **Accepted: the import commit enqueues travel tables (F-16).** `app.map_import_commit` (redefined in `20270115100000_route_tables.sql`, otherwise a verbatim copy of F-15a's body) also enqueues `routes.tables` for the version it makes current, in the same transaction (F-16 F16-D18, plan item 10).
- **Accepted: stop lists from the missions (F-16).** `tools/maps/reduce_sample_map.py` gained `--mission` and `--stops-consent` and writes `stops.json` (the mission's `navigate` node ids, no names); sites A and C carry one, with the owner's consent of 2026-12-27 recorded in their `SOURCE.md` and in `docs/inputs/maps/SOURCE.md`. The mission files themselves stay out (F-16 plan item 18).
- **Accepted: worker dependencies (F-16).** `ortools` is a runtime dependency, `jsonschema` a dev dependency, and the mypy override also covers `ortools.*` (F-16 plan item 1).
