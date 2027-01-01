# F-15a Map editor (editor and versions)

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-26). Approved by the author on 2026-12-26. Stages 7, 8 and 9 of the review resolved on 2026-12-26 (F15a-R1 to R12), and the Stage 9 re-audit's findings applied the same day. Built in phases P1–P6; the build notes list what is still to verify
*   **Date:** 2026-12-26
*   **Backlog item:** F-15a Map editor and versions (Full; split from F-15 Map editor), [`docs/backlog.md`](../backlog.md).
    This design splits it: F-15a (this design), F-15b (POIs and inspection
    steps), F-15c (signed map bundles, robot sync, dispatch blocking, temporary
    closures).
*   **Implements:** the map editor ([Architecture Design Document](../architecture/architecture-design.md),
    "Map editor"); use cases UC-15, UC-31 and UC-32 in part (listed in the
    backlog entry); the architecture's decision D-23
    ([ADR-0023](../adr/0023-map-editor-signed-map-bundles.md)), refined for
    robots that load a graph file and nothing else.
*   **Depends on:** F-05 (audit log), F-08 (robot link), F-13 (map import, route
    graph rows, display grids, [design](F-13-map-upload.md)), F-14a (live map,
    `app.site_map_periods`, [design](F-14a-live-map.md)), F-41 (the shim, below).
*   **Inputs:** the real site maps described in
    [`docs/inputs/maps/SOURCE.md`](../inputs/maps/SOURCE.md) (sites A–E; the
    data itself is kept outside the repository); the robot navigation documents
    in [`docs/inputs/edge-navigation/`](../inputs/edge-navigation/SOURCE.md);
    the robot source excerpts this design adds there in P6 (F15a-D21).
*   **Related records:** [ADR-0047](../adr/0047-legacy-map-import-platform-master.md)
    (the platform is master of the map; manual copy to robots until bundles),
    [ADR-0049](../adr/0049-display-grids-and-validation-severity.md) (display
    grids; grid checks only warn), [ADR-0050](../adr/0050-job-queue-in-postgresql.md)
    (job queue), [ADR-0044](../adr/0044-shared-database-package.md) (database
    entry point), ADR-0023 (map editor and bundles), F-14a's decision F14a-D1
    (deck.gl for the shared canvas). Project rules are in
    [CLAUDE.md](../../CLAUDE.md) §2; each is restated where this design relies on it.
*   **Robot behaviour cited** is from `Human-AGI/go2w_edge_navigation`, branch
    `a2w_edge_navigation`, commit `75c45ca` (the same commit as
    `docs/inputs/edge-navigation`). Both robot writers keep unknown top-level
    keys: the capture tool (`slam_pose.cpp`) writes back the document it parsed,
    and the web app's `_write_graph_file` merges in every key the file has that
    the posted body lacks. `NAV_CONTRACT_ANSWERS.md:247`, which says otherwise,
    is out of date. The cited files are copied into
    `docs/inputs/edge-navigation/src/` in P6 (F15a-D21).
*   **Review history:** two brainstorm reviews (seven reviewers each) on
    2026-12-25; the brainstorm briefs are not kept in the repository, so the
    Decisions section is the record. Design review on 2026-12-26 (`/egm:egm-review`
    Stages 5–9); its resolutions are F15a-R1 to R12.

--------------------------------------------------------------------------------

## Terms

| Term | Meaning |
| --- | --- |
| Map | One coordinate frame at a site: one point cloud and the versions of its graph and annotations (F-13) |
| Version | An immutable, numbered state of a Map's route graph and annotations. Numbers count per site and only grow |
| Route graph | The robot's nodes (poses) and the edges between them, which today's robots drive along |
| Display grid | The 2D picture F-13 derives from the point cloud. Nothing plans on it; checks against it only warn (ADR-0049) |
| Draft | The one editable copy of a Map's next version |
| Lease | The right to edit a draft, held by one person and renewed while their editor is open |
| Fencing number | A number that goes up at every take-over of a draft; a save carrying an older number is refused |
| Annotation | Anything drawn on a Map besides the point cloud: graph edits, zones, dock roles, notes |
| Graph file | The robot's pose-graph JSON file, which today's robots load to navigate |
| Authored speed | The speed a person set on an edge, or the one imported from the robot's file |
| Compiled speed | The speed written into the graph file for an edge, after speed zones are applied |
| Corridor | The strip 0.7 m on each side of an edge (the robot's arrival tolerance), used to decide which zones an edge touches |
| Ground index | Per 0.5 m cell of a Map's point cloud, the list of ground heights found there, one per level |
| Handover | An audited export of a version's graph file for one named robot |
| Stamp | The `humanagi` key the platform writes into every generated graph file, naming the Map and the version |
| Id window | The 1,000 node ids starting at the `next_node_id` written into a robot's file at handover; the robot creates new nodes only inside it |
| Base version | The version a draft started from, or the version a robot's file came from |
| Robot review | A graph file brought back from a robot, compared with its base version, waiting for a person to apply or dismiss its changes |
| Conflict | A node or edge changed both in the draft and by the robot since the base |
| Collision | A node id absent from the base that exists both in the draft and in the robot's file |
| Finding | One validation result. Its identity is its rule plus one element id (a node, an edge's node pair, or a zone) |
| Ratchet | The validation rule: findings the base version also has (validated with today's rules) may be acknowledged and published; new ones block |
| Re-map | Importing a new point cloud, which creates a new Map (a new frame) that replaces the current one |
| The shim | The robot-side adapter from F-41 that connects today's robot software to the platform. It reports map version 0 |
| Sites A–E | The real sites whose maps are the inputs ([SOURCE.md](../inputs/maps/SOURCE.md)). Sites A and C are the test maps; site B has duplicate node names |

## Overview

Site managers and tenant admins need to fix a site's route graph and mark where
robots must not go or must slow down. Today they can only import what the robot
recorded (F-13) and look at it. F-15a gives them a map editor in the console
and a versioned workflow around it:

*   **Route graph editing:** add, move and delete nodes; add and remove edges;
    set an edge's speed and `blind` flag (which turns the robot's obstacle
    avoidance off on that edge); name nodes. Direction and cost can be set too,
    labelled "planning only".
*   **Zones:** virtual walls, no-go zones and speed zones, each with an optional
    height band.
*   **Docks and notes:** a dock is a role on a route node, and node 0 is the
    robot's recovery home; notes are text with no robot effect.
*   **Versions:** draft → validate → publish → compare → roll back, every step
    audited.
*   **Getting it to robots:** each published version produces the graph file
    today's robots load. A person exports it for a named robot (an audited
    handover) and copies it to that robot by hand, as ADR-0047 describes until
    signed bundles exist (F-15c). Zones reach the robot through that file: a
    speed zone becomes edge speeds, and an edge crossing a wall or no-go zone,
    or a node inside one, can't be published.
*   **Coming back from robots:** a graph file changed on a robot is brought
    back as a robot review. Its changes are applied to the draft, with
    conflicts listed for a person to decide.
*   **Where it shows:** published zones, docks and notes appear on the live map
    and the robot dashboard.

POIs and inspection steps with their aims are F-15b. Signed bundles, robot
sync and acknowledgements, dispatch blocking and temporary closures are F-15c,
after the robot software rework (ADR-0047).

## The Problem

**The platform can't change the graph it will plan on.** F-16 (the route
planning engine) and F-17 (the route planner workspace) plan routes on the route
graph, but the only graph the platform has is the one the robot recorded.
Mistakes in it stay:

*   site A has 4 isolated nodes;
*   site B has duplicate node names;
*   there is no way to add a connection, remove a dangerous one, or slow a
    stretch down without opening the robot's own web editor on each robot.

**Robots enforce nothing the platform draws.** The architecture's map editor
assumes robots receive keep-out and speed masks in a signed bundle. Today's
robots don't. They load one graph file and drive from node to node over its
edges:

*   each hop is one navigate-to-pose command to the next node;
*   from the second node of a path on, `edge_settings` sets each hop's speed,
    clamped to 0.1–1.0 m/s, and `blind` turns obstacle avoidance off; the first
    hop runs at the robot's own default speed.

Project rule 5 says virtual zones are not safety barriers and the UI must
never word them as if they make an area safe; rule 6 says a robot never enters
a keep-out area or exceeds a speed zone (CLAUDE.md §2). A zone kept only on
the platform would look enforced but would not be. The robot software rework
comes after the platform (F-15c, ADR-0047). Until then, anything the editor
offers has to work through the graph file or say plainly that it doesn't.

**Graph files travel by hand, and robots change them too.** A graph file
reaches a robot by a manual copy, and robots change their graphs as part of
normal work:

*   the robot's capture tool records new nodes;
*   the robot's web editor deletes nodes and edits edges.

Without coordinated node ids, a recorded base and a merge step, the manual copy
and robot edits cause four failures:

*   the platform's ids collide with the robot's;
*   a robot's changes come back looking like it deleted everything the platform
    added since;
*   an import of the robot's file overwrites the platform's edits;
*   nobody can say which version a robot was given. The live map shows
    version 0 for robots behind the shim.

**Today's version workflow assumes no edits.** F-13 made two things safe
because the platform never changed a graph:

*   importing a robot graph on the same point cloud builds the new version from
    the uploaded file alone;
*   make-current copies an older version byte for byte.

Once the platform edits graphs, both would silently drop work. A copied file
would also rewind the robot's id counter.

## Goals

1.  **Edit the route graph and notes** in the console: nodes, edges, names, edge
    speed and `blind`, planning-only direction and cost, and notes, with undo
    and redo.
2.  **Draw walls, no-go zones and speed zones,** each with an optional height
    band, and compile them into the graph file:
    *   every edge whose corridor (0.7 m on each side) touches a speed zone,
        within its height band, gets the lowest of the zone limits and the
        edge's speed: its authored speed, or the Map's assumed robot default
        (0.5 m/s to start) if it has none;
    *   an edge crossing a wall or no-go zone, or a node inside one, is a
        blocking finding.
3.  **Mark docks as roles on route nodes.** Node 0 is the robot's recovery
    home: it can't be deleted, and moving it needs a confirm step.
4.  **Version every change.** There is one leased draft per Map; validation
    ratchets; publishing is a worker job; versions can be compared; rollback
    loads an older version into the draft and publishes it. All of it is
    audited.
5.  **Generate a graph file today's robots load** for every version. It
    carries:
    *   the platform's stamp;
    *   the robot's unknown top-level keys, kept;
    *   a `next_node_id` from an id window, so platform and robot ids can't
        collide.
6.  **Know which version each robot was given.** Every export for a robot is
    an audited handover naming the robot.
7.  **Bring robot changes back without losing work.** A robot's file is
    compared with its base version. Its changes are applied to the draft,
    conflicts are listed for a person, and collisions with published nodes
    block.
8.  **Never drop a platform edit without a person seeing it:**
    *   a robot's file on the same point cloud becomes a review applied to the
        draft, never a replacement;
    *   a re-map is gated and names what stays behind;
    *   handovers of the new Map wait for a publish that acknowledges the old
        Map's zones.
9.  **Place new nodes at the right height** on multi-level sites, from the
    point cloud's ground, with the person choosing the level where more than
    one is in reach.
10. **Show published zones, docks and notes** on the live map and the robot
    dashboard.
11. **Publish within 10 s** for a site-sized graph (site A or C), measured
    from pressing Publish to the version being current, when the job queue is
    idle. Publishing never loads the point cloud.

## Non-Goals

*   **POIs and inspection steps,** their aims and the field-of-view preview
    (F-15b). F-15a keeps a stable id on every annotation, and keeps docks as
    node roles, so F-15b can anchor POIs to nodes.
*   **Signed map bundles, robot sync and per-robot acknowledgements, dispatch
    blocking on a version mismatch, and the one-minute map delivery target
    (NFR-21)** (F-15c, after the robot software rework).
*   **Temporary closures and scheduled no-go zones** (F-15c).
*   **Meet & Greet places** (the Meet & Greet items).
*   **The base-map clean-up brush.** It waits for a planning grid.
*   **Carrying annotations across a re-map** by aligning the two point clouds,
    and making an older Map current again (later items; ADR-0047).
*   **Knowing which version a robot is running,** as opposed to which it was
    given (Future Improvements).
*   **The "missions targeting missing nodes" check.** The platform doesn't know
    the robot's mission files until F-17.
*   **Making an area safe.** Zones shape what the graph tells a robot to do.
    Relocation, obstacle avoidance, Unitree's closed planner between nodes, and
    the first hop of a path can still take a robot off the graph or past a
    speed limit (rule 5).
*   **3D editing and co-editing.**

## Decisions

The author made decisions F15a-D1 to D22 during the brainstorm (2026-12-25),
D23 and D24 during drafting and review (2026-12-26). Review decisions F15a-R1
to R8 (2026-12-26) changed some of them; the table shows each decision as it
now stands.

| ID | Decision | Where |
| --- | --- | --- |
| F15a-D1 | Split F-15 by decision line: F-15a editor and versions, F-15b POIs and aims, F-15c the robot-gated part | Overview |
| F15a-D2 | Route-graph editing belongs to F-15a, not to route planning | Goals |
| F15a-D3 | Zones compile into the graph file. The editor's wording is per zone kind and never says a zone makes an area safe | §6, §13 |
| F15a-D4 | Direction and cost are planning-only; stop/pass-through stays with F-17 | §2 |
| F15a-D5 | Validation ratchets: a finding the draft's base version also has, validated with today's rules, may be acknowledged and published; a new finding blocks (R5) | §5 |
| F15a-D6 | Node ids: one counter per Map in PostgreSQL that only grows, with an id window per robot handover and one reserved window per publish. A collision with a published node blocks a review and is resolved on the robot; a collision with a draft-only node renumbers the draft node | §2, §7, §9, §10 |
| F15a-D7 | A robot's base version comes from the stamp in its file and from the handover record | §10 |
| F15a-D8 | Publishing is a worker job shaped like the import: the api validates and generates the bytes, the worker stores them and commits | §8 |
| F15a-D9 | Rollback loads version N into the draft and publishes | §11 |
| F15a-D10 | The stamp is `"humanagi": { "map_id", "version_id" }`, with the version id generated before the commit | §7 |
| F15a-D11 | Accepting a robot review applies its changes to the draft, with a plain conflict list and per-change accept or dismiss | §10 |
| F15a-D12 | Every import and publish records the site's current version; both commits compare it under the site's row lock (R4) | §8 |
| F15a-D13 | Zone speed is the lowest of the zone limits and the edge's speed, where the edge's speed is its authored speed or, if it has none, an assumed robot default (stored per version, edited as a Map setting, 0.5 m/s to start) (R2) | §6 |
| F15a-D14 | A finding's identity is its rule plus one element id; islands are measured from node 0; findings arriving with a robot review follow the same rule as any other (R5, R9) | §5 |
| F15a-D15 | A re-map is gated; annotations stay on the old Map | §12 |
| F15a-D16 | Handovers of a replacing Map are refused until a publish on it acknowledges the old Map's zones (R6) | §12 |
| F15a-D17 | Zones carry an optional height band | §2, §5 |
| F15a-D18 | Unknown top-level keys are stored per version and written back | §7 |
| F15a-D19 | A dock is a role on a route node; node 0 is the recovery home | §2 |
| F15a-D20 | F-15a includes the robot review; it is built in phases P1–P6 | §18 |
| F15a-D21 | Excerpts of the robot source are copied into `docs/inputs` in P6 | Inputs |
| F15a-D22 | Tests may layer synthetic zones and robot-edit lists on the real maps | Plan |
| F15a-D23 | Node height comes from a multi-level ground index built by `map.grid`; the editor sets z and asks the person to pick a level where more than one is in reach; the publish job checks that every node placed on the platform has ground (R1) | §4 |
| F15a-D24 | The draft is one jsonb document per Map, saved whole with a revision and fencing check (R3) | §3 |

| ID | Review decision (2026-12-26) | Changed |
| --- | --- | --- |
| F15a-R1 | A ground index from `map.grid` replaces the `map.measure` job: the job's probe searched around a neighbour's height and could not find the right level on a multi-level site | D23 |
| F15a-R2 | The assumed default applies only to edges with no speed of their own | D13 |
| F15a-R3 | Whole-document draft saves replace operation batches; real graphs are 38–126 nodes | D24 (new) |
| F15a-R4 | Compare-and-swap on the site's current version replaces the site write guard | D12 |
| F15a-R5 | "Inherited" means present in the base version's findings, identified per element; no acknowledgement table | D5, D14 |
| F15a-R6 | A publish that acknowledges the old zones, before any handover, replaces the per-zone redraw list; switching back to an older Map is dropped | D16 |
| F15a-R7 | The two changed `/v1` routes are recorded as an exception to rule 18 in ADR-0053: no client outside the console can exist before F-24 | §14, §16 |
| F15a-R8 | "Version running" through a per-version `graph_id` is deferred to a later item | Future Improvements |
| F15a-R9 | Structural findings arriving with an accepted robot change are not inherited automatically: they follow the ratchet's one rule, so a defect a robot adds is fixed or was already in the base | D14 |
| F15a-R10 | No UPDATE on append-only tables: `z_source` is added with a default, node 0's home role is derived from its id, and unknown keys live in an insert-only side table | §2 |
| F15a-R11 | The ground index keeps the walkable surfaces connected to the robot's own ground, grown in steps of at most 0.25 m, several levels per cell | D23, §4 |
| F15a-R12 | Each behaviour change lands in the phase that delivers its replacement: make-current's 409 with rollback (P4), the same-cloud refusal with robot reviews (P5) | §18 |

## Open Questions

*   **Edge team confirmations:**
    *   nothing in the robot software assumes dense node ids;
    *   1,000 ids per window is enough;
    *   unknown top-level keys survive a save by both writers (the code read at
        `75c45ca` says so; a check);
    *   does anything on the robot assume `graph_id` is stable for a Map, and
        does the shim forward `graph_id` (for the deferred "version running")?
*   **Requested input:** one real current-format graph file with a `graph_id`,
    map ids and `edge_settings`. The real `poses/*.json` files have only
    `next_node_id`, `graph` and sometimes `path`.

## Critical User Journeys (CUJs)

### CUJ 1: Slow a corridor and copy it to a robot

*   **Given**: Site A's Map is current at version 7, a published version.
    Q-03 was given version 7 yesterday.
*   **When**: The site manager opens the editor and draws a speed zone of 0.3 m/s
    over a corridor. They publish, then export version 8 for Q-03 and copy the
    file to the robot.
*   **Then**: Every edge whose corridor touches the zone carries `speed: 0.3` in
    version 8's file. The publish summary lists those edges. The handover
    records Q-03 on version 8 with an id window. The live map shows the zone.
    The editor said "Edges in this zone are written to the graph file at no
    more than 0.3 m/s. Off the graph, and on the robot's first hop, the robot
    isn't limited", never that the robot can't go faster.

### CUJ 2: A robot's changes come back

*   **Given**: Q-03 has version 8 with an id window starting at 4,000. On the
    robot, the edge team captured two new nodes and deleted node 12. Meanwhile
    the site manager has added an edge to node 12 in the draft.
*   **When**: The site manager brings Q-03's graph file back as a robot review.
*   **Then**: The review compares it with version 8, named by its stamp. It
    lists two added nodes (4,000 and 4,001) and one removed node. Node 12 now
    has a draft edge, so the deletion is listed as a conflict, with "take the
    robot's" or "keep the draft's". The site manager decides, applies the
    changes to the draft and publishes version 9. Their own edge is still
    there.

### CUJ 3: Publishing a map with old defects

*   **Given**: Site A's imported graph has 4 isolated nodes.
*   **When**: The site manager adds a no-go zone and presses Publish.
*   **Then**: The 4 isolated nodes are listed as inherited findings, one per
    node. The site manager acknowledges them in the publish dialog (recorded in
    the publish's audit entry), and the publish goes ahead. Had a new edge
    crossed the no-go zone, publishing would have been blocked until it was
    fixed.

### CUJ 4: Rolling back

*   **Given**: Version 9 slowed a corridor too much.
*   **When**: The site manager rolls back to version 8.
*   **Then**: The editor asks them to confirm discarding any unsaved draft work,
    then loads version 8's layers into the draft. Findings present in version 8
    count as inherited. The publish creates version 10, with a fresh file, the
    current counter and a new stamp. The node-id counter does not go back.

### CUJ 5: A re-map

*   **Given**: Site C's Map has 6 zones, 2 dock roles and 4 notes. The robot
    recorded a new point cloud after the layout changed.
*   **When**: The site manager imports the new point cloud.
*   **Then**: Before the upload, the gate names what stays behind and says
    robots on the new Map will drive without those limits until they're
    redrawn. The site manager confirms (audited). The new Map becomes current
    with the robot's graph. Exports of the new Map for a robot are refused until
    a publish on it whose dialog lists the old Map's 6 zones has been
    acknowledged.

### CUJ 6: Two people, one draft

*   **Given**: A site manager is editing the draft.
*   **When**: A tenant admin opens the editor.
*   **Then**: They see who holds the draft and since when. They can take over,
    which is audited. Saves from the first editor are refused from then on,
    with a message saying the draft was taken over, so nothing is half-written.

### CUJ 7: A node on a walkway

*   **Given**: Site A has a walkway 5 m above a pump hall.
*   **When**: The site manager adds a node on the walkway, next to a node in the
    hall below.
*   **Then**: The ground index has two levels in that cell. The editor shows
    both heights and asks which level the node is on; the site manager picks
    the walkway. Had the scan found no ground there, the editor would have
    said so at once, and publishing would be blocked until the node was moved
    onto scanned ground.

## Technical Plan (Architecture)

### 1. Components and flow

F-15a adds no container. It extends the four places F-13 already uses:

*   the console (the editor page and the live-map layers);
*   the api (draft, validation, file generation, handovers, robot reviews);
*   the worker (`map.publish`, and the ground index in `map.grid`);
*   PostgreSQL (new tables and columns, and the commit functions).

The api still never touches object storage. Only the worker reads point clouds
and writes stored files (F-13 boundary; F15a-D8).

```text
 map.grid job ─▶ ground index per base (object storage) ─▶ signed link ─▶ editor
                                                                         │
 console editor ──whole document + revision + fencing number──▶ api ──▶ app.map_drafts
       ▲                                     │
       │ draft, findings                     │ Publish:
       │                                     ├─ validate (ratchet) + compile zones + generate file
       │                                     │  park bytes + rows in app.map_publishes
       │                                     └─▶ map.publish job ─▶ worker:
       │                                           store graphs/{version}.json, grid warnings,
       │                                           app.map_publish_commit():
       │                                           compare site version, insert version + layers,
       │                                           site_map_periods, notify
       │
 Export for robot ──▶ api: handover (id window) ─▶ file rebuilt from rows, streamed
 Robot file back  ──▶ api: POST /robot-reviews ─▶ compare with base and live draft
 New point cloud  ──▶ re-map gate ─▶ F-13 import (new Map)
```

### 2. Data model

**Changed tables.** All columns are added by one migration; existing columns
are unchanged unless stated.

| Table | Change | Why |
| --- | --- | --- |
| `maps` | `next_node_id integer NOT NULL DEFAULT 1000` (the counter, only grows; seeding in §16); `replaces_map_id uuid` (immutable, set at creation); `old_zones_acknowledged_at timestamptz` (set by the acknowledging publish) | F15a-D6, D16; `replaced_by_map_id` can be rewritten, so the predecessor needs its own column |
| `map_versions` | `origin` gains `published` (the unnamed `origin IN (…)` check is recreated); `draft_base_version_id`; `settings jsonb NOT NULL DEFAULT '{"assumed_robot_speed_mps":0.5}'`; `findings jsonb` (the validation report and grid warnings at publish; null for imported versions); `graph_canonical_sha256` (the generated file's hash with `next_node_id` set to 0, used by handovers); `edge_settings` holds the compiled list for `published` | F15a-D13, D5; §9. Unknown keys live in `map_version_extras` (R10) |
| `route_nodes` | `dock boolean NOT NULL DEFAULT false` (extra docks; node 0's home role is derived from `node_id = 0`); `z_source text NOT NULL DEFAULT 'robot'` (`robot` for nodes the robot recorded, `ground_index` for nodes added or moved on the platform) | F15a-D19, D23, R10: added with defaults, so no UPDATE touches the append-only rows; the no-ground check covers `ground_index` nodes only |
| `route_edges` | `speed` keeps the authored speed (imported from `edge_settings`, or set by a person); `direction text NOT NULL DEFAULT 'both'` (`both`, `a_to_b`, `b_to_a`) and `cost_factor real`, both planning-only | F15a-D4; compiled speeds are on the version |
| `map_imports` | `base_version_id uuid` (the site's current version when requested); `remap_confirmed jsonb` (`{ mapId, zones, docks, notes }`, the counts the person confirmed); `extra_keys jsonb` (the uploaded file's unknown top-level keys) | F15a-D12, D15, D18 |
| `map_grids` | `ground_key text` (the ground index object) | F15a-D23 |

**New tables.** Each has `tenant_id`, row-level security that fails closed and
a cross-tenant test. Rule 8: every tenant-owned table has `tenant_id` and
row-level security.

| Table | Key columns | Notes |
| --- | --- | --- |
| `map_version_extras` | `version_id` (primary key), `extra_keys jsonb` (unknown top-level keys, in order) | F15a-D18, R10. Insert-only; written by the import and publish commits and by the backfill job |
| `map_drafts` | `map_id` (primary key, one per Map), `base_version_id`, `document jsonb`, `revision`, `holder_id`, `fencing`, `lease_expires_at`, `state` (`editing`, `publishing`, `closed`) | The editable copy (F15a-D24). Never deleted: a person's discard resets it to the current version; a re-map closes it (audited) |
| `map_zones` | `version_id`, `zone_id` (stable across versions), `kind` (`wall`, `no_go`, `speed`), `geometry` (LineString for walls, Polygon otherwise; map frame, metres), `speed_limit_mps`, `z_min`, `z_max`, `name` | F15a-D3, D17. Append-only, like the route rows |
| `map_notes` | `version_id`, `note_id` (stable), `position` (Point), `text` | No robot effect. Append-only |
| `map_publishes` | `id`, `site_id`, `map_id`, `draft_fencing`, `base_version_id`, `site_version_id` (the site's current version when requested), `version_id` (generated up front, F15a-D10), `window_start` (the reserved window, taken when the publish is requested), `state` (`queued`, `committed`, `failed`), `graph_bytes bytea` (≤ 4 MiB), `rows jsonb` (§8), `document jsonb` (the draft document as published, which the commit puts back in the draft), `graph_sha256`, `acknowledged jsonb` (finding identities and, after a re-map, the old zone ids), `findings jsonb`, `graph_canonical_sha256`, `note`, `requested_seq`, `job_id`, `created_by`, `correlation_id`, `created_at`, `ended_at`, `failure_reason`, `failure_detail jsonb`, `cleanup_pending text` | Shaped like `map_imports`; bytes cleared when it ends |
| `map_handovers` | `id`, `map_id`, `version_id`, `robot_id`, `kind` (`export`, `review_accepted`), `window_start`, `window_end`, `created_by`, `created_at` | F15a-D6, D7. The latest row per robot is that robot's base. Append-only |
| `robot_reviews` | `id`, `site_id`, `map_id`, `robot_id`, `base_version_id`, `base_source` (`stamp`, `handover`, `chosen`), `graph_bytes bytea`, `summary jsonb`, `state` (`proposed`, `accepted`, `dismissed`, `superseded`, `expired`), `created_by`, `created_at`, `resolved_by`, `resolved_at` | F15a-D11. Keeps the robot's bytes until resolved (then cleared); expires after 30 days |

Every new table's keys follow F-13's tables: `UNIQUE (tenant_id, id)` (or
the natural key) and foreign keys through `tenant_id`. No role deletes rows
from them.

Version-creating functions copy every platform column by name. A test lists the
columns of each table and fails when one isn't copied.

### 3. The draft and its lease (F15a-D24)

*   **Opening.** Opening the editor on a Map without a draft creates one from
    the current version. With a draft held by someone else, the editor shows
    who and since when, read-only, with "Take over" for those allowed.
*   **The lease.** The holder renews it every 30 s while the page is open; it
    expires after 2 minutes without renewal. Anyone with `maps.manage` at the
    site can take an expired lease.
*   **Saves.** The editor saves the whole document every 2 s while it has
    changed, with its `revision` and fencing number. The api validates the
    document and stores it. Its checks: the schema; node 0 kept; and every node
    id not in the previous revision is below the Map's counter and outside every
    robot's handover window (the editor reserves ids through
    `POST …/draft/ids`; ids a robot created arrive only through an accepted
    review, which the api applies itself). A wrong fencing number is refused
    ("the draft was taken over"); a wrong revision makes the editor reload.
    Undo and redo live in the browser.
*   **Take-over.** A tenant admin can take over a live lease (audited:
    `maps.draft.taken_over`), as the architecture says ("an admin can take
    over"). The fencing number goes up, so saves from the old holder are
    refused.
*   **Discard.** Discarding resets the draft's document to the current
    version (audited). The ids it was given are never reused (F15a-D6).
*   **Not ready.** A version from before the migration has no stored unknown
    keys until the backfill job has run (§16). Until then, opening a draft or
    rolling back from it is refused with `draft-not-ready`, so no draft drops
    keys the robot's file carries.
*   **Publishing state.** While a publish job runs, the draft is `publishing`
    and refuses saves; a take-over waits for the job.
*   **Orientation of new nodes.** A new node faces along its first edge, level;
    the person can set the heading. The robot uses a saved orientation only at
    the start and end of a path.

### 4. Node height (F15a-D23)

*   **The index (F15a-R11).** `map.grid` already grows the ground outwards
    from the robot's own nodes, over 0.5 m cells, through height steps of at
    most 0.25 m (`grid.py` steps 1–3). A second walk now keeps every level it
    reaches in a cell: the neighbour's cluster nearest the carried height,
    within 0.15 m (`level_step_m`, a 17° ramp per cell), becomes a new level
    when no level in that cell is within 0.1 m (build note P1: within 0.25 m,
    the walk climbed walls in the fixtures' 0.25 m voxels). Seeds along the
    robot's own edges cover the stairs it drove. The result is the walkable surfaces
    connected to where the robot has driven: a walkway reached by a ramp the
    robot drove is in; a roof or shelf, which nothing reaches in 0.25 m steps,
    is not. The index uses the grid's frame and its robot height
    (`sensor_height_m`). It is one object per grid
    (`…/grids/{grid}-ground.bin`; layout in plan item 2).
*   **In the editor.** The editor loads the index through a short-lived signed
    link with the grid. When a node is added or moved, the estimate is the z of
    the nearest node by distance; the editor finds the level in that cell
    nearest the estimate and sets z to that level plus the robot height. Where
    the cell has more than one level within 3 m of the estimate, the editor
    shows the heights and asks which level the node is on.
*   **On ground** means: the node's cell, or one of its 8 neighbours, has a
    level within 0.3 m of `z − sensor_height_m`.
*   **No index yet** (the grid is pending or failed): the editor uses the
    nearest node's z, marked "estimated (no ground index yet)", and a publish
    with nodes placed on the platform is refused with `ground-index-missing`.
*   **No ground.** The editor tells the person at once when a node lands in a
    cell with no ground: "No ground in the scan here. Move the node onto
    scanned ground."
*   **The check of record.** The api never reads object storage, so it can't
    read the index. The publish job, which reads the grid anyway, checks every
    node placed on the platform (`z_source = 'ground_index'`) against the index
    and fails the publish with a blocking finding naming the nodes. Nodes the
    robot recorded aren't checked: the robot drove there.

### 5. Validation and the ratchet (F15a-D5, D14)

One shared module (`packages/shared/src/maps/editor/validate.ts`) runs in the
editor on every change and in the api on every save and at publish. Its schemas
are compiled at build time, so it runs in the browser. Geometry uses
individual `@turf/*` modules; the api tests cross-check them against PostGIS.

There are three severities:

*   **Blocks:** never publishable.
*   **Blocks unless inherited:** publishable only if the same finding (same
    identity) is in the base version's findings, and the person acknowledges it
    in the publish dialog.
*   **Warning:** shown, never blocks.

| Rule | Severity |
| --- | --- |
| An edge crosses a wall or a no-go zone (within the zone's height band) | Blocks |
| A node lies inside a no-go zone (within its height band) | Blocks |
| A node placed on the platform has no ground in the ground index (checked by the publish job, §4) | Blocks |
| A speed zone's limit is below 0.1 m/s | Blocks |
| A self-intersecting zone | Blocks |
| Node 0 is missing | Blocks unless inherited |
| A node not connected to node 0 (an island) | Blocks unless inherited |
| A node whose name another node also has | Blocks unless inherited |
| An edge's corridor touches a no-go zone | Warning |
| A blind edge inside a zone | Warning, listed in the publish summary |
| Every check against the display grid (ADR-0049) | Warning |

*   **Identity.** Each finding names one element: the rule plus one node id,
    one edge's node pair or one zone id. Deleting one node of an inherited
    island leaves the other nodes' findings inherited.
*   **The ratchet.** A finding is inherited when the same identity appears
    when the validator runs on the draft's base version, with today's rules. The
    api computes this from the base version's rows, so imported versions, which
    have no stored findings, work the same as published ones. For a rollback
    draft, the base is the version rolled back to. A fixed finding can't come
    back as inherited unless a person rolls back to a version that had it.
*   **Islands** are measured from node 0, or from the lowest node id when node
    0 is absent.
*   **Robot reviews.** Findings arriving with an accepted robot change follow
    the same rule (F15a-R9): a structural finding is publishable only if the
    base had it, so a defect a robot adds is fixed before publishing. Zone
    findings are never inherited (rule 6).
*   **Grid warnings** are computed by the publish job from the base's newest
    ready display grid image (free, occupied, unknown cells; not the point
    cloud) and stored in the version's `findings`, in the shape of the other
    findings (`{ rule, id, severity: "warning", detail }`). They show in the
    publish result and on the version, to fix in the next draft:
    *   `grid_node_occupied`: a node's cell is occupied;
    *   `grid_node_unknown`: a node's cell is unknown (outside the scan);
    *   `grid_edge_occupied`: an edge's straight segment, sampled every half
        cell, passes through an occupied cell; the detail gives the count.
    A passage narrower than the robot's footprint isn't checked in F-15a:
    the footprint is still an open input (RobotModel, team input 4).

### 6. Zone compilation (F15a-D3, D13)

Run in the api at publish, in the shared module, after validation:

*   For each edge whose corridor touches a speed zone (with both node heights
    in the zone's band), the compiled speed is the lowest of the zone limits
    and the edge's speed. The edge's speed is its authored speed, or the
    version's `assumed_robot_speed_mps` if it has none.
*   Edges outside every speed zone keep their authored speed, or none.
*   The compiled speeds and every `blind` flag become the file's
    `edge_settings` list: one entry per edge that has `blind: true` or a speed,
    `{ "nodes": [a, b], "blind"?, "speed"? }`, which the robot applies in both
    directions. Edges with neither get no entry (an empty entry is dropped by
    the parser with a warning).
*   Walls and no-go zones produce no file content. They act only through the
    blocking findings.
*   The robot applies an edge's speed only from the second node of a path; the
    hop to the first node runs at its own default (§13 wording, Risks).
*   F-16 reads the compiled speeds from `map_versions.edge_settings`, not from
    `route_edges.speed`, so its estimates respect speed zones.

### 7. The generated graph file (F15a-D8, D10, D18)

*   **Keys:** sorted at every level, as the robot's own `slam_pose.cpp` writes
    them (nlohmann::json's `dump(4)` keeps object keys sorted; build note P2).
    The file holds the known keys, the stored `extra_keys`, and
    `"humanagi": { "map_id", "version_id" }`. `humanagi` is a known key to the
    parser, so a returned stamp never lands in `extra_keys`. Key order carries
    no meaning to any reader; the unknown keys' stored order is kept as data.
*   **`next_node_id`.** Each publish reserves one unused window when it is
    requested, in the same transaction that parks the bytes: the stored version
    file's `next_node_id` is the counter at that moment, and the counter moves
    up by 1,000 at once. A robot given that file (through the viewing
    download) creates nodes only inside that window, which no robot is ever
    given by a handover. A handover file carries that robot's window start
    (§9).
*   **Absent values.** A header field that is null (an imported file without
    identity) is left out of the file, and so is `edge_settings` when no edge
    has an entry. Item 47 confirms that the robot's `graph_identity.hpp`
    accepts this.
*   **Checks.** The generated bytes must pass F-13's `checkPoseGraph` with no
    refusal and no `edge_settings_ignored` warning before they are parked. A
    test compares each generated file with the imported one, in meaning, for
    sites A and C.
*   **Size.** The bytes must stay within the 4 MiB graph limit.

### 8. Publish (F15a-D8, D12)

1.  The person presses Publish, adds an optional change note, and acknowledges
    the inherited findings (and, on a replacing Map's first publish, the old
    Map's zones). The api validates, compiles, generates the version UUID and
    the file, and reserves the publish's id window, and parks the
    bytes, rows and acknowledgements in `map_publishes` with the site's current
    version. The draft becomes
    `publishing`. Audit: `maps.publish.requested`.
2.  The `map.publish` job (expiry 10 minutes) stores
    `t/{tenant}/sites/{site}/maps/{map}/graphs/{version_id}.json` with
    read-back verification, reads the display grid to compute grid warnings,
    reads the ground index to check every node placed on the platform (a node
    with no ground fails the publish with that finding), and calls
    `app.map_publish_commit()`. That function:
    *   returns the version number at once if the publish is already
        committed, as `map_import_commit` does;
    *   under the `site_maps` row lock, checks that the site's current version
        is still the one recorded and that the Map is still the site's current
        Map; otherwise it fails the publish (`map_changed` or
        `map_not_current`: "the map changed while this was running") and
        returns NULL;
    *   inserts the version (`origin = 'published'`, with the note), its nodes,
        edges, zones and notes from the publish's `rows`;
    *   raises the counter above the highest node id if needed (the window was
        reserved at request);
    *   makes the version current, inserts the `site_map_periods` row and sends
        `site.maps.changed`, as the import does;
    *   records the audit outcome and resets the draft to the new version.
3.  If a check fails (`no_ground`, `ground_index_missing`,
    `read_back_mismatch`), `map_publish_fail` marks the publish failed,
    returns the draft to `editing` unchanged and audits the outcome. The
    sweep does the same (`expired`) for a publish still queued after 15
    minutes (above the job's 10-minute expiry), which covers a job that ran
    out of attempts; a commit that then finds its publish already failed
    returns NULL and changes nothing. A failed publish's object, if the job
    wrote it, is deleted by the sweep's cleanup. The editor shows the reason.
4.  **The `rows` the commit reads** (built by `toRows`, plan item 11; the
    nodes and edges extend the import's `route_rows`):
    *   `nodes`: `node_id`, `name`, `x`, `y`, `z`, `q_w`, `q_x`, `q_y`,
        `q_z`, `neighbors` (sorted ids), `dock`, `z_source`;
    *   `edges`: `node_a` < `node_b`, `length_m`, `blind`, `speed` (the
        authored speed), `direction`, `cost_factor`;
    *   `zones`: `zone_id`, `kind`, `geometry` (GeoJSON in map metres),
        `speed_limit_mps`, `z_min`, `z_max`, `name`;
    *   `notes`: `note_id`, `x`, `y`, `text`;
    *   `header` (`map_id`, `map_name`, `graph_id`, `graph_name`),
        `settings`, `extra_keys`, `edge_settings` (the compiled list).
5.  Opening a draft, saving, publishing and rolling back all require the Map
    to be the site's current Map (`map-not-current`), so a replaced Map can't
    be made current again by publishing it.
6.  Imports follow the same rule (F15a-D12): `map_import_commit` compares the
    site's current version with the import's `base_version_id`. The console
    shows "a map change is in progress" from in-flight imports and publishes,
    as a hint before anyone starts.

### 9. Handovers and id windows (F15a-D6, D7)

*   **Exporting for a robot.** `POST …/map-versions/{n}/handovers` with a
    `robotId`. Only the current Map's current version can be handed over, and only if it
    is a published version: an imported version has no stamp and no canonical
    hash, so a Map is published once before its first handover. The
    robot must be at the site and the person needs `maps.manage`. The api:
    *   refuses if the Map replaces another and its old zones haven't been
        acknowledged by a publish (F15a-D16);
    *   allocates a window from the counter (`W = next_node_id`, counter
        `+ 1,000`) and records the handover (audit `maps.handover.exported`);
    *   rebuilds the file from the version's stored rows (nodes, edges, the
        compiled `edge_settings`, `extra_keys`, the header) with
        `next_node_id = W`;
    *   checks it against `graph_canonical_sha256` (both hashed with
        `next_node_id` set to 0) and refuses with `handover_mismatch` if they
        differ;
    *   streams the bytes in the response.
*   **Viewing download.** Today's `GET …/export/graph` stays (rule 18: no
    breaking change within `/v1`), described as "Download for viewing, not a
    handover". It records no handover; its file's window is the reserved one
    (§7).
*   **"Version given".** The live map and the robot dashboard show each robot's
    latest handover: "Given version 8 · 2 days ago". They don't use the
    robot-reported version, which the shim sends as 0.

### 10. Robot reviews (F15a-D7, D11)

*   **Entry point.** `POST /v1/sites/{siteId}/robot-reviews` with
    `{ robotId, graph: { fileName, fileBase64 }, baseVersion? }`, like the import
    (≤ 4 MiB). The api checks the file with
    `checkPoseGraph`, refuses a stamp whose `map_id` is another Map, and stores
    the bytes and the base. An import through `map-imports` whose point cloud
    matches the current Map is refused with `use_robot_review`. The import
    dialog's "Robot graph only" mode calls the review route.
*   **Base.** The base is the stamp's version, or the latest of that robot's
    handovers if the file has no stamp. If neither exists and no `baseVersion` was sent, the
    route answers `review-refused` (reason `base_required`) and the person
    chooses, with the current version as the default and a warning that nodes added
    after the chosen base will appear as deleted by the robot. A stamp that
    disagrees with the latest handover is named: "This robot's file is from
    version 6, but it was given version 8 on 3 December."
*   **Comparison.** Computed against the live draft when the review is opened,
    and again when it is accepted. Each change and conflict has a stable key
    (`node:12`, `edge:3-9`, `settings:3-9`, `key:<name>`), and the read returns
    the draft revision it used. Accepting sends
    `{ draftRevision, accept: [keys], choices: { key: "robot" | "draft" } }`;
    if the draft changed since, it is refused with `review-outdated` and the
    updated list is shown. A newer review for the same robot supersedes an open
    one. Accepting creates the draft if none exists. It gives:
    *   added, removed and moved nodes; added and removed edges; changed
        `edge_settings`; changed unknown keys;
    *   **conflicts:** the same node or edge changed on both sides, or the
        robot deleting a node the draft has since connected. Each offers "take
        the robot's" or "keep the draft's";
    *   **collisions:** an id absent from the base and present in both the
        draft and the robot file. A collision with a node that exists only in
        the unpublished draft is resolved by giving the draft node a new id
        from the counter. A collision with a published node blocks accepting
        and is resolved on the robot (copy the current export, capture again);
    *   ids outside the robot's window, listed.
*   **Accepting.** Accepting needs the draft lease (or creates the draft). The chosen changes are
    applied to the draft document by the api, and a handover row of kind
    `review_accepted` records that the robot holds the base version plus the
    changes now in the draft; the row names the base version. That handover
    keeps the robot's current window, because the robot's
    `next_node_id` hasn't changed; only an export allocates a new window.
*   **No change.** A file with no change in meaning offers a one-click dismiss.
    It records a `review_accepted` handover on the base version, confirming the
    robot holds that version.

### 11. Rollback (F15a-D9)

`POST …/map-versions/{n}/rollback` needs the lease. The editor asks the person
to confirm discarding any unsaved draft work. The api loads version N's nodes,
edges, zones, notes, dock roles, settings and extra keys into the draft, with
version N as the ratchet's base. The person then publishes.

Today's `make-current` route stays in `/v1` but answers `409` with the problem
type `map-make-current-replaced` and a pointer to rollback. This and the import
change in §10 are the two changed routes recorded as an exception to rule 18 in
ADR-0053 (F15a-R7): no client outside the console can call `/v1` before
integration credentials (F-24) exist.

### 12. Re-map gate (F15a-D15, D16)

*   **The gate.** An import whose point cloud doesn't match the current Map
    shows the gate before upload. It lists the zones, dock roles and notes of the
    old Map's current version that stay behind (and says the draft's
    unpublished edits are lost), and says robots on the new Map will drive without those limits
    until they're redrawn. The dialog hashes the point cloud before upload, as F-13 does,
    and compares it with the current base's SHA-256 from the version read. The
    confirmed counts go into `remap_confirmed` (`{ mapId, zones, docks, notes }`);
    `docks` counts extra docks only, not node 0. The api records
    `maps.remap.confirmed` with the import request.
*   **The checks** (`app.map_editor_checks`, run by the import route at
    request time and again by the import commit): a new point cloud over a
    current version that has zones, notes or extra docks needs
    `remapConfirmed` (`remap_unconfirmed`); counts or a Map that differ from
    the current version's are refused (`remap_counts_changed`). With nothing
    to lose, `remapConfirmed` may be absent. The commit then closes the old
    Map's draft, which could no longer publish (audit `maps.draft.discarded`,
    reason `remap`).
*   **After the import.** The commit sets the new Map's `replaces_map_id`.
    Handovers of the new Map are refused until a publish on it acknowledges the
    list of the old Map's zones, shown in its publish dialog. The publish sets
    `old_zones_acknowledged_at` and records the list in its audit entry.
*   **Not in F-15a:** making an older Map current again. F-13's import still
    refuses a replaced Map's point cloud (`replaced_map`), and its wording is
    unchanged.

### 13. The console

*   **The editor.** The page is `/maps/$siteId/edit`, reached from the Maps
    page with "Edit map". It is shown only to people with `maps.manage` at the
    site (hidden, not disabled): feature child pages gain their own capability,
    checked at the site with `canAtSite`. It uses the same MapView canvas, grid and theme
    tokens as the live map, with deck.gl's community editable layers for
    drawing (F14a-D1, CLAUDE.md §9). The P4 spike checks only that they work in
    MapView's non-geographic view in map metres; if they don't, a new ADR is
    written before any tool is built by hand. The page has:
    *   a layer list with visibility and lock;
    *   tools: select, move, add node, connect, draw wall, draw polygon,
        measure;
    *   snapping to nodes and the grid;
    *   undo and redo;
    *   a properties panel and a findings panel;
    *   a table twin for every layer (nodes, edges, zones, notes), so every
        map action has a list equivalent.
*   **Wording.** Planning-only fields are labelled "Planning only". Compiled
    speeds show as "Written to the graph file: 0.3 m/s". Zone help text depends
    on the kind:
    *   walls and no-go zones: "The route graph avoids this zone. The robot can
        still leave the graph when it relocates, avoids an obstacle, plans
        between nodes or makes its first hop."
    *   speed zones: "Edges in this zone are written to the graph file at no
        more than 0.3 m/s. Off the graph, and on the robot's first hop, the
        robot isn't limited."
    *   the corridor, shown in the speed-zone panel: "Edges within 0.7 m (the
        robot's arrival tolerance) count as in the zone. The robot's footprint
        isn't included yet."
*   **Safeguards.** Turning `blind` on, or raising an edge's speed above its
    speed in the base version, opens a confirm step naming the effect
    ("Obstacle avoidance is off on this edge"). The publish summary lists every
    blind edge, every raised speed and every compiled speed.
*   **Compare.** Pick two versions of a Map. Added, removed and changed nodes,
    edges and zones are listed in a table and outlined on the map.
*   **Live map and robot dashboard.** Published zones use the zone styles in
    CLAUDE.md §20.7 (no-go: `map-zone-nogo` fill with a dashed `status-error`
    outline; speed: `status-guiding` at low alpha with a dashed outline and the
    limit; wall: a dashed `status-error` line, no fill, added to the
    guideline), docks show the dock glyph, notes show on hover, and each robot shows
    its "Version given" line. The robot dashboard's points-of-interest panel
    stays empty until F-15b.

### 14. API

All routes are under `/v1/sites/{siteId}`. They need `maps.manage` at the site,
except the reads, which need `fleet.view`. The new routes are additive; two
existing routes change (F15a-R7).

| Route | Purpose |
| --- | --- |
| `GET /maps/{mapId}/draft` | Read the draft and its lease |
| `POST /maps/{mapId}/draft` | Open (create) the draft |
| `PUT /maps/{mapId}/draft` | Save the whole document (revision and fencing number) |
| `POST /maps/{mapId}/draft/lease`, `POST …/draft/takeover`, `DELETE …/draft` | Renew, take over, discard |
| `POST /maps/{mapId}/draft/ids` | Reserve new node ids from the counter |
| `GET /maps/{mapId}/draft/findings` | The validation report |
| `POST /maps/{mapId}/draft/publish`, `GET /map-publishes/{id}` | Publish and its state |
| `POST /map-versions/{n}/rollback` | Load a version into the draft |
| `GET /map-versions/{n}/compare/{m}` | Compare two versions |
| `GET /map-versions/{n}/zones`, `GET /map-versions/{n}/notes` | Published layers for the live map |
| `POST /map-versions/{n}/handovers`, `GET /robots/{robotId}/handovers`, `GET /handovers/latest` | Handovers; the latest per robot for the live map |
| `POST /robot-reviews`, `GET /robot-reviews/{id}`, `POST /robot-reviews/{id}/accept`, `POST /robot-reviews/{id}/dismiss` | Robot reviews |
| **Changed:** `POST /map-versions/{n}/make-current` | Answers `409 map-make-current-replaced` |
| **Changed:** `POST /map-imports` | Refuses a same-cloud file with `use_robot_review`; takes `remapConfirmed` |

**Contracts.** Bodies are JSON with camelCase keys, like F-13's routes; the
TypeBox schemas in plan item 22 follow this table.

| Route | Request | Response |
| --- | --- | --- |
| `GET …/draft` | — | `200 { mapId, baseVersion, revision, state, holder: { personId, name } \| null, leaseExpiresAt, fencing, document }`; `404` when there is no draft |
| `POST …/draft` | — | `201` the same body; `200` when a draft already exists |
| `PUT …/draft` | `{ revision, fencing, document }` | `200 { revision }` |
| `POST …/draft/lease` | `{ fencing }` | `200 { leaseExpiresAt }` |
| `POST …/draft/takeover` | — | `200 { fencing, leaseExpiresAt }` |
| `DELETE …/draft` | `{ fencing }` | `200` the draft body, reset |
| `POST …/draft/ids` | `{ fencing, count }` (1–500) | `200 { first, count }` |
| `GET …/draft/findings` | — | `200 { blocking, inheritable, warnings }`, each a list of `{ rule, id, detail }` |
| `POST …/draft/publish` | `{ fencing, revision, note?, acknowledged: [identity], oldZoneIds?: [uuid] }` | `202 { publishId, versionId }` |
| `GET /map-publishes/{id}` | — | `200 { id, state, versionNumber \| null, failureReason \| null, failureDetail \| null, findings }` |
| `POST /map-versions/{n}/rollback` | `{ fencing }` | `200` the draft body |
| `GET /map-versions/{n}/compare/{m}` | — | `200 { changes: [{ key, kind, before, after }] }` |
| `GET /map-versions/{n}/zones`, `…/notes` | — | `200 { items: [...] }` in the document's zone or note shape |
| `POST /map-versions/{n}/handovers` | `{ robotId }` | `200` the graph file (`application/json`, attachment) |
| `GET /robots/{robotId}/handovers` | `cursor?`, `limit?` | `200 { items: [{ id, versionNumber, kind, windowStart, createdAt, createdBy }], nextCursor }` |
| `GET /handovers/latest` | — | `200 { items: [{ robotId, versionNumber, kind, createdAt }] }` |
| `POST /robot-reviews` | `{ robotId, graph: { fileName, fileBase64 }, baseVersion? }` | `201 { id }` |
| `GET /robot-reviews/{id}` | — | `200 { id, robotId, baseVersion, baseSource, baseNote \| null, draftRevision, changes, conflicts, collisions, outsideWindow, state }` |
| `POST /robot-reviews/{id}/accept` | `{ draftRevision, accept: [key], choices: { key: "robot" \| "draft" } }` | `200 { draftRevision, renumbered: { old: new } }` |
| `POST /robot-reviews/{id}/dismiss` | — | `200 { state }` |

Errors use `application/problem+json`, with problem types registered in
`services/api/src/plugins/problem.ts` (kebab-case, as the repository's are):
`draft-taken-over`, `draft-revision-stale`, `draft-publishing`,
`lease-required`, `map-changed`, `map-not-current`, `draft-not-ready` (409);
`findings-block` (422, listing the blocking findings);
`old-zones-unacknowledged` (409, on a publish that doesn't list every old
zone and on a handover before such a publish);
`handover-refused` (422; reasons `not_published`, `not_current`,
`robot_not_at_site`, `handover_mismatch`); `review-outdated` (409);
`review-refused` (422; reasons `foreign_stamp`, `graph_invalid`,
`base_required`); `ground-index-missing` (409); `map-make-current-replaced`
(409). Import refusals are new reasons of `map-import-refused`:
`edits_present` (until P5), `use_robot_review` (from P5), `map_changed`,
`remap_unconfirmed`, `remap_counts_changed`.

Every state change is audited, with these actions (registered in
`packages/db/src/audit/actions.ts`):

*   `maps.draft.opened`, `maps.draft.taken_over`, `maps.draft.discarded`;
*   `maps.publish.requested`, with its outcome and acknowledgements;
*   `maps.version.rolled_back`;
*   `maps.handover.exported`;
*   `maps.review.created`, `maps.review.accepted`, `maps.review.dismissed`;
*   `maps.remap.confirmed`.

Draft saves aren't audited one by one. The published version records what
changed.

### 15. Security and isolation

*   **Tenancy.** Every new table is tenant-owned with row-level security,
    reached through the database entry point ([ADR-0044](../adr/0044-shared-database-package.md)).
*   **Data from robots.** Robot file bytes are data: parsed with F-13's
    checker, never evaluated, and capped at 4 MiB.
*   **Downloads.** Handover files are streamed by the api. Viewing downloads
    and the ground index stay short-lived signed links.
*   **Logging.** No geometry or file content is logged; logs carry ids only.

### 16. Rollout and version skew

*   **The migration.** One forward-only migration adds everything.
    *   Each Map's counter is seeded from the highest value across all its
        versions (each version's highest node id + 1, and every stored
        `next_node_id`), plus 1,000 for nodes robots captured that the
        platform hasn't seen.
    *   Existing versions get a `map_version_extras` row from a one-off
        `map.backfill_keys` worker job that reads their stored graph files.
        A second migration in P3 enqueues it, one job per tenant, with the
        job's handler. Until a version has its row, drafts can't open from it
        (`draft-not-ready`, §3).
    *   Existing grids get a ground index: the migration inserts, for each
        base, a `map_grids` row at the new algorithm version and enqueues
        `map.grid` for it, per tenant with the tenant and request settings
        that `app.job_enqueue` needs; the version read serves the newest ready
        grid meanwhile, whose ground link is null until the new grid is ready.
*   **Make-current** keeps working, and copies the new columns, until P4,
    when the console moves to rollback and the route starts answering 409
    (F15a-R12). No caller other than the console can exist, because
    integration credentials (F-24) aren't built.
*   **Robots** need nothing new. Files without a stamp are handled (§10).

### 17. Documents changed by this design

*   **New ADRs:**
    *   ADR-0053: generated graph files, the counter, id windows, the stamp,
        handovers and the two changed `/v1` routes (amends ADR-0047 and F-13
        acceptance criterion 2: byte-for-byte holds only for
        `origin = 'import'`);
    *   ADR-0054: zones compiled into the graph, planning-only direction and
        cost, docks as node roles, and the interim position on rules 5 and 6
        (amends ADR-0023, the architecture's D-23);
    *   ADR-0055: the validation ratchet (amends ADR-0049);
    *   ADR-0056: the re-map gate (amends ADR-0047's re-map clause).
*   **Amended documents** (each also fixed in its claude.ai original, where the
    owner keeps the masters):
    *   `docs/architecture/architecture-design.md` ("Map editor");
    *   CLAUDE.md §9 and §15 (docks as node roles, new entities);
    *   `docs/backlog.md` (F-15 split into F-15a, F-15b, F-15c);
    *   `docs/design-system/components/MapMarkers.md` (zone, dock and handle
        treatments; the zone wording);
    *   `docs/inputs/edge-navigation/SOURCE.md`, with the copied excerpts;
    *   `docs/designs/README.md` (the index).

### 18. Phases (F15a-D20)

| Phase | Content |
| --- | --- |
| P1 | Migration, commit functions, compare-and-swap in both commits, the ground index in `map.grid`, unknown keys on imports |
| P2 | Shared TypeScript: document, editing, ground lookup, validation, ratchet, zone compiler, generator, comparison; tests on sites A and C |
| P3 | Draft API, publish job, handovers; same-cloud imports over a Map with a published version refused until P5 |
| P4 | The editor (after the editable-layers spike), rollback, make-current's 409 |
| P5 | Compare and robot reviews; the same-cloud refusal with `use_robot_review`; "Robot graph only" |
| P6 | Live map and robot dashboard layers; documents, ADRs and robot source excerpts |

## Alternatives Considered

Each heading groups the options weighed for one decision. Labels:

*   **Rejected by author (F15a-Dn):** the author's choice, recorded as that
    decision.
*   **Rejected after review (F15a-Rn):** changed by the design review on
    2026-12-26. Without an Rn: a review fix that changed no decision
    (`goldfish_review_report.md`, not kept in the repository).
*   **Rejected: [fact]:** ruled out by the code or the inputs, cited.

### Scope and split (F15a-D1, D2, D20)

*   **One F-15 item, as the backlog had it.** Rejected by author (F15a-D1): the
    robot can't receive keep-out or speed masks yet, so bundles and sync would
    hold up the editor until the robot software rework.
*   **Graph editing in route planning (F-16, F-17).** Rejected by author
    (F15a-D2): the route graph is part of the site's map; planning only reads it.
*   **Graph read-only in F-15a, editable once robot sync exists.** Rejected by
    author (F15a-D2): the platform has to be able to fix the graph now, through
    the manual copy.
*   **Temporary closures, Meet & Greet places and the clean-up brush in
    F-15a.** Rejected by author (F15a-D1): closures need robot sync, places
    belong to the Meet & Greet items, and the brush needs a planning grid.
*   **The robot review as its own item (F-15d).** It would have put the editor
    in front of people sooner. Rejected by author (F15a-D20): id windows, the
    stamp and handovers are proven only when a robot file comes back.

### How zones reach the robot (F15a-D3, D13, D17)

*   **Publish zones with a "Not sent to robots" label, recorded as an exception
    to rules 5 and 6.** No compilation step. Rejected by author (F15a-D3): zones
    that look enforced and aren't are what those rules forbid; the graph file is
    the one thing today's robots obey.
*   **Write the zone's limit onto edges that have no speed.** Rejected: an edge
    with no speed runs at the robot's own default, 0.5 m/s in the input config
    (`docs/inputs/edge-navigation/docs/ARCHITECTURE.md`, `default_navigation_speed`),
    so a 0.8 m/s zone would speed the robot up.
*   **The lowest of zone limit, authored speed and assumed default, always.**
    Rejected after review (F15a-R2): it slows an edge authored at 0.8 m/s inside
    a 0.7 m/s zone to 0.5 m/s; the default stands in only for an unknown speed.
*   **Refuse zones whose limit is above the assumed default.** Rejected by
    author (F15a-D13): it blocks realistic zones for faster robots.
*   **2D-only zones.** Rejected by author (F15a-D17): the sites are multi-level,
    with route nodes up to 5.6 m apart in height; a flat zone would block
    walkways above a hazard.
*   **A corridor of the arrival tolerance plus an assumed half footprint.**
    Rejected by author (F15a-D13): the footprint isn't confirmed (team input 4,
    the robot specs); 0.7 m alone until it is.

### Direction and cost (F15a-D4)

*   **Write direction into the graph file.** Rejected: the robot's graph is
    undirected and it plans by hop count (`ARCHITECTURE.md`, path finding), so a
    direction would have no effect and would look enforced.
*   **Leave direction and cost out of F-15a.** Rejected by author (F15a-D4): the
    route planner (F-16) needs them, and the map is where they belong.

### Validation (F15a-D5, D14)

*   **Every error blocks.** Rejected by author (F15a-D5): site A's 4 isolated
    nodes would block every publish before anyone had edited anything.
*   **An acknowledgement table that survives rollback.** Rejected after review
    (F15a-R5): it contradicted itself (a fixed finding that returns was both
    "acknowledged" and "new"), and a rollback could be blocked by a finding
    acknowledged in the version rolled back to.
*   **A finding's identity as the whole set of nodes it names.** Rejected after
    review (F15a-R5): deleting one node of an acknowledged island would turn the
    rest into a new blocking finding.
*   **Islands measured from the largest connected part, as F-13's check does.**
    Rejected: identities would change when an edit changes which part is
    largest; node 0 is fixed.
*   **Inherit zone findings from robot changes too.** Rejected by author
    (F15a-D14): the platform's own file would then send a robot through a no-go
    zone.
*   **Inherit structural findings from robot changes automatically.** Rejected
    after review (F15a-R9): it needed a record of which findings came with a
    review, and a defect a robot adds should be looked at before every robot
    gets it.
*   **Keep the "missions targeting missing nodes" check.** Rejected by author
    (a non-goal): the platform doesn't see robot mission files until F-17.

### Node ids (F15a-D6)

*   **A reserved high id range for the platform.** Rejected: the robot sets its
    next id to the larger of `next_node_id` and its highest id + 1
    (`graph_identity.hpp`, copied in P6), so a platform node at 1,000,000 puts
    the robot's next id inside the platform's range.
*   **One counter with a site-wide "no capture" rule.** Rejected by author
    (F15a-D6): it fails whenever someone forgets it; with id windows, the
    robot's own code keeps robots apart.
*   **The counter in each version's file header (today).** Rejected by author
    (F15a-D6): any use of an older version rewinds it.
*   **Renumber colliding robot nodes on accept.** Rejected by author (F15a-D6):
    the robot's mission files name node ids, so renumbering published nodes
    breaks missions silently. Draft-only nodes are renumbered, because no robot
    has them.
*   **Seed the counter from the current version only.** Rejected after review:
    after a make-current, newer imports and robot captures can hold higher ids.

### The robot's base version (F15a-D7, D10)

*   **The stamp only.** Rejected by author (F15a-D7): a file without a stamp,
    from before F-15a or hand-edited, would have no base.
*   **The handover record only.** Rejected by author (F15a-D7): it says what was
    sent, not what the file on the robot is.
*   **The version number in the stamp.** Rejected: the number is allocated only
    at commit, after the bytes exist.
*   **Several top-level keys** (`humanagi_version`, `humanagi_map`). Rejected by
    author (F15a-D10): one namespaced key is less likely to clash and easier to
    find.
*   **A fresh `graph_id` per version, to show the version a robot is running.**
    Deferred after review (F15a-R8): it changes `graph_id` from stable per Map,
    which F-13's re-import match and robot tooling may rely on, and depends on
    the shim forwarding it. A Future Improvement.

### Who writes the graph file (F15a-D8)

*   **The generated file stored in PostgreSQL and served by the api.** No job
    and no "Publishing…" state. Rejected by author (F15a-D8): graph files would
    live in two places for good.
*   **The api writes to object storage.** Rejected by author (F15a-D8): it
    reverses F-13's boundary and needs an ADR for no gain.
*   **The worker generates the file in Python.** Rejected by author (F15a-D8):
    the graph model would exist twice, in TypeScript for the editor and in
    Python for the worker, and the two would drift.
*   **Handover files written by a worker job as stored objects.** Rejected after
    review: the version rows already hold everything, so the api rebuilds and
    streams the file at once, checked against a stored hash.

### Node height (F15a-D23)

*   **z from neighbouring nodes.** Instant. Rejected by author (F15a-D23): on
    multi-level sites the nearest node can be on another level, and a wrong z
    is hard to see in 2D.
*   **Neighbour z with a warning from a ground probe.** Rejected by author
    (F15a-D23): warnings get clicked through, and the robot gets the wrong pose
    anyway.
*   **A `map.measure` job probing the cloud while editing.** Rejected after
    review (F15a-R1): the probe searches 3 m below to 0.5 m above a neighbour's
    height, so an estimate from the wrong level never finds the right one; the
    job also left nodes pending, wrote stale heights and waited behind imports.

### Rollback (F15a-D9)

*   **Byte-for-byte copy (today's make-current).** Instant. Rejected by author
    (F15a-D9): it rewinds the counter, carries a stale stamp and skips zone
    compilation and the ratchet.
*   **Keep make-current for Maps with no platform edits.** Rejected after review
    (F15a-R7): a second path to maintain, and the route would change behaviour
    after the first edit to a Map.
*   **Publish version N directly and rebase the open draft.** Rejected after
    review: rollback is rare, and the confirmation names the draft work it
    replaces.

### Accepting a robot's changes (F15a-D11)

*   **The robot's file becomes the next version.** Rejected by author
    (F15a-D11): it drops platform edits made since the base and skips the
    publish checks.
*   **Refuse a robot file unless the draft is unchanged since its base.**
    Rejected by author (F15a-D11): robot changes are routine, and two robots can
    come back from one export.
*   **Accept or dismiss the whole file only.** Rejected by author (F15a-D11): a
    person should be able to take the robot's new nodes and refuse one deletion.
*   **Compute the comparison once, when the review is created.** Rejected after
    review: later draft edits would not show as conflicts.

### Concurrent map changes (F15a-D12)

*   **A site write guard taken at request time.** Rejected after review
    (F15a-R4): a third mechanism over the row lock and the commit checks, and an
    import holding it through a long upload would block every publish on the
    site.
*   **A guard per Map, with re-maps taking a site-wide guard.** Rejected by
    author (F15a-D12): more states for a rare case.

### Re-map (F15a-D15, D16)

*   **Copy annotations unchanged to the new Map, marked unverified.** Rejected
    by author (F15a-D15) for now: nothing in the inputs shows when two re-maps
    share a frame. Revisit with real re-map pairs.
*   **Refuse a re-map while annotations exist.** Rejected by author (F15a-D15):
    a site that has to re-map after a layout change would be stuck.
*   **A per-zone "not yet redrawn" list that blocks exports until each item is
    closed.** Rejected after review (F15a-R6): a state machine for a rare event;
    one acknowledging publish before any handover covers the same risk.
*   **A warning on exports instead of blocking them.** Rejected by author
    (F15a-D16): the risk becomes real when the platform hands a robot a file
    without the limits.

### What the file keeps (F15a-D18)

*   **Drop unknown top-level keys and record it in an ADR.** Rejected by author
    (F15a-D18): it breaks F-13's promise to keep them and the edge team's
    request; a newer robot build's own key would be lost on the first export.

### Docks (F15a-D19)

*   **Docks as free points with orientation (CLAUDE.md §9).** Rejected by author
    (F15a-D19): node 0 is where the robot's backtrack-then-return-home recovery
    always drives, and where a cancelled mission goes when it names no relocate
    node; a separate home point could drift from it unnoticed.

### Append-only rows (F15a-R10)

*   **A scoped exemption from the append-only triggers.** Rejected after review
    (F15a-R10): published versions would become writable in one column.

### The ground index's floor rule (F15a-R11)

*   **Every cluster with clear space above it.** Rejected after review
    (F15a-R11): it also finds flat roofs, tables and container tops, which a
    person would rule out by hand.

### Phase order (F15a-R12)

*   **Robot reviews before the editor.** Rejected after review (F15a-R12):
    reviews would be built before there are platform edits to merge into.

### Draft storage (F15a-D24)

*   **Operation batches, applied by the api.** Rejected after review (F15a-R3):
    justified by graph size, but real graphs are 38–126 nodes (a whole document
    is tens of kB), and each batch still rewrote the whole stored document.
*   **An operation log with snapshots.** Rejected after review (F15a-R3): replay
    and compaction for little gain at these sizes.
*   **Draft rows in the version tables, marked as draft.** Rejected after
    review: every version query would have to exclude them, and the tenancy
    tests would double.

### Robot source as an input (F15a-D21)

*   **Cite the robot repository by link only.** Rejected by author (F15a-D21):
    reviewers and future readers couldn't check the cited behaviour.
*   **Copy the whole robot repository.** Rejected by author (F15a-D21): it is
    private code and far more than this design cites.

### Test data (F15a-D22)

*   **Wait for real robot-edited pairs before writing review tests.** Rejected
    by author (F15a-D22): it holds up P5 on the edge team. Synthetic change
    lists are applied to the real site A and C graphs instead, kept in
    `fixtures/synthetic/` with headers.

## Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| A zone doesn't bind the robot off the graph: during relocation, obstacle avoidance, Unitree's planner between nodes, and the first hop of a path | Zone wording per kind says so (§13); Non-Goals; ADR-0054 records the interim; signed masks arrive with F-15c |
| A handover is recorded but the file is never copied to the robot | "Version given", never "version running"; a returned file's stamp shows what the robot holds; Future Improvement for version running |
| A viewing download is copied to a robot | Its window is a reserved one no robot is given (§7); its base then comes from the stamp alone, and it bypasses the re-map handover block — the download says "not a handover" |
| A robot runs past its 1,000-id window | The review lists ids outside the window; the next export gives a new window; edge team to confirm the size |
| A lease expires mid-edit | The editor renews every 30 s and warns when renewal fails; an expired lease can be retaken by the same person if no one else took it |
| A floor the robot has never driven onto has no ground in the index | Nodes there are blocked until the robot drives there and the Map is re-imported; the editor says why |
| The ground index shows the wrong level, or none, where the scan is thin | The person picks the level where several are in reach; no ground blocks; z is shown in the properties panel |
| The publish job waits behind imports and grid jobs (no priority lane until F-16) | Goal 11 is stated for an idle queue; publish time is measured in P3; a priority lane is a Future Improvement |
| A generated file exceeds 4 MiB | Refused before parking, with the size; site graphs are far below it |
| A Map can't be handed over until it is published once | The editor offers "Publish to hand over" on a Map whose current version is imported; publishing an unchanged import is a few seconds |
| A hand-edited file loses its stamp | The handover record is the fallback base; with neither, the person chooses, warned |
| Two people publish and import at once | The second commit fails with "the map changed while this was running"; no work is merged silently |

## Non-Functional Requirements

*   **Performance:** publish ≤ 10 s on sites A and C with an idle queue (Goal
    11); editor validation on every change under 100 ms for site-sized graphs;
    a handover download under 1 s.
*   **Limits:** graph files ≤ 4 MiB and ≤ 10,000 nodes (F-13); lease renewal
    every 30 s, expiry after 2 minutes; robot reviews expire after 30 days; one
    publish per draft at a time.
*   **Security:** §15; every state change audited (§14); `maps.manage` at the
    site for every write.
*   **Rollout and rollback:** §16, including the `/v1` exception (F15a-R7).
    The migration is forward-only; rolling the release back leaves the new
    tables unused.
*   **Accessibility:** both themes; every map layer has a table twin; every tool
    is keyboard-reachable; axe on every story and on the editor flow.

## Future Improvements

*   **Version running:** a fresh `graph_id` per version, mapped to the version,
    so the `graph_id` a robot reports shows what it is running (F15a-R8).
*   **Carrying annotations across a re-map** by aligning the two point clouds.
*   **Making an older Map current again,** through the re-map gate.
*   **A priority lane** for interactive map jobs (the shape F-16 plans for
    `plan.*`).
*   **Scheduled no-go zones** and temporary closures (F-15c).
*   **A browser preview of grid warnings** before publishing.
*   **The robot footprint in the corridor,** once `RobotModel.footprint` is
    confirmed.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Six phases (F15a-D20), each one commit. Every phase passes `pnpm lint`,
`pnpm typecheck`, `pnpm test` and `pnpm check:docs`, plus the gate named under
it. Dependencies: P2 after P1; P3 after P1 and P2; P4 after P3; P5 after P4;
P6 after P5. Each behaviour change lands in the phase that delivers its
replacement (F15a-R12), so no commit removes a behaviour before its
replacement exists. Paths are
relative to the repository root. New SQL that writes the audit log carries the
`-- audit-reviewed:` comment that `pnpm check:audit-migrations` requires.
"Technical Plan §N" refers to this design.

### Phase P1: data model, commit functions, ground index

Gate: `pnpm test:db`, `pnpm test:worker`, `pnpm check:migrations`,
`pnpm check:audit-migrations`, `pnpm --filter @humanagi/db gen:actions` with
no diff left.

#### 1. `db/migrations/20270101100000_map_editor.sql` (Create)

*   **Type / Scope:** SQL migration (dbmate, forward-only).
*   **Proposed Changes:**
    *   **Columns** (Technical Plan §2). None of them is filled by an UPDATE of
        an append-only row (F15a-R10):
        *   `app.maps`: `next_node_id integer NOT NULL DEFAULT 1000` (set by
            the backfill below; `maps` has no append-only trigger, and the
            five existing inserts that omit the column keep working:
            `services/api/test/db/fixtures/synthetic/tenants.ts` twice,
            `fixtures/synthetic/history.ts`, `live-map.int.test.ts` and
            `services/api/scripts/measure-history.ts`),
            `replaces_map_id uuid` (set when the import commit inserts the
            Map, never updated), `old_zones_acknowledged_at timestamptz`;
        *   `app.map_versions`: `draft_base_version_id uuid`,
            `settings jsonb NOT NULL DEFAULT '{"assumed_robot_speed_mps":0.5}'`,
            `findings jsonb`, `graph_canonical_sha256 bytea`;
        *   `app.route_nodes`: `dock boolean NOT NULL DEFAULT false`,
            `z_source text NOT NULL DEFAULT 'robot'
            CHECK (z_source IN ('robot','ground_index'))`;
        *   `app.route_edges`: `direction text NOT NULL DEFAULT 'both'
            CHECK (direction IN ('both','a_to_b','b_to_a'))`,
            `cost_factor real CHECK (cost_factor IS NULL OR cost_factor >= 1)`;
        *   `app.map_imports`: `base_version_id uuid` (null only when the site
            had no current version at request), `remap_confirmed jsonb`,
            `extra_keys jsonb`;
        *   `app.map_grids`: `ground_key text`.
    *   **Origin:** drop and recreate the column check that PostgreSQL named
        `map_versions_origin_check` as
        `origin IN ('import','made_current','published')`; leave the separate
        `map_versions_origin` check unchanged.
    *   **Tables** (Technical Plan §2): `app.map_version_extras`,
        `app.map_drafts`, `app.map_zones`, `app.map_notes`,
        `app.map_publishes`, `app.map_handovers`, `app.robot_reviews`. Each
        has `tenant_id uuid NOT NULL REFERENCES app.tenants (id)`, `ENABLE` and
        `FORCE ROW LEVEL SECURITY`, and a `tenant_isolation` policy on
        `tenant_id = (SELECT app.current_tenant())` that fails closed.
    *   **Keys**, in the F-13 pattern (`UNIQUE (tenant_id, id)` and composite
        foreign keys through `tenant_id`; the unique constraint is the index
        led by `tenant_id` that `catalog.int.test.ts` requires):
        *   `map_version_extras`: primary key `version_id`;
            `UNIQUE (tenant_id, version_id)`; foreign key to `map_versions`;
        *   `map_drafts`: primary key `map_id`; `UNIQUE (tenant_id, map_id)`;
            foreign keys to `maps` and (base) `map_versions`;
        *   `map_zones`, `map_notes`: primary key `(version_id, zone_id)` or
            `(version_id, note_id)`; `UNIQUE (tenant_id, version_id, …)`;
            foreign key to `map_versions`;
        *   `map_publishes`, `map_handovers`, `robot_reviews`: primary key
            `id uuid DEFAULT gen_random_uuid()`; `UNIQUE (tenant_id, id)`;
            foreign keys to `sites`, `maps`, `map_versions` and `robots` as
            their columns name them. `map_publishes.version_id` has no foreign
            key (the version is created by the commit).
    *   **Query indexes:** `map_publishes(map_id) WHERE state = 'queued'`
        unique (one queued publish per Map) and `(state, created_at)` for the
        sweep; `map_handovers(robot_id, created_at DESC)` and
        `(map_id, version_id)`; `robot_reviews(site_id, state)`,
        `(robot_id, created_at DESC)` and `(state, created_at)` for expiry.
    *   **Append-only:** `app.maps_append_only` triggers on `map_version_extras`,
        `map_zones`, `map_notes` and `map_handovers`. No role has DELETE on any
        new table: a draft is reset or closed, never deleted.
    *   **Roles and grants** (F-13 pattern, `20261228100000_maps_worker.sql`):
        *   policies `TO humanagi_tenant_rw, humanagi_owner` on every new
            table, plus `humanagi_worker_rw` on `map_version_extras`,
            `map_drafts`, `map_zones`, `map_notes`, `map_publishes`;
        *   the tenant role: SELECT on every new table; INSERT on
            `map_drafts`, `map_publishes`, `map_handovers`, `robot_reviews`;
            UPDATE on `map_drafts(base_version_id, document, revision,
            holder_id, fencing, lease_expires_at, state)`,
            `robot_reviews(state, resolved_by, resolved_at, summary,
            graph_bytes)`, `maps(next_node_id)`;
        *   the worker role: SELECT on `map_drafts`, `map_publishes`,
            `map_version_extras`, `map_zones`, `map_notes` (the publish commit
            and the re-map recount read them); INSERT on `map_zones`,
            `map_notes`, `map_version_extras`; UPDATE on
            `map_publishes(state, ended_at, failure_reason, failure_detail,
            cleanup_pending, graph_bytes, rows, document)`,
            `map_drafts(state, base_version_id, document, revision, holder_id,
            lease_expires_at)`, `maps(next_node_id,
            old_zones_acknowledged_at)`, `map_grids(ground_key)`.
    *   **Data step.** After `RESET ROLE`, one `DO` block loops over the
        tenants that have a Map and, per tenant, sets `app.tenant_id` and
        `app.request_id = 'migration-20270101100000'` with `set_config(…,
        true)`, then:
        *   sets each Map's `next_node_id` to 1,000 + the maximum, over all its
            versions, of (highest node id + 1) and
            `graph_header ->> 'next_node_id'`;
        *   for each base, inserts a `map_grids` row at algorithm version 3
            and enqueues `app.job_enqueue('map.grid', {"gridId": id},
            {"uniqueKey": "map-grid:<id>"})`, as `import_job.py` does.
        The `map.backfill_keys` job is enqueued by item 25a in P3, where its
        handler lands.
    *   **Functions** (SECURITY INVOKER unless stated):
        *   `app.map_editor_checks(p_site uuid, p_pcd_sha256 bytea,
            p_remap jsonb) RETURNS text[]`, EXECUTE to the tenant and worker
            roles, called by the import route at request time (item 7) and by
            `map_import_commit`. It returns:
            *   `edits_present`: the point cloud is the current Map's and that
                Map has a published version (until P5; item 39 makes it
                `use_robot_review` for every same-cloud file);
            *   `remap_unconfirmed`: the point cloud is new, the current
                version has zones, notes or extra docks (`dock = true`; node 0
                is not counted), and `p_remap` is null;
            *   `remap_counts_changed`: `p_remap` names another Map or counts
                that differ from the current version's.
        *   `app.map_publish_commit(p_publish uuid, p_graph_file_key text,
            p_grid_warnings jsonb) RETURNS integer`, EXECUTE to the worker
            role. In order:
            1.  returns the version number, before any check, when the
                publish is already committed;
            2.  returns NULL, changing nothing, when it is `failed`;
            3.  under the `site_maps` row lock, if the site's current version
                isn't `site_version_id` or the Map isn't the site's current
                Map, calls `map_publish_fail` with `map_changed` or
                `map_not_current` and returns NULL;
            4.  inserts the version (`origin = 'published'`,
                `graph_file_name` = `map-v{number}.json`, `graph_header` from
                `rows -> 'header'` with the reserved `next_node_id`,
                `base_id` = the base version's, `note`, `settings`,
                `findings` = the publish's findings plus the grid warnings,
                `graph_canonical_sha256`, `edge_settings` = the compiled
                list), then its `route_nodes`, `route_edges`, `map_zones`,
                `map_notes` and `map_version_extras` rows from `rows`
                (Technical Plan §8 gives the keys);
            5.  raises `next_node_id` to the highest node id + 1 when lower;
                sets `old_zones_acknowledged_at` when the publish acknowledged
                the old zones;
            6.  makes the version current, inserts `site_map_periods` and
                sends `site.maps.changed`;
            7.  audits `maps.publish.requested` stage `succeeded` with
                `requested_seq`, and clears `graph_bytes`;
            8.  resets the draft: `document` = the publish's `document` with
                the new base, `base_version_id` = the new version,
                `revision` + 1, `state = 'editing'`, holder and lease kept.
        *   `app.map_publish_fail(p_publish uuid, p_reason text,
            p_detail jsonb) RETURNS boolean`, EXECUTE to the worker role:
            returns false when the publish has already ended; otherwise marks
            it failed with the reason, sets `cleanup_pending` to its planned
            object key (`…/graphs/{version_id}.json`, whether or not the job
            wrote it), clears `graph_bytes`, returns the draft to `editing` if
            it is still `publishing`, and audits stage `failed`. The reasons
            are a closed list: `map_changed`, `map_not_current`, `no_ground`,
            `ground_index_missing`, `read_back_mismatch`, `expired`.
        *   `app.map_handover_create(p_map_id uuid, p_version_id uuid,
            p_robot_id uuid, p_kind text) RETURNS app.map_handovers`, EXECUTE
            to the tenant role: for `export`, allocates the window
            (`next_node_id` += 1,000) under the Map's row lock; for
            `review_accepted`, copies the robot's current window.
        *   `app.map_ids_reserve(p_map_id uuid, p_count integer) RETURNS
            integer`, EXECUTE to the tenant role: returns the first id and
            moves the counter by `p_count` (1 to 1,000).
        *   `app.map_draft_take(p_map_id uuid, p_person uuid) RETURNS
            integer`, EXECUTE to the tenant role: sets the holder and lease
            and returns the new fencing number. The tenant-admin check for a
            live lease runs in the api.
    *   **`app.map_import_commit` replaced:**
        *   under the row lock, compares the site's current version with the
            import's `base_version_id` (`map_changed`; a null base means the
            site must still have no current version);
        *   runs `map_editor_checks` with the import's `remap_confirmed`;
        *   for a new cloud, sets `replaces_map_id` on the Map it inserts and
            closes the old Map's draft (`state = 'closed'`, holder and lease
            cleared; audited `maps.draft.discarded` as the system);
        *   inserts the Map with `next_node_id` = 1,000 + the larger of the
            file's `next_node_id` and its highest id + 1, or raises an
            existing Map's counter to that value;
        *   copies `extra_keys` into `map_version_extras`.
    *   **`app.map_imports_sweep`** (SECURITY DEFINER, same signature) also
        fails publishes still queued 15 minutes after `created_at` (through
        `map_publish_fail`, reason `expired`, with the publish's tenant set as
        `map_imports_cleaned` does), returns every publish with
        `cleanup_pending` as `publish_cleanup` entries
        (`{tenant_id, publish_id, key}`), and expires `proposed` reviews older
        than 30 days (clearing `graph_bytes`).
        **`app.map_publishes_cleaned(p_done jsonb) RETURNS integer`**,
        SECURITY DEFINER, EXECUTE to `humanagi_worker`, built like
        `map_imports_cleaned`: clears `cleanup_pending` for each entry.
*   **Why:** F15a-D5 to D7, D12, D15, D16, D18; version creation stays in
    database functions, as F-13 set up.

#### 2. `workers/worker/src/humanagi_worker/maps/grid.py`, `grid_job.py` (Modify)

*   **Type / Scope:** Python.
*   **Proposed Changes:**
    *   beside `build_grid` step 3, a second walk keeps every level it reaches
        per cell: the neighbour's cluster nearest the level it was reached
        from, within `level_step_m` (0.15 m), is added as a new level when no
        level in that cell is within 0.1 m (F15a-R11; build note P1); the
        existing single-ground result (the first level reached) still drives
        the display grid unchanged;
    *   `ALGO_VERSION = 3`;
    *   `grid_job.py` writes `…/grids/{grid}-ground.bin` and sets `ground_key`
        in the same transaction that marks the grid ready.
        Layout, little-endian: header `b"HFGI"`, `u16 format = 1`,
        `u16 algo`, `f64 origin_x`, `f64 origin_y` (the cloud's `min_x`,
        `min_y`), `f32 cell_m = 0.5`, `f32 sensor_height_m`, `u32 width`,
        `u32 height` (40 bytes); then `width × height` `u32` offsets; then
        records `u8 count, f32 heights[count]`. A point (x, y) is in column
        `floor((x − origin_x) / cell_m)` and row `floor((y − origin_y) /
        cell_m)`; its offset is entry `row × width + column`. An offset is a
        byte position from the start of the file, and 0 means no levels.
*   **Why:** F15a-D23, R11.

#### 3. `workers/worker/tests/maps/test_grid.py` (Modify)

*   **Type / Scope:** pytest on the real site A and C fixtures.
*   **Proposed Changes:** the cells of the robot's own nodes have a level
    within 0.3 m of node z minus `sensor_height_m` (measured: 111 of 126 site
    A nodes and 33 of 38 site C nodes within 0.1 m); on site A, a two-level
    cell (coordinates found while writing the test and recorded in it) has
    both levels; a cell outside the scan has none; the file round-trips
    through a reader written in the test; the display grid is byte-identical to
    algorithm version 2's for the same input.
*   **Why:** real data for anything physical (CLAUDE.md §5.2).

#### 4. (moved to P3 as item 25b)

#### 5. `packages/db/src/audit/actions.ts` (Modify) and `actions.json` (regenerate)

*   **Type / Scope:** the closed list of audit actions.
*   **Proposed Changes:** the actions below, and new `MapFailureReason` values
    `map_changed`, `map_not_current`, `remap_unconfirmed`,
    `remap_counts_changed`, `edits_present`, `use_robot_review`, `no_ground`,
    `ground_index_missing`, `read_back_mismatch`, `expired`. Ids are strings,
    counts integers.

    | Action | Target | Stages | Details | Written by |
    | --- | --- | --- | --- | --- |
    | `maps.draft.opened` | `map` | one-shot | `site_id`, `base_version_id` | api |
    | `maps.draft.taken_over` | `map` | one-shot | `site_id`, `previous_holder_id`, `fencing` | api |
    | `maps.draft.discarded` | `map` | one-shot | `site_id`, `reason` (`person`, `remap`) | api; the import commit for `remap` |
    | `maps.publish.requested` | `map_publish` | requested, succeeded, failed | requested: `site_id`, `map_id`, `base_version_id`, `acknowledged` (finding identities), `old_zone_ids`; succeeded: `version_number`; failed: `failure_reason` | api; the worker's commit and fail functions |
    | `maps.version.rolled_back` | `map` | one-shot | `site_id`, `version_number` | api |
    | `maps.handover.exported` | `map_handover` | one-shot | `site_id`, `robot_id`, `version_number`, `window_start` | api |
    | `maps.review.created` | `robot_review` | one-shot | `site_id`, `robot_id`, `base_version_id`, `base_source` | api |
    | `maps.review.accepted` | `robot_review` | one-shot | `site_id`, `accepted` (change keys), `renumbered` (old to new ids) | api |
    | `maps.review.dismissed` | `robot_review` | one-shot | `site_id`, `no_change` (boolean) | api |
    | `maps.remap.confirmed` | `map_import` | one-shot | `site_id`, `old_map_id`, `zones`, `docks`, `notes` | api, with the import request |
*   **Why:** every audited write is refused without its entry.

#### 6. `services/api/src/db/maps.ts` (Modify)

*   **Type / Scope:** TypeScript data access.
*   **Proposed Changes:**
    *   `recordImport` takes and stores `baseVersionId` (the site's current
        version id, or null), `remap_confirmed` and `extra_keys` (from item
        8's parser), and writes `maps.remap.confirmed` when `remapConfirmed`
        is present;
    *   `SiteCheckReason` gains `map_changed`, `remap_unconfirmed`,
        `remap_counts_changed`, `edits_present`;
    *   `versionDetail`'s grid subquery serves the newest **ready** grid
        (`state = 'ready'`), not the newest algorithm version, and also
        selects `ground_key`;
    *   `versionGraph` also returns each node's `dock` and `z_source`, each
        edge's `direction` and `cost_factor`, and the version's `settings`,
        identity header (`map_id`, `map_name`, `graph_id`, `graph_name` from
        `graph_header`) and `extra_keys` (from `map_version_extras`; null when
        the version has no row yet);
    *   `makeCurrent`'s copy (until item 31 removes it) also copies `dock`,
        `z_source`, `direction`, `cost_factor`, `settings`,
        `graph_canonical_sha256` and the `map_version_extras` row.
*   **Why:** F15a-D12, D15, D18; item 2's rebuild; the draft opens from
    `versionGraph` (item 11's `fromVersion`), so whatever it omits is lost.

#### 7. `services/api/src/routes/maps.ts`, `map-schemas.ts`, `services/api/openapi/v1.json` (Modify)

*   **Type / Scope:** Fastify routes and the generated OpenAPI file.
*   **Proposed Changes:**
    *   the import body gains optional `remapConfirmed`
        (`{ mapId, zones, docks, notes }`); the route reads the site's current
        version id for `baseVersionId`, runs `map_editor_checks` after
        `map_site_checks`, and refuses with `map-import-refused` and the
        reason;
    *   `SITE_REASON_DETAIL` gains the new reasons (the `replaced_map` text
        is unchanged);
    *   `VersionSchema` gains `origin: published`, `settings`, the findings
        summary, the base's `sha256` and `grid.groundUrl` (a short-lived
        signed link, or null when the served grid's `ground_key` is null);
    *   the graph read's schema gains the fields item 6 adds;
    *   `openapi/v1.json` regenerated with `openapi:update`.
*   **Why:** the re-map gate (F15a-D15) and the editor's reads. Every schema
    change is an addition, so CI's `oasdiff --fail-on ERR` passes.

#### 8. `packages/shared/src/maps/index.ts`, `packages/shared/src/maps/constants.ts` (Modify, Create)

*   **Type / Scope:** TypeScript.
*   **Proposed Changes:** move `EDGE_SPEED_MIN`, `EDGE_SPEED_MAX`,
    `MAX_GRAPH_*` and the graph types to `constants.ts` (browser-safe),
    re-exported by `index.ts`; add `humanagi` to `KNOWN_TOP_LEVEL` and return
    the stamp separately; return the unknown top-level keys in order
    (`extraKeys`).
*   **Why:** F15a-D10, D18; the editor module imports `constants.ts`, never the
    ajv-loading `index.ts`.

#### 9. Database tests (Modify, Create)

*   **Type / Scope:** `pnpm test:db`.
*   **Files and changes:**
    *   `services/api/test/db/cross-tenant.int.test.ts` and
        `services/api/test/db/fixtures/synthetic/tenants.ts`: row builders
        (`seedMaps` extended with one row per new table) and `KEY` entries
        for the seven new tables; `NO_UPDATE` for `map_version_extras`,
        `map_zones`, `map_notes`, `map_handovers` (append-only),
        `map_publishes` (no tenant UPDATE) and `robot_reviews`
        (column-limited; covered by item 42); `NO_DELETE` for all seven;
    *   `services/api/test/db/catalog.int.test.ts`: `WORKER_TABLES` and an
        F-15a grant block (item 1's grants, the functions' EXECUTE, and
        `map_publishes_cleaned` to `humanagi_worker` only);
    *   `services/api/test/db/support/maps.ts`: `seedMapSite` passes
        `baseVersionId` (null for the first import, version 1's id for the
        second);
    *   `services/api/test/db/map-editor.int.test.ts` (Create), using
        `seedMapSite`:
        *   compare-and-swap both ways;
        *   `map_publish_commit` idempotent, returning NULL on a failed
            publish, failing a publish on a replaced Map with
            `map_not_current`;
        *   windows not overlapping under concurrent handovers;
            `review_accepted` copying the window;
        *   `map_editor_checks` and the import commit's refusals
            (`map_changed`, `remap_unconfirmed`, `remap_counts_changed`,
            `edits_present`); the re-map closing the old draft;
        *   the carry-forward test: for `makeCurrent` and
            `map_publish_commit`, a version with every platform column set to
            a non-default value is copied, and the copy compared with the
            source for every column `information_schema.columns` lists for
            `map_versions`, `route_nodes` and `route_edges`, so a column added
            later and not copied fails;
        *   append-only refusals; the sweep failing a publish after 15
            minutes and returning its cleanup entry; `map_publishes_cleaned`;
    *   `services/api/test/db/maps.int.test.ts`: import tests for
        `base_version_id`, `remap_confirmed`, `extra_keys`, and the migration's
        counter for a Map with versions.
*   **Why:** rule 8 (every tenant table isolated by row-level security);
    CLAUDE.md §21.

### Phase P2: shared TypeScript core

Gate: `pnpm --filter @humanagi/shared test`,
`pnpm --filter @humanagi/shared gen:validators` with no diff left.

#### 10. `packages/shared/package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml` (Modify)

*   **Type / Scope:** manifests.
*   **Proposed Changes:** export `./maps/editor` →
    `./src/maps/editor/index.ts`; dependencies `@turf/boolean-intersects`,
    `@turf/boolean-point-in-polygon`, `@turf/kinks`,
    pinned in the catalog (build note P2: `@turf/point-to-line-distance` is
    left out); a `gen:validators`
    script (ajv standalone code generation with `code: { source: true,
    esm: true }` into `src/maps/editor/validators.gen.ts`, so the module is
    ESM and imports no ajv at run time).
*   **Why:** a browser-safe module without runtime ajv.

#### 11. `packages/shared/src/maps/editor/document.ts` and `validators.gen.ts` (Create)

*   **Type / Scope:** TypeScript types, a JSON Schema and its generated
    validator (committed; a staleness test like `queues.test.ts`).
*   **Proposed Changes:** the draft document: `nodes` (id, name, x, y, z,
    `zSource`, quaternion `qW`, `qX`, `qY`, `qZ`, `dock`), `edges` (a, b,
    `speed`, `blind`, `direction`, `costFactor`), `zones` (id, kind, GeoJSON
    geometry in map metres, `speedLimitMps`, `zMin`, `zMax` — null meaning all
    heights — name), `notes` (id, x, y, text), `settings`
    (`assumedRobotSpeedMps`), `extraKeys`, `header` (`mapId`, `mapName`,
    `graphId`, `graphName`); `fromVersion(graph, zones, notes)` (from
    `versionGraph`'s output, item 6, and the version's zones and notes) and
    `toRows(document)` (F-15d, 2026-12-31: now `toRows(document, edgeSettings,
    taskRows)`, all required; the rows carry each POI's capture settings), which
    returns the publish's `rows` in the shape
    Technical Plan §8 defines, computing each node's `neighbors` (sorted ids
    of every node it shares an edge with, whatever the direction) and each
    edge's `length_m` (the 3D distance, as the parser computes it), with
    `node_a < node_b` (an edge stored the other way round swaps
    `a_to_b` and `b_to_a`). The document itself is stored as the publish's
    `document`.
*   **Why:** one model for the editor, the api, the commit and the tests.

#### 12. `packages/shared/src/maps/editor/edit.ts` (Create)

*   **Type / Scope:** TypeScript.
*   **Proposed Changes:** pure functions on the document: add, move, rename
    and delete nodes; connect and disconnect; set edge fields; add, edit and
    delete zones and notes; set docks and settings. New ids come from a
    supplied allocator; deleting node 0 throws; moving node 0 without
    `confirmed: true` throws. Used by the editor (undo as document snapshots)
    and by the api for accepted review changes.
*   **Why:** F15a-D6, D19, D24.

#### 13. `packages/shared/src/maps/editor/ground.ts` (Create)

*   **Type / Scope:** TypeScript.
*   **Proposed Changes:** reads item 2's layout; `levelsAt(x, y)`;
    `heightFor(x, y, estimate)` → the chosen z, the candidate levels within
    3 m, or no ground; `onGround(x, y, z)` (cell or 8 neighbours within
    0.3 m).
*   **Why:** F15a-D23, for the editor; the publish job's check (item 24) uses
    the same rule in Python.

#### 14. `packages/shared/src/maps/editor/validate.ts` (Create)

*   **Type / Scope:** TypeScript.
*   **Proposed Changes:** the rules of Technical Plan §5 with the turf modules
    and a segment-to-polygon distance for the corridor; the z-band test; islands
    from node 0 (or the lowest id); a finding's identity is its rule plus one
    element id (`node:12`, `edge:3-9`, `zone:<uuid>`);
    `ratchet(findings, baseFindings)` returns blocking, inheritable and warning
    findings, where `baseFindings` is this validator run on the base version's
    document.
*   **Why:** F15a-D5, D14, D17.

#### 15. `packages/shared/src/maps/editor/compile.ts` (Create)

*   **Type / Scope:** TypeScript.
*   **Proposed Changes:** `compileEdgeSettings(document, base)` applies
    Technical Plan §6 (entries only for edges with `blind` or a speed; clamped
    to `EDGE_SPEED_MIN`, `EDGE_SPEED_MAX`) and returns the publish summary:
    compiled edges, blind edges, speeds raised against the base.
*   **Why:** F15a-D3, D13.

#### 16. `packages/shared/src/maps/editor/generate.ts` (Create)

*   **Type / Scope:** TypeScript.
*   **Proposed Changes:** `generateGraphFile(document, { versionId, mapId,
    nextNodeId, edgeSettings })` writes the keys sorted at every level
    (Technical Plan §7) with 4-space indentation; a header field that is null and an empty
    `edge_settings` list are left out of the file (Technical Plan §7);
    `canonicalHash(bytes)` = SHA-256 of `canonicalJson`
    (`packages/shared/src/canonical-json.ts`) of the parsed file with
    `next_node_id` set to 0, used by publish and handover alike.
*   **Why:** F15a-D8, D10, D18. The self-check with `checkPoseGraph` runs in
    the api (item 21), which may load ajv.

#### 17. `packages/shared/src/maps/editor/compare.ts` and `index.ts` (Create)

*   **Type / Scope:** TypeScript.
*   **Proposed Changes:** `compare(base, other)`; `threeWay(base, draft,
    robot, window)` → changes and conflicts with stable keys (`node:12`,
    `edge:3-9`, `settings:3-9`, `key:<name>`), collisions split into
    draft-only and published, and ids outside the window; a node counts as
    moved when x or y changes by more than 1 cm. `index.ts` re-exports items
    11–17.
*   **Why:** F15a-D11; the compare panel (item 37).

#### 18. Shared tests (Create)

*   **Type / Scope:** Vitest.
*   **Files:** `packages/shared/src/maps/editor/validate.test.ts`,
    `compile.test.ts`, `generate.test.ts`, `compare.test.ts`, `edit.test.ts`,
    `ground.test.ts`, `validators.test.ts`.
*   **Proposed Changes:**
    *   validation: each rule, with and without a height band; site A's islands
        inherited from its imported base; deleting one island node leaves the
        others inherited; a new island node blocks; validating site A takes
        under 100 ms;
    *   compilation: an edge with no speed gets min(zone, default); an edge
        authored at 0.8 in a 0.7 zone gets 0.7; plain edges get no entry;
    *   generation: the generated site A and C files, parsed, have the same
        nodes, edges, edge settings, identity values and unknown keys as the
        imported files; `checkPoseGraph` gives no refusal and no
        `edge_settings_ignored` warning (site A's existing warnings, such as
        its islands, stay); the key order; null header fields and an empty
        `edge_settings` are left out; `canonicalHash` ignores `next_node_id`;
        `toRows` gives `node_a < node_b`, swapped directions, and the
        parser's `neighbors` and `length_m` for site A;
    *   comparison: CUJ 2; two robots from one export; draft-only and published
        collisions; a stale robot web-editor tab writing back an older document;
    *   editing: deleting node 0 throws; moving it without `confirmed` throws;
        undo returns the previous snapshot;
    *   ground: one level, two levels, none, on a synthetic index;
    *   validators: the generated file is current.
*   **Why:** CLAUDE.md §21's domain tests on real maps (F15a-D22).

#### 19. `packages/shared/fixtures/synthetic/maps/f15a-site-a-zones.json`, `f15a-site-c-zones.json`, `f15a-robot-edits.json` (Create)

*   **Type / Scope:** synthetic test data, each headed "Synthetic: …".
*   **Proposed Changes:** zones, docks and notes on sites A and C, referring to
    `packages/shared/fixtures/maps/site-a` and `site-c` by path; robot change
    lists (delete node, add edge, capture node at x, y) applied to the real
    graphs during tests; speeds within 0.1–1.0 m/s.
*   **Why:** F15a-D22, CLAUDE.md §5.2.

### Phase P3: draft API, publish, handovers

Gate: `pnpm test:maps`, `pnpm test:worker`, `pnpm check:migrations`,
`pnpm check:live`, and `pnpm --filter @humanagi/api openapi:update` and
`pnpm --filter @humanagi/shared gen:queues` with no diff left.

#### 20. `services/api/src/plugins/problem.ts` (Modify)

*   **Type / Scope:** the closed problem-type map.
*   **Proposed Changes:** the problem types of Technical Plan §14 except the
    review ones (added in item 39) and `map-make-current-replaced` (item 31),
    with `draft-not-ready` among them.
*   **Why:** every refusal needs a registered type.

#### 21. `services/api/src/db/map-editor.ts` (Create)

*   **Type / Scope:** TypeScript data access, on `request.tenantTx(q => …)`
    with `q.audit(…)`, as `db/maps.ts` does.
*   **Proposed Changes:**
    *   `openDraft` (refuses `map-not-current`; refuses `draft-not-ready`
        while the current version has no `map_version_extras` row, which
        only versions from before the migration lack until item 25's job has
        run; creates the draft from `fromVersion`, or reopens a draft of this
        Map that is `closed`), `renewLease` (an UPDATE guarded by holder and
        fencing; `lease-required` when the person isn't the holder),
        `takeOver` (the api checks `tenant_admin` for a live lease, then
        `map_draft_take`; `draft-publishing` while publishing),
        `discardDraft` (an UPDATE that resets the document to the current
        version, `revision` + 1; the ids it was given are never reused);
    *   `saveDraft`: one UPDATE guarded by revision and fencing; on zero rows, a
        read tells `draft-taken-over` from `draft-revision-stale`; validates the
        document; every node id not in the previous revision must be below the
        counter and outside every handover window; refuses while
        `publishing` (`draft-publishing`) and on a replaced Map
        (`map-not-current`);
    *   `reserveIds` (blocks of 50, at most 500 per call);
    *   `requestPublish`, in one transaction: refuses `lease-required`,
        `map-not-current`, `map-changed` (the draft's base is no longer the
        site's current version and the draft isn't a rollback),
        `draft-publishing`, `findings-block` (a blocking finding, or an
        inheritable one not in `acknowledged`), `old-zones-unacknowledged`
        (the Map replaces another, `old_zones_acknowledged_at` is null, and
        the request doesn't list every old zone id) and
        `ground-index-missing` (a `ground_index` node and no served grid with
        a `ground_key`); then validates and ratchets against the base,
        compiles, generates, runs `checkPoseGraph` on the bytes, reserves the
        window with `map_ids_reserve(1000)`, stores the bytes, `rows`,
        `document`, findings, acknowledgements and both hashes in
        `map_publishes`, sets the draft `publishing`, and enqueues
        `enqueue(q, "map.publish", { publishId }, { uniqueKey:
        "map-publish:<id>", expireInSeconds: 600 })`;
    *   `getPublish`; `createHandover`, refusing with `handover-refused`
        (`not_current` unless the version is the current Map's current
        version; `not_published` for an imported version;
        `robot_not_at_site`; `handover_mismatch`) or
        `old-zones-unacknowledged`; it regenerates the file from the
        version's rows, checks its canonical hash against
        `graph_canonical_sha256`, and streams it; `listHandovers`,
        `latestHandovers`, `compareVersions`, `readZones`, `readNotes`.
*   **Why:** Technical Plan §3, §8, §9.

#### 22. `services/api/src/routes/map-editor.ts`, `map-editor-schemas.ts` (Create); `services/api/src/server.ts` (Modify)

*   **Type / Scope:** Fastify routes (`:mapId`, `:n` path parameters) and
    TypeBox schemas; registered in `server.ts`.
*   **Proposed Changes:** the routes of Technical Plan §14 except rollback
    (item 31) and robot reviews (item 39), each with request and response
    schemas, `maps.manage` at the site (reads: `fleet.view`), its audit action,
    and its problem types; bodies as Technical Plan §14's contract table. The
    handover response is `application/json` with `Content-Disposition:
    attachment; filename="map-v{n}-{robot}.json"`, where `{robot}` is the
    robot's display name with every character outside `[A-Za-z0-9._-]`
    replaced by `-`, cut to 40 characters. `services/api/openapi/v1.json`
    is regenerated.
*   **Why:** the editor's API; contract first (CLAUDE.md §5.3).

#### 23. `services/api/src/routes/maps.ts` (Modify)

*   **Type / Scope:** Fastify routes.
*   **Proposed Changes:** the `GET …/export/graph` description becomes
    "Download for viewing, not a handover".
*   **Why:** Technical Plan §9. The import's new refusals already arrive in
    P1 (item 7).

#### 24. `workers/worker/src/humanagi_worker/maps/publish_job.py` (Create)

*   **Type / Scope:** Python job handler, declaring
    `Audited("maps.publish.requested", "map_publish", ("succeeded", "failed"))`.
*   **Proposed Changes:** takes `{ "publishId" }`; returns at once when the
    publish has ended; reads the stored bytes; writes
    `…/graphs/{version_id}.json`; re-reads it through `HashingReader` and
    compares with `graph_sha256` (`read_back_mismatch`); reads the base's
    newest ready grid image and computes the grid warnings of Technical Plan
    §5; reads that grid's ground index and checks every `ground_index` node
    with the rule of Technical Plan §4 (`no_ground`, with the node ids in the
    detail; `ground_index_missing` when the grid has no `ground_key`); calls
    `app.map_publish_commit`, which returns NULL when it failed the publish
    itself. A finding failure calls `app.map_publish_fail` with its reason
    and detail and ends the job without a retry. A transient error (storage
    or database) raises, so the queue retries; when the attempts run out the
    job is dead and the sweep fails the publish at 15 minutes (`expired`).
    The job deletes nothing: every failed publish's object is deleted by the
    sweep's cleanup (item 26).
*   **Why:** F15a-D8, D23.

#### 25. `workers/worker/src/humanagi_worker/maps/backfill_keys_job.py` (Create)

*   **Type / Scope:** Python job, declaring `AuditNone` ("a one-off copy of
    existing data, no state change visible to a person").
*   **Proposed Changes:** takes `{}`; in its job's tenant, for each version
    without a `map_version_extras` row, reads its graph file and inserts the
    unknown top-level keys in order (skipping `humanagi`), or an empty list
    when it has none.
*   **Why:** F15a-D18, R10.

#### 25a. `db/migrations/20270104100000_map_backfill_keys.sql` (Create)

*   **Type / Scope:** SQL migration, data only.
*   **Proposed Changes:** after `RESET ROLE`, per tenant with a version and
    with `app.tenant_id` and `app.request_id = 'migration-20270104100000'`
    set, `app.job_enqueue('map.backfill_keys', {}, {"uniqueKey":
    "map-backfill-keys"})`.
*   **Why:** the job is enqueued in the phase that adds its handler, so it
    can't expire before the handler exists (24 hours, `job_enqueue`'s
    default).

#### 25b. `packages/shared/src/jobs/queues.ts` (Modify) and generated copies

*   **Type / Scope:** TypeScript source of the queue list.
*   **Proposed Changes:** add `map.publish` and `map.backfill_keys`;
    regenerate `packages/shared/src/jobs/queues.json` (`gen:queues`); update
    `packages/db/python/src/humanagi_db/queues.py` and
    `workers/worker/tests/test_registry.py`.
*   **Why:** ADR-0050; the contract tests compare the copies, and the
    registry test needs each queue's handler, which lands in this phase.

#### 26. `workers/worker/src/humanagi_worker/handlers/__init__.py`, `maps/expire.py` (Modify)

*   **Type / Scope:** Python.
*   **Proposed Changes:** register `publish_job` and `backfill_keys_job`;
    `expire.py` deletes the objects in the sweep's `publish_cleanup` entries,
    calls `map_publishes_cleaned`, and logs `maps.publish.cleaned`.
*   **Why:** wiring; no orphaned objects.

#### 27. Worker tests (Create, Modify)

*   **Type / Scope:** pytest.
*   **Files:** `workers/worker/tests/maps/test_publish_job.py`,
    `test_backfill_keys_job.py` (Create); `maps_fakes.py` (Modify: fakes for
    the publish row).
*   **Proposed Changes:** publish commits and is idempotent; a read-back
    mismatch fails it with `read_back_mismatch` and a cleanup entry; grid
    warnings on site A's real grid land on the version; a node added in the
    editor outside the scan fails the publish with `no_ground`, a robot node
    outside the scan doesn't; a grid without `ground_key` fails it with
    `ground_index_missing`; a commit that finds the site changed leaves the
    publish `map_changed`; backfill stores keys in order, and an empty list
    for a file without unknown keys; `expire.py` deletes the cleanup entries'
    objects and calls `map_publishes_cleaned`.
*   **Why:** CLAUDE.md §21.

#### 28. `services/api/test/maps/editor.maps.test.ts` (Create); `services/api/test/db/support/audit-drivers.ts` (Modify)

*   **Type / Scope:** api tests against the dev stack (`pnpm test:maps`), and
    the audit-coverage drivers.
*   **Proposed Changes:** open, save, publish, export; the handover file carries
    the window's `next_node_id` and the stamp and matches the stored file apart
    from `next_node_id`; the first publish of an imported version inherits site
    A's islands; an unacknowledged inheritable finding and a new finding are
    refused (`findings-block`); a handover of an imported version is refused
    (`handover-refused`, `not_published`); a save inside a robot's window is
    refused; a take-over refuses the old holder's save; lease expiry and
    retake; a save while publishing is refused; discard resets the document
    and later reservations don't reuse its ids; `draft-not-ready` on a
    version without extras; compare; after a re-map, a handover of the new
    Map is refused with `old-zones-unacknowledged`, a publish that doesn't
    list every old zone is refused the same way, and a publish that does
    allows the handover; the geometry predicates of `validate.ts` agree with
    PostGIS (`ST_Intersects`, `ST_Contains`, `ST_IsSimple`) on the synthetic
    zones of sites A and C, queried through the dev database; a viewer can't
    reach the draft routes; another tenant's map can't be reached on any
    route. A driver per new state-changing route.
*   **Why:** acceptance for P3; CLAUDE.md §21.

### Phase P4: the editor and rollback

Gate: `pnpm test:e2e`, `pnpm test:stack`, `pnpm test:maps`,
`pnpm --filter @humanagi/console build`,
`pnpm --filter @humanagi/console check:budget`, and `openapi:update` with no
diff left.

#### 29. The editable-layers spike (no file)

*   **Type / Scope:** a check before item 33.
*   **Proposed Changes:** load `@deck.gl-community/editable-layers` in MapView's
    `OrthographicView` in map metres; draw, move and snap a polygon. It works
    when a polygon drawn at known map coordinates reads back within 1 cm and
    snaps to a node 0.2 m away. Then add it to `apps/console/package.json`,
    `pnpm-workspace.yaml` (catalog) and `pnpm-lock.yaml`. If it doesn't, stop
    and write an ADR before any hand-built tool (F14a-D1).
*   **Why:** confirms the library CLAUDE.md §9 and F14a-D1 chose.

#### 30. `apps/console/src/shell/feature.ts`, `apps/console/src/shell/registry.tsx`, `apps/console/src/features.ts` (Modify)

*   **Type / Scope:** TypeScript.
*   **Proposed Changes:** `FeatureChild` gains optional `capability` and
    `atSite?: boolean`; the registry hides a child the person can't use, and
    with `atSite: true` checks `canAtSite` against the route's `$siteId`; the
    Maps feature gains the child `/maps/$siteId/edit` with `maps.manage` at
    the site, loaded lazily.
*   **Why:** hidden, not disabled, by role (CLAUDE.md §6).

#### 31. Rollback and make-current (Modify)

*   **Type / Scope:** api.
*   **Files:** `services/api/src/routes/map-editor.ts`,
    `services/api/src/db/map-editor.ts`, `services/api/src/routes/maps.ts`,
    `services/api/src/db/maps.ts`, `services/api/src/plugins/problem.ts`,
    `services/api/test/db/support/audit-drivers.ts`,
    `services/api/openapi/v1.json`.
*   **Proposed Changes:** `POST /map-versions/:n/rollback` (lease required;
    version N must belong to the draft's Map, else `map-not-current`;
    `draft-not-ready` if N has no extras row; loads it into the draft with N
    as the base); make-current answers `409 map-make-current-replaced` and
    declares `audit: "none"`; its schema keeps the 200 response documented and
    adds the 409, so the OpenAPI change is an addition; the version-creating
    body of `makeCurrent` is removed.
*   **Why:** F15a-D9, R7, R12.

#### 32. Existing tests and console code that change with item 31 (Modify)

*   **Files:** `services/api/test/db/maps.int.test.ts` (the make-current
    suite), `services/api/test/maps/import.maps.test.ts` (make-current),
    `services/api/src/routes/maps.test.ts`, `apps/console/src/pages/maps/maps-api.ts`
    (`origin` union with `published`; `makeCurrent` replaced by `rollback`),
    `apps/console/src/pages/maps/MapsPage.tsx`, `MapsPage.test.tsx`.
*   **Proposed Changes:** the make-current tests expect the 409; the
    carry-forward test drops `makeCurrent`; the console calls rollback where
    it called make-current, and accepts `origin: published`.
*   **Why:** the 409 lands with its replacement.

#### 33. Editor page and hooks (Create)

*   **Files:** `apps/console/src/pages/maps/editor/EditorPage.tsx`,
    `use-draft.ts`, `editor-api.ts`, `LevelPicker.tsx`, `PublishDialog.tsx`.
*   **Proposed Changes:** layout (layer list, toolbar, canvas, properties,
    findings, table twins); the lease (renew every 30 s, read-only view or
    take-over, a warning when renewal fails, "Publishing…"); whole-document
    saves every 2 s with revision and fencing, reloading on a stale revision;
    undo snapshots; ids reserved in blocks; local validation; the ground index
    and the level picker; the publish dialog (note, summary, inherited
    findings and old zones to acknowledge, "Publish to hand over" on an imported
    version); the rollback confirmation.
*   **Why:** Technical Plan §3, §4, §13.

#### 34. Editor tools (Create)

*   **Files:** `apps/console/src/pages/maps/editor/tools/select.ts`,
    `move.ts`, `add-node.ts`, `connect.ts`, `draw-wall.ts`, `draw-polygon.ts`,
    `measure.ts`, `snap.ts`.
*   **Proposed Changes:** on the editable layers; snapping to nodes within
    0.3 m and to the grid.
*   **Why:** Technical Plan §13.

#### 35. Map canvas and styles (Modify)

*   **Files:** `apps/console/src/map/MapView.tsx`,
    `packages/design-system/src/components/map-markers.ts` (`MapColours` and
    `readMapColours` gain zone, wall and dock entries),
    `packages/design-system/src/reserved/tones.ts`,
    `packages/design-system/src/components/MapMarkerSwatch.stories.tsx`,
    `docs/design-system/components/MapMarkers.md`.
*   **Proposed Changes:** zone, wall, dock, note, handle and comparison layers;
    the speed tint reads `--status-guiding` and applies alpha in the layer; the
    wall is a dashed `status-error` line; guideline text for each, and the zone
    wording per kind (Technical Plan §13); stories in both themes.
*   **Why:** tokens only (rule 21: no raw colours); one canvas.

#### 36. Maps page and import dialog (Modify)

*   **Files:** `apps/console/src/pages/maps/MapsPage.tsx`, `ImportDialog.tsx`,
    `ImportDialog.test.tsx`, `apps/console/src/pages/maps/maps-api.ts`.
*   **Proposed Changes:** "Edit map" for `maps.manage`; the re-map gate (hash
    before upload, compare with the base's `sha256`, show the counts, send
    `remapConfirmed`); "a map change is in progress" from in-flight imports and
    publishes; "Version given" per robot.
*   **Why:** F15a-D15; Technical Plan §8.

#### 37. Editor tests (Create)

*   **Files:** `apps/console/src/pages/maps/editor/EditorPage.test.tsx`,
    `PublishDialog.test.tsx`, `LevelPicker.test.tsx`,
    `apps/console/e2e/fleet/map-editor.spec.ts` (run by `pnpm test:stack`,
    whose config matches `fleet/**/*.spec.ts`).
*   **Proposed Changes:** a speed zone shows its compiled speed; turning on
    `blind` asks to confirm; blocking findings disable Publish with the reason;
    inherited findings acknowledged in the dialog; a take-over message on a
    refused save; the level picker; keyboard reach for every tool; the table
    twins edit the same data; axe in both themes. The Playwright spec: draft →
    zone → publish → handover, axe in both themes.
*   **Why:** CLAUDE.md §20.9.

### Phase P5: compare and robot reviews

Gate: `pnpm test:db`, `pnpm test:maps`, `pnpm test:e2e`, and
`pnpm --filter @humanagi/api openapi:update` with no diff left.

#### 38. `services/api/src/db/robot-reviews.ts` (Create)

*   **Type / Scope:** data access.
*   **Proposed Changes:** create (check the file, refuse a foreign stamp,
    resolve the base or refuse `base_required`, supersede the robot's open
    review); read (`threeWay` against the live draft, with the draft revision);
    accept (lease or new draft; refuse `review-outdated`; apply chosen changes
    with `edit.ts`; renumber draft-only collisions; refuse published
    collisions; record a `review_accepted` handover naming the base); dismiss
    (including the one-click dismiss, which records a `review_accepted`
    handover on the base).
*   **Why:** F15a-D7, D11.

#### 39. Robot review routes and the same-cloud refusal (Create, Modify)

*   **Files:** `services/api/src/routes/robot-reviews.ts`,
    `robot-review-schemas.ts` (Create); `services/api/src/server.ts`,
    `services/api/src/plugins/problem.ts`,
    `services/api/test/db/support/audit-drivers.ts`,
    `services/api/openapi/v1.json` (Modify);
    `db/migrations/20270108100000_map_robot_reviews.sql` (Create).
*   **Proposed Changes:** the four review routes of Technical Plan §14 with the
    body and keys of Technical Plan §10; problem types `review-outdated`,
    `review-refused`; the migration replaces `map_editor_checks` so that any
    same-cloud file is refused with `use_robot_review` (instead of
    `edits_present`), at request time and at commit alike.
*   **Why:** F15a-R12: the refusal lands with its replacement.

#### 40. Existing tests that change with item 39 (Modify)

*   **Files:** `services/api/test/db/maps.int.test.ts`,
    `services/api/test/maps/import.maps.test.ts`,
    `services/api/test/db/support/maps.ts`.
*   **Proposed Changes:** the same-cloud import tests expect
    `use_robot_review`; the version-2 cases move to a robot review accepted
    and published; `seedMapSite` makes version 2 by inserting a synthetic
    `map_publishes` row as the superuser and calling `map_publish_commit`.
*   **Why:** same-cloud files become reviews.

#### 41. Review and compare panels (Create, Modify)

*   **Files:** `apps/console/src/pages/maps/editor/ReviewPanel.tsx`,
    `ComparePanel.tsx`, `ReviewPanel.test.tsx` (Create);
    `apps/console/src/pages/maps/ImportDialog.tsx` (Modify: "Robot graph only"
    calls the review route; `use_robot_review` switches to it).
*   **Proposed Changes:** the base line with its source and any disagreement
    named; the changes table with per-change accept; the conflict list;
    published collisions shown as blocking; the one-click dismiss; the compare
    panel's two version pickers, table and outlines.
*   **Why:** CUJ 2; compare.

#### 42. `services/api/test/maps/reviews.maps.test.ts` (Create)

*   **Type / Scope:** api tests (`pnpm test:maps`).
*   **Proposed Changes:** CUJ 2 end to end; a draft edit after opening makes
    accept refuse `review-outdated`; no stamp falls back to the handover;
    with no stamp and no handover the route asks for a base
    (`base_required`); two robots from one export; a draft-only collision
    renumbers, a published one blocks; an island a robot adds blocks the next
    publish until fixed (F15a-R9); another tenant's review can't be reached.
*   **Why:** acceptance for P5.

### Phase P6: live map, dashboard, documents

Gate: `pnpm test:e2e`, `pnpm check:docs`, `pnpm check:workspaces`.

#### 43. Live map and robot dashboard (Modify)

*   **Files:** `apps/console/src/map/use-live-map.ts`,
    `apps/console/src/pages/live-map/LiveMapPage.tsx`, `RobotList.tsx`,
    `RobotPopover.tsx`, `apps/console/src/pages/robot/RobotMapPanel.tsx`,
    `RobotPage.tsx`, and their tests.
*   **Proposed Changes:** read the current version's zones and notes and
    `GET /handovers/latest`; show zone, dock and note layers with table twins;
    "Version given" in the popover and on the dashboard; the
    points-of-interest panel keeps its empty state until F-15b.
*   **Why:** Goal 10.

#### 44. ADRs (Create, Modify)

*   **Files:** `docs/adr/0053-generated-graph-files-and-handovers.md` (F15a-D6,
    D7, D8, D10, D12, D18, R7 — including the behaviour changes of
    make-current and the import, allowed as the `/v1` exception; their
    schemas change only by addition, so oasdiff passes; amends
    ADR-0047 and F-13 acceptance criterion 2);
    `docs/adr/0054-zones-compiled-into-the-graph.md` (F15a-D3, D4, D13, D17,
    D19, D23; the interim position on rules 5 and 6 — virtual zones are not
    safety barriers; a robot never enters a keep-out area or exceeds a speed
    zone — with the first-hop and off-graph limits; amends ADR-0023);
    `docs/adr/0055-validation-ratchet.md` (F15a-D5, D14; amends ADR-0049);
    `docs/adr/0056-remap-gate.md` (F15a-D15, D16; amends ADR-0047);
    `docs/adr/0047-legacy-map-import-platform-master.md` ("Amended by ADR-0053
    and ADR-0056"), `docs/adr/0049-display-grids-and-validation-severity.md`
    ("Amended by ADR-0055"), `docs/adr/0023-map-editor-signed-map-bundles.md`
    ("Amended by ADR-0054").
*   **Why:** CLAUDE.md §5.1 step 6; supersede, never rewrite.

#### 45. `docs/architecture/architecture-design.md`, `CLAUDE.md` (Modify)

*   **Proposed Changes:** "Map editor" (architecture-design.md) and CLAUDE.md
    §9: docks as node roles, zones compiled into the graph file until bundles,
    the ratchet, the ground index; CLAUDE.md §15 entities (MapDraft,
    MapPublish, MapHandover, RobotReview, MapZone, MapNote,
    MapVersionExtras); CLAUDE.md §17's D-23 line refers to ADR-0053 to 0056;
    the ADR list; the same changes made in the claude.ai copy of both
    documents.
*   **Why:** the documents stay identical where they overlap.

#### 46. `docs/backlog.md` (Modify)

*   **Proposed Changes:** F-15 replaced by F-15a, F-15b and F-15c with
    acceptance criteria; F-15b takes POIs, aims, `poi_ref` and the
    field-of-view preview; F-15c takes bundles, acknowledgements, dispatch
    blocking, closures, scheduled zones and NFR-21.
*   **Why:** F15a-D1.

#### 47. Robot source excerpts (Create, Modify)

*   **Files:** `docs/inputs/edge-navigation/src/include/graph/graph_identity.hpp`,
    `src/include/graph/edge_settings.hpp`,
    `src/tools/setup_programms/slam_pose.cpp`,
    `src/web_app/write_graph_file.py` (the `_write_graph_file` function of
    `web_app/app.py`), `src/src/navigation/path_finder.cpp`,
    `src/src/navigation/recovery_handler.cpp`,
    `src/config/navigation_config.json`, all from a fresh clone at commit
    `75c45ca`; `docs/inputs/edge-navigation/SOURCE.md` (a row per file; a note
    that `NAV_CONTRACT_ANSWERS.md:247` says unknown keys are destroyed, while
    the copied writers keep them).
*   **Proposed Changes:** none beyond the copies: item 16's key order and
    `graph_identity.hpp`'s handling of absent identity keys were checked
    against a clone at `75c45ca` during P2 (build note P2).
*   **Why:** F15a-D21.

#### 48. `docs/designs/F-15a-map-editor.md`, `docs/designs/README.md` (Modify)

*   **Proposed Changes:** status, build notes, the index row.

### Build notes

*   **P1 (2026-12-26).**
    *   **The ground index's walk.** On the real fixtures, the walk as first
        written (any cluster within 0.25 m) climbed walls: the fixtures keep
        one point per 0.25 m voxel, so a wall is a stack of clusters 0.25 m
        apart, and one site A cell reached 22 levels up to 8 m. A clearance
        rule (the next cluster up at least 0.5 m higher) removed floors next to
        walls. The walk now takes the nearest cluster within 0.15 m. Known
        limit, accepted at display trust: on site C, 18% of levels lie more
        than 1 m above every node's ground (racks and walls in the downsampled
        cloud), so a node placed at such a level passes the on-ground check,
        and the level picker shows those levels. Site A's real upper floor
        (nodes 119 to 122, ground −5.7 m and −2.3 m) is found. The display
        grid is byte-identical to algorithm version 2 on both sites (the test
        compares image hashes).
    *   **Grants beyond item 1's list:** tenant INSERT on
        `map_version_extras`, for make-current's copy until P4; `map_drafts`
        gains `is_rollback` and `updated_at` (in both roles' column grants);
        `robot_reviews` gains `graph_file_name` and `graph_sha256`;
        `map_publishes.document` holds the draft document the commit puts back.
    *   **Two foreign keys `NOT VALID`** (`maps.replaces_map_id`,
        `map_versions.draft_base_version_id`): validating them scans the table
        under forced row-level security, which binds the owner. Both columns
        are new and null everywhere; every new row is checked.
    *   **`map_drafts` is in the cross-tenant suite's `NO_UPDATE`** as well:
        its column-limited grant doesn't include `tenant_id`.
    *   **OpenAPI.** CI's oasdiff step compares with `main`, which has no
        `v1.json` yet, so it is skipped, as it was for F-13 and F-14a.
        Compared with `develop`, oasdiff 1.44 counts a required property
        added to a response object with `additionalProperties: false`, and
        `published` added to the `origin` lists, as errors. Item 7's "every
        schema change is an addition, so oasdiff passes" holds only for the
        request side. ADR-0053 records this with the `/v1` exception.
    *   **The extra keys travel as `[key, value]` pairs**, because a jsonb
        object doesn't keep key order; the OpenAPI schema describes each pair
        as a two-item array (a tuple's `items` list breaks oasdiff's parser).

*   **P2 (2026-12-26).**
    *   **Key order.** The robot source, cloned at `75c45ca` early for this
        check, shows `slam_pose.cpp` writing the graph file with
        nlohmann::json's `dump(4)`, which keeps object keys sorted at every
        level (the fixtures' nodes show it: `id`, `name`, `neighbors`, `pose`,
        and `q_w` … `z` inside `pose`). The robot's web app (`app.py`) keeps
        insertion order instead. The generator now sorts keys at every level,
        matching the robot's own writer; §7 and item 16 are corrected. Key
        order means nothing to either reader.
    *   **Absent identity keys.** `graph_identity.hpp` reads each identity key
        only when present and writes only known values ("an empty string or a
        negative `next_node_id` is not emitted"), so leaving null keys out
        matches the robot.
    *   **Turf.** `@turf/point-to-line-distance` is geodesic (longitude and
        latitude), wrong for map-frame metres; it is left out. The corridor's
        distance is computed in `geometry.ts`, as item 14 planned. The other
        three modules are planar.
    *   **The standalone validator.** ajv's ESM output still `require()`s its
        string-length helper; the generator inlines it, and the test fails if
        any `require(` remains. Prettier and ESLint ignore `**/*.gen.ts`.
    *   **Rule names** (finding identities are the rule plus one element):
        `edge_crosses_wall`, `edge_crosses_no_go`, `node_in_no_go`,
        `speed_limit_too_low`, `zone_self_intersects`, `node_zero_missing`,
        `island`, `duplicate_name`, `corridor_touches_no_go`,
        `blind_edge_in_zone`; the publish job adds `no_ground` and the grid
        warnings.
    *   **`canonicalHash` is async** (Web Crypto's `subtle.digest`), so the
        module needs no Node built-in and no hashing dependency.
    *   **Test support.** `editor/test-support.ts` loads the real graphs and
        the synthetic layers for the tests; it reads files and is never
        imported by the module.
*   **P3 (2026-12-26).**
    *   **Writes without an audit row.** A draft save, a lease renewal and an
        id reservation are in `NO_AUDIT_ROUTES` with their reasons, and run
        with a named exemption (`DRAFT_EXEMPT`); so does opening a draft,
        whose first open is audited (`maps.draft.opened`) but whose later
        opens may only take a free lease.
    *   **A live lease held by someone else** is refused for anyone but a
        tenant admin with the existing `forbidden` problem type (403), naming
        the holder; design §14 listed no type for it.
    *   **A handover's checks, in order:** `not_current`, the robot
        (`robot_not_at_site`), `old-zones-unacknowledged`, then
        `not_published`. A re-map's first version is always imported, so with
        `not_published` first the old-zones refusal could never reach a
        handover, which §12 and item 28 require.
    *   **Opaque response objects.** The draft document and the handover file
        are described as `{ type: object, additionalProperties: true }`:
        without the second keyword, Fastify's serializer writes an object with
        no declared properties as `{}`.
    *   **`GET …/handovers/latest`** returns the list items of
        `GET …/robots/{robotId}/handovers` (with `id`, `windowStart`,
        `createdBy`), a superset of the contract table's row.
    *   **The rollback data function** (`rollback` in `db/map-editor.ts`)
        landed with the draft functions; its route is item 31's, in P4.
    *   **The stack images.** The dev `api` image installs `@humanagi/shared`
        from its manifest, so the new `./maps/editor` export and the turf
        modules need `docker compose build api`; `pnpm dev` does it.
    *   **Geometry against PostGIS** (item 28): crossing, containment and
        self-intersection agree on the synthetic zones of sites A and C and a
        bow-tie, after setting SRID 0 (`ST_GeomFromGeoJSON` gives 4326);
        containment includes the boundary on both sides (`ST_Covers`).
    *   **Test support.** `publishSeedVersion` (`test/db/support/maps.ts`)
        publishes a version without the worker, for the audit drivers and,
        from P5, for `seedMapSite`.
*   **P4 (2026-12-26).**
    *   **The editable-layers spike (item 29) passed:** a polygon drawn at
        known map coordinates in MapView's `OrthographicView` reads back
        within 1 cm (zoom 8, 0.4 cm a pixel), and a drawn vertex snaps onto a
        node 0.2 m away. The library's default snapper projects through Web
        Mercator, which is wrong in map metres; the editor gives the draw
        modes its own planar snapper (`modeConfig.snapper`, `tools/snap.ts`:
        nodes within 0.3 m, else a 0.05 m grid). `TranslateMode` moves by a
        geodesic transform, a micrometre off in metres; the editor moves nodes
        itself. Library 9.4.10 and its peers are in the catalog.
    *   **The canvas.** The editor's canvas is its own component
        (`EditorCanvas.tsx`) using the live map's view, fit and grid painting
        (`fitView` and `probeWebGL2` moved to `src/map/fit.ts`), rather than
        edit modes added to the live map's `MapView`. One draw-mode instance
        per tool lives for the component's life: rebuilt on each render, a
        mode loses the polygon being drawn.
    *   **A stale canvas under StrictMode.** `deck.finalize()` leaves its
        canvas in the DOM; under StrictMode's second mount (development builds
        only) the stale canvas sat over the new one and took every click. Both
        `EditorCanvas` and `MapView` now remove their parent's canvases on
        cleanup. The canvas test runs under StrictMode.
    *   **The draft open race.** Two opens at once (StrictMode's double effect,
        or two tabs) both found no draft and both inserted; the second failed
        on the primary key (500). The insert is now `ON CONFLICT (map_id) DO
        NOTHING`, audited only when it inserted (stack test added).
    *   **An "Add note" tool** joins design §13's tools: notes had no other way
        to be created.
    *   **Rollback** takes `{ fencing }` (the contract table) and loads into
        the site's current Map's draft. From the Maps page, "Roll back to
        version N" opens the editor with `?rollback=N`, which confirms first.
    *   **Make-current** runs the capability check (through `tenantTx`), then
        answers 409; its 200 schema stays documented. Problem responses aren't
        documented per route, so the 409 isn't in its schema.
    *   **Handovers in the console:** the Maps page gives the current
        published version to a robot ("Download version N for the robot") and
        lists each robot's version given; item 43 adds the live map's and the
        dashboard's lines in P6.
    *   **"A map change is in progress"** (item 36) isn't a separate hint: an
        import already refuses with `import-in-progress`, and the editor shows
        "Publishing…" while a publish runs.
    *   **The re-map gate** counts what stays behind when the Maps page shows
        the current version; with another version shown, the import commit's
        own check refuses with `remap_unconfirmed`, and the dialog says so.
    *   **Bundle.** The editor's lazy chunk is 455 KiB gzip (deck.gl, shared
        with the live map, and the editable layers with their turf, h3 and
        geo-layer peers, which declare no `sideEffects` and export only their
        index); `bundle-budget.json` names it as an override, as F-14a did for
        MapView. First load is unchanged.
    *   **The stack images.** The dev `console-dev` image installs from its
        manifest: the editable layers need `docker compose build console-dev`
        (`pnpm dev` does it). The stack spec registers its robot at a site of
        its own (`registerRobots(…, { site })`).
*   **P5 (2026-12-26).**
    *   **The review read** adds `noChange` (no change in meaning against the
        base, compared on what a robot's file carries), and dismiss answers
        `{ state, noChange }`; both are additive to the contract table.
        `draftRevision` is `null` when the Map has no live draft, and accept
        sends `null` back in that case.
    *   **Accepting and the lease.** Accept opens the draft when the Map has
        none and takes the lease when it is free (the same `openDraft` the
        editor calls); another person's live lease answers `lease-required`
        with their name. The robot's nodes land with height source `robot`.
    *   **Audit.** An unknown key whose name falls outside the audit's change
        key pattern is recorded as `key:other` in `maps.review.accepted`.
    *   **The same file again** stays `already-current`: the request-time
        check drops `use_robot_review` when the file is already the current
        version.
    *   **The console.** "Robot graph only" appears in the import dialog when
        the site has a current Map; a `use_robot_review` refusal switches to
        it, keeping the chosen graph. A `base_required` answer shows a version
        picker defaulting to the current version, with the warning about
        nodes added after it. A created review opens the editor with
        `?review=<id>`; the panel saves unsaved edits before comparing. The
        editor's "Compare versions" panel and the review panel outline their
        keys on the canvas (an edge's settings outline the edge).
    *   **Existing tests.** `seedMapSite` makes version 2 with
        `publishSeedVersion`; the F-13 tests that imported a second graph on
        the same cloud now expect `use_robot_review`, or use a re-map where
        they test something else (unknown keys, the recorded base). The Maps
        stack spec publishes version 2 from the editor.
    *   **Not covered by item 42's tests:** two robots from one export, and
        an island a robot adds blocking the next publish. The second runs
        through the same validator as any draft edit.
*   **P6 (2026-12-26).**
    *   **Live map and robot dashboard.** `useLiveMap` reads the drawn
        version's zones and notes and `GET /handovers/latest`; MapView draws
        no-go and speed fills, dashed outlines (walls as dashed lines), speed
        labels, docks (dock roles and node 0) and notes, with a note's text on
        hover. A "Map layers" table twin (zones, docks, notes) sits under the
        live map. The popover and the robot page's map panel show "Version
        given". The robot page shows the layers on its map without a table
        twin; its link opens the live map, which has one.
    *   **Docks** are drawn as neutral squares without the `battery-charging`
        glyph, on the live map and in the editor; the table twin carries the
        glyph. Drawing the glyph in deck.gl is left for a later pass.
    *   **Documents.** ADR-0053 to ADR-0056 written; ADR-0023, ADR-0047 and
        ADR-0049 amended; CLAUDE.md and the architecture document updated
        (maps, map editor, validation, the F-15a entities, the D-23 line), and
        the claude.ai originals of the architecture document and the design
        system (MapMarkers, CONTRIBUTING, the P4 lines) updated to match. The
        backlog splits F-15 into F-15a, F-15b and F-15c and moves its
        dependents. Robot source excerpts copied from `75c45ca` into
        `docs/inputs/edge-navigation/src/` with `SOURCE.md` rows; the note on
        unknown keys is there.
    *   **Measurements.** Publishes of site C (38 nodes) on the dev stack, from
        request to commit: three runs, median 1.36 s, longest 1.69 s, within
        Goal 11's 10 s. Validation on Node 24: site A (126 nodes, 1 synthetic
        zone) 0.1 ms at p95, site C (38 nodes, 3 zones) 0.2 ms, against
        item 18's 100 ms. **Not measured:** a site A publish, the ground index's
        size and the editor's load time on site A; these and the bench-robot
        load of a generated file (Manual) are still to verify.
*   **Drift report (2026-12-26, after P6).** A fresh-context review found
    no High drift. Fixed: the publish result now lists the grid warnings and
    a failed publish names its nodes, and the Maps page shows a version's
    publish findings (M1); the re-map gate also appears when the current
    Map's draft holds saved, unpublished edits (M2); accepting a review raises
    the Map's counter past every id the draft holds (L6); the migration
    snippets above use `uniqueKey` and `migration-…` as the code does (L7).
    Accepted as they stand: "Version given" shows the version number without
    its age, from the robot's latest handover at the site (L1);
    `review-refused` also uses `robot_not_at_site`, `resolved` and
    `published_collision` (L2); the draft, findings and review reads need
    `maps.manage` (L3); saves are not validated in the api, since findings
    never block a save (L4); a generated file over 4 MiB answers 500, not a
    refusal (L5); comparing a version whose keys aren't backfilled answers
    `draft-not-ready` (L8); a take-over during a publish is refused, as item
    21 says (L9).

### Verification Plan

*   **Build:** `pnpm --filter @humanagi/console build` and
    `pnpm --filter @humanagi/console check:budget` (the editor is a lazy
    chunk).
*   **Tests:** `pnpm test`, `pnpm test:db`, `pnpm test:maps`,
    `pnpm test:worker`, `pnpm test:e2e`, `pnpm test:stack`.
*   **Static checks:** `pnpm lint`, `pnpm typecheck`, `uv run ruff check` and
    `uv run mypy` in `workers/worker`, `pnpm check:docs`,
    `pnpm check:migrations`, `pnpm check:audit-migrations`, `pnpm check:live`,
    `pnpm check:workspaces`.
*   **Generated files with no diff left:** `gen:queues`, `gen:actions`,
    `gen:validators`, `openapi:update`.
*   **Measurement:** publish time on sites A and C with an idle queue (Goal 11,
    ≤ 10 s); validation of site A under 100 ms (item 18); the ground index's
    size and the editor's load time for site A, recorded for F-15b planning;
    all in the build notes.
*   **Manual:** a generated site A file loaded by the robot's own web app on
    the edge team's bench robot, if they agree; otherwise recorded as
    unverified.

--------------------------------------------------------------------------------

*Drafted with EGM*

### Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`.

- **Fixed in code: "Take over".** The editor showed "Take over" to everyone on a read-only draft, though the api refuses a site manager facing a live lease held by someone else. It now shows it only to a tenant admin, or when the lease is free or has lapsed (CLAUDE.md §6: hidden, not disabled). `EditorPage.test.tsx` covers both cases.
- **Corrected: "who and since when".** The read-only line names the holder only. The draft read has no start time, and the lease end moves every 30 s with renewals, so neither is shown.

### Drift report (2026-12-28)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `ac22266`. The text above is kept as approved.

- **Accepted: the publish enqueues travel tables (F-16).** When `app.map_publish_commit` returns a version number, the `map.publish` job also enqueues `routes.tables` for the new version in the same result transaction (F-16 F16-D18, plan item 12).

## Drift report (2026-12-29)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `54c7cb0`. The text above is kept as approved.

- **Accepted: the lease lives in shared code (F-17a P1).** Items 21 and 33's lease logic is now `services/api/src/db/draft-lease.ts` (`take`, `requireHolder`, `renewLease`, `takeOver`, `LEASE_S`, driven by `MAP_LEASE` in `map-editor.ts`) and `apps/console/src/shell/use-leased-draft.ts` (`useLeaseTimers`, `leaseProblem`), used by the map editor and the route planner. The checks, their order, the audit entry and the console's behaviour are unchanged; `map-editor.ts` and `use-draft.ts` keep their exported names. `EditorCanvas` has an optional `extraLayers` prop the map editor does not pass.

### Note from F-18a (2027-01-01)

Graph files delivered with a route dispatch use the version's reserved publish window (`graph_header.next_node_id`), the same bytes for every robot, and are not handovers: they write no `map_handovers` row. "Version on robot" (the latest written delivery) stands beside "Version given" ([F-18a design](F-18a-mission-dispatch.md) §3.2, [ADR-0062](../adr/0062-mission-delivery-behind-the-shim.md)). The text above is kept as built.
