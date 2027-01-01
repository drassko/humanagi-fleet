# F-17a Route planner workspace: routes and route versions

*   **Author:** Dragan Stankovski
*   **Status:** Approved by the author on 2026-12-29, after a seven-lens Goldfish brainstorm,
    `/egm:egm-review` Stages 5–9 and a Stage 9 re-audit, with every finding resolved. Built in
    P1–P4 on 2026-12-29 (see "Build notes"); both themes reviewed against screen 04 by the
    author on 2026-12-29. Done.
*   **Date:** 2026-12-28
*   **Backlog item:** F-17 Route planner workspace (Full), [`docs/backlog.md`](../backlog.md). This
    design splits the item into **F-17a** (this design) and **F-17b** (route editing). It also adds
    a new item, **F-15d** (POI tasks), and moves the time window, the live-map route layer and
    "dispatch now or schedule" to F-18. See "Backlog and architecture changes".
*   **Implements:**
    *   Route planner (planning a route, validation) in the
        [Architecture Design Document](../architecture/architecture-design.md);
    *   UC-33;
    *   screen 04, in part;
    *   decisions D-23 and D-24 ([ADR-0024](../adr/0024-route-planner-and-on-robot-replanning.md)),
        refined by a new ADR: ADR-0059, "Route versions and validity across map versions".
*   **Depends on:**
    *   F-15a: the map-draft lease, published versions and handovers
        ([design](F-15a-map-editor.md));
    *   F-15b: POIs ([design](F-15b-points-of-interest.md));
    *   F-16: travel tables, leg lookups and plans ([design](F-16-route-planning-engine.md),
        [ADR-0058](../adr/0058-route-planning-on-the-graph.md)).
*   **Related records:**
    *   [ADR-0050](../adr/0050-job-queue-in-postgresql.md): the job queue;
    *   [ADR-0054](../adr/0054-zones-compiled-into-the-graph.md): zones compiled into the graph, so
        no published edge crosses a wall or no-go zone;
    *   [ADR-0057](../adr/0057-poi-aims.md): POI aims.
*   **Inputs:**
    *   5 (sample maps): the real site-A map and its stop list in
        [`docs/inputs/maps/SOURCE.md`](../inputs/maps/SOURCE.md);
    *   4 (robot model specs), still missing, so energy, battery and capture time are not
        estimated.
*   **Review history:**
    *   **Brainstorm (2026-12-28):** a seven-lens Goldfish brainstorm.
    *   **Drafting (2026-12-28):** the author chose the validity table and the `changed` state.
    *   **`/egm:egm-review` round 1 (2026-12-29):** Stages 5–9 ran on the unchanged draft and found
        8 Blockers and more than 60 Majors in total. The author accepted the Stage 8 reshape
        (A1–A5) and every proposed fix:
        *   tasks moved to a new item, F-15d;
        *   validity computed in `api` on first read and stored once;
        *   validity decided by drivability;
        *   no `changed` state;
        *   no worker-side draft follow, no `stale` state, and no `routes.map_id`.

    *   **Stage 9 re-audit (2026-12-29):** all six round-1 Blockers were confirmed resolved. It
        found 1 Blocker (audit-coverage drivers) and 20 Majors, all applied by the author's
        "auto accept".

    The working reports are `goldfish_review_report_f17a_round1.md` and
    `goldfish_review_report.md`; the Decisions section is the record. The author's decisions are
    F17-D1 to F17-D13.

--------------------------------------------------------------------------------

## Terms

*   **Map**: one coordinate frame of a site, whose published versions share node ids (F-13,
    F-15a). A site has one current Map at a time (`app.site_maps.current_map_id`).
*   **Map version**: a published, immutable state of a Map's route graph, POIs and zones,
    numbered per site (v12, v13, …). Each Map has a current version (`app.maps.current_version_id`).
*   **Re-map**: an import that creates a new Map replacing the old one
    (`app.maps.replaced_by_map_id`). Node ids and POI placements do not carry across.
*   **Route**: a named, site-level record that a person plans and publishes over time. It has at
    most one draft and any number of published versions.
*   **Route version**: one published, immutable state of a route:
    *   its ordered stops (start dock, POIs, end dock);
    *   the legs between them;
    *   the map version and engine version they were computed on;
    *   the plan it came from.

    Numbered per route (r1, r2, …).
*   **Leg**: the path between two consecutive stops, as F-16 returns it:
    *   a list of route-graph node ids;
    *   per hop, its speed (`speedMps`) and whether it is blind;
    *   **anchors**: the nodes where the robot's own fewest-hop search would leave the planned
        path, so the robot must be sent a separate navigate there (ADR-0058).
*   **Blind hop**: a hop on an edge whose `blind` flag is set in the map (F-15a). The robot drives
    it with obstacle avoidance off (F-16's warning: "Hop a → b is blind: obstacle avoidance off").
*   **Engine version**: F-16's planning engine version (`packages/shared/src/routes/engine-version.json`).
    Travel tables and route legs record the engine version they were computed with.
*   **Validity**: whether a route version can be dispatched on a given map version:
    *   `valid`: the robot would drive every stored leg the same way (TP §3);
    *   `needs_replan`: it would not, or a stop is gone. Reasons are given.

    Four more states are worked out when read and never stored:
    *   `evaluating`: that version's travel tables are still being built;
    *   `tables_unavailable`: the tables are too large or failed;
    *   `map_replaced`: the map version belongs to another Map than the route version's;
    *   `no_map`: the site has no map.
*   **Dock**: node 0 (the recovery home) or a node marked as a dock (`route_nodes.dock`) in that
    map version (F-15a).
*   **Fencing number**: a counter on a draft that goes up when someone takes the draft over. A save
    from the previous holder carries the old number and is refused (F-15a).
*   **Result transaction**: the transaction in which a worker job writes its result and marks
    itself done, so both commit or fail together (ADR-0050). F-17a adds no job; the term appears
    only where F-16's jobs are described.

--------------------------------------------------------------------------------

## Overview

F-16 built the route planning engine: travel tables for each published map version, a leg lookup
between two nodes, and plans that order a set of POIs into a route. Nothing yet keeps a plan. A
plan is a proposal on the site's current map version, deleted seven days after it finishes, and
nothing can be dispatched from it.

F-17a adds the records and the workspace that turn a plan into something a robot can run:

1.  **Routes and route versions.**
    *   A site manager or tenant admin opens the route planner (Routes in the side navigation).
    *   They pick POIs on the shared map canvas or from a list, run Auto-plan, reorder stops,
        validate, and publish an immutable route version.
    *   Operators can run plans in the same workspace to look at options, but no draft is kept
        for them and they cannot publish.
2.  **Validity across map versions.** After a map publish, `api` checks each route version the
    first time someone (or, later, F-18) asks about it on the new map version. It stores the
    answer once.
    *   A route whose driven path, anchors or blind hops changed, or whose stops are gone, needs
        a re-plan.
    *   A route whose only change is a speed limit stays valid, with its new travel time shown.
    *   Nothing is re-planned automatically.

F-17a ends at a published route version. Dispatching it is F-18. Saying what a robot captures at
each POI is the new item F-15d.

## The Problem

Two gaps stand between F-16 and a dispatchable inspection mission.

**Plans are not routes.** A site manager who has adjusted a plan has nowhere to keep it. The next
person, or the same person a week later, plans again from scratch and may get a different order.
F-18 needs a stable, named, reviewed object to send to a robot, and an audit record of who
published it.

**Routes go stale when the map changes, and nobody can tell which ones.** A route is planned on one
map version, and site managers publish new versions as the site changes (for example weekly: a
wall added, a speed zone changed, a node moved). Some changes alter the path a robot drives on a
route; most do not. Three easy answers are wrong:

*   **Block every route on every map publish.** Site managers would re-plan twenty routes after
    adding a note to the map, and would learn to re-publish without looking.
*   **Compare only the nodes and edges on the route's stored path.** The legacy robot finds its
    own path with a fewest-hop search over the whole graph (ADR-0058). An edge added anywhere can
    change where that search leaves the planned path. A route whose stored nodes are all unchanged
    can then be driven differently.
*   **Re-plan each leg and compare.** F-16's leg lookup returns the *cheapest* path. A near-equal
    detour, a speed change elsewhere or a new engine version can change the cheapest path while
    the robot would still drive the stored one exactly as before. Routes would be flagged for no
    physical reason.

The platform has to find out, per route version and map version, whether the robot would drive
the stored legs the same way. It must record the answer, so that "why is dispatch blocked?" can
always be answered.

## Goals

*   **G1. Build and publish a route.** A tenant admin or site manager can go from an empty planner
    to a published route version on the site's current map version:
    *   select POIs, on the map or from a list;
    *   Auto-plan with F-16 as it is, with no contract change;
    *   reorder stops;
    *   validate and publish.

    The route version keeps its stops, the legs the server computed, its map version, its engine
    version, the source plan id and the full plan result. It can therefore be traced after the
    plan is deleted.
*   **G2. One editor at a time.** Each route has at most one draft, held by one person under a
    lease.
    *   Others see who holds it and can view it read-only.
    *   A tenant admin can take it over.
    *   The lease is the F-15a map-draft lease, moved into shared code and reused, not copied.
*   **G3. Validity per map version.** For any route version and any map version of the same Map,
    `api` answers `valid` or `needs_replan` (with reasons and the travel time), or `evaluating`,
    `tables_unavailable`, `map_replaced` or `no_map`.
    *   The answer is computed the first time it is asked for, on that version's travel tables,
        and stored with the engine version it was computed with.
    *   A route is `valid` when every stored hop still exists in the allowed direction, every
        hop's blind status is unchanged, the robot's own search still gives the stored anchors,
        and every stop node and POI is still there.
    *   A speed change keeps the route `valid`, with the new time and the changed hops listed.
    *   A route on a replaced Map reads `map_replaced`.
    *   A new engine version gets new answers.
    *   Nothing is re-planned automatically.
*   **G4. Publish only what the server computed.** Publish recomputes every leg on the site's
    current map version. It refuses when the path or anchors differ from what the person saw, and
    stores the server's legs.
*   **G5. Roles as the role table says.**
    *   Tenant admins and site managers create, edit, publish and delete routes.
    *   Operators can open the planner and run plans; no draft is created for them, and Validate
        and Publish are hidden.
    *   Every role sees published routes.
*   **G6. Say what is not known.** None of these passes silently:
    *   energy and capture time read "Not estimated";
    *   battery reads "Battery reserve not checked";
    *   validation says closures are not checked.
*   **G7. Usable without a mouse, in both themes.** Every map action has a list equivalent: a
    stop list with move-up and move-down, and a POI picker list. Both themes match screen 04 for
    the parts F-17a builds.
*   **G8. Audited.** These audit actions are written in the same transaction as the change they
    record:
    *   `routes.route.created`, `routes.route.renamed`, `routes.route.deleted`;
    *   `routes.draft.opened`, `routes.draft.taken_over`, `routes.draft.discarded`;
    *   `routes.version.published`;
    *   `routes.validity.flagged`, written by the system when a stored answer is `needs_replan`.
*   **G9. Measured.** Success means:
    *   **An end-to-end test on the real site A** (Playwright, against the stack), in both themes,
        with axe, keyboard only:
        *   seed POIs on the reachable stop-list nodes;
        *   select them, Auto-plan, reorder, validate and publish;
        *   check that the stops the plan drops are listed with their reasons.
    *   **Validity tests on synthetic map edits** published as a new version under an existing
        route:
        *   `needs_replan` for:
            *   an edge removed on a leg;
            *   a one-way edge reversed;
            *   an edge added elsewhere that moves an anchor;
            *   a hop made blind;
            *   a POI removed or moved;
            *   a dock removed;
        *   `valid`, with a new time, for a speed change on a hop;
        *   `valid`, with the time unchanged, for an edit away from the route.
    *   **Displayed numbers:** on-screen distance and time equal the stored route version's.
    *   **Immutability:** a published route version and a stored validity answer never change.
        Both tables are insert-only, with a grant test.
    *   **Timing:** a recorded timing mark from a reorder to the redrawn route, kept as a
        regression guard. F-17a sets no threshold. NFR-22, "leg re-plan ≤ 1 s on the minimum
        server", belongs to F-17b's leg editing and F-16's deferred measurement.

## Non-Goals

| Not in F-17a | Why | Where it goes |
| --- | --- | --- |
| Via-points, locked legs, the F-16 contract and engine change they need, undo/redo, version compare, the 1 s leg-edit target | Split decided in the brainstorm; the contract change belongs with that work | F-17b |
| Tasks on POIs (sensor action and parameters per aim slot) | F-17a never reads them; the model must be keyed by aim slot, and the catalogue must expose actions and parameters | F-15d |
| Thresholds and analysis location | Analysts edit them without map rights; outside map versions | F-22 |
| Dispatch, schedules, the time window | They need a departure time | F-18 |
| The live-map route layer | Nothing to show before runs exist | F-18 |
| Pass-through stops | Today's robot pauses at every navigate target | F-18 |
| Corridor width and deviation policy, even stored | Nothing reads them yet; today's robot does not use them | F-19 |
| Closures in route validation | F-15c not built | F-15c |
| Meet & Greet routes | Meet & Greet input missing | F-27 |
| Battery and energy estimates | Input 4 missing | With input 4 |
| Approach heading | Not controllable on a graph-only engine: the robot reaches a node along an edge, and aims are relative to the node heading (ADR-0057) | Not planned (2026-12-30: F-17b shows the stop heading read-only, F17b-D7) |
| Archiving routes | Obsolete routes cost nothing until read; a route with no published version can be deleted | F-17b, if data shows a need |
| Keeping or sharing an operator's plan | Operator mode kept minimal | Not planned |
| Automatic re-planning after a map publish | A person re-plans | Not planned |
| A "better path available" note | Not needed to decide dispatch | Not planned |

## Backlog and architecture changes

| Where | Today | After | Decision |
| --- | --- | --- | --- |
| `docs/backlog.md` F-17 | One item | **F-17a Route planner workspace** (this design; Full) and **F-17b Route editing** (via-points, locked legs, the F-16 contract change, undo/redo, version compare, the 1 s leg-edit target; Full; depends on F-17a) | F17-D1 |
| `docs/backlog.md` (new) | — | **F-15d POI tasks** (Full; depends on F-15b; inputs 3): a list of tasks per POI keyed by aim slot (sensor action and parameters from the slot's sensor-type descriptor); the platform-type view gains each slot's actions and parameters; validation against the aim's capturing slots | F17-D7 |
| `docs/backlog.md` F-18 | Dispatch | Adds the time window, "dispatch now or schedule", the live-map route layer, pass-through stops, dispatch only when the route version is `valid` on the robot's handover version (through `api`'s validity function), recording the tasks a run used; depends on F-15d | F17-D2, F17-D3 |
| `docs/backlog.md` F-19 | Re-planning on the robot | Adds corridor width and deviation policy on route versions | F17-D11 |
| `docs/backlog.md` F-22 | Thresholds | Adds the judging record (thresholds and analysis location per POI task, outside map versions) | F17-D7 |
| Every "Depends on: F-17" | F-17 | F-17a or F-17b, item by item | F17-D1 |
| Architecture document, UC-33 | Actor "Operator / Site manager … and publish it" | Actor "Site manager (tenant admin)"; operators plan only | F17-D9 |
| Architecture document, route planner section and RouteVersion entity | A route version belongs to one map version | A route version is planned on one map version and is valid on others as recorded (validity per map version) | F17-D3 |
| CLAUDE.md §6 | "Maps, POIs, routes, places, thresholds" | Adds the row "Create and publish routes" (tenant admin, site manager) | F17-D9 |
| CLAUDE.md §10, §11, §15, §16 | — | A F-17a summary (as F-16 has); "Route" valid on recorded map versions; the Route, RouteDraft, RouteVersion and RouteValidity rows; the `site.route.changed` live event | F17-D3, F17-D12 |
| ADR-0024 | D-24 | Notes pointing to ADR-0059 | F17-D12 |
| ADR-0058 | Leg lookups | A note: `anchorsOf` is also used to check validity | F17-D4 |
| F-16's open conflict (CLAUDE.md §6 lets operators plan, UC-33 lets them publish) | Open | Settled: operators plan; tenant admins and site managers publish | F17-D9 |

## Open Questions

*   None open.

## Critical User Journeys (CUJs)

### CUJ 1: A site manager publishes a first route

*   **Given**: site A has a current map version with ready travel tables and POIs on its
    reachable stop-list nodes. The site manager holds `routes.edit` at site A.
*   **When**:
    *   They open Routes and choose New route, name it, and pick 20 POIs from the list.
    *   They choose the robot model and the start and end docks, and press Auto-plan.
    *   They move one stop up in the stop list, press Validate, and press Publish r1.
*   **Then**:
    *   The plan returns as F-16 returns it; F-17a adds no planning time.
    *   After the reorder, only the legs whose ends changed are looked up again (at most three).
    *   Validation lists no errors. Its notes say that closures and battery are not checked and
        capture time is not estimated.
    *   r1 is stored with the legs the server computed, its map version, engine version, plan id
        and plan result. It is `valid` on that map version.
    *   The draft closes, and the audit log has `routes.version.published`.

### CUJ 2: A map publish changes some routes

*   **Given**: routes A, B, C and D are published on map version 12.
*   **When**: a site manager publishes version 13, which:
    *   adds an edge near route B's path, so the robot's own search now leaves B's leg 4 at a
        different node;
    *   lowers the speed limit on two hops of route C;
    *   marks one hop of route D blind.

    A person then opens the route list.
*   **Then**:
    *   While version 13's travel tables are being built, all four routes show "Checking against
        version 13".
    *   Once the tables are ready:
        *   A is `valid`.
        *   B is `needs_replan`: "Leg 4 would be driven differently on version 13: the robot's
            search leaves the path at node 37, not node 41".
        *   C is `valid`: "Speed changed on 2 hops; travel time 14:20 → 15:05".
        *   D is `needs_replan`: "Leg 2, hop 18 → 19 is now blind".
    *   The audit log has one `routes.validity.flagged` entry each for B and D.
    *   B and D stay blocked until someone opens them, re-plans and publishes r2.

### CUJ 3: Two people, one route

*   **Given**: a site manager holds route A's draft.
*   **When**: a second site manager opens route A.
*   **Then**:
    *   The second person sees the draft read-only with "Being edited by …".
    *   A tenant admin who opens it can press Take over. The first holder's next save is then
        refused with "Someone else took over the draft".
    *   The take-over is audited.

### CUJ 4: An operator looks at options

*   **Given**: an operator holds `routes.plan` and `fleet.view` at site A.
*   **When**: they open Routes, choose Try a plan, pick POIs and press Auto-plan.
*   **Then**:
    *   They see the planned route and its numbers.
    *   No draft is created; nothing calls the route endpoints.
    *   Validate and Publish are not shown, and a note says "Plans are not kept. Ask a site
        manager to save a route."

### CUJ 5: The map changes while a planner is open

*   **Given**: a site manager is editing route A's draft on map version 12.
*   **When**: another site manager publishes version 13, which removes an edge on route A's
    leg 3.
*   **Then**:
    *   The planner receives `site.maps.changed`, shows "Map version 13 was published.
        Refreshing legs.", and looks every leg up again on version 13.
    *   Leg 3 now differs, so the planner marks it and asks the person to check it before
        publishing.
    *   If the person presses Publish before the refresh finishes, publish recomputes on version
        13 and refuses with "The map changed since these legs were computed. Refresh and check
        them."

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### §1 Shape

```text
 console (route planner)                     api
 ───────────────────────                     ───
 select POIs, Auto-plan ── POST route-plans ──────────────▶ worker plan.route (F-16)
 reorder ───────────────── GET route-leg (F-16) ──▶ tables cache (shared)
 autosave draft ────────── PUT routes/{id}/draft ──▶ app.route_drafts (shared lease)
 publish ───────────────── POST routes/{id}/draft/publish
                             lock site map row and Map row, recompute legs on the current
                             version, compare nodes + anchors, validate,
                             insert app.route_versions + its validity row, audit
 route list / version page ─ GET routes … ──▶ validity(route version, map version):
                             stored row? → answer
                             tables pending? → evaluating
                             tables too large / failed? → tables_unavailable
                             else compute (walk stored legs on the tables) and
                             insert through app.route_validity_put (audit + NOTIFY if flagged)
 F-18 (later) ────────────── the same validity function, for the robot's handover version
```

Nothing new talks to robots, and F-17a adds no worker job, queue or loop.

### §2 Data model

There is one migration, `db/migrations/20270118100000_routes.sql`. Every table is tenant-owned:
it has `tenant_id`, forced row-level security, and the `tenant_isolation` policy for
`humanagi_tenant_rw` and `humanagi_owner`. The worker gets no access.

*   **`app.routes`**
    *   `id uuid`, primary key with `tenant_id`;
    *   `site_id uuid NOT NULL`, a foreign key to the site;
    *   `name text NOT NULL`, 1–80 characters, trimmed. It is unique per site, ignoring case,
        through `CREATE UNIQUE INDEX routes_name ON app.routes (tenant_id, site_id, lower(name))`;
    *   `latest_version integer`, null until the first publish;
    *   `created_by uuid NOT NULL`, `created_at timestamptz NOT NULL DEFAULT now()`.

    The tenant role may UPDATE only `name` and `latest_version`. It may DELETE, but the API
    allows a delete only while `latest_version` is null (F17-D13).
*   **`app.route_drafts`**: primary key `(tenant_id, route_id)`; the draft is deleted with its
    route.
    *   `site_id`, `created_by`, `created_at`, `updated_at`;
    *   the lease columns, as in `app.map_drafts`: `holder_id uuid`, `fencing integer NOT NULL
        DEFAULT 0`, `lease_expires_at timestamptz`, and the same check that a holder and an
        expiry come together;
    *   `revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1)`, as in `map_drafts`;
    *   `state text NOT NULL`, either `editing` or `closed`;
    *   `document jsonb NOT NULL`, described below.

    There is no base version, because the planner always works on the site's current map
    version (F17-D8).
*   **`app.route_versions`**: insert-only. The tenant role has INSERT and SELECT, and no UPDATE
    or DELETE; a test checks the grants.
    *   `id uuid`, `route_id`, `number integer NOT NULL CHECK (number >= 1)`, unique per route;
    *   `map_version_id uuid NOT NULL`, a foreign key to `app.map_versions`;
    *   `engine_version integer NOT NULL`;
    *   `robot_model text NOT NULL`, the model code, as in F-16's plan request;
    *   `start_node integer NOT NULL`, `end_node integer NOT NULL`;
    *   `stops jsonb NOT NULL`: `[{ poiId, nodeId }]` in order;
    *   `legs jsonb NOT NULL`: per leg `{ from, to, nodes[], anchors[], hops[], lengthM, timeS }`.
        Each hop is F-16's hop object unchanged (`{ a, b, lengthM, speedMps, speedSource, blind,
        timeS }`, `packages/shared/src/routes/schema.ts`), exactly as `legOf` computes it on the
        server;
    *   `length_m double precision NOT NULL`, `time_s double precision NOT NULL`;
    *   `plan_id uuid` and `plan_result jsonb`, both null when no plan was kept (below);
    *   `note text`, 0–500 characters;
    *   `published_by uuid NOT NULL`, `published_at timestamptz NOT NULL DEFAULT now()`.
*   **`app.route_validity`**: insert-only. The tenant role has SELECT only. Rows are written only
    through `app.route_validity_put`.
    *   The primary key is `(tenant_id, route_version_id, map_version_id, engine_version)`. Each
        key has one answer, written once.
    *   `state text NOT NULL`, either `valid` or `needs_replan`;
    *   `reasons jsonb NOT NULL`: a list of `{ code, leg?, node?, a?, b?, poiId?, nodeBefore?,
        nodeAfter? }`, with the codes `leg_changed`, `hop_missing`, `hop_blind_changed`,
        `poi_missing`, `poi_moved`, `stop_missing` and `dock_not_dock`;
    *   `notes jsonb NOT NULL`: information that does not block, for example
        `{ code: "speed_changed", hops: [...], timeBefore, timeAfter }`;
    *   `time_s double precision NOT NULL`, `checked_at timestamptz NOT NULL DEFAULT now()`.

A **dock** is node 0 (the recovery home, F-15a) or a node with `route_nodes.dock = true` in that
map version. Stop nodes and dock status are read from `app.route_nodes` for the version.

**The draft document** is a JSON Schema object in `packages/shared/src/routes/schema.ts`:

*   `robotModel`, `startNode`, `endNode`, where the start and end nodes are chosen from the
    version's docks;
*   `stops: [{ poiId }]` in order;
*   `plan: { planId, result } | null`, copied from F-16 when the person accepts a plan, so it
    outlives the plan's 7-day deletion. Reordering keeps it. Adding or removing a stop sets it
    to null, because the stops are then no longer the plan's. (2026-12-30: F-17b also sets it to null on
    any via-point change, including a reorder that unlocks a leg with via-points; F-17b TP §2.)
*   `legs: { versionNumber, items: [leg] }`, the legs the planner last computed and the one map
    version they were computed on.
    *   Accepting a plan copies the plan result's legs.
    *   After a reorder, the planner looks up only the legs whose ends changed.
    *   A draft that is opened, reopened or discarded comes back from the server with
        `legs: { versionNumber: null, items: [] }`, and the planner looks every leg up.

Nothing is stored for corridor width, deviation policy, via-points or locks. (2026-12-30: F-17b stores locks and via-points per stop and on the end leg; see [F-17b](F-17b-route-editing.md) TP §2.)

### §3 Validity: is a route version still driven the same way on a map version?

**Who asks.**

*   The route list asks about each route's latest version on the site's current map version.
*   The version page asks about the versions the person opens.
*   F-18 will ask about the robot's handover version.

All of them call one function in `services/api/src/db/routes.ts`:

```text
routeValidity(q, cache, tenantId, routeVersionId, mapVersionId) → answer
```

It looks up the map version's site and number and calls F-16's
`versionTables(q, cache, tenantId, siteId, number)`. The list uses `routeValidities(…)`, which
does the same for many pairs and inserts all new answers once, at the end (below).

**How it answers.**

1.  **A different Map.** If the map version belongs to another Map than the route version's
    Map, the answer is `map_replaced`. It is worked out each time from the Maps' current state
    and never stored, so it also follows a later import that makes the old Map current again.
    A site with no map at all gives `no_map`.
2.  **A stored answer.** If a row exists for (route version, map version, current engine
    version), that row is the answer.
3.  **Tables not ready.** Otherwise the function reads that version's travel tables through
    `versionTables` and the shared `TablesCache`:
    *   `pending` → `evaluating`. `versionTables` already enqueues the tables job when tables
        are missing or come from an older engine.
    *   `too_large` → `tables_unavailable` ("This map has more than 1,000 nodes; routes cannot
        be checked").
    *   `failed` → `tables_unavailable` ("Travel tables failed for version 13").

    None of these answers is stored.
4.  **Compute and store.** Otherwise the function computes the answer in memory, adds it to the
    request's list of answers to store, and returns it.

**The check: drivability.** The check never re-plans; it walks what is stored.

*   Each stop node must exist in the version (`stop_missing`).
*   The start and end nodes must still be docks (`dock_not_dock`).
*   Each POI in `stops` must still be in the version (`app.map_pois`), on the same node
    (`poi_missing`, `poi_moved`).

Then, for each leg:

*   **Hops.** `walkStored(tables, leg.nodes)` must find every hop `a → b` as an arc in that
    direction. Otherwise the reason is `hop_missing`, with the missing hop.
*   **Blind status.** Every hop's `blind` flag must be unchanged (`hop_blind_changed`).
*   **Anchors.** `anchorsOf(tables, leg.nodes)` (`services/api/src/db/route-tables.ts`) must
    return the stored anchors. It walks the robot's own fewest-hop parents over the stored node
    list. Otherwise the reason is `leg_changed`, with the leg and the first anchor that differs.
*   **Speed.** If every check passes but a hop's `speedMps` differs, the route stays `valid`, and
    a `speed_changed` note lists the hops and the times before and after.

`walkStored(t, nodes)` is a new helper next to `legOf`. It returns either:

*   `{ ok: false, missing: { a, b } }` at the first missing arc; or
*   `{ ok: true, hops, lengthM, timeS }`, with the hops in F-16's shape and the length and time
    computed as `legOf` computes them, including F-16's navigate overhead per anchor.

The check walks the stored nodes and never searches for a cheaper path. A near-equal detour or a
cost change elsewhere therefore cannot flag a route (F17-D4).

**Writing.** All new answers of a request are inserted together, at the end of the request's
work, in the order `(route_version_id, map_version_id)`. Each goes through
`app.route_validity_put(p_route_version, p_map_version, p_engine, p_state, p_reasons, p_notes,
p_time_s)`. Inserting last, in a fixed order, keeps two concurrent list reads from deadlocking.
They wait on each other's rows or on the tenant's audit head, never crosswise. It also holds the
audit head lock only until the commit, as the request's own audit append does.

The function is SECURITY DEFINER, owned by `humanagi_owner`, with a fixed `search_path`, and
executable only by the tenant role. It:

*   checks that the route version and map version belong to the caller's tenant and the same
    site;
*   inserts the row with `ON CONFLICT DO NOTHING`;
*   if it inserted a `needs_replan` row:
    *   saves `app.request_id`, `app.actor_kind`, `app.actor_id`, `app.on_behalf_of` and
        `app.person_id`;
    *   sets the system actor (`actor_kind = 'system'`, the others empty);
    *   appends `routes.validity.flagged` through `app.audit_append`, the line marked
        `-- audit-reviewed:`;
    *   restores the saved settings, exactly as `app.route_plan_sweep` does
        (`20270116100000_route_plans.sql`);
    *   calls `pg_notify('hf_live_site', …)` with `site.route.changed`;
*   returns whether it inserted.

**Why the GET may write.** The read inserts a derived answer, just as F-16's route-leg GET
enqueues a derived job.

*   The validity GETs declare `audit: "none"` and run their transaction with an `auditExempt`
    constant, `VALIDITY_EXEMPT`, as `TABLES_ENQUEUE_EXEMPT` is used.
*   They are not listed in `no-audit-routes.ts`, which is for state-changing methods only.
*   The flagged audit entry comes from the definer function, with the system as actor.
*   When two readers race to store the same answer, one row is inserted; the other's insert does
    nothing.

**Re-maps.** A re-map changes the site's current Map. Every route version on the old Map reads
`map_replaced` (step 1). Re-planning such a route means picking POIs again: the draft's old POIs
are not in the new Map, and publish refuses them (§5).

**Engine changes.** The engine version is part of the key. Old rows stay as history, and the
first read on a new engine computes a fresh answer. Routes planned on the current map version are
therefore re-checked as well.

**Cost.**

*   One answer is one walk per stored hop, on tables already decoded in the cache.
*   A route list of 100 routes of 30 legs is about 3,000 leg walks on the first read after a map
    publish. Later reads use the stored rows.

**First editor publish after an import.** F-16's build notes say that a publish writes each
node's neighbours sorted. The robot's search, and so the anchors, can therefore differ from the
imported version.

*   Routes planned on an imported version may read `needs_replan` after the first editor publish,
    even if nothing near them changed.
*   The `leg_changed` message says that the robot's search would leave the path at a different
    node. It does not claim that the map was edited near the route.

### §4 Drafts and the shared lease

The lease moves out of `services/api/src/db/map-editor.ts` into
`services/api/src/db/draft-lease.ts`. The shared code handles only the lease. The caller supplies
everything specific to its draft through a spec:

```text
LeaseSpec<Row> {
  table, keyColumn, takeFunction, auditPrefix, targetKind
  readRow(q, key, lock): Promise<Row | null>    // the caller's row: holder_id, holder_name,
                                                 // fencing, lease_live, lease_expires_at, state
  closedProblem: ProblemType                    // maps: map-not-current; routes: route-published
  blockedStates: readonly string[]               // maps: ["publishing"]; routes: []
  requireCurrent?(q, siteId, key): Promise<void> // maps only
  auditDetails(row, extra): object               // site_id, previous_holder_id, fencing
}
take(spec, q, key, personId) → fencing
requireHolder(spec, row, personId, fencing) → row
renewLease(spec, q, key, personId, fencing) → { leaseExpiresAt }
takeOver(spec, q, siteId, key, personId, grants) → { fencing, leaseExpiresAt }
LEASE_S = 120
```

The order of the checks is the order in `services/api/src/db/map-editor.ts` before the change:

*   **`requireHolder`:** `not-found`; `spec.closedProblem` when `state = 'closed'`;
    `draft-taken-over` on a fencing mismatch; `lease-required` when the person is not the live
    holder.
*   **`takeOver`:**
    1.  `spec.requireCurrent(q, siteId, key)`, if given;
    2.  `not-found`;
    3.  `draft-publishing` when the state is in `spec.blockedStates`;
    4.  `forbidden` ("… holds the draft. A tenant admin can take it over.") when someone else
        holds a live lease and the caller has no `tenant_admin` grant.

    It then takes the lease and audits `<auditPrefix>.taken_over` with `spec.auditDetails`.

**How it is rolled out.**

*   Map drafts switch to the shared code first, in a commit of their own. The existing tests must
    pass unchanged: `services/api/test/maps/editor.maps.test.ts` (`pnpm test:maps`) and
    `services/api/test/auth/sessions.int.test.ts`.
*   Route drafts use it with `app.route_draft_take`, a copy of `app.map_draft_take` for
    `route_drafts`, SECURITY INVOKER like the original.
*   Saves are guarded by the fencing number and the revision, as in F-15a.

**The console hook.** The console's lease handling moves from
`apps/console/src/pages/maps/editor/use-draft.ts` into `apps/console/src/shell/use-leased-draft.ts`,
with today's behaviour:

```text
useLeasedDraft<Doc>({ open, save, renew, takeOver, load })
  → { status: "loading" | "editing" | "readonly" | "error", doc, setDoc, dirty,
      revision, fencing, holder, takeOver, reload }
```

*   It renews the lease every 30 s.
*   It saves every 2 s while the document is dirty.
*   `draft-taken-over`, `lease-required` and the closed-draft problem turn the page read-only.
*   `draft-revision-stale` reloads the draft.

**Opening and reopening.** `POST /{id}/draft` creates or reopens the draft and takes a free lease.
It runs with `DRAFT_EXEMPT`, and audits `routes.draft.opened` only when it created or reopened the
draft. Taking a free lease on an open draft writes no audit entry, as in F-15a.

*   **A new route:** the document starts empty.
*   **A route whose draft was closed by a publish:** the document gets the latest version's
    stops, robot model and docks, the plan set to null, and the legs empty (§2). (2026-12-30: F-17b also
    copies the locks, via-points and `viaMapId` when the version's Map is the current one, in
    reopen and discard; F-17b TP §2.)

**Following the map.** There is no base version and no stale state. On `site.maps.changed`, the
planner looks every leg up again on the new current version and marks any leg whose nodes or
anchors changed. While the new version's tables are still being built, the leg lookups answer
`route-tables-pending`. The planner then retries every 10 s and keeps the banner "Map version
{n} was published. Refreshing legs." until they succeed. Publish decides on the server (§5).

**Discarding.** `DELETE /{id}/draft`:

*   on a route with published versions, resets the document to the latest version's stops, with
    empty legs;
*   on a route with none, deletes the route (audited `routes.route.deleted`).

### §5 Publishing and validation

`POST …/routes/{id}/draft/publish { fencing, note }` needs the lease. In one transaction it:

1.  **Locks the site's map rows and the route.** It takes `SELECT … FOR SHARE` on
    `app.site_maps`, then on the current Map's `app.maps` row, in the order map publishes and
    imports update them. A re-map or map publish that commits first is seen; one that comes later
    waits. It then takes `SELECT … FOR UPDATE` on the `app.routes` row, so two publishes cannot
    take the same number.
2.  **Loads the travel tables** of that Map's current version through `versionTables`. It reuses
    F-16's problem types:
    *   `pending` → `route-tables-pending`;
    *   `too_large` → `graph-too-large`;
    *   `failed` → `route-tables-failed`.

    A pending answer returns the problem without rolling back the enqueue `versionTables` made.
    The transaction commits and the response is 409, as `route-legs.ts` does.
3.  **Checks the stops.** These run before any leg is computed, so every leg end is known to
    exist:
    *   `route_no_stops`;
    *   `route_poi_repeated`;
    *   `route_poi_missing`;
    *   `route_dock_missing`;
    *   `route_dock_not_dock`;
    *   `route_robot_model_unknown`.

    Each POI is resolved to its node in the version (`app.map_pois`), and each dock is checked
    against `app.route_nodes`. Any blocking finding ends the publish with `findings-block` (422).
4.  **Recomputes every leg** with `legOf` (2026-12-30: F-17b: `legVia`, through each row's via-points, after
    three new blocking findings, `route_via_missing`, `route_via_invalid` and `route_via_other_map`;
    F-17b TP §7) and compares node lists and anchors with the document's
    legs. If any differ, it refuses with `legs-mismatch` (409); the planner then looks the legs up
    again and shows the difference. Speeds and times are never compared, because the version
    stores the server's legs either way. A leg with no path is a blocking finding
    (`route_leg_unreachable`).
5.  **Collects the remaining findings** (warnings). If any finding blocks, it refuses with
    `findings-block` (422).
6.  **Inserts the route version.**
    *   Its number is `latest_version + 1`.
    *   It stores the server's legs and the current engine version.
    *   It writes the version's own `valid` row through `app.route_validity_put`.
    *   It appends `routes.version.published`, closes the draft, and sends `site.route.changed`.

`GET …/routes/{id}/draft/findings` runs steps 2–5 without locks and without writing. There, a
leg mismatch is reported as the blocking finding `route_legs_changed`, never as a 409.

Findings use the map editor's shape and its problem type. `findings-block` (422) carries them in
`reasons` as `{ code, detail, nodes? }`, built the same way as in `services/api/src/db/map-editor.ts`.
In the findings response each finding is `{ rule, severity: "blocks" | "warning", message, poiId?,
node? }`.

| Rule | Severity | When |
| --- | --- | --- |
| `route_no_stops` | blocks | No POI stop |
| `route_poi_repeated` | blocks | A POI listed twice |
| `route_poi_missing` | blocks | A POI is not in the current version (also after a re-map) |
| `route_dock_missing` | blocks | The start or end node is not in the version |
| `route_dock_not_dock` | blocks | The start or end node is not a dock |
| `route_robot_model_unknown` | blocks | Unknown robot model |
| `route_leg_unreachable` | blocks | A leg has no path |
| `route_legs_changed` | blocks | Findings only: the document's legs differ from the server's |
| `route_blind_hops` | warning | Blind hops on a leg (F-16's `caveats`) |
| `route_one_way` | warning | A one-way edge kept on the planned path (F-16) |
| `route_closures_not_checked` | warning | Always: "Closures are not checked (F-15c)" |
| `route_battery_not_checked` | warning | Always: "Battery reserve not checked" |
| `route_capture_time_unknown` | warning | Always: "Capture time not estimated" |

Walls and no-go zones are not checked again here. F-15a refuses to publish a map version with an
edge that crosses them (ADR-0054), so no leg on a published version can cross one. A later
version that adds a wall across a route's edge removes or changes that edge, and §3 reports
`hop_missing`.

**Accepting a plan.**

*   The planner copies the plan's ordered stops and legs into the document, without the stops
    the plan dropped. It lists the dropped stops with F-16's reasons.
*   It refuses a plan computed on a version that is no longer current ("The map changed; plan
    again").
*   `plan_id` and `plan_result` are stored on the version only if the document still holds the
    plan at publish (§2).

### §6 API

All endpoints are under `/v1/sites/{siteId}/routes`. Requests and responses have JSON Schemas,
and errors use `problem+json`.

The "Audit / transaction" column gives the declared `config.audit` and the transaction's
exemption. State-changing endpoints listed there as exempt are also added to
`no-audit-routes.ts`.

| Method and path | Capability | Audit / transaction | Notes |
| --- | --- | --- | --- |
| `GET /` | `fleet.view` | `none`; `VALIDITY_EXEMPT` | Each route: latest version, its validity on the current version (§3), draft holder |
| `POST /` `{ name }` | `routes.edit` | `routes.route.created` | Creates the route; `route-name-taken` (409) |
| `PATCH /{id}` `{ name }` | `routes.edit` | `routes.route.renamed` | `route-name-taken` (409) |
| `DELETE /{id}` | `routes.edit` | `routes.route.deleted` | Only with no published version; else `route-has-versions` (409) |
| `GET /{id}` | `fleet.view` | `none` | Route, versions (number, map version, length, time, by, at) |
| `GET /{id}/versions/{n}` | `fleet.view` | `none`; `VALIDITY_EXEMPT` | Full version and its validity on the current version |
| `GET /{id}/versions/{n}/validity?mapVersion=k` | `fleet.view` | `none`; `VALIDITY_EXEMPT` | §3 for one map version |
| `POST /{id}/draft` | `routes.edit` | `routes.draft.opened`; `DRAFT_EXEMPT` | §4: audited only when created or reopened |
| `GET /{id}/draft` | `routes.edit` | `none` | Draft, holder, state |
| `PUT /{id}/draft` `{ revision, fencing, document }` | `routes.edit` | exempt; `DRAFT_EXEMPT` | Autosave |
| `POST /{id}/draft/lease` `{ fencing }` | `routes.edit` | exempt; `DRAFT_EXEMPT` | Renewal |
| `POST /{id}/draft/takeover` | `routes.edit` | `routes.draft.taken_over` | §4; the path follows F-15a's `/takeover` |
| `DELETE /{id}/draft` `{ fencing }` | `routes.edit` | `routes.draft.discarded` (or `routes.route.deleted`) | §4. The body carries the fencing number, as F-15a's discard does |
| `GET /{id}/draft/findings` | `routes.edit` | `none` | §5 |
| `POST /{id}/draft/publish` `{ fencing, note }` | `routes.edit` | `routes.version.published` | §5 |

**Rate limits.** `PUT /draft` and `POST /draft/lease` use the map editor's draft-save and renewal
limits. The other endpoints use the defaults that the map editor's other endpoints use.

**New problem types:** `route-name-taken`, `route-has-versions`, `route-published` (a closed
draft) and `legs-mismatch`.

**Reused problem types:** `findings-block`, `draft-taken-over`, `draft-publishing`,
`lease-required`, `draft-revision-stale`, `forbidden`, `route-tables-pending`,
`graph-too-large` and `route-tables-failed`.

Auto-plan and reordering use F-16's endpoints unchanged, both under `routes.plan`:
`POST …/route-plans` and `GET …/map-versions/{n}/route-leg`. (2026-12-30: F-17b sends them locks and
via-points; F-17b TP §4, §6.)

`routes.edit` is a new site-level capability for tenant admins and site managers. Operators keep
`routes.plan`.

### §7 Console

*   **Navigation.** A new feature, `routes`:
    *   nav "Routes", Lucide `Route` icon, `group: "main"`, `order: 4` (after Maps);
    *   `/routes` and `/routes/$siteId`, the list, with `capability: "fleet.view"`;
    *   `/routes/$siteId/new`, an empty planner, with `capability: "routes.plan", atSite: true`;
    *   `/routes/$siteId/$routeId`, the planner on a route, with `capability: "fleet.view"`;
    *   `/routes/$siteId/$routeId/versions/$n`, the version page, with `capability: "fleet.view"`.
*   **The list** is a DataTable of routes.
    *   Validity appears as an icon and a word: "Valid", "Needs re-plan", "Checking", "Map
        replaced", "Tables unavailable" or "No map". It is never shown by colour alone, and never
        in a reserved status colour.
    *   New route appears only with `routes.edit`. Try a plan appears only with `routes.plan`
        and without `routes.edit`.
    *   While any route reads "Checking", the list re-fetches every 10 s, because no live event
        fires when tables finish.
    *   It reloads on any `site.route.changed`.
*   **The map data.** The planner loads the current map version through the existing `fleet.view`
    reads: `GET /map-versions/{n}`, `/graph`, `/zones`, `/notes` and `/pois`, plus the grid image
    the version links to. It builds a `MapDocument` with `fromVersion`, as the map editor's
    read-only view does.
*   **The canvas.** The planner shows `EditorCanvas` with:
    *   `readOnly`, `tool="select"`;
    *   `locked` = every `LayerId` except `"pois"`, because a locked layer cannot be picked (2026-12-30: F-17b
        unlocks `"graph"` while "Add via-point" is armed, and a node click then adds a via-point;
        F-17b TP §10);
    *   `hidden` = an empty set;
    *   `selection` = the selected stop's POI, or `null`;
    *   `held={null}`, and `measure` = the empty value the map editor starts with;
    *   no-op `onDrag` and `onDrawn`, and an `onClick` that toggles a POI's stop;
    *   a new prop, `extraLayers`, that draws the route: the path in `accent`, 2 px, with arrows,
        numbered stop circles, and the selected stop's ring.

    The map editor passes nothing in `extraLayers`. "Open in map editor" links to
    `/maps/$siteId/edit` for `maps.manage` holders.
*   **The side panel** holds:
    *   robot model, and the start and end docks (picked from the version's docks);
    *   the POI picker list, searchable, with a check per POI;
    *   the stop list, with move-up and move-down buttons per row;
    *   KPIs: distance, travel time, stops, and "Not estimated" for energy and capture time;
    *   the findings list;
    *   Auto-plan for everyone; Validate and Publish r{n} for `routes.edit` holders only.
        (2026-12-30: F-17b: the button reads "Re-plan unlocked" when anything is locked, beside "Unlock
        all"; the stop list gains drag, lock and via-point controls; F-17b G3, TP §10.)

    The planner reloads its route on `site.route.changed` for that `routeId`.
*   **Operators** (Try a plan) get the same planner, with no draft and no route calls, and the
    note from CUJ 4.
*   **Banners:**
    *   "Being edited by …", shown read-only;
    *   "Map version {n} was published. Refreshing legs." (CUJ 5, retrying every 10 s while
        tables are pending);
    *   "Leg {k} changed on version {n}", marked in the stop list;
    *   on the version page and the planner's route view: `needs_replan` with its reasons, or
        `valid` with a `speed_changed` note.

    The version page also reloads on `site.route.changed` for its `routeId`.
*   **Timing.** A reorder sets `performance.mark("route-reorder-start")` at the click and
    `performance.mark("route-reorder-end")` after the route is redrawn.

### §8 Live events

There is one new event, `site.route.changed { routeId }`. `api` sends it on:

*   create, rename and delete;
*   draft open, take-over and discard;
*   publish;
*   a validity row inserted as `needs_replan`, through `pg_notify` in `app.route_validity_put`.

The payload is ids only (D-11), and clients reload the route. The planner also listens to the
existing `site.maps.changed` (CUJ 5).

### §9 Observability

`api` logs:

*   **`route_validity_computed`**, with `route_version_id`, `map_version_id`, `engine_version`,
    `state`, `reason_codes`, `inserted` and `duration_ms`;
*   **`route_version_published`**, with the route id, number, map version, stop count, legs
    recomputed and `duration_ms`.

"Why is dispatch blocked?" is answered by the stored validity row and its reasons, shown on the
version page.

### §10 Rollout

*   **Migrations are additive:** four new tables, two functions, and a capability added in code.
*   **No backfill:** no route exists before F-17a.
*   **Rollback:** rolling the code back leaves the tables unused. The map-editor lease extraction
    lands as its own commit first, so it can be reverted alone.

--------------------------------------------------------------------------------

## Decisions

These are the author's decisions for F-17a. "Rejected by author" in Alternatives Considered
refers to them. The Where column names the Technical Plan section (TP §n) that carries each one.

| ID | Decision | Where |
| --- | --- | --- |
| F17-D1 | F-17 splits into F-17a (this design) and F-17b (via-points, locked legs, undo/redo, version compare, the F-16 contract change) | Backlog and architecture changes |
| F17-D2 | F-17a ends at a published route version. F-18 dispatches it and owns the time window, schedules, the live-map route layer and pass-through stops | Non-Goals |
| F17-D3 | Validity is computed in `api` the first time it is asked for. It is stored once per (route version, map version, engine version), and any pair can be answered. `evaluating`, `tables_unavailable`, `map_replaced` and `no_map` are worked out each time and never stored | TP §3 |
| F17-D4 | Validity is decided by drivability: stored hops exist in direction, blind status unchanged, `anchorsOf` gives the stored anchors, and stops, docks and POIs are in place. A speed-only change stays `valid` with a note. There is no `changed` state and no confirmation; re-publishing records new hops. Nothing is re-planned automatically | TP §3 |
| F17-D5 | Re-maps write no rows. Routes on a replaced Map read `map_replaced`, and their POIs fail publish until picked again | TP §3, §5 |
| F17-D6 | No worker job: no queue, sweep or worker grants. The flagged audit entry and the live event come from the definer function that inserts the answer | TP §3 |
| F17-D7 | Tasks on POIs move to the new item F-15d (a list per POI keyed by aim slot). Route versions reference POIs. Thresholds and analysis location stay with F-22 | Non-Goals |
| F17-D8 | One draft per route under the F-15a lease, extracted into shared code. Drafts have no base version or stale state; the planner always works on the current map version | TP §4 |
| F17-D9 | Tenant admins and site managers (`routes.edit`) create, publish and delete. Operators plan only (`routes.plan`). UC-33, the route planner section and ADR-0024 are amended | TP §6 |
| F17-D10 | Publish locks the site's map rows, recomputes every leg on the current version, refuses on a node or anchor mismatch, and stores the server's legs | TP §5 |
| F17-D11 | No corridor width, deviation policy, approach heading or pass-through in F-17a | Non-Goals |
| F17-D12 | A new ADR, ADR-0059 "Route versions and validity across map versions", refines D-24 | Backlog and architecture changes |
| F17-D13 | A route with no published version can be deleted. There is no archiving in F-17a | TP §4, §6 |

## Alternatives Considered

### Validity across map versions

#### A new route version per route on every map publish (F17-D3)

*   **Pros**: F-18 compares one pinned map version, as the documents say today.
*   **Cons**: 20 routes and a weekly map publish make 20 route versions a week that nobody
    reviewed. "r3" stops meaning the version a person published.
*   **Reason for rejection**: Rejected by author: route version numbers must mean reviewed
    versions.

#### Store the route's intent and derive legs per map version (F17-D3)

*   **Pros**: no validity table.
*   **Cons**: a route version no longer fixes the path a robot drives. What was reviewed and what
    is dispatched can differ, and the audit trail has to reconstruct the legs.
*   **Reason for rejection**: Rejected by author: an immutable route version must fix the path.

#### A worker job after each map publish (F17-D3, F17-D6)

This was the first draft's design.

*   **Pros**: answers are ready before anyone asks.
*   **Cons**:
    *   It needs an enqueue from every writer of travel tables, including plans that build them
        inline. The first draft missed that path, and drafts were then never followed.
    *   It needs a sweep for dead jobs, ordering between concurrent jobs, worker grants, live
        events from SQL, and two engines (Python to check, TypeScript to publish) that must agree.
*   **Reason for rejection**: Rejected by author: computing on first read in `api`, with
    TypeScript only, gives the same stored answer with none of that machinery. The cost is that
    the first read after a map publish does the work.

#### Compute validity on every read, without storing (F17-D3)

*   **Pros**: nothing stored.
*   **Cons**: "why is dispatch blocked?" has no recorded answer, and the work repeats at every
    read.
*   **Reason for rejection**: Rejected by author: answers are stored once, with their reasons.

#### Check only each route's latest version (F17-D3)

*   **Pros**: fewer rows.
*   **Cons**: F-18 could not answer for an older version a person chooses to dispatch, and the
    worker design needed this limit only to bound its batch.
*   **Reason for rejection**: Rejected by author: answers are computed on demand, so any pair can
    be answered at no extra cost.

#### Store a "pending" row while tables are built (F17-D3)

*   **Pros**: the list could show when checking started.
*   **Cons**: two writes per answer, and a pending row must be cleaned up if the tables never
    arrive.
*   **Reason for rejection**: Rejected by author: `evaluating` is worked out from the tables'
    state, which F-16 already tracks.

#### Write `needs_replan` rows for every route at a re-map (F17-D5)

*   **Pros**: an audit entry per route at the re-map.
*   **Cons**: a write per route for a fact the Maps' state already records, and it would have to
    be undone if the old Map became current again.
*   **Reason for rejection**: Rejected by author: `map_replaced` is worked out each time.

### What counts as a changed route

#### Block every route on every map publish (F17-D4)

*   **Pros**: the simplest rule. Nothing slips through.
*   **Cons**: adding a note to the map blocks every route, and site managers learn to re-publish
    without looking.
*   **Reason for rejection**: Rejected by author: only routes the robot would drive differently
    are blocked.

#### Compare the nodes and edges on the route's stored path (F17-D4)

*   **Pros**: cheap. No travel tables needed.
*   **Cons**: the robot's own search runs over the whole graph (ADR-0058). An edge added anywhere
    can move an anchor.
*   **Reason for rejection**: Rejected by author: it lets changed routes through. `anchorsOf`
    walks the robot's search over the stored path instead.

#### Re-plan each leg with `legOf` and compare (F17-D4)

*   **Pros**: one call per leg, already written.
*   **Cons**: `legOf` returns the cheapest path. A near-equal detour, a speed change elsewhere or
    a new engine's tie-breaking flags routes the robot would drive exactly as before.
*   **Reason for rejection**: Rejected by author: validity asks whether the stored path is still
    driven the same way, not whether it is still the cheapest. A "better path available" note
    was also rejected as not needed.

#### A `changed` state confirmed by a person for speed and blind changes (F17-D4)

This was chosen while drafting.

*   **Pros**: a person sees every behaviour change before the next dispatch, with one click.
*   **Cons**:
    *   Route versions are immutable, so the next map publish compares against the same old hops
        and flags the route again. Fixing that needs a stored baseline per confirmation.
    *   Confirming races with a newer `needs_replan`, so the database must order and lock it.
    *   One speed-zone edit needs one confirmation per route.
*   **Reason for rejection**: Rejected by author after review:
    *   a speed limit only makes the robot slower, so the route stays `valid` with the new time
        shown;
    *   a hop that becomes blind (obstacle avoidance off) needs a re-plan;
    *   re-publishing the same stops records the new hops and is the deliberate confirmation.

#### Strict: any speed or blind change needs a re-plan (F17-D4)

*   **Pros**: nothing changes in service without review.
*   **Cons**: tightening one speed zone blocks every route that crosses it.
*   **Reason for rejection**: Rejected by author: speed changes stay `valid` with a note.

#### Path only: speed and blind changes both stay valid (F17-D4)

*   **Pros**: fewest blocks.
*   **Cons**: a hop newly driven with obstacle avoidance off goes into service without anyone
    seeing it.
*   **Reason for rejection**: Rejected by author: blind changes need a re-plan.

### Drafts

#### A base version per draft, moved by a worker after a map publish, with a stale state (F17-D8)

This was the first draft's design.

*   **Pros**: the draft records which version its legs belong to.
*   **Cons**: the first draft had no way out of `stale`, moved the base without fresh legs, and
    could move it backwards when two jobs raced.
*   **Reason for rejection**: Rejected by author: publish recomputes on the current version and
    is the only gate. The planner refreshes its legs on `site.maps.changed`.

#### Trust the client's legs, with a hash (F17-D10)

*   **Pros**: no recompute at publish.
*   **Cons**: the stored legs would be whatever the client sent, and a route version must hold
    what the server's engine computed.
*   **Reason for rejection**: Rejected by author: publish recomputes and stores the server's legs.

#### A revision check on save instead of a lease (F17-D8)

*   **Pros**: less code; no renewals.
*   **Cons**: a second editing behaviour for users. Two people would edit until one save loses.
*   **Reason for rejection**: Rejected by author: one draft, one holder, as in the map editor. The
    lease keeps F-15a's revision check as well.

#### A parallel lease for route drafts, or generalising `map_drafts` (F17-D8)

*   **Pros**: a copy leaves the map editor untouched. A generalised table needs one
    implementation.
*   **Cons**: a copy doubles the code to maintain. Migrating `map_drafts`, a live table, risks
    the map editor.
*   **Reason for rejection**: Rejected by author: the lease code is extracted and reused, and each
    draft table keeps its own rows.

### Scope

#### Tasks on POIs in F-17a (F17-D7)

*   **Pros**: one item delivers both routes and what is captured on them.
*   **Cons**:
    *   F-17a never reads tasks.
    *   The model must be a list keyed by aim slot, because F-15b already has POIs capturing
        thermal and visual.
    *   The sensor catalogue API exposes no actions or parameters yet.
    *   It changes the map document, the publish function and the POI panel.
*   **Reason for rejection**: Rejected by author: tasks get their own item, F-15d, before F-18.

#### One task per POI keyed by sensor type (F17-D7)

This was the first draft's model.

*   **Pros**: simple.
*   **Cons**: a POI with two sensors could carry only one task, and two slots of the same type
    are ambiguous.
*   **Reason for rejection**: Rejected by author: F-15d keys tasks by aim slot.

#### Thresholds and analysis location on the POI, versioned with the map (F17-D7)

*   **Pros**: one place for everything about a POI.
*   **Cons**: analysts may edit thresholds but have no map rights, and every threshold change
    would publish a site-wide map version.
*   **Reason for rejection**: Rejected by author: they live outside map versions (F-22).

#### One F-17 item in about five phases (F17-D1)

*   **Pros**: screen 04 ships whole.
*   **Cons**: via-points and locked legs need a change to F-16's plan contract, which rejects
    unknown fields and has no adjacency in its `partial` order.
*   **Reason for rejection**: Rejected by author: the contract change is designed in F-17b with
    the work that needs it.

#### The time window, the live-map route layer or "dispatch now or schedule" in F-17a (F17-D2)

*   **Pros**: closer to the full screen 04.
*   **Cons**: a time window needs a departure time, which only dispatch has, and capture time is
    not estimated. The route layer has nothing to show before runs exist.
*   **Reason for rejection**: Rejected by author: all three move to F-18.

#### Store corridor width and deviation policy, not editable (F17-D11)

*   **Pros**: the version shape is ready for F-19.
*   **Cons**: nothing reads them, and values chosen now would need migrating later.
*   **Reason for rejection**: Rejected by author: left out until F-19.

#### Archive routes (F17-D13)

*   **Pros**: old routes disappear from the list and free their names.
*   **Cons**: a new state that every read must honour. With validity computed on read, an unused
    route costs nothing.
*   **Reason for rejection**: Rejected by author: a route with no published version can be
    deleted, and archiving waits for real data (F-17b).

#### A new ADR, or a note on ADR-0058 (F17-D12)

*   **Pros of a note**: one record fewer.
*   **Cons of a note**: ADR-0058 is about planning on the graph. Route versions, drafts, validity
    and roles are a separate decision that F-18 will cite.
*   **Reason for rejection**: Rejected by author: ADR-0059, with a note on ADR-0058 about
    `anchorsOf`.

### Roles

#### Operators publish route versions (F17-D9)

*   **Pros**: a night-shift operator can fix a route without a site manager.
*   **Cons**: it widens the operator role beyond the role table. Night-shift blockages are handled
    by closures (F-15c), live edits and re-planning on the robot (F-19).
*   **Reason for rejection**: Rejected by author: tenant admins and site managers publish.

#### Keep or share an operator's plan (F17-D9)

*   **Pros**: an operator's work is not lost after 7 days.
*   **Cons**: a new lifecycle for plans, and its audit, for a role that does not publish.
*   **Reason for rejection**: Rejected by author: operator mode stays minimal.

#### Automatic re-planning after a map publish (F17-D4)

*   **Pros**: routes stay dispatchable with nobody involved.
*   **Cons**: a route the robot drives differently would go into service without anyone seeing
    the new path.
*   **Reason for rejection**: Rejected by author: a person re-plans.

## Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| The lease extraction breaks the map editor | It lands first, alone, with the existing map-editor tests unchanged (`pnpm test:maps`, `sessions.int.test.ts`); it can be reverted alone |
| `anchorsOf` does not match what the robot does, so "valid" routes are driven differently | It is the same walk F-16 uses for dispatch anchors (ADR-0058), checked against the robot's `findPathBFS` by F-16's tests. The edge team's open questions (search start node, turns at anchors) apply equally to F-16 and are tracked there |
| The first read after a map publish is slow on a large site | One walk per stored hop on cached tables (about 3,000 leg walks for 100 routes of 30 legs); the timing is logged (`route_validity_computed.duration_ms`); a later item can precompute if measurements demand it |
| A GET writes rows | Inserts only, through one definer function, idempotent by primary key; exempt from the request audit by a named constant, as F-16's table enqueue is |
| A site over 1,000 nodes | F-16 builds no tables (`too_large`); F-17a cannot plan or check routes there and says so (`tables_unavailable`) |
| Many routes or stops per site | The list reads one stored row per route after the first read; stops are bounded by F-16's request limits |
| A route shows `needs_replan` after the first editor publish of an imported map | Stated in §3; the reason text says the robot's search would leave the path at another node, without claiming an edit nearby |
| Someone confuses "valid" with "safe" | Validity says only that the robot would drive the stored path the same way. Wording follows CLAUDE.md rule 5: no route state implies safety |

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security and tenancy.**
    *   Each new table has forced row-level security and a cross-tenant test.
    *   Route versions and validity rows are insert-only, with a grant test.
    *   The audit actions in G8 are written in the same transaction as the change they record.
    *   No new outbound access, and nothing new talks to robots.
*   **Performance.**
    *   F-17a sets no time threshold.
    *   A reorder's redraw time is recorded as a timing mark (§7), and the first validity read's
        time is logged (§9).
    *   Publish recomputes one leg per pair of consecutive stops.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Each item names its files, marked (new) or (modify), what changes, and why. Paths are from the
repository root.

*   Each phase ends with the automated checks of the Verification Plan passing locally before the
    push. The measurement and the manual screen review run after P3.
*   Generated files are never edited by hand: each item names the source and the command that
    regenerates it.

### Phase P1: shared lease (its own commit)

1.  **Lease, API.** `services/api/src/db/draft-lease.ts` (new) gets `LeaseSpec<Row>` and the
    functions of TP §4, with the check order given there.
    *   `services/api/src/db/map-editor.ts` (modify) keeps `DRAFT_SELECT`/`draftRow` as its
        `readRow` and calls the shared functions with the map spec: `closedProblem:
        "map-not-current"`, `blockedStates: ["publishing"]`, `requireCurrent`.
    *   `services/api/src/routes/map-editor.ts` (modify) passes `siteId` and `grants` to
        `takeOver` as before.

    The behaviour must not change. These pass unchanged:
    *   `services/api/test/maps/editor.maps.test.ts` (`pnpm test:maps`);
    *   `services/api/test/auth/sessions.int.test.ts`.

    `services/api/src/db/draft-lease.test.ts` (new) covers the `requireHolder` order and the
    `takeOver` order, including a site manager refused `forbidden` against a live lease.
2.  **Lease, console.** `apps/console/src/shell/use-leased-draft.ts` (new) gets the lease part of
    `apps/console/src/pages/maps/editor/use-draft.ts` (modify), with today's behaviour (TP §4):
    *   renewal every 30 s;
    *   saving every 2 s while dirty;
    *   read-only on `draft-taken-over`, `lease-required` or a closed draft;
    *   reload on `draft-revision-stale`.

    `use-draft.ts` keeps id reservation and the publishing state, and uses the hook.

    Tests:
    *   `apps/console/src/pages/maps/editor/EditorPage.test.tsx` passes unchanged.
    *   `apps/console/src/shell/use-leased-draft.test.tsx` (new) runs in the browser components
        project, with a small harness component. It covers renewal, interval saving,
        `draft-taken-over` turning the page read-only, and the reload on a stale revision.

### Phase P2: routes, validity and the API

3.  **Contracts.** `packages/shared/src/routes/schema.ts` (modify) gets plain JSON Schema objects,
    added to `ROUTE_SCHEMAS` as F-16's are:
    *   the draft document (TP §2);
    *   the stored leg, with F-16's hop object unchanged;
    *   the route version view;
    *   the validity answer (`state`: `valid | needs_replan | evaluating | tables_unavailable |
        map_replaced | no_map`, plus `reasons`, `notes`, `timeS`, `mapVersion`);
    *   the findings list (the TP §5 rules);
    *   the list item.

    Generation and exports:
    *   `packages/shared/src/routes/schema.test.ts` (modify) writes
        `route-draft.schema.json`, `route-version.schema.json`, `route-validity.schema.json`
        (new; `$id` `humanagi.route-draft.v1` and so on) and regenerates `validators.gen.ts`,
        with `pnpm --filter @humanagi/shared gen:routes`.
    *   `packages/shared/src/routes/index.ts` (modify) exports them.
4.  **Migration.** `db/migrations/20270118100000_routes.sql` (new) has a header in F-16's style
    that lists its tables and functions. It holds:
    *   **The tables.** The four tables of TP §2, with their columns, checks and foreign keys, and
        these indexes:
        *   `routes_name`, unique, case-insensitive;
        *   `routes (tenant_id, site_id)`;
        *   `route_versions (tenant_id, route_id, number)`, unique.
    *   **Security.** Forced RLS, and `tenant_isolation` for `humanagi_tenant_rw` and
        `humanagi_owner`.
    *   **Grants:**
        *   `routes`: SELECT, INSERT, DELETE, and UPDATE (`name`, `latest_version`);
        *   `route_drafts`: SELECT, INSERT, DELETE, and UPDATE on the lease columns,
            `revision`, `state`, `document` and `updated_at`;
        *   `route_versions`: SELECT and INSERT only;
        *   `route_validity`: SELECT only;
        *   `humanagi_worker_rw`: nothing.
    *   **`app.route_draft_take(p_route uuid, p_person uuid) RETURNS integer`.** SECURITY
        INVOKER, a copy of `app.map_draft_take` for `route_drafts`.
    *   **`app.route_validity_put(…) RETURNS boolean`.** SECURITY DEFINER, `SET search_path =
        pg_catalog, app, pg_temp`, executable only by `humanagi_tenant_rw`.
        *   It does exactly what TP §3 "Writing" says: the tenant and site checks, the insert,
            and, when it inserted a `needs_replan` row, the save, set and restore of the actor
            settings around `app.audit_append(… 'routes.validity.flagged' …)`.
        *   The audit line is marked `-- audit-reviewed:`.
        *   It sends `pg_notify('hf_live_site', jsonb_build_object('v', 1, 'type',
            'site.route.changed', 'tenantId', …, 'siteId', …, 'routeId', …, 'at', …)::text)`, as
            `20270116100000_route_plans.sql` does.
5.  **Audit actions.** `packages/db/src/audit/actions.ts` (modify) gains these actions, each with
    `stages: ["done"]`:

    | Action | `targetKind` | `details` |
    | --- | --- | --- |
    | `routes.route.created` | `route` | `site_id`, `name` |
    | `routes.route.renamed` | `route` | `site_id`, `name` |
    | `routes.route.deleted` | `route` | `site_id`, `name` |
    | `routes.draft.opened` | `route` | `site_id`, `reopened` |
    | `routes.draft.taken_over` | `route` | `site_id`, `previous_holder_id`, `fencing` |
    | `routes.draft.discarded` | `route` | `site_id` |
    | `routes.version.published` | `route` | `site_id`, `number`, `map_version_id`, `engine_version`, `stop_count` (2026-12-30: F-17b adds `locked_legs`, `via_points`) |
    | `routes.validity.flagged` | `route` | `site_id`, `route_version_id`, `map_version_id`, `engine_version`, `reason_codes` |

    `packages/db/src/audit/actions.json` is regenerated with
    `pnpm --filter @humanagi/db gen:actions`. `pnpm check:audit-migrations` passes.
6.  **Capability.** `packages/shared/src/access/capabilities.ts` (modify) adds `routes.edit` to
    `CAPABILITIES` and `SITE_LEVEL`, not to `OPERATOR`. The tests follow:
    *   `packages/shared/src/access/access.test.ts` (modify);
    *   `apps/console/src/shell/registry.test.ts` (modify): the persona capability lists.
7.  **Leg walk.** `services/api/src/db/route-tables.ts` (modify) gains `walkStored(t, nodes)`, with
    the result type of TP §3. It is tested in `services/api/src/routes/route-legs.test.ts`
    (modify), next to the golden legs:
    *   on every golden leg of `packages/shared/fixtures/routes/golden-legs-site-a.json` and
        `-site-c.json`, `walkStored` gives the same hops, length and time as `legOf`;
    *   a missing arc;
    *   a reversed one-way arc.
8.  **Route data access.** `services/api/src/db/routes.ts` (new) holds:
    *   `listRoutes`, `getRoute`, `getVersion`;
    *   `routeValidity(q, cache, tenantId, routeVersionId, mapVersionId)` and
        `routeValidities(q, cache, tenantId, pairs)`.
        *   They follow TP §3 steps 1–4, using `versionTables` and the shared `TablesCache`,
            `walkStored`, `anchorsOf`, `app.route_nodes` and `app.map_pois`.
        *   They insert all new answers at the end, through `app.route_validity_put`, ordered by
            `(route_version_id, map_version_id)`.
        *   They log `route_validity_computed`.
    *   `createRoute`, `renameRoute`, `deleteRoute`;
    *   draft `open`, `get`, `save`, `renew`, `takeOver` and `discard`, through `draft-lease.ts`
        with the route spec (`closedProblem: "route-published"`, `blockedStates: []`);
    *   `draftFindings`, and `publish`, which follows TP §5 steps 1–6 in order. Publish locks
        `site_maps` and `maps` `FOR SHARE` and the `routes` row `FOR UPDATE`, writes its own
        `valid` row through `app.route_validity_put`, and returns a pending-tables problem without
        rolling back the enqueue;
    *   the constants `VALIDITY_EXEMPT` and `DRAFT_EXEMPT`.
9.  **Endpoints.** `services/api/src/routes/routes.ts` and `services/api/src/routes/route-schemas.ts`
    (new) carry the TP §6 table: the capability at the route's site, the audit and transaction
    option, and the rate limits.

    Other changes:
    *   `services/api/src/server.ts` (modify) hoists
        `const tables = routeLegs.cache ?? new TablesCache()`, passes it to `routeLegRoutes` and to
        `routeRoutes({ bus, tables })`, and registers `routeRoutes` next to `routePlanRoutes`.
    *   `services/api/src/plugins/problem.ts` (modify) adds four problem types, each 409:
        `route-name-taken`, `route-has-versions`, `route-published` and `legs-mismatch`.
    *   `services/api/src/audit/no-audit-routes.ts` (modify) lists
        `PUT /v1/sites/:siteId/routes/:routeId/draft` and
        `POST /v1/sites/:siteId/routes/:routeId/draft/lease`. These are the state-changing
        exemptions; the GETs need no entry.
10. **Live event.**
    *   `packages/shared/src/live/schema.ts` (modify) adds the literal `site.route.changed`,
        `routeId: Type.Optional(Uuid)`, and an `encodeLiveEvent` rule that `routeId` is required
        on that type and refused on others.
    *   `packages/shared/src/live/events.ts` (modify) adds the type, and `routeId` in
        `parseLiveEventClient`.
    *   `packages/shared/src/live/schema/live-event.schema.json` is regenerated with
        `UPDATE_SCHEMAS=1 pnpm --filter @humanagi/shared test -- live/schema`.
    *   `packages/shared/src/live/schema.test.ts` (modify) adds the cases.
    *   `api` publishes the event through `bus` (TP §8).
11. **API tests.**
    *   **Support helpers.**
        *   `services/api/test/maps/support.ts` (modify) adds `operatorOf(site)` and
            `tenantAdminOf(site)`.
        *   It also adds `publishEdit(site, edit)`, which opens the editor draft, PUTs the edited
            document, publishes, and waits for the `map.publish` job and the new version's
            `routes.tables` job.
    *   **`services/api/test/maps/route-versions.maps.test.ts` (new, `pnpm test:maps`):**
        *   role checks per endpoint: an operator is refused on drafts and publish, and allowed
            the list and version reads;
        *   lease: a second holder, a tenant admin take-over, a site manager refused take-over
            (`forbidden`), an old fencing number, a stale revision, a lease-only open writing no
            audit entry;
        *   create, rename and delete: names unique ignoring case, and `route-has-versions`;
        *   publish:
            *   numbering, the server's legs, the engine version and the first validity row;
            *   the audit entries;
            *   refusals: `legs-mismatch`, `findings-block` (each blocking rule of TP §5),
                `graph-too-large`, and `route-tables-pending` with the tables job still
                enqueued;
            *   two concurrent publishes: one gets r1, the other r2 or a `legs-mismatch`, never
                the same number;
            *   the `FOR SHARE` race: a superuser transaction holds `app.site_maps` `FOR UPDATE`,
                the publish waits and then sees the new version;
        *   reopen after a publish, with empty legs;
        *   discard on a route with and without versions.
    *   **`services/api/test/maps/route-validity.maps.test.ts` (new, `pnpm test:maps`):** uses
        the site-A fixture and the edits of item 12, published with `publishEdit`. Each case
        gives the state and reason:
        *   unchanged → `valid`;
        *   an edit away from the route → `valid`, `time_s` unchanged, no note;
        *   an edge removed on a leg → `needs_replan`/`hop_missing`;
        *   a one-way edge reversed → `needs_replan`/`hop_missing`;
        *   an edge added elsewhere that moves an anchor → `needs_replan`/`leg_changed`;
        *   a hop made blind → `needs_replan`/`hop_blind_changed`;
        *   a speed change → `valid`, with a `speed_changed` note and a new `time_s`;
        *   a POI removed → `needs_replan`/`poi_missing`;
        *   a POI moved → `needs_replan`/`poi_moved`;
        *   a dock node removed → `needs_replan`/`stop_missing`;
        *   an extra dock's role removed → `needs_replan`/`dock_not_dock`;
        *   tables pending (the superuser client deletes the version's tables row before the
            read) → `evaluating`, with no row stored;
        *   tables `too_large` and `failed` (the superuser client replaces the row) →
            `tables_unavailable`, with no row stored;
        *   a re-map → `map_replaced`, with no row;
        *   a second read → the stored row, not recomputed;
        *   a stored row with `engine_version` one below the current one → not used; a new row
            is stored for the current engine;
        *   a flagged answer → one `routes.validity.flagged` entry with `actor_kind = 'system'`,
            followed by a request audit entry still attributed to the person, and one live
            event;
        *   two concurrent list reads → one row per pair, with no deadlock.
    *   **`services/api/test/auth/sessions.int.test.ts` (modify):** `EXPECTED` lists the 15 new
        endpoints of TP §6, and `PAYLOADS` gives a body for each state-changing one.
    *   **`services/api/test/db/support/audit-drivers.ts` (modify):** `ROUTE_DRIVERS` gets one
        driver for each of the 7 audited endpoints, run as the site manager (the tenant admin for
        take-over). The `DELETE /draft` driver uses a route that has a version.
    *   **`services/api/test/db/support/maps.ts` (modify):** adds `seedRouteTables(siteId,
        number)`, which inserts a ready `app.route_travel_tables` row from
        `packages/shared/fixtures/routes/tables-site-c.bin` for a seeded site-C version with
        POIs, so the publish driver needs no worker.
    *   **`services/api/test/db/catalog.int.test.ts` (modify):**
        *   `route_validity_put`: owner, SECURITY DEFINER, fixed `search_path`, grants;
        *   `route_draft_take` as INVOKER;
        *   the table grants, with no UPDATE or DELETE on versions or validity;
        *   no worker grants.
    *   **`services/api/test/db/cross-tenant.int.test.ts` and
        `services/api/test/db/fixtures/synthetic/tenants.ts` (modify):**
        *   seed rows for the four tables;
        *   `KEY` for `route_drafts: "route_id"` and `route_validity: "route_version_id"`;
        *   `NO_UPDATE` for all four tables, because their UPDATE grants are by column or absent;
        *   `NO_DELETE` for `route_versions` and `route_validity`.
12. **Synthetic edits.** `packages/shared/fixtures/synthetic/maps/f17a-site-a-edits.json` (new)
    carries a top-level `"synthetic"` key, as `f15a-robot-edits.json` does. Each edit is applied
    to the site-A map (its graph, POIs or node roles) and published as a new version:
    *   remove an edge on a chosen leg;
    *   reverse a one-way edge;
    *   add an edge that moves a named anchor;
    *   mark a hop blind;
    *   change a hop's speed;
    *   remove a POI, and move a POI;
    *   remove a dock node;
    *   remove an extra dock's role;
    *   edit away from the route.

    The file also names:
    *   the edge and node ids each edit uses;
    *   the POI nodes the tests seed (`seedPoiNodes`): the reachable `navigateTargets` of
        `packages/shared/fixtures/maps/site-a/stops.json`;
    *   the stops a plan over them is expected to drop, with F-16's reasons.
13. **OpenAPI.** `services/api/openapi/v1.json` is regenerated with
    `UPDATE_OPENAPI=1 pnpm --filter @humanagi/api test -- openapi`
    (`services/api/src/openapi.test.ts`). The diff is additive only.

### Phase P3: console

14. **Feature and navigation.** `apps/console/src/features.ts` (modify) adds the `routes` feature
    of TP §7. `apps/console/src/features.test.ts` and `apps/console/src/shell/router.test.tsx`
    (modify) follow.
15. **API client.** `apps/console/src/pages/routes/routes-api.ts` (new) has typed calls for TP §6
    and for F-16's plan and leg endpoints.
16. **Route list.** `apps/console/src/pages/routes/RoutesPage.tsx` (new), as TP §7: polling every
    10 s while any route is "Checking", and a reload on `site.route.changed`.
    `RoutesPage.test.tsx` (new) covers:
    *   each validity state, including "No map";
    *   New route only with `routes.edit`;
    *   Try a plan only with `routes.plan` and without `routes.edit`;
    *   the polling;
    *   the reload on the event;
    *   both themes, axe and keyboard.
17. **Canvas layers.** `apps/console/src/pages/maps/editor/EditorCanvas.tsx` (modify) gains
    `extraLayers?: Layer[]`, drawn above the map layers; the map editor passes none.
    `EditorCanvas.test.tsx` (modify) adds three cases:
    *   extra layers render;
    *   with `readOnly` and every layer but `pois` locked, a POI click calls `onClick`;
    *   nothing can be dragged or drawn.
18. **Route layers.** `apps/console/src/pages/routes/route-layers.ts` (new) draws the path in
    `accent` with arrows, the numbered stop circles and the selected ring, with colours from
    `readMapColours` (`@humanagi/design-system`). `route-layers.test.ts` (new) checks the geometry.
19. **Planner.** These files under `apps/console/src/pages/routes/` are new: `PlannerPage.tsx`,
    `StopList.tsx`, `PoiPicker.tsx`, `FindingsList.tsx` and `use-route-draft.ts`.
    *   `use-route-draft.ts` is built on `useLeasedDraft`.
    *   The map loads as in TP §7, with the canvas props listed there.
    *   **Auto-plan:** posts a plan and waits for `site.route_plan.finished` (F-16). On accept it
        copies the plan's stops and legs, and lists the dropped stops (TP §5).
    *   **Reorder:** looks up only the legs whose ends changed, with the timing marks of TP §7.
    *   **Open, reopen and discard:** looks every leg up.
    *   **`site.maps.changed`:** looks every leg up again, retries every 10 s on
        `route-tables-pending`, and marks the changed legs (CUJ 5).
    *   **`site.route.changed` for its route:** reloads the route.
    *   **Banners:** as in TP §7.
    *   **Operator mode:** no draft and no route calls.

    `PlannerPage.test.tsx` (new) covers each banner, operator mode, the retry, the
    `legs-mismatch` refusal, both themes, axe and keyboard: move-up and move-down, and the POI
    picker.
20. **Version page.** `apps/console/src/pages/routes/VersionPage.tsx` (new) shows the stops, the
    legs, and the validity on the current version with its reasons and notes. A map-version
    picker asks about any other version. The page reloads on `site.route.changed` for its route.
    `VersionPage.test.tsx` (new) covers it.
21. **End-to-end.** `apps/console/e2e/fleet/routes.spec.ts` (new), run by `pnpm test:stack` and
    signed in with the stored `siteManager` state, on a site of its own created in
    `beforeAll`.
    *   **Helpers.** `apps/console/e2e/fleet/support.ts` (modify) adds `seedPois(page, siteId,
        nodeIds)` and `publishEdit(page, siteId, edit)`. Both drive the map-draft API through
        `page.evaluate(fetch …)`: open the draft, PUT the edited document, publish, and wait for
        the version.
    *   **Setup.** The spec imports site A with `importSiteA`, and seeds POIs on `seedPoiNodes`
        from item 12.
    *   **CUJ 1.** The spec runs it by keyboard only, in both themes, with axe, and asserts the
        dropped stops listed in item 12.
    *   **CUJ 2.** The spec publishes the anchor edit with `publishEdit` and asserts "Needs
        re-plan" with its reason.
    *   **CUJ 4 (operator).** The stack has no stored operator session, so the operator journey is
        covered by `PlannerPage.test.tsx` and the API role tests instead.
22. **Measurement.** `apps/console/e2e/measure/route-reorder.spec.ts` (new) runs with
    `pnpm --filter @humanagi/console test:measure`, signed in with the stored `siteManager` state.
    It is kept out of CI, as `history-load.spec.ts` is. It logs the median time between the two
    reorder marks over 20 reorders, and a person records the value in this design's "Build notes"
    section (item 27).

### Phase P4: documents

23. **ADR.** `docs/adr/0059-route-versions-and-validity.md` (new) refines D-24. It records:
    *   route versions and drafts;
    *   validity computed on read and stored per (route version, map version, engine version);
    *   the drivability rule;
    *   that there is no `changed` state;
    *   re-maps;
    *   roles;
    *   that tasks moved to F-15d.

    Related ADR files (modify):
    *   `docs/adr/0024-route-planner-and-on-robot-replanning.md`: a note pointing to ADR-0059;
    *   `docs/adr/0058-route-planning-on-the-graph.md`: a note that `anchorsOf` is also used for
        validity;
    *   `docs/adr/README.md`: the ADR-0059 row.
24. **Architecture document.** `docs/architecture/architecture-design.md` (modify) and its claude.ai
    original (the "HumanAGI Fleet — Architecture Design Document" Claude Doc, edited in the same
    change) get the rows of "Backlog and architecture changes":
    *   UC-33's actor;
    *   the route planner section;
    *   the Route, RouteVersion and RouteValidity entities;
    *   D-24 naming ADR-0059.
25. **CLAUDE.md** (modify):
    *   §6: the row "Create and publish routes";
    *   §10: the F-17a summary;
    *   §11: "Route";
    *   §15: the Route, RouteDraft, RouteVersion and RouteValidity rows;
    *   §16: `site.route.changed`;
    *   the reference list: the ADR range extended to ADR-0059.
26. **Backlog.** `docs/backlog.md` (modify) gets the rows of "Backlog and architecture changes":
    *   F-17a and F-17b;
    *   the new F-15d;
    *   the additions to F-18, F-19 and F-22;
    *   every "Depends on: F-17" set to F-17a or F-17b.
27. **Design and index.**
    *   This design (modify) gets a "Build notes" section: the phases as built, the deviations,
        and the reorder median from item 22.
    *   `docs/designs/README.md` (modify) updates its row.
28. **Drift check.** `pnpm check:docs` passes. A person reads the overlapping passages and confirms
    they say the same thing:
    *   CLAUDE.md §6 and UC-33;
    *   §11 and the Route entity;
    *   §15 and the entity table.

### Verification Plan

*   **Build and lint** (every phase):
    *   `pnpm lint`: check its exit status, not a grep of its output;
    *   `pnpm typecheck`;
    *   the console build and `pnpm --filter @humanagi/console check:budget`;
    *   `pnpm --filter @humanagi/design-system build-storybook` and
        `pnpm --filter @humanagi/design-system check:offline`;
    *   `pnpm check:migrations`, `pnpm check:audit-migrations`, `pnpm check:live` and
        `pnpm check:docs`.
*   **Unit tests** (every phase): `pnpm test`.
*   **Database and API** (every phase):
    *   `pnpm test:db`: `services/api/test/**/*.int.test.ts`, covering tenancy, the catalog,
        sessions and audit coverage;
    *   `pnpm test:maps`: `services/api/test/maps/*.maps.test.ts`, including the two new route
        files.
*   **End-to-end** (from P3):
    *   `pnpm test:stack`, including `routes.spec.ts`;
    *   `pnpm test:e2e`, for the stories and component tests in both themes with axe.
*   **After P3:**
    *   **measurement:** `pnpm --filter @humanagi/console test:measure` for
        `route-reorder.spec.ts`, with the median recorded in "Build notes";
    *   **manual review:** a person compares both themes against `docs/screens/04-*` for the parts
        F-17a builds, and records the review in the commit.

--------------------------------------------------------------------------------

## Build notes

Built on 2026-12-29 in four phases, each pushed after the local checks of the Verification Plan:
P1 `a9336e4` (shared lease), P2 `574e54d` (routes, validity, API and tests), P3 `7e00b2b`
(console, stack e2e, measurement), P4 `54c7cb0` (these documents). CI passed on all four.

**Deviations from the plan, and why:**

*   **The console lease (item 2).** The shared code is `useLeaseTimers` and `leaseProblem` in
    `apps/console/src/shell/use-leased-draft.ts`: the save and renewal timers and the
    classification of save problems, with the map editor's behaviour unchanged. The map editor's
    hook keeps its undo history, id pool and base document, and the planner's `use-route-draft.ts`
    builds on the same two helpers; a single `useLeasedDraft` owning the document would have
    meant rewriting the map editor's hook for no behaviour change.
*   **Site C, not site A, in the stack tests (items 11, 12, 21).** The map-suite tests and the
    stack e2e use the reduced site-C fixture (38 nodes), whose legs and anchors were checked
    against its committed travel tables; the edits file is
    `packages/shared/fixtures/synthetic/maps/f17a-site-c-edits.json`. The route runs from home
    node 0 through a POI on node 5 to an extra dock on node 7. Site A stays the dev fleet's map.
*   **The race tests (item 11).** Two concurrent publishes of one draft give one `201` and one
    `409 route-published` (the second finds the draft closed) and never the same number. The
    `FOR SHARE` interleaving with a map publish is not forced in a test; the lock order is the
    one map publishes and imports use.
*   **The engine case (item 11).** The engine version is 1 and cannot go lower, so the test
    stores an answer for engine version 2 and checks that it is never read as engine 1's.
*   **The re-map case (item 11).** A re-map is imported for real; the route version on the old
    Map is inserted with the superuser client, then the list reads it as `map_replaced`.
*   **The e2e (item 21).** Setup (import, POIs, docks, POI checks) uses the pointer, as the
    other stack specs do; the reorder is by keyboard; axe runs on the planner in both themes.
    `seedPois` and `publishEdit` drive the map editor's API from the page (`apiCall`).
*   **The list's 10 s polling (item 16)** has no component test of its own; the stack e2e waits
    for "Needs re-plan" through it.
*   **New files the plan did not name:** `services/api/src/db/route-validity.ts` (the pure
    drivability check), `services/api/src/db/draft-lease.test.ts`,
    `apps/console/src/pages/routes/fixtures/synthetic/routes.ts`, and a bundle-budget override
    for `PlannerPage.tsx` (480 KiB gzip, as the map editor's: the same canvas, lazy). (2026-12-30: F-17b
    raised it to 485 KiB gzip and 1,830 KiB raw; F-17b build notes.)

**Measurements.** The reorder timing mark (item 22, `route-reorder.spec.ts`, dev machine, dev
stack): median 41 ms over 20 reorders (min 32, max 69). F-17a sets no threshold; this is the
regression baseline.

**Checks run before each push:** `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:db`
(878 tests), `pnpm test:maps` (47, of which 18 new), `pnpm test:e2e`, the console build and
budget, the design-system Storybook build and offline check, `check:migrations`,
`check:audit-migrations`, `check:live`, `check:docs`, and the Python `packages/db` tests; the
stack e2e `routes.spec.ts` against the dev stack.

**Screen 04:** the author compared both themes against `docs/screens/04-*` for the parts F-17a
builds on 2026-12-29.

## Drift report (2026-12-29)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `54c7cb0`. The
text above is kept as approved; this section records what was fixed and what the text no longer
says exactly.

**Fixed in code:**

*   **Changed legs (TP §4, §7, CUJ 5).** After a map publish the planner marks a leg whose nodes
    *or anchors* changed (it compared nodes only). A banner "Check these legs before publishing"
    lists "Leg {k} changed on version {n}" for every changed leg, including the last one into
    the end dock, which has no stop row; the stop rows carry the same words.
*   **The route view for every role (G5, TP §7).** A person without `routes.edit` who opens a
    route sees its latest version: its stops, legs, docks and robot model, with nothing to change.
    Auto-plan appears only with `routes.plan`, so operators plan from the published route (a
    local copy, not kept) and viewers only look. Every role sees the latest version's validity
    on the current map version on the planner, as a tag with the `needs_replan` reasons or the
    `speed_changed` note (`ValidityNotices.tsx`, shared with the version page).
*   **Take over** is shown only to a tenant admin, or to anyone allowed to edit when the lease
    has lapsed, as in the map editor (F-15a §3).
*   **"Open in map editor"** links to `/maps/$siteId/edit` for `maps.manage` holders.
*   **The selected stop's ring** is a 2 px `accent` ring on a layer of its own
    (`route-stop-ring`), clear of the filled circle.
*   **`route_validity_computed`** is logged after the insert and carries `inserted`.
*   **The draft findings GET** commits its possible tables enqueue under `TABLES_ENQUEUE_EXEMPT`,
    the reason F-16's leg lookups use, not `VALIDITY_EXEMPT`.
*   **Tests added:**
    *   `PlannerPage.test.tsx`: the viewer's and the operator's route view with validity, the
        site manager without Take over, the map-editor link, the CUJ 5 refresh with a refused
        lookup retried (`pendingRetry`, the wait tests shorten) and anchor-only changes marked on
        leg 1 and the last leg, the dropped-stops notice, and POI picking and move-up and
        move-down by keyboard;
    *   `RoutesPage.test.tsx`: "No map", "Tables unavailable", the reload on
        `site.route.changed`, and creating a route from the keyboard;
    *   `EditorCanvas.test.tsx`: three cases (a POI picked while read-only, the extra layers
        drawn, nothing drawn while read-only); `route-layers.test.ts`: the accent ring;
    *   `route-versions.maps.test.ts`: an operator reading versions and validity and refused on
        publish and discard; the old fencing number refused on renewal and publish; one
        `routes.draft.opened` for two opens; `route_poi_repeated`, `route_poi_missing` and
        `route_dock_not_dock`; the publish audit entries, r1's engine version and its first
        validity row; a published route's draft discarded back to its latest version; and
        `graph-too-large` on publish;
    *   `route-validity.maps.test.ts`: later reads answer the stored row; no row for
        `tables_unavailable`; exactly one `routes.validity.flagged` entry and one live event;
    *   `test/db/route-validity-put.int.test.ts` (new): the definer refuses another tenant's route
        version and a map version on another site, stores once, and restores the request's actor
        after the system's audit entry (F-03's rule for definer functions);
    *   the stack e2e and the reorder measurement run as the stored site manager, granted a site
        of their own in `beforeAll`; the e2e reads its POI nodes from the edits fixture, checks
        the plan's dropped stops, and asserts the `leg_changed` reason on the version page. Run as
        the site manager, the reorder measurement gave a median of 42 ms over 20 (min 33,
        max 68), in line with the 41 ms baseline.

**Corrected:**

*   **Keys (TP §2).** `app.routes` has `id` as its primary key plus `UNIQUE (tenant_id, id)`, and
    `app.route_drafts` has `route_id` plus `UNIQUE (tenant_id, route_id)`, the repository's
    convention (`app.map_drafts`, `app.route_plans`).
*   **`LeaseSpec` (TP §4).** It takes `takenOverAction` (the full audit action) in place of
    `auditPrefix`, and `notFoundDetail`.
*   **An open draft (TP §2).** `POST /{id}/draft` on a draft that is still editing returns it as
    stored, legs included; only a created or reopened draft comes back with empty legs. The
    planner looks the legs up again when their version is not the current one.
*   **Exemptions (TP §6, item 9).** Three named constants: `VALIDITY_EXEMPT` (the list, version and
    validity GETs that may store an answer), `DRAFT_EXEMPT` (autosave and renewal) and
    `PUBLISH_EXEMPT` (a publish that answers pending keeps its tables enqueue). The findings GET
    uses F-16's `TABLES_ENQUEUE_EXEMPT`.
*   **Rate limits (TP §6).** The map editor has no draft-save or renewal limits; route endpoints
    use the server's defaults, as the map editor's do.
*   **Contracts (item 3).** The findings list and the route list item are TypeBox schemas in
    `services/api/src/routes/route-schemas.ts`, not entries of `ROUTE_SCHEMAS`.
*   **Auto-plan (item 19).** The planner polls `GET …/route-plans/{id}` every 1 s, for up to 30 s,
    and copies the plan's stops and legs as soon as it finishes; there is no separate accept
    step. Undo is choosing again.
*   **Test files and helpers (items 10, 11, 14).** The audit drivers act as the tenant admin; the
    API validity test has its own `publish` helper; `seedRouteTables` takes the superuser client
    and tenant and has a companion `seedRoutableSite`; the navigation assertions are in
    `registry.test.ts`, not `router.test.tsx`; the live reload is in `LiveProvider.tsx` and its
    test, with `test/fake-live.ts`.
*   **The edits fixture (item 12)** names `seedPoiNodes` [5, 9] and `seedPoiDropped`: none,
    because every node of fixture C is reachable from home and back. The e2e checks that no
    stop is listed as dropped; dropping itself is tested by F-16's worker tests and the
    planner's component test.

**Accepted:**

*   `useLeaseTimers` and `leaseProblem` in place of one `useLeasedDraft`, site C in place of
    site A, the race tests and the engine case, as the build notes say.
*   **`route_leg_unreachable` has no stack test:** fixture C has no stop a leg cannot reach, and a
    graph island blocks the map publish (ADR-0055). The rule shares the publish path the other
    blocking rules test.
*   **The list's 10 s polling** still has no component test; the stack e2e waits for "Needs
    re-plan" through it.

--------------------------------------------------------------------------------

*Drafted with EGM*

### Note from F-18a (2027-01-01)

A dispatch checks the route version's validity on the site's current published version (not the robot's handover version) and dispatches only on `valid`; the time window, "dispatch now or schedule", the live-map route layer and pass-through stops moved to F-18b ([F-18a design](F-18a-mission-dispatch.md) §3.1, §5). The text above is kept as built.

### Drift report (2027-01-01)

F-18a added to the console parts this design describes: the version page shows a Dispatch button to people with `robots.command` at the site (hidden otherwise), the Dispatch dialog and live run notices; Routes has a fifth child route, `/routes/$siteId/runs/$runId` (the run page, under Routes' `fleet.view`); `routes-api.ts` gained `dispatchCheck` and `dispatch`. F-17a's own pages behave as before. The text above is kept as built.
