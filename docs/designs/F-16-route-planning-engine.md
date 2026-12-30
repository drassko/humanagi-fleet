# F-16 Route planning engine

*   **Author:** Dragan Stankovski
*   **Status:** Approved by the author on 2026-12-27, after `/egm:egm-review` (Stages 5–9);
    built in P1–P3 on 2026-12-27 (see "Build notes"); done on 2026-12-28, with the acceptance
    measurement (item 38) deferred by the author until before the first pilot.
*   **Date:** 2026-12-27
*   **Backlog item:** F-16 Route planning engine (Full), [`docs/backlog.md`](../backlog.md). This
    design rewrites the item's acceptance criteria (see "Backlog and architecture changes"): energy,
    the charging stop, approach poses and closures leave F-16; time windows and locked legs move
    to F-17; F-20a joins its dependencies.
*   **Implements:** auto route creation ([Architecture Design Document](../architecture/architecture-design.md),
    "Route planner"); NFR-22; decision D-24 ([ADR-0024](../adr/0024-route-planner-and-on-robot-replanning.md)),
    refined by a new ADR (ADR-0058, "Route planning on the graph").
*   **Depends on:** F-07 (robot models), F-13 (versions), F-15a (route graph, compiled
    `edge_settings`, docks, [design](F-15a-map-editor.md)), F-15b (POIs,
    [design](F-15b-points-of-interest.md)), F-20a (worker runtime and job queue,
    [design](F-20a-worker-runtime.md), [ADR-0050](../adr/0050-job-queue-in-postgresql.md)).
*   **Inputs:** 4 (robot model specs, still missing) and 5 (sample maps): the real site maps and
    legacy missions described in [`docs/inputs/maps/SOURCE.md`](../inputs/maps/SOURCE.md); the
    legacy robot's navigation in [`docs/inputs/edge-navigation/`](../inputs/edge-navigation/)
    (fewest-hop BFS between nodes, `edge_settings` from the second node of a path).
*   **Related records:** [ADR-0011](../adr/0011-live-events-listen-notify.md) (live events),
    ADR-0044 (the database entry point and LISTEN), ADR-0049 (display grids), ADR-0054 (zones
    compiled into the graph).
*   **Review history:** a seven-lens Goldfish brainstorm on 2026-12-27; `/egm:egm-review` on
    2026-12-27: Stages 5 and 6; Stage 7 rounds 1 to 5 (ended at the 5-round cap); Stage 8 (its
    simplifications left as written by the author); Stage 9 rounds 1 to 5 (ended at the cap; no
    Blocker since round 2). Every resolution was accepted by the author. The review reports are
    working files; the Decisions section is the record. The author's decisions are F16-D1 to
    F16-D18 below.

--------------------------------------------------------------------------------

## Terms

*   **TP**: this document's Technical Plan; "TP §3" is its section 3.
*   **Stop**: a place a route must visit (the start, a POI's node, or the end). A result's
    `stops[]` lists all three kinds.
*   **POI stop**: a stop at a POI. Every solver size, request limit and benchmark count in this
    design is in POI stops ("up to 12 POI stops", "100 POI stops").
*   **Leg**: the path between two consecutive stops.
*   **Arc**: one direction of a route-graph edge: an edge open both ways gives two arcs, a
    one-way edge one.
*   **Hop**: one arc driven, from a node to its neighbour.
*   **Cost**: what the engine minimises: travel time weighted by edge cost factors and by a
    factor for blind edges (TP §2). The engine reports travel time, never cost.
*   **Plan**: the engine's answer for one request: the stops in order, each leg as a list of
    node ids, and the travel-time estimate. A plan is a proposal. It is not a route version:
    F-17 turns a plan into a route version a person publishes.
*   **Travel tables**: per published version, for every pair of nodes, the least cost, the
    travel time along that least-cost path, the next node on it, and the legacy robot's BFS
    parent; plus each arc's length, speed, speed source and blind flag.
*   **Anchor**: a node of a leg where a `navigate` step ends: the farthest node up to which the
    legacy robot's own BFS route still matches the planned path. A leg's last node is always an
    anchor. F-18 sends one `navigate` step per anchor (F16-D1).
*   **Grid of trust `planning`**: F-13 derives a display grid from the point cloud and marks it
    with a trust level; only a grid of trust `planning` may be planned on, and none exists yet
    (ADR-0049). So F-16 has no cost grid.
*   **Result transaction**: F-20a's single database transaction in which a job writes its result
    and completes, so a result and the job's completion commit together.
*   **Version given**: the published version last handed to a robot (F-15a handovers), shown on
    the robot dashboard.
*   **General slots**: the worker's ordinary job slots (`WORKER_CONCURRENCY`); **plan slots** are
    the ones added for plans (`WORKER_PLAN_SLOTS`).

## Overview

F-16 builds the platform's route planning engine. Given a site's published map version, a
robot model and a set of POIs, it orders the POIs and finds the least-cost path (travel time
weighted by cost factors and blind edges) between each pair of consecutive stops on the route
graph. F-17's route planner workspace is its first user; F-18 turns its legs into mission
steps; Meet & Greet (F-27) later reuses the same costs.

The engine plans on the route graph only. No grid of trust `planning` exists (ADR-0049), so
there is no cost grid. Temporary closures arrive with F-15c. A leg is a list of node ids,
because today's robot otherwise finds its own way between two nodes by fewest hops and would
not drive the path the platform planned.

There are two kinds of request, with different speeds:

*   **A leg path** (from node A to node B) is answered at once by `api`, which reads the stored
    travel tables and follows their next-hop pointers. No job runs.
*   **A plan** (order these stops) is an asynchronous `plan.route` job in the Python `worker`,
    on a worker slot that takes only plan jobs. Up to 12 POI stops are ordered by an exact solver
    (Held–Karp); above 12, by OR-Tools. `api` stores the plan row, the worker writes the result
    into it, and a site live event says it is ready.

Estimates are travel time only, from the map's assumed robot speed and its compiled edge
speeds. Energy and the charging stop wait for team input 4; capture durations wait for F-17's
inspection tasks. Every result says what it does not include.

## The Problem

Inspection missions today are hand-written mission files: a person lists node ids in an order
they choose. The legacy missions in the inputs have 12 to 28 stops on graphs of 38 to 126
nodes, and one of them targets two nodes the graph no longer has. Nobody checks the order, the
time it takes, or whether a stop can be reached at all. F-17 needs an engine that does this
within the targets this design sets for NFR-22 (≤ 1 s for a leg, ≤ 5 s for a 100-POI-stop plan;
the architecture lists them as "to confirm"), and F-18 needs paths the robot will drive.

Three facts shape the engine:

1.  **The robot does not drive the platform's path unless told where to stop.** For a
    `navigate` step, the legacy stack finds its route by breadth-first search: the fewest hops,
    ignoring length, the planner's cost factors and edge direction
    ([`ARCHITECTURE.md` §7](../inputs/edge-navigation/docs/ARCHITECTURE.md)). An engine that
    minimises cost predicts a path the robot may not take, so its estimate is wrong wherever
    the two differ.
2.  **The inputs for full estimates do not exist.** All three robot models have specs "to
    confirm" with empty speed, footprint and energy columns (input 4 is missing), and no
    inspection task carries a capture duration until F-17. The route planner reference screen
    (screen 04 in `docs/screens/`) shows a capture time and "Reserve 20% kept"; showing those
    from guesses would claim more than the platform knows (CLAUDE.md §20.1 principle 5).
3.  **The job runtime is built for batch work.** F-20a runs each job in a newly spawned
    process (about 1 s before any work) and idle slots poll every 1.5 s ± 0.5 s, with retries
    from 30 s apart. The start-up and poll delays alone exceed the 1 s target in NFR-22,
    whatever the path computation costs, so a person's edit cannot go through the job queue.

## Goals

1.  **Plans on the published route graph.** The engine reads a published version's nodes,
    edges, direction, cost factor, blind flag and compiled `edge_settings`, and plans on them.
    Every consecutive pair of nodes in a leg is an edge of that version, driven in an allowed
    direction.
2.  **Stop order.** The POIs are ordered with a fixed start and end and with required order
    (whole or partial), minimising cost (TP §2). Up to 12 POI stops are ordered by an exact
    solver; above 12, by OR-Tools. Unreachable POIs are left out with a reason each; the rest
    are still planned.
3.  **Legs the robot will drive.** Each leg is a list of node ids with the anchors F-18 needs;
    a fixture test checks the replicated BFS against the legacy `path_finder.cpp`, compiled
    from the inputs.
4.  **Travel-time estimates with their source.** Time per hop from the compiled edge speed, else
    the version's assumed speed, with the source recorded per hop. Results report the number of
    `navigate` steps (`anchorCount`) and list what the estimate leaves out as caveats: travel
    time only, energy unconfirmed, capture time unknown, navigate turns not yet measured.
5.  **Fast answers.** A leg path in ≤ 1 s and a 100-POI-stop plan in ≤ 5 s, end to end (TP §9)
    on the minimum self-hosted server (F16-D17), at the 95th percentile; the solver time logged
    separately.
6.  **A contract F-17, F-18 and F-27 can build on.** Versioned request and result schemas in
    `packages/shared`, typed outcomes with reasons, plans pinned to a version, and an engine
    core with no database access that takes stops as node ids.
7.  **Tested on real data.** Golden tests on the real graphs and legacy stop lists of sites A
    and C; a 100-POI-stop benchmark on site A's real graph.

## Non-Goals

| Not in F-16 | Why | Where it goes |
| --- | --- | --- |
| Energy estimate, battery reserve, charging stop, robot speed caps | Robot model specs are missing (input 4); guessed specs would break the fixture policy (CLAUDE.md §5.2) | When input 4 arrives (Future Improvements) |
| Capture durations, inspection tasks | Tasks don't exist yet | F-17 |
| Time windows, locked legs | A plan has no departure time; locks belong to an edit model | F-17 |
| Via-points, approach heading, stop or pass-through | Workspace editing | F-17 |
| Route versions and the planner workspace | A plan is a proposal; publishing is a person's act | F-17 |
| Temporary closures in the planning space | Closures don't exist yet | F-15c (after F-33) |
| A cost grid | Needs a grid of trust `planning` (ADR-0049) | A later grid ADR |
| Compiling legs into mission steps | Mission packages and the legacy mission file | F-18 |
| Meet & Greet guide routes | Uses the same core and travel tables | F-27 |
| Splitting POIs across robots | Phase 2 | Phase 2 |

## Backlog and architecture changes

| Where | Today | After F-16 | Decision |
| --- | --- | --- | --- |
| Backlog F-16 | Cost grid, charging stop, energy, A* to approach poses, re-plan around closures; depends on F-07, F-13, F-15a, F-15b | Graph only, travel time only, legs as node ids with anchors, typed outcomes; targets measured on the named minimum server; depends also on F-20a | F16-D2, D4, D5, D8, D17 |
| Backlog F-17 | Workspace edits | Gains time windows and locked legs; makes route versions from plans; shows energy and capture time as not estimated | F16-D8 |
| Backlog F-18 | Mission package | Compiles legs with anchors; compares a plan's version with the robot's latest handover ("Version given") | F16-D1, D12 |
| Backlog F-27 | Directory, guide routes | Uses the engine core and travel tables, starting from the robot's node | F16-D15 |
| Backlog F-15c | Closures | Adds closures to the planning space and the travel tables | F16-D2 |
| Architecture step 1 (planning space) | Route graph or cost grid; keep-out forbidden; speed zones add cost; closures removed | Route graph only. Keep-out is respected by construction: F-15a blocks every graph edge and node a wall or no-go zone crosses at publish (ADR-0054). Speed zones arrive as compiled edge speeds | F16-D4 |
| Architecture step 2 (stop order) | Time windows, required order, charging stop | Required order only; windows to F-17, charging stop to input 4 | F16-D8 |
| Architecture steps 3–5 | A* to approach poses, smoothing; energy; a route version as output | Least-cost graph paths; travel time only; the output is a plan | F16-D4, D15 |
| F-20a supervisor (design and code) | All slots share one queue list, one poll interval, temporary failures | Per-slot queue list, poll interval, run limit and failure policy; plan slots (`WORKER_PLAN_SLOTS`) | F16-D2, D3 |
| F-15a `map.publish` job, F-13 `app.map_import_commit` | Commit a version | Also enqueue `routes.tables` for the version, in the same transaction | F16-D18 |
| ADR-0024 | Engine outputs a route version; cost grid; energy; a NOTIFY wake-up for the plan lane | Dated note: graph only for now, output is a plan, F-17 makes the route version; the plan slot polls, no NOTIFY wake-up | F16-D3, D16 |
| ADR-0050 | One retry policy for every queue; a NOTIFY wake-up named as an F-16 follow-up | Note: plan jobs run once with a 15 s kill limit; plan slots with their own queue list; no NOTIFY wake-up | F16-D3 |
| ADR-0050 and ADR-0051 (job functions) | Job facts readable through `app.job_state` (state, dead reason, attempts) only | Three added job functions, no schema change: `app.job_facts(job)` (adds `expires_at`, `lease_until` and a classified `failure_kind`, never error text, for the plan sweep), `app.job_queue_depth(queue)` and `app.job_queue_depth_tenant(queue)` (counts, for the install-wide and tenant caps) | F16-D3 |
| CLAUDE.md §6 | "Maps, POIs, routes, places" for tenant admins and site managers only; §10 says operators plan | Operators plan (`routes.plan`); publishing route versions is F-17's to decide. Raised as a documentation conflict | F16-D14 |
| CLAUDE.md §15 | `route_edges` "effective `blind` and `speed`"; no route-planning entities | The edge's own settings; compiled speeds are in `map_versions.edge_settings` (a documentation conflict with F-15a; F-16 corrects §15). New rows `RouteTravelTables` and `RoutePlan` | F16-D4, D13, D18 |
| Architecture NFR-22 row | "route graph and cost grid cached per map version"; targets "to confirm" | Route graph only, travel tables per version; the targets measured end to end on the minimum server at the 95th percentile (TP §14) | F16-D2, D5 |
| Architecture deployment section, CLAUDE.md §18 and §19 | No minimum server named | The minimum self-hosted server (F16-D17), as the install minimum and NFR-22's reference hardware | F16-D17 |
| CLAUDE.md §10, architecture "Route planner" | Five engine steps as the full design | Interim wording for steps 1–5 as above; the two kinds of request; the plan slot | F16-D2, D16 |

## Open Questions

*   **Edge team (does not block the design):**
    *   On a `navigate` that ends at an anchor, does the robot turn to the end node's recorded
        heading before the next `navigate` starts (ARCHITECTURE.md §7 says the first and last
        nodes of a path keep their saved orientation)?
    *   Does a `navigate` that starts at the node the robot stands on apply the first edge's
        speed and blind setting (ARCHITECTURE.md §7: from index 1)?
    *   From which node does a `navigate` start its BFS: the last node reached, or the nearest?
    *   Can the edge team share `navigation/path_finder.hpp` and the `GraphNode` header, so the
        BFS oracle needs no stub?

    Until answered, F-18 may fall back to one `navigate` per hop.
*   **Input 4 (does not block the design):** robot model specs, for energy, the charging stop
    and the robot's maximum speed.

## Critical User Journeys (CUJs)

F-17 builds the screens; these journeys are what F-16 must make possible underneath them.
Asset names in the examples are illustrative.

### CUJ 1: Plan an inspection round

*   **Given**: site A's current version 9 has 126 nodes and 26 POIs; node 0 is the robot's
    home; the operator holds `routes.plan` at site A.
*   **When**: F-17 sends a plan request for 20 POIs, robot model A2-W, start and end by default
    (home), order free.
*   **Then**: `api` answers `202` with a plan id. Within the 5 s target (end to end, 95th
    percentile on the minimum server, TP §9) the plan row is `ok` (or `ok_with_warnings` if a
    leg uses a blind or one-way edge), a site live event carries its id, and the result lists 22
    stops in order (the start, 20 POIs, the end) and 21 legs as node-id lists with anchors, a
    travel time per hop with its speed source, totals with the anchor count, energy `null`, and
    the caveats `travel_time_only`, `energy_profile_unconfirmed`, `capture_duration_unknown` and
    `navigate_turns_not_estimated`.

### CUJ 2: Move a stop and see the new legs at once

*   **Given**: the plan from CUJ 1.
*   **When**: the operator drags stop 7 before stop 4 in F-17, which asks `api` for the three
    changed legs.
*   **Then**: each leg comes back within the 1 s target (95th percentile) from the stored travel
    tables, with its nodes, hops, time and anchors. No job runs.

### CUJ 3: A plan that cannot reach everything

*   **Given**: site A's real graph; the test turns two real edges one-way in memory (no committed
    fixture changes): one makes a POI unreachable from the start, the other makes another POI a
    dead end. (F-15b blocks publishing a POI on a node not connected to node 0, so site A's
    isolated nodes reach the engine only through direct core calls, which the golden test
    covers.)
*   **When**: the test plans both POIs through the plan adapter.
*   **Then**: the plan is `ok_with_warnings`. The two POIs are left out with the reasons
    "Kiln 1 (node 44) can't be reached from the start" and "Pump 3 (node 81) has no way back
    to the end", and the other stops are planned.

### CUJ 4: The legacy mission as a benchmark

*   **Given**: site C's real legacy mission, committed as a reduced stop list: 12 `navigate`
    steps that visit 10 distinct nodes, one of them home (node 0), so 9 POI stops with node 0
    as start and end.
*   **When**: the golden test plans those 9 POI stops, order free.
*   **Then**: the planned order has the optimum cost, computed independently in the test by an
    exhaustive search with pruning (branch and bound), and its cost is no higher than the legacy
    order's cost over the engine's least-cost legs (the legacy order is compared over the plan's
    kept stops).

## Technical Plan (Architecture)

### 1. Components and flow

```text
 map.publish job (F-15a),        api (no tables for a version)     migration backfill
 F-13 import commit:              enqueues on demand                 enqueues once per
   enqueue in their transaction         │                            current version
        │                                │                                │
        └────────────── routes.tables job (general slots, tenant-scoped child) ──┘
                                         │ builds the tables, writes them
                                         ▼
   app.route_travel_tables  (per version: cost, time, next hop, BFS parent; arc table)
        │                                   ▲
        │ read                              │ read (builds inline if still missing)
        ▼                                   │
 api  GET …/map-versions/{n}/route-leg      │   synchronous: follow pointers, ≤ 1 s
 api  POST …/route-plans ── app.route_plans row + app.job_enqueue('plan.route', {planId})
                                         │
                       worker plan slot (claims only plan.route, polls every 200 ms,
                                         │ kills a child after 15 s)
                                         │ child process: engine core
                                         │   resolves POIs to nodes, orders stops
                                         │   (exact ≤ 12, OR-Tools above), builds legs
                                         ▼
         app.route_plan_finish(plan_id, outcome, result, reason)  in the result transaction:
                   writes the result while pending; pg_notify site.route_plan.finished {planId}
                                         │
 console (F-17) ◄── live event ──────────┘   then GET …/route-plans/{id}
```

The engine core is a pure Python package inside `worker` (`humanagi_worker/routes/engine/`):
it takes plain data (nodes, edges, compiled edge settings, settings, stops as node ids,
constraints) and returns plain data. It never opens a database connection. Three adapters use
it: the `routes.tables` handler, the `plan.route` handler (which resolves POIs to nodes), and
later F-27's guide routes.

### 2. Planning space and costs (F16-D4, D11)

The planning space is a **directed graph** built from one published version:

*   **Nodes** from `app.route_nodes` (id, position, heading, dock flag, `neighbors` in file
    order).
*   **Arcs** from `app.route_edges`: `both` gives two arcs, `a_to_b` and `b_to_a` one each.
    Keep-out needs no handling here: F-15a's publish blocks every edge and node a wall or no-go
    zone crosses (ADR-0054).
*   **Speed per arc**: the compiled speed from `map_versions.edge_settings` (an entry
    `{nodes: [a, b], speed?, blind?}` applies both ways, as the robot reads it), else the
    version's `settings.assumed_robot_speed_mps`. `route_edges.speed` is not read: it is the
    edge's own setting before speed zones; the compiled value already includes it. The source
    is recorded per hop: `edge_setting` or `assumed`. A robot speed cap waits for input 4.
*   **Blind per arc**: the compiled `blind`.
*   **Travel time per arc**: `length_m / speed + hopOverheadS`. Per navigate (each anchor), a
    further `navigateOverheadS` is added to the leg's time, for the stop and turn to the
    recorded heading. Both are named parameters, 0 s until measured from recorded runs (F-12
    uploads, F-46 robot events).
*   **Cost per arc** (what the engine minimises): travel time × (`cost_factor` or 1) × (2.0 if
    blind). With equal cost factors, a blind path is chosen when it takes less than half the
    time of the best sighted path, and always when it is the only way. The blind factor is a
    named parameter of the engine version.

Path choice does not weigh anchors: an anchor depends on the whole path, which a per-arc
shortest path cannot price (Risks; revisit once `navigateOverheadS` is measured).

Two warnings come from the space itself, per leg: "Leg 3 → 4 uses 2 blind edges: obstacle
avoidance off" (`blind_edges`), and, for one-way edges, "Leg 3 → 4 uses one-way edge 12 → 13:
kept on the planned path, not during the robot's own recovery" (`one_way_guidance`), worded so a
direction is never presented as a barrier (CLAUDE.md §20.1 principle 5).

### 3. Travel tables (F16-D2, D18)

**Tables.** For a version with n nodes, in node-id order, four n × n arrays and an arc table:

| Part | Type | Meaning |
| --- | --- | --- |
| `cost` | float32 | least cost from i to j (∞ when unreachable) |
| `time` | float32 | travel time along that least-cost path (without navigate overhead) |
| `next` | int16 | index of the next node on that path (−1 when unreachable or i = j) |
| `bfs` | int16 | the legacy robot's BFS parent of j in a search from i (−1 when unreachable) |
| arcs | per arc | from, to, length (m), speed (m/s), speed source, blind, time (s), direction kind |

`cost`, `time` and `next` come from one Dijkstra per destination j on the reversed graph, taking
the smallest-id successor among equal-cost choices (within 1e-9). Following `next[·][j]` from
any node therefore stays on j's tree, ties go to the smaller node id, and the hop times summed
along the walked path equal `time[i][j]`; a test checks the equality on both sites. `bfs`
replicates `PathFinder::findPathBFS` exactly: a queue from i, neighbours in the
`route_nodes.neighbors` order, first visit wins, ignoring direction (as the robot does), and,
like the C++, not skipping neighbour ids missing from the graph. `route_nodes.neighbors` keeps
the order of the robot's file: sorted by id for generated files, the robot's own order for
imported versions.

Built with scipy (`csgraph.dijkstra`) and NumPy. 126 nodes take about 190 KB raw.

**Blob format 1** (Python writes it, TypeScript reads it), little-endian, the whole body
zlib-compressed:

| Part | Layout |
| --- | --- |
| Header | magic `HFRT` (4 bytes); u16 format = 1; u16 reserved (0, so every array that follows is 4-byte aligned); u32 n; u32 arc count; f32 `hopOverheadS`; f32 `navigateOverheadS`; f32 `blindFactor`; i32 node ids[n] in ascending order |
| Arrays | f32 `cost`[n·n]; f32 `time`[n·n]; i16 `next`[n·n]; i16 `bfs`[n·n]; each row-major (row = from, column = to), indices into the node-id list |
| Arcs | records sorted by (from, to): i32 from node id; i32 to node id; f32 length (m); f32 speed (m/s); u8 speed source (0 `edge_setting`, 1 `assumed`); u8 blind (0/1); u8 direction (0 both, 1 one-way); u8 padding; f32 time (s). A hop finds its arc by binary search |

The engine parameters travel in the header, so `api` never holds its own copy of them.

**Rows and states.** Every build writes one row per version, in one of three states: `ready`
with the tables; `too_large` with `node_count` and no tables when the graph has more than
**1,000 nodes** (about 12 MB raw; real graphs have 38 to 126 nodes); or `failed` with an error
code when the build raised a deterministic error: an invalid graph or an engine exception on the
data (the handler, or the plan handler's inline build, catches it, writes the row and
completes). An I/O error (a lost connection, a statement timeout) fails the `routes.tables` job
temporarily, so the queue retries it. Each row carries the integer `engine_version` it was built with.
`ENGINE_VERSION` is one integer in `packages/shared/src/routes/engine-version.json`, read by
both `api` and the worker. A row is **stale** when its engine version is lower than the reader's
constant; a higher one (the worker was deployed first) is used as is, unless its blob format
version is one the reader does not know, which `api` treats as pending (`409`), never as an
error. `app.route_tables_put`
inserts a row, does nothing when a row of the same engine version exists, and replaces only a
stale row: the table is insert-or-replace-stale. A `failed` row is not rebuilt until the engine
version changes. A migration that raises `ENGINE_VERSION` repeats the backfill block (below) with
the new version, so current versions are rebuilt without a first-lookup wait. The worker reads
`ENGINE_VERSION` from a Python twin, `humanagi_worker/routes/engine_version.py`, kept equal to the
JSON file by a contract test (the worker image does not contain `packages/shared`), as
`humanagi_db/queues.py` mirrors `queues.json`.

**One build path.** Tables are built only by the tenant-scoped job `routes.tables` (general
slots, `uniqueKey` = `route-tables:<version_id>` for every producer), in a child process under
the version's tenant, or inline by the plan handler (below). The job is enqueued:

*   by the `map.publish` job in its result transaction, when `app.map_publish_commit` returns a
    version number (an enqueue only, so a table build can never fail a publish); rollbacks are
    publishes and are covered;
*   by the F-13 import commit (`app.map_import_commit`) for the version it makes current;
*   by `api`, when a leg lookup finds no row or a stale row;
*   once by the migration's backfill: a `DO $$` block (as F-15a's `map_editor.sql` backfill)
    with the engine version written into it, which sets the tenant and request context per
    tenant and enqueues one job for every version that is current for its Map and has no fresh
    row.

The plan handler builds missing or stale tables inline in its own child and stores them through
`app.route_tables_put` in the same result transaction as `app.route_plan_finish` (F-20a's child
has one result transaction per job). Tables are kept with their versions (map tables have no
deletes); their size is bounded by the node limit.

### 4. Anchors (F16-D1)

A navigate step makes the legacy robot drive the BFS path from where it stands to the target.
For a planned leg `p0 … pk`, the anchors are found greedily: from the current anchor `c`
(starting at `p0`), take the farthest `pj` such that the BFS path from `c` to `pj`, read from
the `bfs` array, is exactly `c … pj`; `pj` is the next anchor. The leg's anchors always include
its last node. When the planned path is itself the fewest-hop path, the leg has one anchor
(its end) and F-18 sends one navigate.

A navigate that starts at an anchor starts with the robot on its first node, so its first edge
gets that edge's speed and blind setting (ARCHITECTURE.md §7: settings apply from index 1);
the edge team is asked to confirm (Open Questions).

The replicated BFS is checked against the legacy `path_finder.cpp`, compiled unmodified with a
minimal stub header written in `tools/routes/`: `GraphNode` (with `neighbors`, `x`, `y`, `z`),
`ExcludedEdges`, the `PathFinder` class declaration, and the includes the `.cpp` relies on
(`<algorithm>`, `<unordered_set>`, `<array>`, `<map>`). The stub is the only re-implemented
part; the edge team is asked for the real headers.

### 5. Stop ordering (F16-D8, D9, D10)

**Stops.** The core takes stops as node ids; the plan adapter resolves each POI to its node in
the pinned version (`api` has already refused a POI not placed there). A stop node missing from
the version is the reason `node_not_in_version` (golden tests and F-27 call the core with
nodes). The start and end default to node 0, the robot's home (F-15a derives the home role from
`node_id = 0`; the robot's `HOME_NODE_ID` is 0, and the legacy missions start and end there).
Where a version has no node 0 (an inherited, acknowledged finding, ADR-0055), they default to
the lowest-id extra dock (`route_nodes.dock`); with neither, the plan is `infeasible` with reason
`no_home`. A request may name other start and end nodes, for example an extra dock.

**Reachability first.** Using the `cost` table, a stop that the start cannot reach
(`unreachable_from_start`) or that cannot reach the end (`no_way_to_end`) is left out before
solving, with its reason.

**Order constraints.** `order.kind` is `free`, `fixed` (the request's order is the order; the
solver is skipped and only legs are computed) or `partial` (a list of `[before, after]` POI
pairs). A partial order with a cycle is a request error (`422 order-has-cycle`).

**Solvers.**

*   **Up to 12 POI stops** (2026-12-30: with F-17b's locks, up to 12 free units, a locked chain
    counting once; F17b-D3): an exact dynamic program (Held–Karp) over the `cost` sub-matrix, in
    NumPy, honouring precedence pairs. It takes the best over all subsets of stops (each
    missing stop adds a drop penalty larger than any route cost), so a stop that no order can
    include is dropped with the reason `unreachable_in_order`. Deterministic; ties go to the
    lexicographically smallest order.
*   **Above 12**: OR-Tools routing (`ortools==9.15.6755`) with the start and end as fixed
    depots, precedence pairs on a "position" dimension, each stop a disjunction with the same
    drop penalty (`unreachable_in_order`), costs as integers in centiseconds, first solution
    `PATH_CHEAPEST_ARC`, then `GUIDED_LOCAL_SEARCH` with a solution limit of 200 and a
    wall-clock limit of 2.5 s. The result records which limit fired; a plan is reproducible by
    replay when the solution limit fired. Golden tests run with the wall-clock limit off, so
    they are deterministic.
*   **Fixed order**: a stop whose leg from the previous kept stop is unreachable is dropped
    (`unreachable_in_order`), and the route continues from the previous kept stop.

A precedence pair whose other side was dropped is released, with the warning
`order_pair_released`. When every stop is dropped, the plan is `infeasible` with reason
`no_reachable_stops`. A `too_large` tables row makes the plan `infeasible` with reason
`graph_too_large`.

### 6. The result (F16-D4, D10, D15)

A result is a JSON document valid against `humanagi.route-plan-result.v1`:

*   `outcome`: `ok` (nothing dropped, no warning), `ok_with_warnings` (at least one dropped stop,
    or any plan or leg warning), or `infeasible`. A `failed` plan has no result; its row says why.
*   `version` (number and id), `robotModel` (echoed), `engine` (version, solver, parameters,
    limit fired, solve time).
*   `stops[]`: `kind` (`start`, `poi`, `end`), `poiId` and `nodeId`, arrival offset in seconds
    from departure.
*   `legs[]`: `from` and `to` stop index, `nodes[]` (every consecutive pair an arc of the
    version), `anchors[]`, `hops[]` (`a`, `b`, `lengthM`, `speedMps`, `speedSource`, `blind`,
    `timeS`), `lengthM`, `timeS` (summed hops plus navigate overhead), `anchorCount`,
    `warnings[]`.
*   `totals`: `lengthM`, `travelTimeS`, `anchorCount`, `energy: null`, `dwellS: null`, and
    `caveats[]`: what the estimate leaves out (`travel_time_only`, `energy_profile_unconfirmed`,
    `capture_duration_unknown`, and `navigate_turns_not_estimated` while `navigateOverheadS` is
    0). Caveats never change the outcome.
*   `dropped[]`: each left-out POI with its reason code and the numbers behind it.
*   `warnings[]`: plan-level warnings (`order_pair_released`); leg warnings (`blind_edges`,
    `one_way_guidance`) are in `legs[].warnings[]`. Each is `{ code, objects, message }`, the
    message in CLAUDE.md §20.8 wording ("Kiln 1 (node 44) can't be reached from the start").

The request is echoed in the row, not in the result. `planningSpace: "graph"` is in both, so a
grid space later is an additive change.

**Contract fields (v1).** One TypeScript schema module, `packages/shared/src/routes/schema.ts`,
is the source; the JSON Schema files and `validators.gen.ts` are generated from it, and `api`'s
route schemas import it. Every object rejects extra properties.

| Object | Fields (type) |
| --- | --- |
| Request | `mapVersion` (integer, the site's version number); `robotModel` (string, model code); `stops` (array of `{ poiId: uuid }`, 1–200); `start`, `end` (optional `{ nodeId: integer }`); `order` (`{ kind: "free" \| "fixed" \| "partial", pairs?: [[uuid, uuid]] }`); `planningSpace` (`"graph"`) (2026-12-30: F-17b adds `locked` and `via` per stop and on `end`, additively; [F-17b](F-17b-route-editing.md) TP §6) |
| Result | `outcome`; `planningSpace`; `version` (`{ number: integer, id: uuid }`); `robotModel` (string); `engine` (`{ version: integer, solver: "exact" \| "ortools" \| "fixed" \| "none" (no solve ran: `infeasible` before solving, with empty `stops` and `legs`), limitFired: "solutions" \| "time" \| null, solveMs: integer, params: { hopOverheadS, navigateOverheadS, blindFactor, solutionLimit, timeLimitS } }`); `stops` (array of `{ kind, poiId: uuid \| null, nodeId: integer, arrivalS: number }`); `legs` (array of `{ from: integer, to: integer, nodes: integer[], anchors: integer[], hops: [{ a, b, lengthM, speedMps, speedSource, blind, timeS }], lengthM, timeS, anchorCount, warnings }`); `totals` (`{ lengthM, travelTimeS, anchorCount, energy: null, dwellS: null, caveats: string[] }`); `dropped` (array of `{ poiId: uuid \| null, nodeId: integer, reason: string, detail: object }`); `warnings` (array of `{ code, objects: object, message }`) (2026-12-30: F-17b adds `engine.chains`, `locked` and `via` on every `poi` and `end` stop, legs joined through via-points, and the drop reason `chain_dropped` with `{ cause, node, via }`; [F-17b](F-17b-route-editing.md) TP §6) |
| Leg (lookup) | `nodes`, `anchors` (integer[]); `hops`; `lengthM`, `timeS`; `anchorCount`; `warnings`; `reason` (`"unreachable"` or absent); `caveats` (as totals) |
| Plan row (GET) | `id`, `siteId`, `mapId`, `versionId` (uuid); `robotModel` (string); `state`; `reason` (string \| null); `detail` (`{ code }` for `bad_input`, else null); `request`; `result` (object \| null); `requestedBy` (`{ personId, name }`); `requestedAt`, `finishedAt` (timestamps \| null) |

`bad_input` detail codes (from the plan handler, for input `api` could not check): `version_changed`
(the version is no longer current when the job runs), `poi_moved` (a POI's node is gone from
the version). (2026-12-30: F-17b adds `pairs_with_locks`, for a request with order pairs and locks
that reached the worker; F-17b TP §5 step 4.)

**Reason codes** appear in results and rows: in `dropped[]` (`unreachable_from_start`,
`no_way_to_end`, `unreachable_in_order`, `node_not_in_version`); in the row's `reason` for an
`infeasible` plan (`no_home`, `no_reachable_stops`, `graph_too_large`) or a `failed` plan
(`superseded`, `bad_input`, `tables_failed`, `engine_error`, `timeout`, `internal_error`, `busy`,
`worker_lost`, `job_missing`); a `bad_input` failure also carries `detail: { code }`, with the
codes listed below.
Request errors are HTTP problem types (TP §8, endpoint table), registered in `api`'s problem-type
list with their titles and statuses.

### 7. Leg lookups (F16-D2)

`GET /v1/sites/{siteId}/map-versions/{n}/route-leg?from=<node>&to=<node>[&robotModel=<code>]`
answers one leg: `nodes`, `anchors`, `hops`, `lengthM`, `timeS`, `anchorCount`, `warnings`.
`robotModel` is optional and only echoed until input 4 gives models their own speeds. `api`
reads the tables row for the version (RLS applies) and decompresses it into an in-memory cache
bounded at 64 MB of decoded tables, keyed by tenant, version and engine version. It follows the
`next` pointers, takes each hop's length, speed, source, blind flag and time from the stored arc
table, and runs the anchor walk (TP §4) over the stored `bfs` array. It resolves no speeds and
computes no costs; warnings come from the stored flags.

*   No row, or a stale row: `api` enqueues `routes.tables` and answers `409
    route-tables-pending` with `Retry-After: 5`.
*   A `too_large` row: `422 graph-too-large`; a `failed` row: `422 route-tables-failed`.
*   A node id the version does not have: `422 unknown-node`; a robot model the catalogue does not
    have: `422 unknown-robot-model` (checked even though only echoed).
*   Two existing nodes with no path: `200` with `nodes: []` and the response field `reason`
    set to `unreachable`.

`node_not_in_version` appears only in `dropped[]`, for core callers that pass node ids (golden
tests, F-27).

A parity test compares the TypeScript walk with the Python engine on golden legs from the site
fixtures.

### 8. Plans (F16-D3, D12, D13)

**Request.** `POST /v1/sites/{siteId}/route-plans` with `{ mapVersion, robotModel, stops: [{
poiId }], start?: { nodeId }, end?: { nodeId }, order: { kind, pairs? } }`, at most 200 POI
stops; `mapVersion` is the site's version number. The route has its own rate limit: 5 requests
per 10 s per person (keyed by the session, as robot commands are). In one tenant transaction,
under the install-wide advisory transaction lock `humanagi.routes.plan-request`, `api`:

1.  checks the version is the site's current version (`409 map-not-current` otherwise), the
    robot model, the start and end nodes, and every POI: placed in the version, no duplicates,
    and every pair naming POIs in `stops` (a POI at the start or end node is visited there, a
    zero-length leg);
2.  marks the same person's pending plans for the site `failed` with reason `superseded`;
3.  checks the caps, which count work that superseding cannot hide, on counts taken before this
    request's job and row exist: `429 too-many-pending-plans` when the person already has 6 or
    more requests in the last 60 s (a plan job's lifetime, across sites, superseded ones
    included, from `app.route_plans.requested_at`), or when the tenant's queued or active
    `plan.route` jobs (`app.job_queue_depth_tenant`) reach `ROUTE_PLAN_MAX_PENDING_TENANT`
    (default 6); `429 planning-busy` when the install's (`app.job_queue_depth`) reach
    `ROUTE_PLAN_MAX_PENDING` (default 10). At the 5 s per-plan budget one plan slot finishes
    about 12 plans in 60 s, so a full queue is claimed before it expires; plans slower than the
    budget can still expire as `busy`. Both caps are `api` settings set by hand: with
    `WORKER_PLAN_SLOTS=2`, set them to 12 and 20;
4.  enqueues `plan.route` with `{ planId }` (a uuid `api` generates) and `expireInSeconds: 60`;
5.  inserts the `app.route_plans` row (`pending`) with the returned job id.

A rejected request (`409`, `422` or `429`) rolls the transaction back, so step 2's supersede is
not kept.

It does not check tables: the handler builds them if needed. Answer: `202 { planId }`. The
console keeps only the newest plan id.

**Job.** The handler reads the row; if it is no longer `pending` (for example `superseded`), it
completes without writing (the queued job still costs a child start-up: ADR-0050 has no cancel
function). Otherwise it loads the version, the POIs and the tables (building missing or stale
ones), runs the engine, and calls `app.route_plan_finish(plan_id, outcome, result)` in its
result transaction. `app.route_plan_finish(plan_id, outcome, result, reason)` writes only while
the row is `pending` and publishes `site.route_plan.finished` with the plan id. The handler
writes every failure it can see: on bad input that `api` could not check (`PermanentFailure`)
or any engine exception, it catches the error, calls `app.route_plan_finish(plan_id, 'failed',
NULL, reason)` in its result transaction (`bad_input`, `tables_failed` or `engine_error`), and
completes the job.

**No retries.** Plan slots fail every plan job permanently, so a plan job is never retried after
a crash or a kill: a child killed at the 15 s run limit is recorded with
`app.job_fail(…, 'run_limit', permanent => true)`, and a child that dies some other way
permanently with its exit. (A graceful stop releases the job without counting an attempt, so it
runs again on the next claim.)

**Sweep.** The loop `routes.plans_sweep` (every 10 s) runs, like every F-20a loop, as
`humanagi_worker` with no tenant. It calls `app.route_plan_sweep()`, a cross-tenant definer
function (EXECUTE granted to `humanagi_worker`) under the advisory-lock key
`humanagi.routes.plans-sweep`. It handles only plans whose child never wrote a result, and reads
each plan's job through the job function `app.job_facts(job_id)` (state, dead reason,
`expires_at`, `lease_until`, and a classified `failure_kind`, `run_limit` or `other`, never the
error text; ADR-0050 rule 11; ADR-0051 §2 limit 3). For each tenant in turn it sets the tenant,
request and actor context, as `app.poi_link_sweep` does:

*   dead with `failure_kind` `run_limit` → `timeout`;
*   dead `expired`, or still `queued` past its `expires_at` (the job was never claimed in time) →
    `busy` ("Planning is busy; try again");
*   dead otherwise → `internal_error`;
*   `active` with `lease_until` earlier than now + 280 s: the current attempt was claimed more than
    20 s ago, beyond the 15 s run limit, so the supervisor itself died → `worker_lost`, without
    waiting for the 300 s lease to lapse (`lease_until` is reset at every claim, so a re-claimed
    job starts afresh);
*   job row gone → `job_missing`.

It publishes `site.route_plan.finished` for each row it closes. A finished plan older than 7 days
is deleted (F-17 copies a plan into a route version). Every plan therefore reads a final state
within about 30 s of its claim, or about 10 s after its deadline if it was never claimed.

**Reading.** `GET /v1/sites/{siteId}/route-plans/{planId}` returns the row: state, reason,
request, result, requester, timestamps. (2026-12-30: F-17b reads a finished plan whose request has
locks but whose result lacks `engine.chains` as `failed`, `engine_outdated`, `result: null`, without
changing the row; F-17b TP §6.) The console reads it on the live event, and repeats the read
every 10 s until the plan is final (live events are best-effort).

**Endpoints.**

| Method and path | Capability | Body or query | Success | Errors |
| --- | --- | --- | --- | --- |
| `GET /v1/sites/{siteId}/map-versions/{n}/route-leg` | `routes.plan` at the site | `from`, `to`, optional `robotModel`; 120 per minute per person | `200` leg | `400 validation`; `403`; `404` site or version; `409 route-tables-pending` (`Retry-After: 5`); `422 graph-too-large`, `route-tables-failed`, `unknown-node`, `unknown-robot-model`; `429` rate limit (2026-12-30: F-17b adds a repeatable `via`, at most 8, and `422 invalid-via`; F-17b TP §4) |
| `POST /v1/sites/{siteId}/route-plans` | `routes.plan` at the site | request above; 5 per 10 s per person | `202 { planId }` | `400 validation` (schema, empty `stops`); `403`; `404` site; `409 map-not-current`; `422 poi-not-in-version`, `duplicate-stop`, `pair-not-in-stops`, `order-has-cycle`, `unknown-node`, `unknown-robot-model`; `429 too-many-pending-plans` or `planning-busy` (`Retry-After: 10`), or the rate limit (2026-12-30: F-17b adds `422 via-without-lock`, `pairs-with-locks` and `invalid-via`; F-17b TP §6) |
| `GET /v1/sites/{siteId}/route-plans/{planId}` | `routes.plan` at the site | — | `200` row | `403`; `404` plan |

### 9. The plan slot (F16-D2, D3)

The supervisor gets a queue list, a poll interval, an optional run limit and a failure policy per
slot. `WORKER_PLAN_SLOTS` (1 or 2, default 1) adds plan slots that claim only `plan.route`, poll
every 200 ms (jitter 50 ms), kill a child after 15 s and fail jobs permanently; the general
slots keep their 1.5 s poll and never claim `plan.route`. Each slot reports its own health. At
the 5 s per-plan budget, one plan slot completes about 12 plans a minute install-wide (Risks).

There is no LISTEN wake-up for the plan slot. The live event is published by a definer SQL
function with `pg_notify`, as `app.map_publish_commit` does (ADR-0011, F-14a amendment);
ADR-0044 governs listening and the TypeScript live bus, which this does not change.

**End to end** is measured from the client sending `POST …/route-plans` to it receiving the
result from `GET …/route-plans/{id}` after the live event; for a leg, from sending the GET to
receiving its body. The budget for a 100-POI-stop plan on the minimum server:

| Stage | Budget |
| --- | --- |
| `POST` (tenant transaction, insert, enqueue) | ≤ 0.1 s |
| Poll until claimed | ≤ 0.25 s |
| Child start-up (spawn, imports) | ≤ 1.2 s |
| Load version, POIs, tables | ≤ 0.2 s |
| Solve (OR-Tools wall-clock limit) | ≤ 2.5 s |
| Write result, live event | ≤ 0.2 s |
| Event delivery and the `GET` | ≤ 0.2 s |
| **Total** | **≤ 4.65 s** |

If the measurement misses, the remedies are, in order: a pre-spawned single-use child per plan
slot (started as soon as the previous child exits, with the libraries imported, used for one job
and then ended, so F-20a's process-per-job rule holds); then a child that imports only its own
queue's handler; then a lower solution limit. Each is recorded in the build notes.

### 10. Data model (F16-D12, D13, D18)

```text
app.route_travel_tables (tenant-owned, insert-or-replace-stale)
  tenant_id, version_id → map_versions, engine_version int,
  status ∈ {ready, too_large, failed}, node_count int,
  tables bytea (only when ready), error_code text (only when failed), built_at
  CHECK ((status = 'ready') = (tables IS NOT NULL)), CHECK ((status = 'failed') = (error_code IS NOT NULL))
  PRIMARY KEY (tenant_id, version_id)

app.route_plans (tenant-owned)
  id uuid, tenant_id, site_id, map_id, version_id, robot_model_id,
  requested_by → persons, requested_at, request jsonb,
  state ∈ {pending, ok, ok_with_warnings, infeasible, failed}, reason text,
  result jsonb, finished_at, job_id
  indexes: (tenant_id, site_id, requested_at DESC), (state, requested_at) WHERE pending,
           (tenant_id, requested_by, site_id) WHERE pending
```

Both have `tenant_id` and forced RLS. `humanagi_tenant_rw` (the role of tenant transactions in
`api`) reads both, inserts plans and marks the requester's own pending plans `superseded`. The
worker's tenant role `humanagi_worker_rw` gets SELECT on `route_nodes`, `route_edges`,
`map_versions`, `map_pois`, `route_plans` and `route_travel_tables` for its handlers' tenant
transactions, and writes results and tables only through the definer functions
`app.route_plan_finish` and `app.route_tables_put`. The loop role `humanagi_worker` executes the
cross-tenant definer function `app.route_plan_sweep` (which calls `app.job_facts`). The backfill
is a migration block run as the schema owner (no function, no grant). `humanagi_tenant_rw`
executes `app.job_queue_depth` and `app.job_queue_depth_tenant`, which return counts only;
ADR-0058 records them, and ADR-0051 gets a dated note listing the three new `job_slots` readers,
as a reviewed relaxation of ADR-0037 T2 (an install-wide count, which the `429` already
reveals).

### 11. API, permissions and audit (F16-D14)

*   A new capability `routes.plan` at site level for tenant admins, site managers and
    operators guards all three routes. Any holder at the site may read any plan of that site
    (a shared workspace; the requester is shown). Analysts and viewers do not plan, and the
    console hides planning from them.
*   Request and response JSON Schemas generated from `packages/shared/src/routes/`; errors as
    in TP §8's endpoint table.
*   Audit: a plan request is neither a command nor a configuration change (CLAUDE.md §2
    rule 16), and a plan row is a short-lived proposal, so the route is listed in
    `services/api/src/audit/no-audit-routes.ts` with that reason, as CLAUDE.md §5.3's audit rule
    requires for an exemption. The worker handlers declare `AuditNone` for `plan.route` and
    `routes.tables`, as F-20a requires of every handler. F-17's route-version publish is
    audited.

### 12. Security and isolation

*   Both new tables have `tenant_id` and forced RLS; `api` reads them only in tenant
    transactions; the worker writes only through definer functions that check the tenant.
*   The leg-lookup cache is keyed by tenant, version and engine version and filled only from an
    RLS-checked row read, so one tenant never reads another's tables.
*   Inputs are validated by schema: at most 200 POI stops; node ids and the robot model must
    exist in the version and the catalogue (`unknown-node`, `unknown-robot-model`).
*   Load limits: plan requests 5 per 10 s per person, leg lookups 120 per minute per person
    (both keyed by the session); 6 plan requests per person per 60 s, `ROUTE_PLAN_MAX_PENDING_TENANT`
    (6) queued plan jobs per tenant and `ROUTE_PLAN_MAX_PENDING` (10) per install, counted
    under one install-wide advisory lock; decompression bounded by the 64 MB cache; a 15 s kill per plan
    child.
*   Logs carry ids and counts only (plan, version, tenant ids; stop counts), never names from
    the request.

### 13. Observability

One `plan_completed` log line per job: plan and version ids, stop counts, outcome, solver, limit
fired, and durations for queue wait, child start-up, loading, the solve and the write (the
stages of TP §9's budget). One `travel_tables_built` line per build with n and duration. Each
result carries its engine parameters and the row keeps the request. A plan from the exact
solver, or one where OR-Tools' solution limit fired, can be replayed exactly as a golden test;
where the wall-clock limit fired, a replay uses the same inputs but its order may differ. The
plan queue's oldest waiting job age is in the existing `job_stats` loop output.

### 14. Tests and measurement (F16-D5, D6, D7)

*   **Golden tests (real data):** sites A and C from `packages/shared/fixtures/maps/`, with
    their legacy stop lists committed as reduced fixtures (the mission's distinct `navigate`
    targets as node ids, names replaced; the data owner of sites A and C consented on
    2026-12-27), run through the core with OR-Tools' wall-clock limit off. Site C has 9 POI
    stops (12 `navigate` steps, 10 distinct nodes, one is home); site A has 25 (28 steps, 26
    distinct nodes, one is home). They assert: every constraint holds; every leg's consecutive
    pairs are arcs; site C's planned order has the optimum cost, computed independently in the
    test by an exhaustive search with pruning (branch and bound); for both sites, with the stops
    the plan dropped removed from the legacy order first, the planned cost is no higher than the
    legacy order's cost over the engine's least-cost legs; site A's two missing targets give
    `node_not_in_version` and its isolated nodes give `unreachable_from_start`.
*   **The 12-stop boundary:** 12 and 13 POI stops chosen by a fixed seed on site A's real graph:
    the 12-stop plan (exact solver) equals the branch-and-bound optimum; the 13-stop plan
    (OR-Tools) is no worse than a 2-opt solution from the same start.
*   **Tables:** summed hop times along `next` equal `time` for every pair on both sites.
*   **Parity:** the replicated BFS against the compiled `path_finder.cpp`; the TypeScript leg
    lookup against the Python engine.
*   **Benchmark:** the core's solve for 100 POI stops on site A's real graph (its main
    component), chosen by a fixed seed; the leg lookup is timed by `api`'s own test. CI runs the
    benchmark and fails above 2 × a baseline measured on CI's own runner (shared runner timings
    vary between runs). The acceptance measurement is run by hand on the minimum
    server with the whole stack up and recorded in the build notes: a 100-POI-stop plan and a
    leg lookup, end to end as TP §9 defines it, 95th percentile of 20 runs each, with the
    per-stage times.
*   **Tenancy:** cross-tenant tests for both tables and all three routes.

### 15. Rollout

The worker is deployed before `api`, as `humanagi upgrade` does (migrations, then images). The
migration adds the tables and functions and enqueues one `routes.tables` job per current
version. If `api` runs first, an old worker does not claim `plan.route`, so plan rows stay
pending until the new worker's sweep runs and ends them `busy` (job expired) or `job_missing`;
leg lookups answer `route-tables-pending`. Nothing reads the new tables before F-17, so a
rollback leaves them unused.

### 16. Phases

*   **P1: engine core, tables and leg lookups.** The Python core (space, tables, BFS, anchors,
    solvers), OR-Tools, the first migration (`app.route_travel_tables`, `app.route_tables_put`,
    the import-commit enqueue, the backfill block), the `routes.tables` job and its enqueue at
    publish, the capability `routes.plan`, the TypeScript leg lookup, golden and parity tests.
*   **P2: plans.** The second migration (`app.route_plans`, `app.route_plan_finish`,
    `app.route_plan_sweep`, the job functions), the live event, the request and read routes, the
    plan slot, the handler, the sweep loop, the benchmark.
*   **P3: documents and measurement.** ADR-0058, notes on ADR-0024 and ADR-0050, CLAUDE.md, the
    architecture document and its original, the backlog, and the acceptance measurement.

## Decisions

Decided by the author in the brainstorm, while drafting, and in the review's resolutions, all on
2026-12-27. In Alternatives Considered, "Rejected by author" refers to these records, "raised in
review" marks an option a reviewer proposed, and "Kept as F-18's fallback" marks the one option
kept for later use.

| ID | Decision | Where |
| --- | --- | --- |
| F16-D1 | Legs are node-id lists; F-16 marks anchors where the robot's BFS would leave the plan, and F-18 sends navigates at anchors | TP §4 |
| F16-D2 | Two kinds of request: leg lookups synchronous in `api` from stored travel tables; plans as `plan.route` jobs on a plan-only slot polling every 200 ms | TP §1, §3, §7, §9 |
| F16-D3 | Plan jobs are never retried: plan slots fail them permanently and kill a child after 15 s; the handler writes the failures it sees, the sweep the rest; a newer request supersedes the same person's pending plans; a per-person request rate limit, 6 plan requests per person per 60 s, and job caps per tenant (6) and per install (10); no LISTEN wake-up | TP §8, §9 |
| F16-D4 | Time from compiled edge speeds, else the version's assumed speed; source per hop; travel time only; navigate overhead counted and reported; energy `null` | TP §2, §6 |
| F16-D5 | Acceptance measured by hand on the minimum server, end to end as TP §9 defines it, at the 95th percentile; CI catches regressions | TP §9, §14 |
| F16-D6 | The 100-POI-stop benchmark uses site A's real graph | TP §14 |
| F16-D7 | Golden tests on the committed real stop lists of sites A and C (distinct targets), asserting properties and an optimum computed independently by branch and bound | TP §14 |
| F16-D8 | Constraints: start, end, required order (fixed or partial); windows and locks move to F-17 | TP §5 |
| F16-D9 | Default start and end: node 0 (the robot's home); without node 0, the lowest-id extra dock; else `no_home` | TP §5 |
| F16-D10 | Typed outcomes; unreachable POIs dropped with reasons; exact solve up to 12 POI stops | TP §5, §6 |
| F16-D11 | Blind edges cost 2× and warn; one-way edges are honoured and warned as guidance | TP §2 |
| F16-D12 | Plans are made on the site's current version and pinned to it | TP §8, §10 |
| F16-D13 | Plan rows: forced RLS, a site live event with the plan id, deleted after 7 days, not audited | TP §8, §10, §11 |
| F16-D14 | Capability `routes.plan` for tenant admins, site managers and operators, on all three routes | TP §11 |
| F16-D15 | Versioned schemas in `packages/shared/src/routes/`; a pure engine core that takes stops as node ids | TP §1, §5, §6 |
| F16-D16 | ADR-0058 refines D-24 and records the plan-job rules; notes on ADR-0024 and ADR-0050 | TP §16 |
| F16-D17 | Minimum self-hosted server: 4 vCPU x86_64 (2020 or later), 16 GB RAM, 200 GB SSD, running the whole phase 1 stack; also NFR-22's reference hardware | Non-Functional Requirements |
| F16-D18 | Travel tables built by a `routes.tables` job (enqueued at publish, at import, on demand and by a migration backfill) or inline by the plan handler; one row per version, `ready`, `too_large` or `failed`, rebuilt when stale; stored in PostgreSQL | TP §3 |

## Alternatives Considered

### The platform's path as an estimate only (F16-D1)

The robot would get one `navigate` per stop and find its own way between stops. Rejected by
author: the legacy robot routes by fewest hops and ignores length, cost factors and direction,
so the platform's path and its time estimate would not match what the robot drives.

### One `navigate` per hop, with no anchors (F16-D1)

It imposes the plan with no anchor logic. Kept as F-18's fallback: every node becomes the
end of a navigate, so the robot stops and may turn to each node's recorded heading at every
node, and a 28-stop route over 500 m becomes an estimated 150 steps. Anchors give the same path with
a navigate only where the robot's own BFS would differ.

### Steering the robot's BFS by re-ordering neighbours in the file (F16-D1)

Rejected by author (raised in review): it breaks F-15a's byte-stable generated files (sorted
keys and neighbours), and it cannot express cost factors or speeds.

### A full route version as F-16's output (F16-D15)

Rejected by author: route versions need an edit model (via-points, locks, approach headings)
and a publish that a person audits; designing those without F-17's screens would fix a contract
F-17 then has to work around. F-16 stores a short-lived plan that F-17 copies.

### The engine as a library only, with the API left to F-17 (F16-D2)

Rejected by author: without a job and an API, the speed targets in NFR-22 could not be
measured end to end until F-17, and the queue, slot and tenancy work would land in F-17.

### A request that waits for the job (F16-D2)

`api` would enqueue the job and hold the HTTP request open until it finishes. Rejected by
author: each waiting request holds a connection through Nginx for up to 5 s; a restart of `api`
loses every wait; and `api` cannot learn of completion without a LISTEN outside the live bus
(ADR-0044). A stored row with a live event and a read fallback has none of these.

### Leg paths through the job queue (F16-D2)

Every leg change would be a job. Rejected by author: each job starts a new process (about
1 s) and idle slots poll every 1.5 s, so the 1 s target cannot be met before the path is even
computed.

### A warm planner process per plan slot (TP §9, F16-D5)

A long-lived child with OR-Tools imported, reused across jobs. Rejected by author: it amends F-20a's
process-per-job rule (crash isolation and memory release per job). TP §9 allows 1.2 s for a
normal child's start-up; the benchmark and the acceptance measurement check it, and a
pre-spawned single-use child is the first remedy.

### A second shortest-path engine in TypeScript (F16-D2)

Rejected by author (raised in review): two cost models that can drift apart. `api` only follows the
pointers and reads the arc values the Python engine stored, and a parity test checks the
anchor walk.

### A LISTEN wake-up for the plan slot (F16-D3)

Rejected by author: ADR-0044 allows LISTEN only in one TypeScript module, its check does not scan
Python, and a plan slot polling every 200 ms costs about ten index probes a second (two per
claim). Revisit if the measurement shows the poll misses its budget.

### Travel tables built in the publish transaction, by a loop, or in object storage (F16-D18)

Rejected by author (raised in review): inside the publish's transaction a build error would abort
the publish and hold its lock during the build; a loop has no tenant (F-20a) and cannot read
tenant rows; in object storage every lookup fetches an object and a second store needs backup
and verification. A tenant-scoped job, enqueued in the producer's transaction, has none of
these.

### Tables built on first use only (F16-D18)

Rejected by author: the first leg lookup after each publish would wait for a job. Enqueueing
at publish removes that wait in the usual case; the on-demand enqueue covers the rest.

### A planning key and per-robot-profile tables (F16-D18)

Rejected by author (raised in review): every robot model has the same unconfirmed profile
until input 4, and nothing in F-16 uses key equality. Both are additive when input 4 or F-15c
needs them (Future Improvements).

### Planning on any published version, or on a draft (F16-D12)

Rejected by author: a plan on an old version would describe a map the robots no longer get, and a
draft can change while a plan is computed. F-17 re-plans when the version changes.

### Other default starts: an extra dock first, or the robot's position (F16-D9)

Rejected by author (raised in review): an extra dock first would move every default plan off the
robot's home as soon as a site marks an extra dock, while the robot and the legacy missions treat
node 0 as home. The robot's position belongs to F-18 and F-27 (a live robot); a fixed rule gives
the same answer for the same version, which the golden tests and reports need.

### Auditing every plan, or keeping plans forever (F16-D13)

Rejected by author: plans are proposals produced on every plan request; auditing them would
fill the tenant chain with non-decisions, and keeping them would grow a table that nothing reads
once F-17 has copied the plan. The route version a person publishes in F-17 is the audited
record.

### Planning for site managers only (F16-D14)

Rejected by author: CLAUDE.md §10 says operators and site managers plan, and operators already
dispatch (`robots.command`). The CLAUDE.md §6 row is raised as a documentation conflict.

### OR-Tools for every size (F16-D10)

Rejected by author while drafting: an exact solve up to 12 POI stops gives a deterministic
optimum, which a solution-limited OR-Tools run does not guarantee.

### Sparse or on-demand tables for large graphs (F16-D18)

Rejected by author for now: real graphs have 38 to 126 nodes. Above 1,000 nodes the plan job
could run one Dijkstra per stop and store nothing (Future Improvements).

### Other blind-edge weights, or forbidding blind edges (F16-D11)

Rejected by author: some legs have no sighted alternative, so a ban would drop reachable POIs; any
weight is a guess until measured, and 2.0 is a named parameter. Every blind hop is warned.

### One-way edges as a soft cost or a warning only (F16-D11)

Rejected by author: with anchors the robot drives the directed planned path, so a one-way edge
is kept in practice except during on-board recovery; planning against it would plan a path a
site manager marked as wrong. The warning states the recovery exception.

### Other minimum servers: 2 vCPU and 8 GB, or 8 vCPU and 32 GB (F16-D17)

Rejected by author while drafting. With 2 vCPU, planning shares two cores with every other
container, so the 5 s target is at risk whenever a map import, a grid build or analysis runs.
With 8 vCPU and 32 GB, the floor for customers' self-hosted installs rises beyond a small server
or one cloud VM. 4 vCPU and 16 GB leave one core for planning while analysis uses others, at the
size of a small server.

### Golden tests against the legacy order only, or a fixed expected order (F16-D7)

Rejected by author: the legacy order alone says nothing about optimality, and a fixed expected
order breaks on every engine change that finds an equal-cost order. An independent optimum and
property assertions survive both.

### Separate ADRs for the D-24 refinement and the ADR-0050 amendment (F16-D16)

Rejected by author: the plan-job rules (never retried, a run limit, plan slots) exist only for
this engine; one ADR keeps them with their reason, and ADR-0050 gets a dated note pointing to
it.

### Energy from guessed robot specs (F16-D4)

Rejected by author: specs must be real data (CLAUDE.md §5.2); energy and the charging stop
wait for input 4.

### Synthetic graphs for the 100-POI-stop benchmark (F16-D6)

Rejected by author (raised in review): maps are physical data that must be real; 100 POI stops
placed on site A's real graph exercise the solver at the target size without an exception to the
fixture policy.

### The CI runner as reference hardware (F16-D5)

Rejected by author (raised in review): the backlog names the minimum self-hosted server, and shared
runner timings vary between runs. CI tracks regressions; acceptance is measured on the named
server.

### Time windows and locked legs in F-16 (F16-D8)

Rejected by author (raised in review): a plan has no departure time or site schedule yet, and locks
mean something only inside F-17's edit model. A plan with a fixed order already covers a locked
sequence.

## Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| The edge team's answers change how anchors work (turns at anchors, BFS start node) | Anchors are a separate output; F-18 can fall back to one `navigate` step per hop. The BFS oracle pins today's code |
| Paths that need many anchors are slower in practice than their estimate | `navigateOverheadS` is reported and measured from recorded runs; weighing anchors in path choice is a Future Improvement |
| The minimum server misses the budget with the stack busy | The log breaks the time into TP §9's stages; the named remedies follow in order; if still missed, the design returns to review |
| A backlog beyond what the plan slots finish in 60 s (about 12 plans a minute per slot) makes plans expire and fail with `busy` | The install-wide cap `ROUTE_PLAN_MAX_PENDING` counts queued and active plan jobs, superseded ones included, so at the 5 s per-plan budget the queue stays below what the slots finish in 60 s (`429 planning-busy` instead); plans slower than the budget can still expire as `busy`. Fairness: the tenant cap (6) is below the install cap (10) and counts jobs, superseded included, and a per-person request rate limit stops one person filling it; with `WORKER_PLAN_SLOTS=2`, set the caps to 20 and 12 by hand; the oldest waiting job age is logged |
| A graph whose tables cannot be built | The build writes a `failed` row with its code; lookups answer `422 route-tables-failed` and plans `tables_failed` instead of retrying; the next engine version rebuilds it |
| A hung child blocks the plan slot | A 15 s kill per plan child; the row ends `failed` with `timeout` within about 30 s |
| Estimates mislead before input 4 and capture durations | Results carry `energy: null`, `dwellS: null` and caveats; F-17 shows them as not estimated |
| Tables grow with large graphs (n²) | No tables above 1,000 nodes (`too_large`); about 190 KB raw for today's largest graph; the `api` cache is bounded at 64 MB |
| One tenant reads another's tables through the `api` cache, or floods decompression | The cache is keyed by tenant and filled only after an RLS-checked read; lookups are rate-limited and the cache is bounded |

## Non-Functional Requirements

*   **Speed:** leg lookup ≤ 1 s and 100-POI-stop plan ≤ 5 s end to end (TP §9), at the 95th
    percentile of 20 runs on the minimum self-hosted server (NFR-22).
*   **Reference hardware (F16-D17):** the minimum self-hosted server is 4 vCPU x86_64 (2020 or
    later), 16 GB RAM and a 200 GB SSD, running the whole phase 1 stack. It is also NFR-22's
    reference hardware.
*   **Tenancy and security:** both new tables have `tenant_id` and forced RLS; the worker writes
    only through definer functions; the cache is keyed by tenant; cross-tenant tests for every
    table and route; inputs validated by schema; load caps (TP §12).
*   **No silent loss:** a plan that cannot run ends `failed` with a reason (TP §6), within about
    30 s of its claim (or about 10 s after its deadline if never claimed) once the worker runs;
    it is never left pending.
*   **Contracts:** request and result schemas are versioned (`…v1`); later fields are additive.

## Future Improvements

*   Energy, the battery reserve and the charging stop, and a robot speed cap per model, once
    input 4 supplies real specs.
*   Weighing anchors in path choice, once `navigateOverheadS` is measured.
*   A pre-spawned single-use plan child, if the measurement needs it (TP §9).
*   A LISTEN wake-up for the plan slot, if polling misses its budget.
*   A cost grid, once a grid of trust `planning` exists.
*   On-demand planning (one Dijkstra per stop, nothing stored) for graphs above 1,000 nodes.
*   A content key that lets equal graphs share tables, when F-15c's closures or F-18 need it.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Each item names its file, what changes and why. Paths are from the repository root. Item
numbers are referred to elsewhere in this design.

### Phase P1: engine core, tables, leg lookups

1.  **OR-Tools dependency.** `workers/worker/pyproject.toml`, `workers/worker/uv.lock`: add
    `ortools==9.15.6755` (resolves with `numpy==2.5.5` and `protobuf==6.33.6` for Python 3.12
    on x86_64 Linux, aarch64 Linux and macOS arm64, checked on 2026-12-27; the worker does not
    depend on the robot proto package's `protobuf<5`) and, in the dev group,
    `jsonschema==4.25.1`. Run `uv lock`; add a mypy override for `ortools.*`; record the worker
    image size change in the build notes.
2.  **Engine package.** `workers/worker/src/humanagi_worker/routes/__init__.py` and
    `routes/engine/__init__.py` (new): the pure core, importing no database or storage module.
    It exposes `build_space`, `build_tables`, `leg`, `anchors`, `plan` and their dataclasses.
3.  **Planning space.** `routes/engine/space.py` (new): `Space` from plain rows (nodes with
    `neighbors` in order, edges with direction and cost factor, the compiled `edge_settings`,
    the version's settings, and the cost parameters `hopOverheadS`, `navigateOverheadS`,
    `blindFactor`). It builds the directed arcs and, per arc, the speed, where the speed came
    from (TP §2), the time and the cost. The 1,000-node check lives here: above it, `Space`
    raises `GraphTooLarge`.
4.  **Tables.** `routes/engine/tables.py` (new): `cost`, `time` and `next` from one
    `scipy.sparse.csgraph.dijkstra` per destination on the reversed graph, with the smallest-id
    successor among equal-cost choices (within 1e-9); `bfs` by a NumPy BFS that replicates
    `findPathBFS`; the arc table; `encode` and `decode` for blob format 1 (TP §3). `build_tables`
    returns a `too_large` result when `Space` raises `GraphTooLarge`.
5.  **Legs and anchors.** `routes/engine/legs.py` (new): `leg(tables, a, b)` returns the nodes,
    the hops read from the arc table, the totals with navigate overhead, `anchorCount`, the
    warnings (`blind_edges`, `one_way_guidance`) and the caveats; `anchors(tables, nodes)`
    implements TP §4.
6.  **Ordering.** `routes/engine/order.py` (new), in TP §5's order:
    1.  defaults (node 0, else the lowest-id extra dock, else `no_home`) and reachability;
    2.  `fixed` order with drops;
    3.  Held–Karp up to 12 POI stops, over all subsets with the drop penalty and precedence;
    4.  OR-Tools above 12: depots, disjunctions, precedence on a position dimension, integer
        centisecond costs, `PATH_CHEAPEST_ARC`, `GUIDED_LOCAL_SEARCH`, a solution limit of 200
        and a 2.5 s time limit (`plan(…, time_limit_s: float | None = 2.5)`; `None` turns the
        time limit off, for tests);
    5.  released pairs and `no_reachable_stops`.

    It returns the order, the dropped stops with reasons, the solver name, and which limit
    ended the search (`"solutions"`, `"time"` or `None`).
7.  **Result.** `routes/engine/result.py` (new): assembles the result (TP §6 field table), sets
    `ok`, `ok_with_warnings` or `infeasible` by TP §6's rules, fills `caveats`, and writes the
    reason and warning messages in CLAUDE.md §20.8 wording, one function per code.
8.  **Engine version.** `packages/shared/src/routes/engine-version.json` (new:
    `{ "engineVersion": 1 }`), read by `api`; its Python twin
    `workers/worker/src/humanagi_worker/routes/engine_version.py` (new: `ENGINE_VERSION = 1`);
    `workers/worker/tests/routes/test_engine_version.py` (new) fails when the two differ, as
    `packages/db/python/tests/test_contract.py` does for queue names.
9.  **Shared schemas.**
    *   `packages/shared/src/routes/schema.ts` (new): the request, result, leg and plan-row
        schemas of TP §6's field table, as TypeScript schema objects; the problem-type and
        reason-code lists.
    *   `packages/shared/src/routes/route-plan-request.schema.json`,
        `route-plan-result.schema.json`, `route-leg.schema.json` and `validators.gen.ts`
        (generated; `$id` `humanagi.route-plan-request.v1` and so on), written by
        `packages/shared/src/routes/schema.test.ts` (new) through a `gen:routes` script in
        `packages/shared/package.json`, as `maps/editor/validators.test.ts` writes its
        validators through `gen:validators`; the test fails when a generated file is stale
        (comparing parsed JSON, as `live/schema.test.ts` does, so formatting does not matter) and
        checks that the schemas accept the golden results and reject extra fields.
        `.prettierignore` gains `packages/shared/src/routes/*.schema.json` and
        `packages/shared/fixtures/routes/`.
    *   `packages/shared/src/routes/index.ts` (new: types and the re-exports);
        `packages/shared/package.json`: a `"./routes"` export.
    *   The worker's tests validate results against the generated JSON files with `jsonschema`.
10. **First migration.** `db/migrations/20270115100000_route_tables.sql` (new; dated after the
    newest, `20270112100000`):
    *   `app.route_travel_tables`: `tenant_id uuid NOT NULL`, `version_id uuid NOT NULL`,
        `engine_version integer NOT NULL`, `status text NOT NULL CHECK (status IN ('ready',
        'too_large', 'failed'))`, `node_count integer NOT NULL`, `tables bytea`, `error_code
        text`, `built_at timestamptz NOT NULL DEFAULT now()`; `PRIMARY KEY (tenant_id,
        version_id)`; `FOREIGN KEY (tenant_id, version_id) REFERENCES app.map_versions
        (tenant_id, id)`;
        `CHECK ((status = 'ready') = (tables IS NOT NULL))`, `CHECK ((status = 'failed') =
        (error_code IS NOT NULL))`; forced RLS with the `tenant_isolation` policy `TO
        humanagi_tenant_rw, humanagi_owner, humanagi_worker_rw` (as `map_pois.sql:63`; the owner
        must be named, or the definer functions see no rows); SELECT for `humanagi_tenant_rw` and
        `humanagi_worker_rw`. The worker's
        existing SELECT on `route_nodes`, `route_edges`, `map_versions` and `map_pois` is reused.
    *   `app.route_tables_put(version_id, engine_version, status, node_count, tables,
        error_code)`: SECURITY DEFINER, the caller's tenant only; inserts the row when none
        exists for `(tenant_id, version_id)`; replaces the existing row when its
        `engine_version` is lower than the given one; otherwise (equal or higher) changes
        nothing; EXECUTE for `humanagi_worker_rw`. Throughout this plan a row is **stale** when
        its `engine_version` is lower than `ENGINE_VERSION`.
    *   `app.map_import_commit`: replaced with the body of its latest definition,
        `db/migrations/20270101100000_map_editor.sql:606-757`, copied verbatim with its
        `-- audit-reviewed:` markers, plus one statement: `app.job_enqueue('routes.tables',
        jsonb_build_object('versionId', v_version_id), jsonb_build_object('uniqueKey',
        'route-tables:' || v_version_id))` for the version it makes current. The enqueue is in
        SQL, unlike `import_job.py`'s follow-up jobs, because this function is where the version
        becomes current.
    *   The backfill: a `DO $$` block at the end, as `map_editor.sql:910-943` does, with
        `engine_version = 1` written into it. For each tenant it saves and sets `app.tenant_id`,
        `app.request_id` and the actor, and enqueues `routes.tables` for every version that is
        current for its Map and has no row of engine version 1. A later migration that raises
        `ENGINE_VERSION` repeats the block with its number.
11. **Tables job.** `workers/worker/src/humanagi_worker/routes/tables_job.py` (new): the
    `routes.tables` handler. In its tenant transaction it reads the version's nodes, edges,
    settings and compiled `edge_settings`; builds the tables with the core, or a `too_large`
    row; writes a deterministic build error (an invalid graph, an engine exception on the data)
    as a `failed` row with its code; lets an I/O error raise, so the queue retries it; calls
    `app.route_tables_put` in its result transaction; declares `AuditNone("derived data,
    rebuilt from a published version")`. Registered in
    `workers/worker/src/humanagi_worker/handlers/__init__.py`.
12. **Enqueue at publish.** `workers/worker/src/humanagi_worker/maps/publish_job.py`: when
    `app.map_publish_commit` returns a version number (not NULL), in the same result
    transaction, `q.enqueue("routes.tables", {"versionId": …}, unique_key=f"route-tables:{…}")`
    through `TenantQuery.enqueue` (`packages/db/python/src/humanagi_db/tenant.py`). No build
    happens in the publish.
13. **Leg lookup in `api`.**
    *   `services/api/src/db/route-tables.ts` (new): reads the tables row and the version's node
        ids in a tenant transaction; decodes blob format 1 (Node `zlib.inflateSync`, typed
        arrays, valid because the header keeps every array 4-byte aligned); a format version it
        does not know counts as pending. A cache of decoded tables, keyed by tenant, version and
        engine version, bounded at 64 MB and evicting the least recently used: each request
        first reads the row's `engine_version`, `status` and `built_at` (a primary-key read of
        three columns, no blob), and reads the blob only on a cache miss. `TABLES_ENQUEUE_EXEMPT
        = { auditExempt: "enqueues derived-data work; no state a person changed" } as const`
        lives here, following `DRAFT_EXEMPT` in `services/api/src/db/map-editor.ts`.
    *   `services/api/src/routes/route-legs.ts` (new): `GET
        /v1/sites/:siteId/map-versions/:number/route-leg` (TP §7): follows `next`, reads hop
        values from the arc table, runs the anchor walk over `bfs`, takes `navigateOverheadS`
        from the blob header; a missing or stale row enqueues `routes.tables` through
        `packages/db/src/jobs.ts`'s `enqueue(q, "routes.tables", { versionId }, { uniqueKey:
        "route-tables:<version_id>" })`, and the transaction returns a "pending" marker and
        commits (a throw would roll the enqueue back); outside the transaction the handler sets
        `Retry-After: 5` with `reply.header` and sends `route-tables-pending` (409) through
        `sendProblem`; `too_large` answers `422 graph-too-large`, `failed` `422
        route-tables-failed`; the `robotModel` query parameter is optional and checked against
        the catalogue. Capability `routes.plan`. Rate limit through
        `services/api/src/plugins/rate-limit.ts`: `max: 120`, `timeWindow: '1 minute'`,
        `keyGenerator` from the console session's hash (one person's session) as
        `services/api/src/routes/commands.ts` does. The enqueue writes, so the transaction
        passes `TABLES_ENQUEUE_EXEMPT`. Leg warnings name node ids ("Hop 12 → 13 is blind:
        obstacle avoidance off"); their message functions match the Python engine's, which the
        golden legs check. Registered in `services/api/src/server.ts`;
        `services/api/openapi/v1.json` regenerated (`pnpm --filter @humanagi/api
        openapi:update`) so P1 ends with `openapi.test.ts` passing.
14. **Problem types.** `services/api/src/plugins/problem.ts`: `route-tables-pending` (409),
    `graph-too-large`, `route-tables-failed`, `unknown-node`, `unknown-robot-model` (422) with
    titles; the P2 types in item 23.
15. **Capability.** `packages/shared/src/access/capabilities.ts`: `routes.plan` at site level for
    tenant admins, site managers and operators; the access tests in
    `packages/shared/src/access/`, and `apps/console/src/shell/registry.test.ts`'s persona
    capabilities, updated.
16. **Queue names.** `packages/shared/src/jobs/queues.ts`: `routes.tables`;
    `packages/shared/src/jobs/queues.json` regenerated (`pnpm --filter @humanagi/shared
    gen:queues`); `packages/db/python/src/humanagi_db/queues.py` updated; the existing contract
    tests cover both.
17. **BFS oracle.**
    *   `tools/routes/stub/navigation/path_finder.hpp` (new): the stub header: `namespace
        navigation`; `struct GraphNode` with `std::vector<int> neighbors` and `double x, y, z`;
        `using ExcludedEdges = std::set<std::pair<int, int>>`; the `PathFinder` class
        declaration with the static methods the `.cpp` defines; the includes it relies on
        (`<algorithm>`, `<unordered_set>`, `<array>`, `<map>`, `<vector>`, `<set>`,
        `<utility>`).
    *   `tools/routes/bfs_oracle.cpp` (new): reads a plain-text graph (one line per node: id,
        then neighbour ids), calls `PathFinder::findPathBFS` for every ordered pair with
        `std::cout` redirected to a null buffer (the `.cpp` prints ANSI text), and writes the
        paths to standard error, which the script captures.
    *   `tools/routes/gen_bfs_oracle.sh` (new): converts the fixture graph JSON to the text
        format with a short Python snippet, compiles
        `docs/inputs/edge-navigation/src/src/navigation/path_finder.cpp` unmodified with the stub
        (`g++ -std=c++17`), and writes `packages/shared/fixtures/routes/bfs-site-a.json` and
        `bfs-site-c.json` (committed; regenerated by hand when the inputs change).
18. **Stop lists.** `tools/maps/reduce_sample_map.py`: a `--mission <path>` option that reads a
    legacy mission JSON and writes `stops.json` (`{ "source": "<site letter>, legacy mission",
    "navigateTargets": [node ids in mission order] }`; asset and site names are never written);
    the `SOURCE.md` template inside the script changes from "The mission file is left out" to a
    description of the stop list, and its hard-coded consent date becomes a per-site value. Site
    A uses its 28-step mission, site C its 12-step mission. Running the script again must leave
    `cloud.pcd` and `graph.json` byte-identical (checked with `git diff`). The output:
    `packages/shared/fixtures/maps/site-a/stops.json`, `site-c/stops.json` and their regenerated
    `SOURCE.md` files, which record the data owner's consent (2026-12-27). The golden tests take
    the distinct `navigate` targets other than the home node (node 0).
19. **Golden legs for parity.** `workers/worker/tests/routes/gen_golden_legs.py` (new): writes,
    for sites A and C, `packages/shared/fixtures/routes/tables-site-{a,c}.bin` (blob format 1)
    and `golden-legs-site-{a,c}.json`: 200 ordered node pairs per site chosen by a fixed seed,
    plus every ordered pair among the stop list's distinct `navigate` targets and the home node
    (node 0), including unreachable pairs, each with the engine's leg. `test_legs.py`
    regenerates both in memory and fails when a committed file differs (the tables compared
    after decompression, so the zlib build does not matter), so a stale fixture fails the test.
20. **P1 tests.**
    *   `workers/worker/tests/routes/test_space.py`, `test_tables.py`, `test_legs.py`,
        `test_order.py`, `test_result.py` (new): direction, speed sources, the 1,000-node limit,
        ties on destination-rooted trees, summed hop times equal to `time` for every pair on
        both sites (within 1e-3 s), blob encode and decode, drops, released pairs, outcome rules
        and caveats.
    *   `workers/worker/tests/routes/test_bfs_oracle.py` (new): the replicated BFS equals the
        oracle fixtures for every pair.
    *   `workers/worker/tests/routes/test_golden.py` (new): sites A and C, TP §14's assertions,
        OR-Tools' time limit off, compared against an optimum computed by a branch-and-bound
        search in the test file; the 12- and 13-stop boundary test on site A's graph.
    *   `workers/worker/tests/routes/test_tables_job.py` (new): `ready`, `too_large` and
        `failed` rows; a stale row replaced; the same engine version left alone; an I/O error
        raised for retry.
    *   `workers/worker/tests/maps/test_publish_job.py`: the publish enqueues `routes.tables`.
    *   `workers/worker/tests/test_registry.py`: the product queue list gains `routes.tables`.
    *   `services/api/src/routes/route-legs.test.ts` (new): the TypeScript lookup, decoding
        `tables-site-{a,c}.bin`, equals the golden legs; `409` and an enqueue without tables or
        with stale tables; `422` for `too_large` and `failed`; an unknown blob format counts as
        pending; unreachable answers; the cache is keyed by tenant, version and engine version;
        a lookup takes under 50 ms (median of 50).
    *   `services/api/test/db/catalog.int.test.ts`: `WORKER_TABLES` gains
        `route_travel_tables` (its policy names the owner); the grant and definer expectations
        for `route_tables_put`.
    *   `services/api/test/db/cross-tenant.int.test.ts` and
        `services/api/test/db/fixtures/synthetic/tenants.ts`: a row builder and the per-table
        entries for `route_travel_tables` (`KEY = "version_id"`; listed in `NO_UPDATE` and
        `NO_DELETE`, as `cross-tenant.int.test.ts:66-204` expects for tables without full update
        or delete grants); and `seedMaps()` in `tenants.ts` inserts, per tenant, one
        `route_travel_tables` row for the seeded version (`status 'too_large'`, `tables NULL`,
        `node_count 2`, `engine_version 1`; both CHECKs pass without a blob), because the test
        reads an existing row of each tenant (`rowOf()`, `cross-tenant.int.test.ts:94-102`).
    *   `services/api/test/auth/sessions.int.test.ts`: `EXPECTED` gains the leg route with the
        matrix's persona keys: `tenantAdmin` and `siteManager` `404` (the matrix site has no map
        version, as for `GET …/pois`), `otherSiteManager` and `viewer` `403`, and `none`,
        `platform` and `suspended` as the existing version routes; `urlOf` adds `from=0&to=1`
        for `/route-leg`.
    *   `services/api/test/maps/routes.maps.test.ts` (new, stack): a publish and an import lead
        to tables, and a leg lookup answers from them.

### Phase P2: plans

21. **Second migration.** `db/migrations/20270116100000_route_plans.sql` (new):
    *   `app.route_plans`: `id uuid PRIMARY KEY`, `tenant_id uuid NOT NULL`, `site_id uuid NOT
        NULL`, `map_id uuid NOT NULL`, `version_id uuid NOT NULL`, `robot_model_id uuid NOT NULL
        REFERENCES app.robot_models`, `requested_by uuid NOT NULL REFERENCES app.persons`,
        `requested_at timestamptz NOT NULL DEFAULT now()`, `request jsonb NOT NULL`, `state text
        NOT NULL CHECK (state IN ('pending', 'ok', 'ok_with_warnings', 'infeasible',
        'failed'))`, `reason text`, `detail jsonb`, `result jsonb`, `finished_at timestamptz`,
        `job_id uuid NOT NULL`; `CHECK ((state IN ('pending','ok','ok_with_warnings') AND reason
        IS NULL) OR (state = 'infeasible' AND reason IN
        ('no_home','no_reachable_stops','graph_too_large')) OR (state = 'failed' AND reason IN
        ('superseded','bad_input','tables_failed','engine_error','timeout','internal_error','busy','worker_lost','job_missing')))`
        and `CHECK ((detail IS NOT NULL) = coalesce(reason = 'bad_input', false))`; composite
        foreign keys `(tenant_id, site_id) REFERENCES app.sites (tenant_id, id)` and
        `(tenant_id, version_id) REFERENCES app.map_versions (tenant_id, id)`; the indexes of TP
        §10; forced RLS with `tenant_isolation` `TO humanagi_tenant_rw, humanagi_owner,
        humanagi_worker_rw`; SELECT and INSERT for `humanagi_tenant_rw`, plus a column grant
        `UPDATE (state, reason, finished_at)` for superseding (as `map_editor.sql:270-284`
        grants columns); SELECT for `humanagi_worker_rw`.
    *   `app.route_plan_finish(plan_id, outcome, result, reason, detail)`: SECURITY DEFINER,
        the caller's tenant only; per outcome: `ok`/`ok_with_warnings` with a result and no
        reason; `infeasible` with a result (`engine.solver` `none` when no solve ran) and a
        reason; `failed` with no result, a reason, and `detail` only for `bad_input`. When the
        row's state is `pending`, it updates the row, publishes `site.route_plan.finished` with
        the plan id through `pg_notify` on `hf_live_site`, and returns `true`; for any other state
        it changes nothing, publishes nothing and returns `false`. EXECUTE for
        `humanagi_worker_rw`.
    *   `app.job_facts(job)`: SECURITY DEFINER, in the job-function family; returns `state`,
        `dead_reason`, `expires_at`, `lease_until` and `failure_kind` (`run_limit` when the last
        error is exactly `run_limit`, else `other`); never error text; checks the current
        tenant, as `app.job_state` does (ADR-0051 §2 limit 4); no grantee: only
        `app.route_plan_sweep` calls it.
    *   `app.job_queue_depth(queue)` and `app.job_queue_depth_tenant(queue)`: SECURITY DEFINER;
        the count of queued and active jobs of a queue, install-wide or for the current tenant;
        EXECUTE for `humanagi_tenant_rw`.
    *   `app.route_plan_sweep()`: SECURITY DEFINER, cross-tenant, EXECUTE for `humanagi_worker`.
        Under the advisory-lock key `humanagi.routes.plans-sweep`, for each tenant in turn it
        saves and sets the tenant, request and actor context (as
        `20270112100000_map_pois.sql:273-305` does), applies TP §8's mapping through
        `app.job_facts`, publishes `site.route_plan.finished` for each row it closes, and deletes
        plans whose `finished_at` is more than 7 days old; it returns counts for the loop's tick
        log.
22. **Queue name and live event.**
    *   `packages/shared/src/jobs/queues.ts`: `plan.route` (item 16's files regenerated).
    *   `packages/shared/src/live/events.ts`: type `site.route_plan.finished`, an optional
        `planId` on `LiveEvent`, and `planId` added to `parseLiveEventClient`'s whitelist.
    *   `packages/shared/src/live/schema.ts`: `LiveEventSchema` gains the
        `site.route_plan.finished` literal and `planId: Type.Optional(Uuid)`; `encodeLiveEvent`
        forbids `planId` on every other type and does not require it on
        `site.route_plan.finished`, exactly as it treats `commandId`; `app.route_plan_finish`
        and `app.route_plan_sweep`, the two SQL publishers, always set it;
        `packages/shared/src/live/schema/live-event.schema.json` regenerated with
        `UPDATE_SCHEMAS=1 pnpm --filter @humanagi/shared test`; `schema.test.ts` cases.
23. **Plan routes.** `services/api/src/routes/route-plans.ts`,
    `services/api/src/routes/route-plan-schemas.ts` (importing item 9's schemas) and
    `services/api/src/db/route-plans.ts` (new): `POST /v1/sites/{siteId}/route-plans` and `GET
    …/route-plans/{planId}` (TP §8). The POST, in this order, in one tenant transaction under
    the install-wide advisory transaction lock `humanagi.routes.plan-request`:
    1.  checks the version (`409 map-not-current`), the robot model, the start and end nodes,
        and the stops (`poi-not-in-version`, `duplicate-stop`, `pair-not-in-stops`,
        `order-has-cycle`);
    2.  sets the same person's pending plans for the site to `state = 'failed'`, `reason =
        'superseded'`, `finished_at = now()`, publishing no live event (the requester asked for
        the newer plan);
    3.  checks the caps, on counts taken before this request's job and row exist: `429
        too-many-pending-plans` when the person already has 6 or more requests with
        `requested_at` in the last 60 s (across sites, superseded ones included), or when
        `app.job_queue_depth_tenant('plan.route')` ≥ `ROUTE_PLAN_MAX_PENDING_TENANT`; `429
        planning-busy` when `app.job_queue_depth('plan.route')` ≥ `ROUTE_PLAN_MAX_PENDING`;
    4.  enqueues `plan.route` with `{ planId }` (a uuid generated by `api`) and
        `expireInSeconds: 60`, through `packages/db/src/jobs.ts`'s `enqueue`;
    5.  inserts the `app.route_plans` row with the returned job id.

    A rejected request (`409`, `422`, `429`) rolls the transaction back, so step 2's supersede
    is not kept. The transaction passes `PLAN_REQUEST_EXEMPT = { auditExempt: "a plan is a
    short-lived proposal, neither a command nor a configuration change" } as const`, defined in
    `services/api/src/db/route-plans.ts`. Rate limit: `max: 5`,
    `timeWindow: '10 seconds'`, the console-session `keyGenerator`. The GET's `requestedBy.name`
    comes through `app.tenant_people()`, as `services/api/src/db/maps.ts` does (the tenant role
    cannot read `app.persons`). Problem types follow TP §8's
    endpoint table; `services/api/src/plugins/problem.ts` gains `poi-not-in-version`,
    `duplicate-stop`, `pair-not-in-stops`, `order-has-cycle` (422), `too-many-pending-plans` and
    `planning-busy` (429, `Retry-After: 10`). `services/api/src/config.ts`:
    `ROUTE_PLAN_MAX_PENDING` (default 10) and `ROUTE_PLAN_MAX_PENDING_TENANT` (default 6), with
    `services/api/src/config.test.ts` cases. Registered in `services/api/src/server.ts`.
24. **No audit.** `services/api/src/audit/no-audit-routes.ts`: the plan request, with the same
    reason as `PLAN_REQUEST_EXEMPT` and a pointer to F-17's audited route-version publish.
25. **OpenAPI.** `services/api/openapi/v1.json` regenerated again for the plan routes (`pnpm
    --filter @humanagi/api openapi:update`).
26. **Per-slot supervisor.** `workers/worker/src/humanagi_worker/supervisor.py`: the
    `Supervisor` takes one `SlotSpec(queues, poll_s, jitter_s, run_limit_s, permanent_failures,
    client)` per slot in place of one queue list, one client and a concurrency; slots that share
    a `JobQueue` client name the same one. A child past its slot's
    run limit is killed and recorded with `app.job_fail(job, token, 'run_limit', true)`; on a
    slot with `permanent_failures`, every failure is recorded as permanent, including a child
    that exits for another reason. A graceful stop still releases the job (`job_release`), as
    today. Health is per slot and keeps F-20a's rule: a slot makes progress on a claim attempt,
    successful or empty, and on every pass of its supervision loop (every 0.2 s while a child
    runs, `supervisor.py:255`), so a long job does not stop it; the one heartbeat is written when
    every slot made progress within 15 s (`HEALTHY_WITHIN_S`). The `started` event in
    `__main__.py` logs the slot specs.
    *   `workers/worker/src/humanagi_worker/config.py`: `WORKER_PLAN_SLOTS` (1–2, default 1; any
        other value is a configuration error at start-up).
    *   `workers/worker/src/humanagi_worker/__main__.py`: two `JobClient`s and one `Supervisor`:
        `WORKER_CONCURRENCY` general slots (today's count; the registry's queues minus
        `plan.route`; poll 1.5 s, jitter 0.5 s, no run limit, failures as today) sharing the
        client on the existing two-connection pool; `WORKER_PLAN_SLOTS` plan slots
        (`plan.route`, poll 0.2 s, jitter 0.05 s, run limit 15 s, permanent failures) sharing a
        client on their own `connect_pool(size=1)`, so a busy general slot or loop cannot hold
        the connection a plan claim needs.
27. **Plan handler.** `workers/worker/src/humanagi_worker/routes/plan_job.py` (new):
    1.  reads the plan row; if it is not pending (for example superseded), completes the job
        without planning and without writing the row; otherwise, in test mode, sleeps for
        `testDelayS` (below) before step 2;
    2.  resolves the POIs to nodes; loads the version rows and the tables, building missing or
        stale ones inline;
    3.  runs the engine;
    4.  in one result transaction, first writes any inline-built tables row (`ready`,
        `too_large` or `failed`) through `app.route_tables_put`, then calls
        `app.route_plan_finish` once, with one of:
        *   success or infeasible: `(plan_id, outcome, result, reason, NULL)`, with a reason only
            for `infeasible`;
        *   bad input, a `failed` tables row (stored or just built inline) or an engine
            exception: `(plan_id, 'failed', NULL, reason, detail)`, with `bad_input` and
            `detail` `{ code: "version_changed" | "poi_moved" }`, `tables_failed`, or
            `engine_error`;
    5.  logs `plan_completed` (TP §13).

    The handler honours a `testDelayS` field in the job payload, sleeping before step 2, only
    when the registry is built with test hooks: `WORKER_TEST_HOOKS=1` reaches
    `routes.plan_job.handler(test_hooks=…)` through a new `test_hooks` parameter of
    `product_handlers` in `handlers/__init__.py` (as `grid_job.handler(sensor_height_m=…)`
    receives its setting; `tests/test_registry.py` updated); otherwise the field is ignored. If
    `app.route_plan_finish` returns `false` (the row closed meanwhile), the handler logs
    `plan_already_closed` and completes. A `too_large` tables row gives an
    `infeasible` result with `graph_too_large`.
    Declares `AuditNone("a plan is a proposal (F-16 TP §11)")`. Registered in
    `handlers/__init__.py`.
28. **Sweep loop.** `workers/worker/src/humanagi_worker/routes/plans_sweep.py` (new):
    `Loop("routes.plans_sweep", interval_s=10, timeout_s=8, …)` calling
    `app.route_plan_sweep()`; registered in `workers/worker/src/humanagi_worker/loops.py` after
    `maps.poi_links`. Its key `humanagi.routes.plans-sweep`, and the request lock
    `humanagi.routes.plan-request`, are added to ADR-0050's lock-key list (item 32).
29. **Compose.** `deploy/compose/docker-compose.yml`: `WORKER_PLAN_SLOTS:
    ${WORKER_PLAN_SLOTS:-1}` on `worker`; `ROUTE_PLAN_MAX_PENDING:
    ${ROUTE_PLAN_MAX_PENDING:-10}` and `ROUTE_PLAN_MAX_PENDING_TENANT:
    ${ROUTE_PLAN_MAX_PENDING_TENANT:-6}` on `api`. `deploy/compose/.env.example`: the three
    variables and the comment `# With WORKER_PLAN_SLOTS=2, set ROUTE_PLAN_MAX_PENDING=20 and
    ROUTE_PLAN_MAX_PENDING_TENANT=12.`
30. **Benchmark.** `workers/worker/tests/routes/bench_plan.py` (new): the core's solve time for
    100 POI stops on site A's main component, chosen by a fixed seed, with the time limit off
    (solution limit 200, deterministic), median of 5 runs, printed as JSON.
    `bench_plan.py --baseline tests/routes/bench-baseline.json` exits 1 when the median exceeds
    2 × the baseline; when the file is absent it prints the median and passes.
    `workers/worker/tests/routes/bench-baseline.json` (new): the median from the benchmark
    step's log on the first P2 `push` run (where, with no baseline file, the step prints the
    median and passes), copied into the file by hand. `.github/workflows/ci.yml`: a step in the
    `python` matrix job with `if: matrix.path == 'workers/worker'` that runs the benchmark with
    `--baseline`. The stage durations of TP §9 come only from the hand measurement (item 38).
31. **P2 tests.**
    *   `workers/worker/tests/routes/test_plan_job.py` (new): pending, superseded, bad input and
        an engine exception written as `failed` with their reasons, `graph_too_large`,
        `tables_failed`, the inline tables row in the same result transaction.
    *   `workers/worker/tests/test_supervisor.py`, `test_config.py`: slot specs, polls, the run
        limit recorded as `run_limit`, permanent failures on plan slots, the graceful-stop
        release, per-slot health (a general slot running a job longer than 15 s stays healthy),
        the per-slot client; the setting.
    *   `workers/worker/tests/test_loops.py` and `test_registry.py`: the loop list gains
        `routes.plans_sweep`, the queue list `plan.route`.
    *   `services/api/src/routes/route-plans.test.ts` (new, `FakeDb`): request validation, the
        edge cases of item 23, supersede, capability checks per role.
    *   `services/api/test/db/route-plans.int.test.ts` (new, a real database): cross-tenant reads
        and writes fail for `route_plans`; the definer functions refuse other tenants' rows; the
        three caps, made deterministic against the live worker: as the superuser the test
        inserts queued `plan.route` job slots with `run_after` an hour ahead, which no worker
        claims and the depth functions count, then checks the tenant and install caps
        (superseded plans' queued jobs included); two concurrent requests run with the seeded
        depth one below a cap, so exactly one succeeds; the per-person cap is met by calling the
        request function in `services/api/src/db/route-plans.ts` directly (no HTTP, so the
        route's rate limit does not fire first). The HTTP rate limit has its own case in
        `route-plans.test.ts`.
    *   `services/api/test/db/catalog.int.test.ts`: `WORKER_TABLES` gains `route_plans`; the
        `job_%` function map gains `job_facts`, `job_queue_depth`, `job_queue_depth_tenant` and
        their grantees (`job_facts` none); the ADR-0051 list of `job_slots` readers gains
        `job_facts`, `job_queue_depth` and `job_queue_depth_tenant`; the limit 3 list
        (cross-tenant) gains `job_queue_depth`, the limit 4 list (tenant-checked) `job_facts` and
        `job_queue_depth_tenant`; the grant and definer expectations for `route_plan_finish` and
        `route_plan_sweep`.
    *   `services/api/test/db/cross-tenant.int.test.ts` and its fixtures: a row builder and the
        per-table entries for `route_plans` (listed in `NO_UPDATE` and `NO_DELETE`: it has only a
        column-level UPDATE grant); and `seedMaps()` inserts, per tenant, one `route_plans` row
        (`state 'pending'`, the seeded site, map and version, `seed.persons.p1`, the `GO2-W`
        model id, `job_id gen_random_uuid()`, `request '{}'`).
    *   `services/api/test/auth/sessions.int.test.ts`: `EXPECTED` gains the two plan routes with
        the matrix's persona keys: the POST gives `tenantAdmin` and `siteManager` `409
        map-not-current` (no version at the matrix site); the GET gives them `404`: `urlOf`
        gains `.replace(":planId", MATRIX_PLAN)`, a fixed uuid constant beside `MATRIX_COMMAND`
        that no plan has; `otherSiteManager` and
        `viewer` `403`; `none`, `platform` and `suspended` as the pois route. `PAYLOADS` gains a
        POST body.
    *   `services/api/test/maps/routes.maps.test.ts` (stack): request, job, live event,
        result.
    *   `services/api/test/worker/support.ts`: a `worker("kill")` action (`docker kill`, no
        grace period), beside `stop` and `start`.
    *   `services/api/test/worker/routes.stack.test.ts` (new; run by `worker-test`, which has
        the Docker socket): as the database superuser it inserts, with raw SQL, the rows the
        plan row's foreign keys need (a tenant, site, person, map and one version row, as
        `test/maps/pois.maps.test.ts`'s `verifiedCapture()` writes rows directly; robot model
        `GO2-W` is seeded); then it generates a plan id, enqueues `plan.route` through `addJob`
        (`services/api/test/worker/support.ts`) with `{ planId, testDelayS }` and
        `expireInSeconds: 60`, and inserts the plan row with the returned job id, as the API
        route does. Cases: `timeout` (`testDelayS: 20`);
        `worker_lost` (`testDelayS: 30`, `worker("kill")` before the 15 s run limit, then
        `worker("start")` so the sweep runs); `busy` (the worker stopped, a job enqueued, a 70 s
        wait past the 60 s expiry, the worker started); each swept row sends the live event.

### Phase P3: documents and measurement

32. **ADRs.** `docs/adr/0058-route-planning-on-the-graph.md` (new): refines D-24: graph only,
    two kinds of request, travel tables built by a job, anchors, typed outcomes, the plan
    contract, plan jobs that have a 15 s run limit and are never retried, no LISTEN wake-up, and
    the job-depth functions, which give `humanagi_tenant_rw` an install-wide count, as a
    reviewed exception to ADR-0051 §2. Dated notes on
    `docs/adr/0024-route-planner-and-on-robot-replanning.md` (steps 1–5 interim; the output is a
    plan; no NOTIFY wake-up), `docs/adr/0050-job-queue-in-postgresql.md` (plan jobs have a 15 s
    run limit and are never retried; per-slot queues; the two new lock keys; no NOTIFY wake-up)
    and `docs/adr/0051-worker-database-access.md` (the three new `job_slots` readers;
    `job_facts` returns a classified kind, never error text). `docs/adr/README.md`: the ADR-0058
    row.
33. **CLAUDE.md and the roles table.** In the same commit, CLAUDE.md §6's capability table and
    the architecture document's roles table (`pnpm check:docs` requires them to match) gain the
    row "Request route plans | – | Yes | Yes | Yes | – | –" (super admin, tenant admin, site
    manager, operator, analyst, viewer), following F16-D14; the existing "Maps, POIs, routes,
    places, thresholds" row is unchanged (route versions are F-17's). CLAUDE.md also changes
    §10 (the two kinds of request, the plan slot, the interim steps), §12 (per-slot queues),
    §15 (`RoutePlan` and `RouteTravelTables` rows; the `route_edges` wording corrected), §16
    (the new routes and the live event), §18 and §19 (the minimum self-hosted server, NFR-22's
    reference hardware), and the ADR list at the top.
34. **Architecture document.** `docs/architecture/architecture-design.md`: "Route planner" (the
    auto route creation steps, the two kinds of request), the roles table (item 33), the data
    model (`RoutePlan` and `RouteTravelTables`, matching CLAUDE.md §15), the
    deployment section and NFR-22's row. Manual step for the author: the same changes in the
    claude.ai original.
35. **Backlog.** `docs/backlog.md`: F-16 rewritten (with F-20a in Depends on) and marked done
    when built. F-17 gains: time windows, locked legs, copying plans into route versions,
    showing energy and capture time as not estimated. F-18 gains: compiling legs with anchors,
    the version check against the robot's handover. F-27 gains: reuse of the engine core,
    starting from the robot's node. F-15c gains: closures in the planning space and tables.
36. **Designs index.** `docs/designs/README.md`: the F-16 row.
37. **Build notes.** This design gains a "Build notes" section recording deviations, the
    image-size change and the benchmark baseline.
38. **Acceptance measurement.** On the minimum server with the stack up: the benchmark's
    100-POI-stop plan and a leg lookup, end to end as TP §9 defines it (request sent to result
    received), 95th percentile of 20 runs each, with the per-stage times; recorded in the build
    notes. If a target is missed, apply TP §9's remedies in order; if it is still missed, stop
    and return the design to review.

### Verification Plan

*   `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm check:docs`.
*   `cd workers/worker && uv run pytest` (engine, golden, oracle, handlers, loops, supervisor);
    CI's `python` matrix job runs the same, with the benchmark step.
*   `pnpm test:worker` (F-20a's stack tests, which exercise the rewritten supervisor, and the
    plan failure paths).
*   `pnpm check:migrations` and `pnpm check:audit-migrations` (the import-commit copy keeps its
    `-- audit-reviewed:` lines).
*   `pnpm test:db` (catalog, cross-tenant, route-plan tenancy and caps), `pnpm test:maps` (stack:
    tables after a publish and an import, leg lookup, plan end to end).
*   No `buf` check is needed: no `.proto` file changes.
*   The acceptance measurement (item 38).

## Build notes

Recorded on 2026-12-27, when P1–P3 were built.

**Deviations from the plan.**

*   `app.route_plans` has one more CHECK than item 21 lists: `state = 'pending'` exactly when
    `finished_at` is null.
*   The leg lookup's cache also compares the row's `built_at`, so a row rebuilt in place (never
    by the same engine version today) is not served from a stale entry.
*   An order pair of one POI with itself answers `order-has-cycle` (a cycle of one), not
    `pair-not-in-stops`.
*   The plan job takes the robot model code from the stored request: `humanagi_worker_rw` has no
    grant on `app.robot_models`, and `api` checked the code before enqueueing.
*   An `infeasible` result whose ordering gives no reason is written with `no_reachable_stops`.
*   A plan slot kills a child at the run limit even after it entered its result transaction; a
    child that completed by then is accepted as completed.
*   A publish writes each node's neighbours sorted, in `route_nodes` and in the graph file the
    robot receives (`neighboursOf`, F-15a). Anchors on a published version can therefore differ
    from the imported version of the same graph; the tables follow the robot's file. The stack
    test checks the import's leg against the golden leg and only the anchors' shape after a
    publish.
*   The golden comparison of OR-Tools' order allows 0.01 s per leg: OR-Tools solves on
    centisecond integer costs.

**Image size.** OR-Tools and what it brings (pandas, protobuf, absl, immutabledict) add about
180 MB to the worker image (OR-Tools 89 MB, pandas 84 MB); the dev image is 825 MB.

**Benchmark.** `tests/routes/bench_plan.py` (100 POI stops on site A's main component, time limit
off) gave a median of 22.8 s on the author's development machine (Apple silicon, 5 runs).
`bench-baseline.json` holds 40.2 s, the median from the first P2 CI run (GitHub Actions
`ubuntu-latest`), per item 30; the step fails above 80.5 s. This is the
search without the 2.5 s wall-clock limit; a production plan stops at the limit with the best
order found (`limitFired`).

**Acceptance measurement (item 38).** Not yet run: it needs the minimum server (4 vCPU, 16 GB)
with the stack up. On 2026-12-28 the author marked F-16 done with this measurement deferred: it
is run before the first pilot and recorded here. If a target is missed then, TP §9's remedies
apply in order, and if it is still missed the design returns to review.

## Drift report (2026-12-28)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `ac22266`.
The text above is kept as approved; these notes correct or complete it.

*   **Fixed in code: observability (TP §13).** `plan_completed` now carries the plan and version
    ids, the requested, planned and dropped stop counts, and `queue_wait_ms` (claim time less
    `requested_at`; the claim time is `lease_until` less ADR-0050's 300 s lease), `startup_ms`,
    `load_ms`, `solve_ms` (with the engine's own `engine_solve_ms`) and `write_ms`, beside
    `duration_ms`. Tables built inline by the plan handler log `travel_tables_built` too
    (`inline: true`).
*   **Fixed in code: tests.** `workers/worker/tests/routes/test_contract_schemas.py` validates the
    engine's results on sites A and C (with dropped stops), an infeasible result and the golden
    legs against the generated JSON Schemas with `jsonschema` (item 9). `test_tables_job.py` has
    the I/O-error case: it raises for the queue's retry and writes no row (item 20).
*   **Corrected: the result contract (TP §6).** Every `dropped[]` entry also carries a required
    `message` (the CLAUDE.md §20.8 wording, for example "Pump 3 (node 4) can't be reached from the
    start"); `packages/shared/src/routes/schema.ts` is the contract.
*   **Corrected: how the tables are built (TP §3, item 4).** One all-sources Dijkstra on the forward
    graph gives the costs; `next` is then taken by scanning arcs in (from, to) order for the
    smallest successor on the destination's tree. The tie tolerance is relative,
    1e-9 × max(1, cost). The tested properties (smallest-id ties, summed hop times equal `time`)
    are those of the text above.
*   **Corrected: Held–Karp (TP §5).** It is plain Python, not NumPy. Ties keep the first minimum
    found (a strict `<`, the smallest final index), which is deterministic but not always the
    lexicographically smallest order.
*   **Corrected: where `too_large` is decided (item 4).** `build_tables` takes a built space and
    never answers `too_large`; `store.build_row` (and `build_space`'s `GraphTooLarge`) decide it.
*   **Corrected: `leg()` and caveats (item 5).** `Leg` has no caveats; callers add
    `caveats(tables)` (the leg lookup, the golden legs, the result's totals).
*   **Corrected: the backfill block (item 10).** It sets `app.tenant_id` and `app.request_id` per
    tenant and restores nothing, as the precedent it follows (`map_editor.sql`) does; it sets no
    actor, since it writes no audit row.
*   **Corrected: the BFS-oracle stub (item 17).** `GraphNode`'s `x, y, z` are `float`; the BFS
    never reads them.
*   **Corrected: stop lists (item 18).** The consent date of the reduced cloud and graph stays
    2026-12-21 in the script; the stop list's own consent date is a separate option,
    `--stops-consent` (default 2026-12-27). `stops.json`'s `source` names the fixture label
    ("site-a, legacy mission"), not the bare letter.
*   **Corrected: P1 test files (item 20).** The cases of `test_space.py`, `test_tables.py`,
    `test_order.py` and `test_result.py` are in `test_engine.py`; `test_legs.py` holds the
    parity-fixture check.
*   **Corrected: the worker stack test (item 31).** It writes the plan row with foreign keys off
    (`session_replication_role = replica`) and random site, Map, version and person ids, in place
    of inserting those rows: the timeout, `worker_lost` and `busy` jobs never read them.
*   **Corrected: the plan row's schema (TP §11).** The GET response, and so the OpenAPI document,
    gives `request` and `result` as free-form objects (the serializer would otherwise drop
    properties of the contract's open `objects` fields); the POST body uses the contract's request
    schema, and the tests check results against the contract's result schema.
*   **Done in documents.** CLAUDE.md §15 and the architecture data model now say `route_edges`
    carry the edge's own `blind` and `speed`, with compiled speeds in `map_versions.edge_settings`;
    the NFR-22 rows say the targets are measured end to end at the 95th percentile (the claude.ai
    original updated too).
*   **Accepted: a zero-length leg has no anchors (TP §4).** The robot is already at the stop, so no
    `navigate` step is sent (`legs.py`'s comment; `test_engine.py`).
*   **Deferred: the acceptance measurement (item 38)**, until before the first pilot, as the
    build notes say.

## Drift report (2026-12-29)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `54c7cb0`. The text above is kept as approved.

- **Accepted: one shared tables cache (F-17a).** The leg-lookup cache is one `TablesCache` in `server.ts`, shared with F-17a's route endpoints, which decode tables through it when they compute validity, under the server's default rate limits. It is still keyed by tenant, version and engine version, filled only after an RLS-checked read and bounded at 64 MB, so the bound on decompression holds without the lookup limit.
- **Still deferred: the acceptance measurement (item 38)**, until before the first pilot (commit `5a91e42`); NFR-22 stays unverified until then.
