# F-15b Points of interest

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-27); built in phases P1–P4, see the build notes. Approved by the author on 2026-12-27. Reviewed 2026-12-26/27 (`/egm:egm-review`
    Stages 5–9 and one Stage 9 re-audit); the resolutions F15b-R1 to R5 and every accepted finding
    are applied.
*   **Date:** 2026-12-27
*   **Backlog item:** F-15b Points of interest (Full), [`docs/backlog.md`](../backlog.md). Split
    from F-15 by the F-15a design (F15a-D1). This design corrects the backlog entry's use case
    (UC-32 is temporary closures, F-15c; F-15b implements part of UC-15) and adds F-20a
    (worker loops) to its dependencies. Inputs 5 (sample maps) and 9 (missions and routes).
*   **Implements:** the map editor's POI layer ([Architecture Design Document](../architecture/architecture-design.md),
    "Map editor", "Placing a POI"); use case UC-15 (site managers edit POIs); decision D-23,
    refined as "Backlog and architecture changes" lists: a POI stands at a route node, and its
    aim is joint angles, because today's robots stop only at nodes and no sensor mount is known.
*   **Depends on:** F-11 (sensor descriptors and kits, [design](F-11-sensor-registry.md)),
    F-12 (captures and `poi_ref`, [design](F-12-upload-integrity.md)), F-15a (the editor,
    versions, robot reviews, re-map gate, [design](F-15a-map-editor.md)), F-20a (worker loops,
    [ADR-0050](../adr/0050-job-queue-in-postgresql.md)).
*   **Inputs:** the real site maps and missions described in
    [`docs/inputs/maps/SOURCE.md`](../inputs/maps/SOURCE.md) (sites A–E; the data stays outside
    the repository; sites A and C are committed as reduced fixtures); the A2-W inspection kit
    descriptor (`packages/sensor-schema/descriptors/humanagi.a2w-inspection-kit.yaml`); the body
    tilt plan and the mission format under [`docs/inputs/sensors/`](../inputs/sensors/SOURCE.md).
*   **Related records:** [ADR-0015](../adr/0015-sensor-descriptors.md) (descriptors; a minor
    version may only widen, add or confirm), [ADR-0046](../adr/0046-ready-for-analysis-rows.md)
    and the F-12 design (verified captures never change), ADR-0053 to ADR-0056 (F-15a). This
    design adds ADR-0057. Project rules are in [CLAUDE.md](../../CLAUDE.md) §2.
*   **Review history:** brainstorm on 2026-12-26 (seven-lens review); design review Stages 5–9
    on 2026-12-26/27 and a Stage 9 re-audit on 2026-12-27; resolutions F15b-R1 to R5. The briefs and reports are not kept in the
    repository; the Decisions section is the record.

--------------------------------------------------------------------------------

## Terms

Terms from F-15a keep their meaning there ([F-15a design](F-15a-map-editor.md), "Terms"): Map,
version, route graph, draft, lease, ratchet, handover, robot review, conflict, re-map, the shim,
sites A–E. In short: a **handover** is an audited export of a version's graph file for one robot;
the **ratchet** lets a finding the draft's base version already has be acknowledged, while a new
one blocks; a **re-map** imports a new point cloud, creating a new Map that replaces the current
one behind the **re-map gate**, which lists what stays behind and needs a confirmation.

| Term | Meaning |
| --- | --- |
| POI | Point of interest: one asset to inspect (a pump, a valve, a kiln) at one route node of a Map, with its aim. At most one POI per node in F-15b |
| `poi_id` | A POI's identity: a UUID that stays the same across the Map's versions and belongs to one site |
| Placement | A POI as it stands in one version: its node, name and aim. Each version stores its own placements |
| Aim | An ordered list of steps telling the robot how to point its sensors when it stops at the POI |
| Aim step | One step of an aim: an optional body pitch, an optional gimbal pan and tilt, and the sensor slots that capture in that position |
| Body pitch | Tilting the whole robot nose-down; on the A2-W from 0° to 34.4° nose-down by its API, unconfirmed for every robot |
| Gimbal | The pan-tilt unit of the A2-W inspection kit (IQR PTU-2; F-11's term is "actuator"), −60° to 60° on each axis, from its driver |
| Sensor platform type | A sensor platform type descriptor (F-11), here `humanagi.a2w-inspection-kit`; an aim is written against one type and major version |
| Slot | A named sensor position on a sensor platform type: thermal, acoustic, ultrasonic and visual on the A2-W kit |
| Legacy mission | The mission file today's robots run, written on the robot (`navigate` to a node id, then `measure` with sensor entries) |
| Graph id | The `graph_id` header of a robot graph file (F-13), naming the Map's graph; absent from files without an identity header |
| `poi_ref` | The text a robot writes in a capture to say where it was taken (F-12); this design fixes its grammar |
| Link | The record that a verified capture belongs to a POI, or why it couldn't be matched; kept beside the capture, which can't change |
| Confirmed limit | A limit the inputs give as fact (the gimbal's ±60°); an aim outside it can't be published |
| Unconfirmed limit | A limit the inputs give with a caveat (body pitch, sensor mounts); an aim outside it is a warning |

## Overview

F-15a lets site managers edit a site's route graph, zones, docks and notes, and publish versions.
F-15b adds **points of interest**: the assets robots inspect, each at a route node, with the way
the robot points its sensors there.

*   **Placing POIs:** "Make POI" on any reachable route node, or add POIs from the node names
    robots already use ("pyro278", "leak3"). A POI has its own name, so an asset's name no longer
    depends on the node's.
*   **Aims:** each POI holds an ordered list of steps: tilt the robot's body, turn the gimbal,
    capture with these sensors. The editor checks every step against the sensor platform type's
    descriptor. A gimbal angle outside the confirmed ±60° can't be published; a body pitch outside
    the unconfirmed 0° to 34.4° nose-down is a warning. Each step shows on the map as a ray from
    the node, labelled "Field of view unknown".
*   **Versions:** POIs are drafted, validated, published, compared and rolled back with the rest of
    the Map (F-15a). A POI keeps its `poi_id` across versions and robot reviews, so later items
    can attach history to it.
*   **Captures:** a worker sweep links each verified capture to its POI once, by the strongest
    key the robot gave, and records why when it can't.
*   **Where it shows:** the live map draws published POIs as diamonds, with a table beside them.

POIs reach today's robots only through missions, which F-18 builds. F-15b puts nothing in the
robot's graph file; ADR-0057 gives F-18 the mapping from aim steps to legacy `measure` entries.

## The Problem

**There is no stable asset to inspect.** Today an asset exists only as a node name in the robot's
graph and as numbers in a mission written on the robot. Later items need a stable identity:
F-17 plans routes by selecting POIs and attaching inspection tasks; F-18 sends missions that stop
at POIs and report progress and skips; F-22 compares each value with the POI's own baseline (the
median of its last 10 runs); F-23 builds asset history and exports files under `<poi_id>`. Node
names can't carry that: site B uses three names twice, a robot review may delete a node, and a
re-map starts a new Map whose node ids mean nothing to the old one.

**The aims are locked in legacy missions.** Each `measure` step sets the gimbal (pan and tilt in
degrees) and, for the acoustic camera, the body pitch. They are typed on the robot per mission and
often reset to 0/0 after a capture. Site C's missions take two thermal captures at one node with
different pans. Nothing checks an angle against the hardware, and two missions can aim at the same
asset differently.

**Captures can't be tied to assets.** F-12 stores the robot's `poi_ref` as text. It can't be
joined to anything, and verified captures never change, so the link has to live beside them.

## Goals

1.  **A POI is one asset at one route node, with a stable identity.** A `poi_id` that belongs to
    one site; one append-only placement row per version (node, name, aim); at most one POI per
    node; POI names unique per Map version.
2.  **Aims on the POI, recorded in ADR-0057.** An ordered list of steps written against one sensor
    platform type and major version, in a fixed frame relative to the node's heading. Every route
    that visits the POI aims the same way.
3.  **Checked against what is known.** Gimbal angles outside the confirmed ±60° (inclusive) block
    publishing; a body pitch outside 0° to 34.4° nose-down warns; a slot the descriptor lacks
    blocks; a gimbal angle on a slot whose mount is unconfirmed warns.
4.  **Part of the F-15a workflow.** Draft, validation, publish, compare, rollback; robot reviews (a
    robot deleting or moving a POI's node is a conflict); the re-map gate counts POIs.
5.  **An editor that says what it does.** "Make POI" on a reachable node; "Add POIs from named
    nodes"; a properties panel with every angle labelled with its sign; a POI table; the sentence
    "Missions sent from the platform use this aim. Missions written on the robot don't."
6.  **The live map's POI layer**, published POIs only, with a table twin.
7.  **Captures linked to POIs.** A fixed `poi_ref` grammar handed to F-34, F-42 and the shim; one
    link row per verified capture; matching by exact lookups in a fixed order; unmatched captures
    shown with their reason.
8.  **Documents agree.** ADR-0057; notes on ADR-0053, ADR-0055 and ADR-0056; the architecture
    document, CLAUDE.md and the backlog updated, and their claude.ai originals.

## Non-Goals

*   **Inspection tasks** (sensor actions, parameters, analysis location) are F-17; thresholds F-22.
*   **Missions:** building, signing and sending them, `compileMeasure` and the robot's sign
    conversion are F-18 (F15b-R2). No POI data goes into the graph file (F15b-D9).
*   **Several POIs per node** (F15b-R3), until the owner or the edge team confirms a stop that
    inspects two assets.
*   **Re-attaching POIs after a re-map** (F15b-R4): a re-map ends POI identity until it is built.
*   **Linking skips** (F15b-R5): F-18, with PoiProgress and skip inference.
*   **A POI's own approach heading** or poses off the node: F-17 may add an approach heading and
    must then flag the POI's aims for review.
*   **A field-of-view wedge**, aims computed from mount poses, 3D target points.
*   **The robot dashboard's points-of-interest panel** and **the "mission targets a missing node"
    check**: F-18 (F15b-D11).
*   **POI tags** (F-17) and **POI history reads** (F-23).

## Backlog and architecture changes

| Item | Status | Where | Decision |
| --- | --- | --- | --- |
| Backlog: "POI placement with the inspection pose" | Changed: the POI stands at its node with the node's heading | Technical Plan §2 | F15b-D1 |
| Backlog and architecture: "field-of-view preview" | Changed: a ray labelled "Field of view unknown" | Technical Plan §3 | F15b-D7 |
| Backlog: "named route nodes become POI candidates, which a person confirms" | Met | Technical Plan §5 | — |
| Backlog: "a mission that targets nodes missing from the current graph is a validation case" | Moved to F-18 | Non-Goals | F15b-D11 |
| Backlog: "decide where the sensor aim lives, with its own ADR" | Met: on the POI, ADR-0057 | Technical Plan §3 | F15b-D2 |
| Backlog: "decide the robot-model body-pitch limits; the aim check" | Met: 0° to 34.4° nose-down, unconfirmed; confirmed limits block, unconfirmed warn | Technical Plan §4 | F15b-D10 |
| Backlog: "`captures.poi_ref` … a nullable resolved POI key and a reconciliation step" | Changed: a link table beside captures (captures never change) and a sweep | Technical Plan §7 | F15b-D6, R1 |
| Backlog: "Live map gains the POI layer" | Met | Technical Plan §6 | — |
| Backlog: "replaces F-10's empty state for the points of interest panel" | Moved to F-18 | Non-Goals | F15b-R5 |
| Architecture "Placing a POI": robot outline, heading arrow, aim point and height | Changed: node pose, joint angles relative to the node heading | Technical Plan §3 | F15b-D1, D2 |
| Architecture POI layer: "tasks" on the POI | Moved: inspection tasks to F-17 | Non-Goals | F15b-D3 |
| Architecture validation warning "POIs near zone edges" | Covered: a POI is its node, and F-15a already checks nodes against zones | — | — |

The replacement backlog text for F-15b is item 21 of the implementation plan.

## Open Questions

*   **Edge team:** which slots ride the gimbal (every mount in the descriptor is null); which way
    positive pan turns (the driver says "left to right", probably clockwise seen from above);
    which way positive tilt turns; whether the robot turns to the node's heading on arrival, and
    how closely; each sensor's field of view; whether the 34.4° body pitch is confirmed on the
    A2-W. Until answered, each dependent rule only warns (Risks).
*   **Owner:** whether any stop inspects two assets (F15b-R3); consent for reduced site B and
    mission fixtures. Until then, tests use sites A and C with synthetic POIs layered on them.

## Critical User Journeys (CUJs)

### CUJ 1: POIs from the robot's named nodes

*   **Given**: site C's Map is published (F-15a), and the tenant holds an A2-W inspection kit.
*   **When**: the site manager chooses "Add POIs from named nodes".
*   **Then**: a list shows the named nodes without a POI, except node 0 (the robot's recovery
    home) and docks; island nodes are listed as "Not reachable from node 0" and can't be ticked.
    The manager ticks nodes; each becomes a POI named after its node, with the warning "No aim
    yet". After publishing, the live map draws them as diamonds with a table beside them.

### CUJ 2: Aiming at an asset

*   **Given**: a draft with POI "Pump P-101" on node 6.
*   **When**: the manager writes two steps: pan −20°, tilt 0°, capture thermal; then pan 10°,
    tilt 0°, capture thermal and visual.
*   **Then**: two rays leave node 6, labelled "Field of view unknown". Each gimbal step shows the
    warning "The gimbal mount of this slot is unconfirmed". A pan of 70° shows the blocking
    finding "Pan 70° is outside the gimbal's −60° to 60°"; a body pitch of 40° nose-down shows a
    warning. The manager publishes.

### CUJ 3: A robot deletes a POI's node

*   **Given**: version 8 has POI "Kiln 1" on node 31; robot Q-03 was given version 8.
*   **When**: Q-03's changed graph comes back as a robot review in which node 31 is deleted.
*   **Then**: the review lists the conflict "Node 31 carries POI Kiln 1". Choosing the robot's
    version is refused with "Move or delete POI Kiln 1 first"; keeping the draft's keeps node 31.

### CUJ 4: A capture finds its POI

*   **Given**: version 9 has POI "Pump P-101" on node 6 of graph G; robot Q-03 was given version 9
    on Monday.
*   **When**: on Tuesday Q-03 uploads a verified thermal capture with `poi_ref` `node:G:6`.
*   **Then**: within a minute the sweep links it to Pump P-101 by "node in the version given to the
    robot", and the robot page's capture shows the POI. A capture with `poi_ref` `pyro278`, a
    name two nodes share in version 9, stays unlinked with the reason "Two nodes in version 9 are
    named pyro278".

### CUJ 5: A re-map leaves POIs behind

*   **Given**: the current Map has 12 POIs.
*   **When**: the manager imports a new point cloud.
*   **Then**: the re-map gate lists the 12 POIs among what stays behind. They stay on the old Map;
    POIs on the new Map get new identities.

## Technical Plan (Architecture)

### 1. Components and flow

```text
  Editor (console)                    api                          PostgreSQL
  POI layer, panel, table ──draft──▶  PUT draft (document.pois)    map_drafts.document
  rays, checks (shared)   ──publish▶  findingsOf: checks vs        map_publishes.rows.pois
                                      catalogue descriptors
                                                worker map.publish ─▶ map_pois (per version)
  Live map ◀──────────────────────── GET …/map-versions/{n}/pois

  Robot ──Ingest.Upload──▶ ingest ──▶ captures.poi_ref            (unchanged)
  worker loop (60 s) ──▶ app.poi_link_sweep(1000) ──▶ poi_links   (one row per capture)
```

POI rules live in the shared editor core (`packages/shared/src/maps/editor/`), which runs in the
browser and in the api, as F-15a's validator does. The descriptors the checks read come from the
sensor catalogue (F-11), for every sensor platform type the tenant holds a kit of.

### 2. Data model

> **Note from F-15d (2026-12-31; [ADR-0061](../adr/0061-poi-tasks.md), [F-15d design](F-15d-poi-tasks.md)):** POIs gained capture settings. `DocPoi` has a required `tasks` field (changed capture settings per capturing slot); `upgradeDocument` adds `tasks: {}` to a POI without it; `toRows` sends `tasks`; `app.map_pois` has a `tasks` column with `map_pois_tasks_need_type`, and `map_publish_commit` was replaced again to write it (migration `20270120100000_map_poi_tasks.sql`). `saveDraft` also refuses a POI without `tasks`, and settings for a slot no aim step captures, with `draft-outdated-editor`. `setAim` drops settings that no longer apply (a slot that stopped capturing, or another kit). Each slot of the platform-type view also carries `sensorType` and `action`, and `covered` now lives in `@humanagi/shared/sensors`. Compare counts a POI whose settings changed as "changed" and lists the settings; the publish audit gains `poi_settings_changed`; finding ids gain `poi:<uuid>:task:<slot>[:<param>]`; the POI panel gains a "Capture settings" group. The text below describes F-15b as built; it is otherwise unchanged.

**The draft document** (F15a-D24) gains a required `pois: DocPoi[]`:
`{ id, nodeId, name, sensorPlatformType: { id, major } | null, aim: AimStep[] }`. A stored draft,
a parked publish (a publish request waiting for its worker job) or a version without `pois` is
upgraded on read to `pois: []`. A save without `pois` comes from an editor older than F-15b and is
refused with `draft-outdated-editor` (409, "This editor is older than the draft. Reload the
page."), so an old tab can't erase POIs.

**`app.map_pois`** (new; append-only; forced RLS): one row per POI per version.

| Column | Type | Notes |
| --- | --- | --- |
| `tenant_id` | uuid | not null |
| `version_id` | uuid | not null; part of the foreign keys below |
| `poi_id` | uuid | not null |
| `site_id` | uuid | not null; the version's site, so a `poi_id` belongs to one site |
| `node_id` | integer | not null |
| `name` | text | not null, 1–200 characters |
| `sensor_platform_type_id` | text | null when the POI has no aim |
| `sensor_platform_type_major` | integer | null exactly when the id is null |
| `aim` | jsonb | not null, an array of at most 8 steps; `[]` when no aim |

Primary key `(tenant_id, version_id, poi_id)`; unique `(tenant_id, version_id, node_id)` (one POI
per node, F15b-R3; dropping this index allows several); unique `(tenant_id, version_id,
lower(name))`; foreign keys `(tenant_id, version_id)` → `map_versions` and `(tenant_id,
version_id, node_id)` → `route_nodes`; index `(tenant_id, poi_id)`. The append-only trigger is
F-15a's `app.maps_append_only`. A `poi_id` placed on one site is refused on another by the
publish commit (`poi_other_site`, below).

**`app.poi_links`** (new; insert-only; forced RLS): one row per verified capture.

| Column | Type | Notes |
| --- | --- | --- |
| `tenant_id` | uuid | not null |
| `capture_id` | uuid | not null; primary key with `tenant_id`; foreign key to `captures` |
| `site_id` | uuid | not null; the run's site |
| `poi_id` | uuid | null when unmatched |
| `version_id` | uuid | the version the rule used; null when none was found |
| `method` | text | `poi_id`, `node_given`, `node_current_then`, `none` |
| `reason` | text | a reason code (§7), null exactly when `poi_id` is set |
| `reason_detail` | jsonb | the code's parameters (a name, a version number) |
| `linked_at` | timestamptz | not null, default now() |

Primary key `(tenant_id, capture_id)`; index `(tenant_id, poi_id)`; foreign keys to `captures`
and `sites`. No UPDATE or DELETE grant, and a trigger refuses both. Captures stay unchanged.

### 3. The aim (F15b-D2, ADR-0057)

*   **Shape.** `AimStep = { bodyPitchDeg?: number, gimbal?: { panDeg, tiltDeg }, capture: string[] }`
    (slot names). Steps run in order; a step may only move (empty `capture`) or only capture.
    At most 8 steps.
*   **The stored frame**, fixed by ADR-0057 and never changed by a constant: angles relative to the
    robot standing at the node with the node's heading; pan positive turns clockwise seen from
    above; tilt positive looks up; body pitch positive is nose-down. The robot's own signs, which
    are open questions, are converted only when F-18 builds a mission.
*   **Body pitch** tilts the whole robot: it holds for the step's captures and later steps until a
    step sets it again. Levelling the body and resetting the gimbal after the POI are F-18's to
    decide when it builds missions; whether an aim change starts a new baseline is F-22's.
*   **Sensor platform type.** An aim names one type and major version, today
    `humanagi.a2w-inspection-kit` 1; the slots offered are that type's. A POI without an aim has
    none.
*   **Rays on the map.** Every step that captures draws a ray from the node at bearing node heading
    − pan (map yaw runs counter-clockwise), using the pan in force at that step (0° if no step has
    set one), 3 m long, in `text-secondary`; the selected POI's rays in `accent`. Each ray is
    labelled "Field of view unknown". No wedge is drawn (F15b-D7).

### 4. Checks (F15b-D10)

The shared validator adds these rules. Their ids follow F-15a's form (a rule plus one element):
`poi:<poi_id>` or `poi:<poi_id>:<step index>`.

| Rule | Severity | Message (example) |
| --- | --- | --- |
| `poi_unreachable`: the POI's node isn't connected to node 0 (as F-15a measures islands) | Blocks | "Kiln 1 is on a node not reachable from node 0" |
| `poi_name_repeated`: another POI in the draft has the same name (case ignored); reported on every POI with that name | Blocks | "Two POIs are named Pump P-101" |
| `aim_slot_unknown`: a step captures with a slot the sensor platform type lacks | Blocks | "Step 2 captures with 'lidar', which this kit doesn't have" |
| `aim_gimbal_limit`: a pan or tilt outside a gimbal limit (inclusive) | Blocks when the limit is confirmed, else Warning | "Pan 70° is outside the gimbal's −60° to 60°" |
| `aim_no_gimbal`: a step turns the gimbal on a type without one | Blocks | "This kit has no gimbal" |
| `aim_gimbal_mount`: a step turns the gimbal and captures with a slot whose `mount.parent` isn't the gimbal, or is unconfirmed | Warning | "The gimbal mount of this slot is unconfirmed" |
| `aim_body_pitch`: a body pitch outside the robot model's range, or on a model with no known range | Warning | "Body pitch 40° is outside 0° to 34.4° nose-down (unconfirmed)" |
| `poi_no_aim`: the POI has no aim | Warning | "No aim yet" |
| `poi_node_pose_changed`: the POI's node moved more than 0.5 m or turned more than 10° since the base version | Warning | "Node 31 turned 25° since version 8; check Kiln 1's aim" |

*   **Where limits come from.** For every sensor platform type the tenant holds a kit of, and every
    type a POI in the draft or its base names, the api reads the highest stored minor of
    `(id, major)` from the catalogue (`catalogueFor`, F-11). A
    gimbal limit is confirmed when the descriptor's `unconfirmed` list doesn't cover it. ADR-0015
    lets a minor version only widen, add or confirm, so a stored aim never becomes invalid within
    a major version, and no inheritance rule is needed.
*   **The gimbal** of a sensor platform type is its first actuator with `pan` and `tilt` axes; a
    step that turns the gimbal on a type without one is refused (`aim_slot_unknown`'s sibling
    `aim_no_gimbal`, Blocks: "This kit has no gimbal"). A gimbal limit listed as unconfirmed makes
    `aim_gimbal_limit` a warning instead of a block.
*   **Which slots ride the gimbal** comes from the descriptor's `mount.parent` (ADR-0015). Every
    mount is null today, so every gimbal step warns until the edge team confirms and a descriptor
    minor version sets `mount.parent` to the gimbal.
*   **Body pitch ranges** live in one cited table in the shared core, keyed by robot model:
    `A2-W: 0° to 34.4° nose-down, unconfirmed, source BODY_TILT_PLAN.md`. A sensor platform type
    applies the range of every model in its `robotModels`; a model missing from the table gives the
    warning "No known body pitch range". The table moves to `robot_models` when the robot specs
    (the open RobotModel question, CLAUDE.md §22) are confirmed.
*   **A POI whose type the tenant no longer holds** is checked against the catalogue all the same;
    the panel offers only held types for new aims.
*   **The api re-checks at publish** through `findingsOf`, which serves both the findings read and
    the publish, so the two never disagree and a stale browser can't publish a bad aim.

### 5. The editor (F-15a's canvas and panels)

*   **POI layer**: a 12 px diamond beside its node, `text-secondary` outline (no inspection result
    yet, CLAUDE.md §20.7); the selected POI in `accent`; visibility and lock as F-15a's layers.
*   **"Make POI"** on a selected node: refused on an island node ("This node isn't reachable from
    node 0") and on a node that already has a POI.
*   **"Add POIs from named nodes"**: the list of CUJ 1, computed from the draft each time; nothing
    is stored for unticked nodes. Ticked nodes become POIs named after the node.
*   **Properties panel**: name, node ("Move to node…"), sensor platform type, and the steps (add,
    remove, reorder; body pitch, pan, tilt, capture slots), each angle labelled with its sign
    ("+ turns right", "+ looks up", "+ nose down") and its findings beside it. The panel ends with
    "Missions sent from the platform use this aim. Missions written on the robot don't."
*   **POI table**: a tab beside Nodes, Edges, Zones and Notes: name, node, steps, findings.
*   **Deleting a node that carries a POI** is refused: "Move or delete POI Kiln 1 first".

### 6. Versions, robot reviews, re-map, live map

*   **Publish** (F-15a design §8) puts `pois` in the publish's `rows` (§2's columns, snake case).
    `map_publish_commit` inserts the placements; the foreign key refuses a placement on a missing
    node, and a `poi_id` already placed on another site fails the publish with the new reason
    `poi_other_site`. The publish audit details gain `pois_added`, `pois_changed` and
    `pois_removed`.
*   **Compare** reports `poi:<poi_id>` changes: added, removed, moved to another node, name or aim
    changed. Robot reviews compare only what a robot's file carries (F-15a's `robotFields` mode),
    and a robot's file has no POIs, so that mode reports no `poi:` changes. **Rollback** loads a version's POIs into the draft with the rest.
*   **POI-only publishes** make a new version whose graph file differs from the previous one only
    in its stamp (`humanagi.version_id`). A robot given the previous version runs the same graph;
    F-15b doesn't mark that (Future Improvements).
*   **Robot reviews** (F-15a design §10) gain two conflicts: the robot deleted a node that carries a
    POI in the draft (`poi_node_deleted`), and the robot moved such a node more than 0.5 m or
    turned it more than 10° (`poi_node_moved`). Choosing the robot's version of a deleted node is
    refused while a POI is on it. A draft node renumbered by a collision keeps its POI.
*   **Re-map** (the re-map gate, F-15a design §12). `app.map_editor_checks` counts the current
    version's POIs with its zones, docks and notes; `remapConfirmed.pois` carries the confirmed
    count; a request without `pois` while POIs exist is unconfirmed. POIs stay on the replaced Map
    (F15b-R4).
*   **Live map.** `useLiveMap` reads `GET …/map-versions/{n}/pois`; MapView draws the diamonds with
    labels on hover and selection; the "Map layers" table gains a POIs tab. Aims are not drawn on
    the live map.

### 7. Linking captures (F15b-D6, R1)

*   **The `poi_ref` grammar**, documented in `packages/shared/src/manifest/` and handed to F-34,
    F-42 and the shim. A text is classified by regular expression before any cast, so no robot
    text can make the sweep fail:
    *   `poi:<uuid>`, matching `^poi:([0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12})$`: a
        platform POI (what F-18's missions write);
    *   `node:<n>` or `node:<graph_id>:<n>`, matching `^node:(?:(.+):)?([0-9]{1,9})$`: a route
        node; the graph id, if present, is everything before the last colon, compared as text;
    *   any other text, including `poi:abc` or `node:99999999999`: a label (today's node names).
*   **The sweep.** A worker loop calls `app.poi_link_sweep(1000)` every 60 seconds, as F-13's
    `maps.imports_sweep` does. The function (SECURITY DEFINER, an advisory lock, tenant settings
    saved and restored as `map_imports_sweep` does) visits each tenant, takes at most 1,000
    verified captures without a link row, oldest first, and inserts one link each. A link is
    written once: no rule depends on later edits, because the current version is never used. The
    rest wait for the next tick.
*   **The rules, in order.** The run's site is `mission_runs.site_id`. `method` records the rule
    that ran, matched or not; `version_id` is the version it used, null exactly when the reason is
    `poi_unknown`, `no_poi_ref` or `no_version`.
    1.  `poi:<uuid>`: a placement of that `poi_id` at the run's site exists → linked
        (`poi_id`), with the newest version that places it. Otherwise `poi_unknown`.
    2.  `node:…`: **the version** is the one of the newest handover (either kind, export or
        accepted review) with the capture's robot, the run's site and `created_at <= captured_at`
        (`node_given`); without one, the site's version current at `captured_at` from
        `site_map_periods` (`node_current_then`); without either, `no_version`. With a graph id,
        that version's Map must have `robot_graph_id` equal to it (compared as lower-case text);
        a different or missing graph id gives `graph_mismatch`. The POI on node n in that version
        → linked; no POI there → `no_poi_at_node`.
    3.  A label: the same version choice (`node_given` or `node_current_then`); a node of that
        version whose name equals the label (case ignored) → its POI. No such node →
        `no_node_named`; several → `name_repeated`; the node has no POI → `no_poi_at_node`.
    4.  No `poi_ref`: `none` with `no_poi_ref`.
*   **Reason codes and their text** (rendered by the console from `reason` and `reason_detail`):
    `poi_unknown` "No POI with this id at this site"; `graph_mismatch` "The robot's graph isn't
    this site's map"; `no_poi_at_node` "Node {n} has no POI in version {v}"; `no_node_named` "No
    node in version {v} is named {label}"; `name_repeated` "Two nodes in version {v} are named
    {label}"; `no_poi_ref` "The robot gave no place"; `no_version` "No map version at the capture's
    time".
*   **Reads.** The robot captures read (F-12) gains `linkedPoi: { id, name, method } | null` and
    `poiReason: { code, detail: { n?, v?, label? } } | null`; both are null while no link row
    exists, and the console then shows the robot's text from the existing `poi` field, which stays.

### 8. API

All routes under `/v1/sites/{siteId}`.

| Route | Change |
| --- | --- |
| `GET /map-versions/{n}/pois` | New (`fleet.view`): `{ items: [{ poiId, nodeId, name, sensorPlatformType: { id, major } \| null, aim }] }`; 404 when the version isn't the site's |
| `GET /sensor-platform-types` | New (`maps.manage`): `{ items: [{ id, major, version, held, slots: [{ slot, mountParent, mountConfirmed }], gimbal: { id, pan: { minDeg, maxDeg, confirmed }, tilt: { minDeg, maxDeg, confirmed } } \| null, robotModels }] }` for the types the tenant holds kits of, plus those named by `?ids=` (`id@major`, comma-separated) |
| `GET /map-versions/{n}` | Additive: `poiCount` |
| `PUT /maps/{mapId}/draft` | Additive: document `pois` (required); 409 `draft-outdated-editor` when absent |
| `GET /map-versions/{n}/compare/{m}` | Additive: `poi:` changes |
| `POST /map-imports` | Additive: `remapConfirmed.pois` |
| `GET /robots/{robotId}/captures` | Additive: `linkedPoi`, `poiReason` (TP §7) |

Audit: publish details gain the three POI counts; `maps.remap.confirmed` gains `pois`. Linking is
derived data written by a system sweep, so it writes no audit rows; each tick logs one line with
counts per method.

### 9. Security and isolation

`map_pois` and `poi_links` carry `tenant_id`, forced RLS policies naming `humanagi_tenant_rw`,
`humanagi_worker_rw` and `humanagi_owner`, and composite tenant foreign keys. The sweep runs as
the schema owner under each tenant in turn, as `map_imports_sweep` does, so it needs no new read
grants on captures or handovers; it is granted to the worker's login `humanagi_worker` only.
Tests: a `poi_id` from another site is refused at publish; a label naming a node of another
tenant's site links nothing.

### 10. Rollout

One forward-only migration adds the tables, grants, `map_editor_checks`, `map_publish_commit` and
the sweep function. Drafts and versions without `pois` read as empty. No existing row changes.

### 11. Phases

| Phase | Content |
| --- | --- |
| P1 | Migration, shared core (document, aim, checks), api reads and draft/publish changes |
| P2 | Editor: POI layer, tools, panel, table, rays; robot-review and re-map additions |
| P3 | The sweep loop and captures read; live map layer |
| P4 | ADR-0057, documents, backlog; build notes; drift report |

## Decisions

The author made F15b-D1 to D3 before the brainstorm review, D4 to D8 after it (2026-12-26),
D9 to D11 while drafting, and R1 to R5 after the design review (2026-12-27). Section numbers in
the Where column refer to this design's Technical Plan (TP).

| ID | Decision | Where |
| --- | --- | --- |
| F15b-D1 | A POI is tied to a route node; its position and stop heading are the node's | TP §2, §3 |
| F15b-D2 | The aim lives on the POI, not on an inspection task (ADR-0057) | TP §3 |
| F15b-D3 | Inspection tasks belong to F-17, thresholds to F-22 | Non-Goals |
| F15b-D4 | An aim is an ordered list of steps (body pitch, gimbal, captures). *Changed by R3:* one POI per node | TP §3 |
| F15b-D5 | Identity is a stable `poi_id` on append-only placement rows; no identity table | TP §2 |
| F15b-D6 | Captures are linked: a fixed `poi_ref` grammar, a link table beside captures, exact rules in order; `ingest` unchanged. *Changed by R1 and R5* | TP §7 |
| F15b-D7 | A ray labelled "Field of view unknown", no wedge, until descriptors carry a sourced field of view | TP §3 |
| F15b-D8 | The robot dashboard's POI panel moves to F-18 | Non-Goals |
| F15b-D9 | No POI data in the generated graph file | Non-Goals |
| F15b-D10 | Confirmed limits block, unconfirmed limits warn; body pitch ranges in one cited table per robot model | TP §4 |
| F15b-D11 | The "mission targets a missing node" check moves to F-18, where missions are compiled against a pinned version | Non-Goals |
| F15b-R1 | Each capture is linked once by a sweep; no link history | TP §7 |
| F15b-R2 | `compileMeasure` and the robot sign conversion move to F-18; ADR-0057 carries the step-to-`measure` mapping | Non-Goals |
| F15b-R3 | One POI per node, by a constraint that can be dropped | TP §2 |
| F15b-R4 | Re-attach after a re-map is deferred | TP §6 |
| F15b-R5 | Skips are linked in F-18 | Non-Goals |

## Alternatives Considered

### A flag on the route node instead of a POI row

*   **Pros**: no new table; a named node already acts as a POI in legacy missions.
*   **Cons**: dies with the node in a robot review; ties the asset's name to a node name that
    repeats (site B).
*   **Reason for Rejection**: Rejected by author (F15b-D5): history needs an identity that
    outlives the node.

### An identity table for `poi_id`

*   **Pros**: one row per asset; a database guarantee that an id belongs to one site.
*   **Cons**: a second place for a POI's facts; F-15a's zones keep a stable `zone_id` without one.
*   **Reason for Rejection**: Rejected by author (F15b-D5): a `site_id` on placements and a
    refusal at publish give the same guarantee.

### Several POIs per node

*   **Pros**: one asset each when a stop inspects two.
*   **Cons**: no stop in the inputs is known to inspect two assets; a `node:<n>` capture becomes
    ambiguous.
*   **Reason for Rejection**: Rejected by author for now (F15b-R3): a droppable constraint keeps
    the option.

### One aim per sensor slot

*   **Pros**: one pan and tilt per sensor.
*   **Cons**: site C's missions take two thermal captures at one node with different pans; body
    pitch moves the whole robot.
*   **Reason for Rejection**: Rejected by author (F15b-D4).

### A link history with re-linking after publishes

*   **Pros**: a link could follow a later correction.
*   **Cons**: no rule depends on later edits (the current version is never used), so results never
    change; a history, publish triggers and re-reads add machinery for nothing.
*   **Reason for Rejection**: Rejected by author (F15b-R1).

### Writing the resolved POI onto `captures`

*   **Pros**: one join for every read.
*   **Cons**: verified captures can't change (F-12's trigger, asserted by a test).
*   **Reason for Rejection**: Rejected by author (F15b-D6): a link table beside captures.

### Matching against the current version, or on POI names

*   **Pros**: simplest lookup.
*   **Cons**: the current version re-points history after every edit or re-map; robots write node
    names, not POI names, so a POI rename would break matching.
*   **Reason for Rejection**: Rejected by author (F15b-D6): the version given to the robot, else
    the version current at the capture's time, and node names.

### Waiting for F-18 to link captures

*   **Pros**: missions make robots echo `poi:<uuid>`, so linking becomes a lookup.
*   **Cons**: captures from the shim and legacy robots stay unlinked until then, and F-34, F-42 and
    the shim have no grammar to write to.
*   **Reason for Rejection**: Rejected by author (F15b-D6).

### Matching at ingest

*   **Pros**: a link exists as soon as a capture is verified.
*   **Cons**: `ingest` would need read access to maps and handovers (an ADR-0037 note); a POI
    placed later would still need another pass.
*   **Reason for Rejection**: Rejected by author (F15b-D6): one sweep covers both.

### A field-of-view wedge

*   **Pros**: shows what the camera sees, as the architecture describes.
*   **Cons**: no descriptor has a field of view; the one value in the inputs (thermal, 29°) depends
    on the lens; mounts are null.
*   **Reason for Rejection**: Rejected by author (F15b-D7): inputs, not inventions (CLAUDE.md §5.2).

### POI data in the generated graph file

*   **Pros**: one file to copy to the robot.
*   **Cons**: nothing on the robot reads it; robot edits would return it through reviews.
*   **Reason for Rejection**: Rejected by author (F15b-D9).

## Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| The pan or tilt sign is the opposite of what the stored frame assumes | The stored frame is fixed (TP §3); only F-18's conversion changes when the edge team answers; rays would show mirrored until then, labelled |
| The robot doesn't turn to the node's heading on arrival | Open question; rays are labelled; aims are relative to the node heading, so F-18 can add a turn step if needed |
| Every gimbal step warns, because mounts are null | One descriptor minor version setting `mount.parent` clears the warnings (TP §4) |
| A handover is an export, not proof the robot loaded the file | F-15a's risk row; the link records which rule and version it used, so a wrong link can be traced |
| Robot clock skew near a handover places a capture in the wrong version | The link records `version_id`; a later correction path, if needed, is a new link table rule, not an update |
| Captures at nodes the robot added itself never link | `no_poi_at_node`, shown with the capture; the robot review brings the node into the draft, where a POI can be placed |
| A node moved or turned in the editor re-points its POI's aim | `poi_node_pose_changed` warns (TP §4) |
| F-20's analysis relay runs before a capture is linked | F-20 and F-22 read the link when it exists; the sweep runs every 60 s; F-20's design decides whether to wait for it |
| A re-map ends POI identity | Stated in Non-Goals and in the re-map gate's list (F15b-R4) |

## Non-Functional Requirements

*   **Security:** TP §9. No new outbound access, no secrets.
*   **Performance:** the POI validator rules run on every edit. A bench (`poi.bench.test.ts`)
    validates site A with one POI per named node (26) of 8 steps and asserts a median under 50 ms
    over 50 runs. One sweep tick links at most 1,000 captures per tenant (the Verification Plan
    measures a larger call).
*   **Rollout:** TP §10.

## Build notes

*   **P1 (2026-12-27).**
    *   **Linking runs in one SQL function.** `app.poi_link_sweep` classifies each `poi_ref` by
        regular expression and resolves it in SQL, so no robot text can raise inside the sweep; the
        `poi:` match uses its 36-character UUID form only.
    *   **The api image carries `packages/db` as a copied dependency:** a change to the audit
        schemas needs `docker compose build api` (and `api-test`, which `pnpm test:db` builds)
        before the stack sees it.
    *   **Measurements:** the validation bench (site A, 25 POIs of 8 steps, POI rules included)
        passes under its 50 ms median; `app.poi_link_sweep(10000)` over 10,000 captures of one
        tenant passes under 10 s on the dev stack.
    *   **Tests** sit where the plan put them, with `poi-links.int.test.ts` written in P1 as
        planned; the cross-tenant case uses a node name that only tenant B's map has.

*   **P2 (2026-12-27).**
    *   **The editor** gains the POI layer (diamonds beside their node, rays per capture step),
        the "Make POI" tool, the POI tab, the POI panel and "Add POIs from named nodes"; the
        base document reads the base version's POIs; the review panel words the two POI
        conflicts.
    *   **The stack spec covers CUJ 1 only:** the dev stack's sensor catalogue is empty unless a
        test seeds it, so the Playwright tenant holds no kit and "Add step" stays disabled there.
        Aims (CUJ 2) are covered by the component tests and `pois.maps.test.ts`, which seeds the
        launch descriptors.
    *   **Bundle:** the editor's chunk is 465 KiB gzip, within its 480 KiB override.

*   **P3 (2026-12-27).**
    *   **The loop** `maps.poi_links` (60 s, 50 s timeout) runs in every install, after the job
        loops; each tick logs `{linked, unmatched}` counts per method and reason.
    *   **The captures read** left-joins `poi_links` and the POI's name in the link's version;
        `routes/captures.ts` maps a row with no link to both fields null, a linked row to
        `linkedPoi`, and an unmatched row to `poiReason` (detail keys `n`, `v`, `label` only).
        The card's image alt text uses the POI's name when linked.
    *   **The live map** selects a POI by click (a second click clears it) without touching the
        robot selection; a POI whose node isn't in the graph read is left out of the layer.
    *   **The stack test** waits up to 75 s for the real loop to link CUJ 4's capture (`node:<graph
        id>:6` when the Map has a graph id) and to give `pyro278` its `no_node_named` reason.

*   **P4 (2026-12-27).** ADR-0057 written; notes on ADR-0053, ADR-0055 and ADR-0056; the
    architecture document (POI layer row, "Placing a POI", validation, MapPoi and PoiLink), CLAUDE.md
    (§9, §11, §15, §20.7, the ADR list) and `MapMarkers.md` updated in the repository and in their
    claude.ai originals; the backlog entry rewritten as built, with items moved into F-17, F-18,
    F-22, F-34 and F-42.

## Future Improvements

*   **A field-of-view wedge** once descriptors carry sourced fields of view and confirmed mounts.
*   **3D target points** beside the joint angles, so an aim survives a node turn and a different kit.
*   **Re-attaching POIs after a re-map**, with a node picker for every left-behind POI.
*   **Several POIs per node**, by dropping the unique index, once a two-asset stop is confirmed.
*   **"Same graph as version N"** for POI-only publishes, from a content hash that also blanks the
    stamp's `version_id` (the canonical hash keeps it).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Each phase ends with `pnpm lint`, `pnpm typecheck`, `pnpm test` and the phase's exit checks
("Exit checks" below each phase heading). New tables follow CLAUDE.md §5.3 (tenant id, forced
RLS, indexes, cross-tenant test). "TP §n" is this design's Technical Plan.

### Phase P1: data model, shared core, api

Exit checks: `pnpm test:db`, `pnpm test:maps`, `pnpm check:migrations`,
`pnpm check:audit-migrations`, `pnpm --filter @humanagi/api openapi:update` (no diff left).

#### 1. `db/migrations/20270112100000_map_pois.sql` (Create)

*   **Type / Scope**: SQL migration (dbmate, forward-only). The replaced `map_publish_commit`
    keeps its `app.audit_append` call (base: `20270101100000_map_editor.sql`), marked
    `-- audit-reviewed: F-15b the succeeded outcome of a map publish, unchanged`; nothing else in
    the migration touches `app.audit_*`.
*   **Proposed Changes**:
    *   `app.map_pois` and `app.poi_links` with the columns, keys, indexes and triggers of TP §2;
        both refuse UPDATE and DELETE with the trigger function `app.maps_append_only`. Forced RLS
        with `tenant_isolation` policies: `map_pois` names `humanagi_tenant_rw`,
        `humanagi_worker_rw` and `humanagi_owner`; `poi_links` names `humanagi_tenant_rw` and
        `humanagi_owner` (only the owner-run sweep writes it).
    *   Grants: `humanagi_tenant_rw` SELECT on both; `humanagi_worker_rw` SELECT and INSERT on
        `map_pois` (the publish commit runs as the worker under the tenant, as for `map_zones`).
    *   `app.map_publish_commit` replaced: inserts `map_pois` from `rows -> 'pois'`
        (`jsonb_to_recordset` with `poi_id uuid, node_id integer, name text,
        sensor_platform_type_id text, sensor_platform_type_major integer, aim jsonb`), the
        version's `site_id` filled in, right after the `route_nodes` insert. The `poi_other_site`
        check runs right after the existing `map_changed` check, before anything is written
        (before `UPDATE app.site_maps SET next_version`): a `poi_id` that already has a placement
        on another site fails the publish there. The CHECK `map_publishes_failure_reason_check`
        is dropped and recreated with `poi_other_site` added.
    *   `app.map_editor_checks` replaced: the current version's POI count joins zones, docks and
        notes in `remap_unconfirmed` and `remap_counts_changed` (base:
        `20270108100000_map_robot_reviews.sql`); `p_remap ->> 'pois'` absent while POIs exist is
        unconfirmed.
    *   `app.poi_link_sweep(p_limit integer) RETURNS jsonb`.
        *   Properties: SECURITY DEFINER; a transaction advisory lock on
            `hashtextextended('humanagi.maps.poi-link-sweep', 0)` (busy → `{"skipped": true}`); the
            six `app.*` settings (tenant, request, actor kind, actor id, on behalf of, person)
            saved and restored as `app.map_imports_sweep` does, with the actor kind `system`.
        *   Algorithm: for each tenant, at most `p_limit` verified captures without a `poi_links`
            row, oldest `verified_at` first; each classified by TP §7's regular expressions,
            resolved by its rules, and inserted.
        *   Returns `{ "linked": { <method>: count }, "unmatched": { <reason>: count } }`:
            `linked` counts rows with `poi_id` set, `unmatched` rows without.
        *   `GRANT EXECUTE … TO humanagi_worker` (the worker's login role, as for
            `app.map_imports_sweep`; not the `_rw` group).
        *   A partial index `captures (tenant_id, verified_at) WHERE state = 'verified'` serves
            the sweep.
*   **Why**: F15b-D5, D6, R1, R3.

#### 2. `packages/db/src/audit/actions.ts`, `actions.json` (Modify)

*   **Proposed Changes**: `maps.publish.requested` (one action with stages requested,
    succeeded, failed) gains optional `pois_added`, `pois_changed`, `pois_removed` (integers ≥ 0),
    written at the requested stage; `maps.remap.confirmed` gains optional
    `pois` (`Type.Optional(ZoneCount)`, so imports that send none still pass); `MapFailureReason` gains `poi_other_site`. Regenerate `actions.json`
    (`pnpm --filter @humanagi/db gen:actions`).

#### 3. `packages/shared/src/maps/editor/document.ts` (Modify)

*   **Proposed Changes**:
    *   `DocPoi`, `AimStep` types; `MapDocument.pois` (required in the schema).
    *   The `pois` schema fragment: `id` a UUID; `nodeId` an integer ≥ 0; `name` 1–200
        characters; `sensorPlatformType` null or `{ id, major }`; `aim` at most 8 steps, each
        with `capture` slot names matching `^[a-z][a-z0-9_]{0,63}$`, `bodyPitchDeg` and the gimbal
        angles finite numbers between −180 and 180; a non-empty `aim` needs a type.
    *   `upgradeDocument(doc)` adds `pois: []` when absent; `fromVersion(graph, layers)` takes
        `layers.pois` (placements as read, mapped `poiId` → `id`); `fromRouteRows` returns
        `pois: []`; `toRows` emits `pois` with TP §2's snake-case fields.

#### 4. `packages/shared/src/maps/editor/poi.ts` (Create)

*   **Proposed Changes**:
    *   `SensorPlatformTypeView` (as the `GET /sensor-platform-types` item).
    *   `BODY_PITCH_RANGES`: one row per robot model with its range, confirmation and source
        file, as TP §4 gives.
    *   `rayBearing(nodeYawRad, panDeg): number` returns radians: node yaw − pan in radians.
    *   `poiFindings(doc, base | null, types)`: the rules, ids and messages of TP §4;
        `poi_node_pose_changed` is skipped when `base` is null.
    *   `poiCandidates(doc)`: named nodes without a POI, node 0 and docks excluded, island nodes
        marked.
    *   Edits, each returning a new document or throwing `EditRefused`:
        `makePoi(doc, nodeId, id)` (name = the node's name, or `"Node <id>"`; no type; empty aim;
        refused on an island node or a node that has a POI); `movePoi(doc, id, nodeId)` (refused
        onto an occupied or island node); `renamePoi(doc, id, name)`; `deletePoi(doc, id)`;
        `setAim(doc, id, type | null, steps)` (an empty `steps` clears the type).

#### 5. `packages/shared/src/maps/editor/validate.ts`, `compare.ts`, `edit.ts`, `index.ts`, `validators.gen.ts` (Modify)

*   **Proposed Changes**:
    *   `Rule` gains the nine rules of TP §4; `validate(doc, base?, types?)` calls `poiFindings`
        when types are given (`base` null when absent).
    *   `compare` emits `poi:<id>` changes only when `robotFields` is false (robot files carry no
        POIs).
    *   `threeWay` emits the `poi_node_deleted` and `poi_node_moved` conflicts, using the constants
        `POI_NODE_MOVE_M = 0.5` and `POI_NODE_TURN_DEG = 10` shared with the warning; on a node that
        also has a `both_changed` or `deleted_but_connected` conflict, the POI conflict is listed
        in its place.
    *   `deleteNode` refuses a node carrying a POI (`EditRefused`).
    *   `index.ts` exports the new types and functions of items 3 and 4.
    *   Regenerate the validator: `pnpm --filter @humanagi/shared gen:validators`.

#### 6. `packages/shared/src/manifest/index.ts` (Modify)

*   **Proposed Changes**: the `poi_ref` grammar documented beside the `poi` fields; no parser in
    TypeScript (linking runs in SQL).

#### 7. Shared-core tests (Create, Modify)

*   **Files**: `poi.test.ts` and `poi.bench.test.ts` (Create); `validate.test.ts`,
    `compare.test.ts`, `edit.test.ts`, `validators.test.ts`, `generate.test.ts` and
    `test-support.ts` (Modify: documents gain `pois: []`; robot documents carry none).
*   **Cases**: each rule of TP §4 with its id and message; the gimbal limit inclusive at ±60° and
    blocking at 60.1°; a confirmed limit (no `unconfirmed` entry) blocks and an unconfirmed mount
    warns; body pitch 34.4° passes, 34.5° warns, −1° warns; a model missing from the table warns;
    candidates on site A (island nodes marked) and site C (node 0, docks excluded);
    `poi_node_pose_changed` at 0.49 m / 9.9° (silent) and 0.51 m / 10.1° (warns), and skipped
    without a base; the same boundaries for `poi_node_moved`; `deleteNode` refused; compare
    reports each POI change kind, and none in `robotFields` mode; each edit's refusals; a gimbal
    step on a type without a gimbal; an unconfirmed gimbal limit warns; a document without `pois`
    upgrades; the schema refuses each malformed `pois` case.
*   **Fixture**: `packages/shared/fixtures/synthetic/maps/f15b-site-{a,c}-pois.json` (Create),
    each a JSON array of `DocPoi` with a leading `"//"` key saying the data is synthetic
    (CLAUDE.md §5.2): POIs and aims layered on the real sites A and C, as F15a-D22 allowed for
    zones.

#### 8. `services/api/src/db/sensor-catalogue.ts` (Create); `services/api/src/routes/sensor-kits.ts` (Modify)

*   **Proposed Changes**: `catalogueFor` and `covered` move to the new module, unchanged; new
    `sensorPlatformTypes(q, extra)`: the types the tenant holds kits of (the `(id, major)` of every
    `app.sensor_platform_assignments` row with `withdrawn_at IS NULL`) plus the `extra` refs,
    through `catalogueFor`, mapped to `SensorPlatformTypeView` (`held` per type; slot mounts from
    `slots[].mount.parent`; the gimbal as TP §4 picks it; confirmation from `unconfirmed` via
    `covered`).

#### 9. `services/api/src/db/map-editor.ts`, `services/api/src/db/maps.ts` (Modify)

*   **Proposed Changes**:
    *   `draftRow` (and so `view`) and `versionDocument` apply `upgradeDocument`;
        `versionDocument` reads `map_pois`.
    *   `saveDraft` refuses a document without `pois` (`draft-outdated-editor`) before the schema
        check, then refuses with `validation`, like its node and edge checks: a POI on a node not
        in the document, two POIs on one node, a repeated POI id.
    *   `findingsOf` calls `sensorPlatformTypes(q, refs)` once, `refs` being the types the draft
        and its base name, and passes the result to `validate` for both.
    *   `requestPublish` puts `pois` in `rows`, and in its audit details the counts of POIs added,
        changed and removed against the draft's base version.
    *   New `versionPois(q, siteId, n)`; `versionDetail` adds `poiCount`.
    *   `RemapConfirmed` gains `pois`, and `recordImport` writes it into the
        `maps.remap.confirmed` details.

#### 10. `services/api/src/db/robot-reviews.ts`, `services/api/src/routes/robot-review-schemas.ts` (Modify)

*   **Proposed Changes**: the conflict reasons gain `poi_node_deleted` and `poi_node_moved`.
    `acceptReview` refuses to choose the robot's version of a deleted node that carries a POI,
    before `applyChange` runs: the existing 422 `review-refused` with the reason `poi_on_node`.
    Its private `renumber` also rewrites `pois[].nodeId`, so a renumbered draft node keeps its
    POI (tested in `reviews.maps.test.ts`).

#### 11. `services/api/src/routes/pois.ts`, `poi-schemas.ts`, `map-editor-schemas.ts`, `map-schemas.ts`, `maps.ts`, `server.ts`, `plugins/problem.ts` (Create, Modify)

*   **Proposed Changes**: the routes and schemas of TP §8 (the two new reads in `pois.ts`, beside
    the version-layer reads, because they serve the live map as well as the editor); problem type
    `draft-outdated-editor` (409); `remapConfirmed.pois` (integer ≥ 0, optional); the OpenAPI
    snapshot `services/api/openapi/v1.json` regenerated.

#### 12. api tests (Create, Modify)

*   **Files**:
    *   `test/db/map-editor.int.test.ts` (Modify): placements inserted; a missing node refused by
        the foreign key; `poi_other_site` leaves no version row behind; F-15a's column-copy test
        (every column of the previous version carried into the next) covers `map_pois`; the
        re-map gate counts POIs and treats an absent count as unconfirmed.
    *   `test/db/pois.int.test.ts` (Create): append-only and insert-only triggers; cross-tenant
        and cross-site reads; one POI per node.
    *   `test/db/poi-links.int.test.ts` (Create): every case of item 18, against the SQL sweep, in
        this phase with the function.
    *   `test/db/cross-tenant.int.test.ts` and `test/db/catalog.int.test.ts` (Modify):
        `map_pois` in `WORKER_TABLES`; the grants of both tables; `poi_link_sweep` among the
        definer functions.
    *   `test/auth/sessions.int.test.ts` (Modify): matrix rows for the two new reads, and the draft
        body with `pois`.
    *   `services/api/src/db/sensor-catalogue.test.ts` (Create): held and extra types, the gimbal
        pick, mount confirmation.
    *   `test/maps/pois.maps.test.ts` (Create): CUJ 1 and CUJ 2 through the api; an old editor's
        save refused; a malformed draft refused at save; CUJ 3's refused accept; a withdrawn kit's
        POIs still checked; `poiCount`.

### Phase P2: the editor

Exit checks: `pnpm test:e2e`, `pnpm test:stack`.

#### 13. `apps/console/src/pages/maps/editor/PoiPanel.tsx`, `PoiTable.tsx`, `AddPoisDialog.tsx` (Create)

*   **Proposed Changes**: TP §5: the panel with sign-labelled inputs, findings beside their fields
    and the closing sentence; the table; the candidate dialog.

#### 14. `apps/console/src/pages/maps/editor/EditorPage.tsx`, `EditorCanvas.tsx`, `editor-api.ts`, `use-draft.ts`, `ReviewPanel.tsx`, `ComparePanel.tsx`, `tools/select.ts` (Modify)

*   **Proposed Changes**: the POI layer and rays; "Make POI"; the POI tab; the
    `GET /sensor-platform-types` call; `pois` sent on every save and a reload on
    `draft-outdated-editor`; `baseDocument` in `use-draft.ts` also reads
    `GET …/map-versions/{n}/pois` (new `editorApi.pois`) and passes it to `fromVersion`; the review
    conflicts as "Node 31 carries POI Kiln 1" and "Node 31 moved 0.8 m; it carries POI Kiln 1";
    `poi:` changes in the compare panel.

#### 15. `apps/console/src/pages/maps/ImportDialog.tsx`, `MapsPage.tsx`, `maps-api.ts` (Modify)

*   **Proposed Changes**: the re-map gate's count includes POIs (from `poiCount`) and sends
    `pois`; the POI count on a version; reason text for `poi_other_site`.

#### 16. Console tests (Create, Modify)

*   **Files**: `PoiPanel.test.tsx`, `PoiTable.test.tsx`, `AddPoisDialog.test.tsx`,
    `ComparePanel.test.tsx` (Create); `EditorCanvas.test.tsx`, `EditorPage.test.tsx`,
    `ReviewPanel.test.tsx`, `ImportDialog.test.tsx`, `MapsPage.test.tsx` (Modify: documents gain
    `pois`). Each component test runs the axe-core check in the light and dark themes.
    `apps/console/e2e/fleet/map-editor.spec.ts` gains CUJ 1 and CUJ 2.

### Phase P3: linking and the live map

Exit checks: `pnpm test:worker`, `pnpm test:db`, `pnpm test:maps`, `pnpm test:stack`,
`uv run ruff check` and `uv run mypy src` in `workers/worker`.

#### 17. `workers/worker/src/humanagi_worker/maps/poi_links.py`, `workers/worker/src/humanagi_worker/loops.py` (Create, Modify)

*   **Proposed Changes**: `Loop("maps.poi_links", 60, run, 50)` (name, interval in seconds, tick,
    timeout in seconds) whose tick runs `SELECT app.poi_link_sweep(1000)` and returns its counts
    as the tick summary, which `tick_logger` logs; appended in `build_loops` unconditionally,
    after `jobs.stats` (unlike `maps.imports_sweep`, it needs no object store).

#### 18. Linking tests (Create)

*   **Files**: `workers/worker/tests/maps/test_poi_links.py` (Create: the loop, with the fakes);
    `workers/worker/tests/test_loops.py` (Modify: the loop set gains `maps.poi_links`); a stack
    test in `services/api/test/maps/pois.maps.test.ts` that waits for the real loop to link CUJ
    4's capture. The SQL cases below run in `test/db/poi-links.int.test.ts`, written in P1.
*   **Cases**: each rule, method and reason code; the given version preferred over the version
    current then; a handover after the capture ignored; a handover at another site ignored (a
    robot that moved sites); a graph id of another Map, and a Map without a graph id;
    `node:a:b:3` parsed as graph id `a:b`; `poi:abc` and `node:99999999999` treated as labels
    while the other captures in the same tick still link; a label two nodes share; only verified
    captures; a capture linked once (a second sweep inserts nothing); the 1,000 cap (1,001
    captures take two ticks); a label naming another tenant's node links nothing.

#### 19. `services/api/src/db/captures.ts`, `services/api/src/routes/captures.ts`, `services/api/src/routes/robot-schemas.ts`, `apps/console/src/pages/robot/capture-api.ts`, `CapturePanel.tsx`, `packages/design-system/src/components/CaptureCard.tsx` (Modify)

*   **Proposed Changes**: the captures read joins `poi_links` and the POI's name in the link's
    version; `routes/captures.ts` maps `linkedPoi` and `poiReason` (TP §7) into each row; the
    schema gains both. `CaptureCard` gains `poiName?: string` and `poiNote?: string`: it shows the
    POI name when linked, else the robot's text with the reason in `text-muted`, else "No POI".
    Tests: `captures.test.ts`, `CapturePanel.test.tsx`, `CaptureCard` stories and test.

#### 20. `apps/console/src/map/use-live-map.ts`, `MapView.tsx`, `OverlayTables.tsx` (Modify)

*   **Proposed Changes**: TP §6's live map layer and POIs tab; tests in
    `apps/console/src/map/MapView.test.tsx` and `apps/console/src/pages/live-map/LiveMapPage.test.tsx`.

### Phase P4: documents

Exit checks: `pnpm check:docs`, `pnpm check:workspaces`.

#### 21. `docs/backlog.md` (Modify)

*   **Proposed Changes**: F-15b's entry becomes, as built: "A POI is one asset at one route node,
    with a stable `poi_id` and per-version placements (at most one per node); its aim is an
    ordered list of steps (body pitch, gimbal pan and tilt, capture slots) relative to the node's
    heading (ADR-0057); confirmed limits block, unconfirmed limits warn; rays labelled 'Field of
    view unknown'; POIs in the F-15a workflow (validation, publish, compare, rollback, robot-review
    conflicts, the re-map gate's count); candidates from named nodes; the live map's POI layer;
    verified captures linked to POIs by a fixed `poi_ref` grammar." Implements: UC-15; depends on
    F-20a too. F-18 gains: the robot dashboard's POI panel, linking skips, `compileMeasure` and the
    sign conversion, the missing-node check. F-17 gains inspection tasks and the approach-heading
    rule. F-22 depends on F-15b and F-17. F-34 and F-42 reference the `poi_ref` grammar.

#### 22. `docs/adr/0057-poi-aims.md` (Create); `docs/adr/README.md`; notes on ADR-0053, ADR-0055, ADR-0056 (Modify)

*   **Proposed Changes**: ADR-0057 records F15b-D1, D2, D4, D7, D10 and R3: the POI at its node;
    aims as ordered joint-angle steps in the stored frame of TP §3, keyed by sensor platform type
    and major; confirmed limits block, unconfirmed warn; the body pitch table; target points later;
    and the handoffs: the mapping F-18 implements (a step's body pitch →
    `{"sensor": "body_tilt", "body_pose": {"pitch": p}}`; its gimbal →
    `{"sensor": "gimbal", "gimbal_pose": {"pan": …, "tilt": …}}` in the robot's signs, an open
    question for F-18; each captured slot → its legacy sensor name from
    `packages/sensor-schema/legacy-bindings.json`); levelling and resetting after a POI (F-18);
    whether an aim change starts a new baseline (F-22). Notes on
    `0053-generated-graph-files-and-handovers.md` (POI-only publishes change only the stamp),
    `0055-validation-ratchet.md` (POI rules and their ids) and `0056-remap-gate.md` (the re-map
    gate counts POIs).

#### 23. `docs/architecture/architecture-design.md` (Modify)

*   **Proposed Changes**: the "POIs" row of the map editor layers table and "Placing a POI"
    (node-anchored, ordered steps, rays); the validation list (POI rules); the data model gains
    MapPoi and PoiLink (tables `map_pois`, `poi_links`). The same edits in the claude.ai original
    (the source copy, CLAUDE.md "Source of truth"), made by Claude through the documents tools, as
    for F-15a.

#### 24. `CLAUDE.md` (Modify)

*   **Proposed Changes**: §9 map editor layers and validation; §11 a POI is an asset, its node and
    its aim, with tasks in F-17; §15 the MapPoi and PoiLink entities; §20.7 the aim ray; the ADR
    list.

#### 25. `docs/design-system/components/MapMarkers.md` (Modify)

*   **Proposed Changes**: the aim ray (`text-secondary`, selected `accent`, labelled); the same
    edit in the design system's claude.ai original.

#### 26. `docs/designs/F-15b-points-of-interest.md`, `docs/designs/README.md` (Modify)

*   **Proposed Changes**: status, build notes, the index row.

### Verification Plan

*   **Build:** `pnpm --filter @humanagi/console build` and `pnpm --filter @humanagi/console check:budget`.
*   **Tests:** `pnpm test`, `pnpm test:db`, `pnpm test:maps`, `pnpm test:worker`, `pnpm test:e2e`,
    `pnpm test:stack`.
*   **Static checks:** `pnpm lint`, `pnpm typecheck`, `uv run ruff check` and `uv run mypy src` in
    `workers/worker`, `pnpm check:docs`, `pnpm check:migrations`, `pnpm check:audit-migrations`,
    `pnpm check:live`, `pnpm check:workspaces`.
*   **Generated files to regenerate (no diff may remain):**
    `pnpm --filter @humanagi/shared gen:validators`, `pnpm --filter @humanagi/db gen:actions`,
    `pnpm --filter @humanagi/api openapi:update`.
*   **Measurement (assertions; a failure blocks the phase):** `poi.bench.test.ts`, a median under
    50 ms over 50 runs; in `poi-links.int.test.ts`, `app.poi_link_sweep(10000)` over 10,000
    synthetic verified captures of one tenant within 10 seconds on the dev stack. If either
    fails, the POI validator rules (TP §4) or the sweep's queries are profiled and fixed before
    the phase ends, and the figures go into the build notes.

--------------------------------------------------------------------------------

*Drafted with EGM*

### Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`.

- **Fixed in code: the rays' label.** The P2 build note said each ray was labelled, but the label was only a sentence in the POI panel. Each capture step's ray in the editor now carries "Field of view unknown" at its far end (a `TextLayer`, in `accent` for the selected POI). The rays come from `aimRays`, tested in `EditorCanvas.test.tsx`.
- **Fixed in code: the editor's diamonds.** They were filled grey; they are now a grey outline (`text-secondary`, no result yet), as on the live map, and filled in `accent` when selected. The full diamond stays the click target.
- **Corrected: the moved-node warning.** `poi_node_pose_changed` says "… since the base version; check Kiln 1's aim" without the version's number: the findings are computed from the base document, which has none.

### Note from F-18a (2027-01-01)

F-18a compiles aims into legacy `measure` entries (`packages/shared/src/missions/aim.ts`): a per-model table of stated, unconfirmed assumptions (PTU pan and tilt ±60°, A2-W body pitch 0–34.4°, no body tilt on GO2-W), with gimbal and tilt resets after each stop; the missing-node check refuses a dispatch. The POI panel on the robot dashboard and linking skips to POIs moved to F-18b ([F-18a design](F-18a-mission-dispatch.md) §3.5). The text above is kept as built.

## Note (2027-01-02, F-18b)

- **A TypeScript parser now exists.** `parsePoiRef` / `resolvePoiRef` in `packages/shared/src/manifest/poi-ref.ts` read the same `poi_ref` grammar as the sweep's SQL; one table of examples (`packages/shared/src/manifest/fixtures/synthetic/poi-refs.json`) is checked by both (`services/api/test/db/poi-links.int.test.ts`). The sweep is unchanged; F-18b's fold resolves dispatched runs' references through the run's own stops (ADR-0063).
- **Skips and PoiProgress.** F-18b built PoiProgress reading manifest skips directly; it does not link skips in `app.poi_links` and does no skip inference (F-18b Alternatives E and H). F15b-R5's linking of skips stays open.
