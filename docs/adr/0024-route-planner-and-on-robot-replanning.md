# ADR-0024: Route planner workspace on the shared map canvas; platform plans globally, robot re-plans locally within a deviation policy

- **Status:** Accepted
- **Date:** 2026-12-12
- **Decision log:** D-24
- **Phase:** 1 (multi-robot splitting phase 2, traffic coordination phase 3)
- **Deciders:** Dragan Stankovski
- **Amended by:** F-20a (2026-12-22, the planning queue; see the note below); F-16 (ADR-0058, 2026-12-27, planning on the published graph; see the note below)

## Context

Inspection missions need routes: an ordered set of POIs with paths between them, planned on a site map, reviewed by a person and sent to a robot. Planning by hand is slow and error-prone for tens of POIs, so the platform must create routes automatically and let people adjust them.

Maps are already edited in the map editor (ADR-0023), which publishes site-wide, signed map versions. Maps change rarely and are owned by site managers; routes change daily, belong to missions and are planned by operators as well.

Robots must keep working when the link drops (ADR-0003, ADR-0005). They meet obstacles the map does not show: a parked forklift, a pallet, a closed door. If a robot can only follow the planned path, a single blockage stops the mission, especially when it is offline and cannot ask for help.

## Decision

**Where planning lives.** A separate **Route planner** workspace (Missions → Routes) on the same map canvas as the map editor. Map layers are read-only there, with a link that opens the same spot in the map editor. Routes have their own versions, permissions and validation. Meet & Greet routes are planned by the same engine per guest request, without the workspace.

**Platform planning engine** (Python, in `worker`, on its own high-priority pg-boss queue; route graph and cost grid cached per map version):

1. Planning space: the route graph where one exists, else a cost grid from the occupancy grid inflated by the robot model's footprint; keep-out areas forbidden, speed zones add cost, temporary closures removed.
2. Stop order with the OR-Tools routing solver: minimise total time with fixed first/last stops, time windows, required order and a charging stop when below battery reserve.
3. A* paths between stops to each POI's inspection pose, smoothed inside the corridor.
4. Time and energy estimates from speed limits, capture durations and the robot model's profile.
5. Output: an immutable route version (stops, tasks, path per leg, corridor width and speed per segment, estimates, validation report, deviation policy).

People adjust the result (via-points, reorder, lock legs, approach heading, stop or pass-through, corridor width); each edit re-plans only the legs it touches. Validation adds route checks to the map editor's checks: legs clear of keep-out areas and closures, POIs reachable at their approach pose, battery reserve kept, time window met.

**Transfer.** Dispatch sends a signed mission package (route version, map version, deviation policy) over Robot Link. The robot must hold the signed map bundle for that version; the platform sends it first if needed and does not dispatch until the robot confirms.

**On-robot re-planning.** The route is the robot's global path. The local planner (Nav2 controller or Unitree navigation through the robot adapter) avoids small obstacles inside the corridor without changing the route. A leg blocked longer than the wait time (default 20 s) is re-planned on board, on the same map, keep-out mask and known closures, within a detour limit (default twice the leg length or 50 m more). Online, the robot reports a `RouteDeviation`, and waits for the operator where the policy requires approval (for example ATEX areas). Offline, it continues within the limits and records the deviation. With no path inside the limits: online it asks the platform or operator; offline it follows the policy (inspection skips the POI with a reason; Meet & Greet tells the guest and returns to reception). Below the battery reserve it returns to the nearest dock.

The robot never enters a keep-out area, never exceeds a speed zone, never drops a POI without recording the skip and reason, and never changes the published map.

**Revisions and reconciliation.** Robot changes are local revisions of the current run (`r3.L1`). Platform patches name their base revision; a robot on a newer local revision rejects the patch with its revision and position, and the platform re-plans from there. On reconnect the robot uploads the as-driven path, deviations and blocked spots with LiDAR snapshots; the console proposes a temporary closure or map change for a site manager to accept or dismiss.

## Options considered

### Option A — Route planner workspace on the shared canvas, global planning on the platform, local re-planning on the robot (chosen)

- Pros: clear ownership (maps vs routes); operators plan without map-edit rights; routes reviewed before dispatch and versioned for reports and run-to-run comparison; robots keep going when blocked or offline; one engine for inspection and Meet & Greet.
- Cons: a second workspace to build (the canvas and layers are shared); deviation policy and reconciliation logic on both sides.

### Option B — Routes edited inside the map editor

- Pros: one place for everything drawn on a map.
- Cons: mixes two jobs with different owners and lifecycles; every route edit would draft a new site-wide map version; operators would need map-edit rights.
- Rejected.

### Option C — Planning only on the robot

- Pros: works offline by design.
- Cons: no fleet view, no review before dispatch, no shared route versions; brand-specific planners differ.
- Rejected; the robot only re-plans locally.

### Option D — Robot strictly follows the planned path; any blockage stops the mission

- Pros: fully predictable paths.
- Cons: a single obstacle stops the mission, and offline robots cannot recover.
- Rejected.

## Consequences

**Positive**

- Fast route creation with human review; consistent routes across runs make results comparable.
- Missions survive ordinary obstacles and link drops; every deviation is visible afterwards.
- Site knowledge improves over time through accepted closure and map-change proposals.

**Negative / costs we accept**

- Risk R18 (an offline detour takes a robot somewhere unsuitable), mitigated by robot-enforced masks, detour limits, approval in sensitive areas and review after reconnect.
- Risk R19 (an auto-planned route is valid on the map but impractical on site), mitigated by review before publishing; learned travel times in phase 2.
- The edge agent needs the deviation policy, local revision tracking and deviation reporting.

**Follow-up work**

- Confirm NFR-22 (≤ 5 s for 100 POIs; ≤ 1 s leg re-plan) and the deviation-policy defaults in the pilot.
- Verify on-board re-planning and keep-out/speed filter support for each Unitree model through SDK2.
- Add `RouteDeviation` (field 15) to the `humanagi.robot.v1` Envelope with a compatibility test.

## Revisit when

- Several robots share narrow areas (phase 3 traffic coordination), or customers need POIs split across robots (phase 2).
- Robots' own planners become capable enough to plan whole missions with equal quality and auditability.

## Note from F-20a (2026-12-22)

pg-boss was replaced by the platform's own job tables ([ADR-0050](0050-job-queue-in-postgresql.md)). "On its own high-priority pg-boss queue" now reads "on its own high-priority queue (ADR-0050)". F-20a has no priority lane yet. F-16 adds it, for example a worker slot that claims only `plan.*` queues, together with a `NOTIFY` wake-up for its 5 s target.

## Note from F-16 (2026-12-27)

[ADR-0058](0058-route-planning-on-the-graph.md) refines this record for phase 1 until maps have a grid of trust `planning`. Planning steps 1–5 are interim: the planning space is the published route graph only (no cost grid; ADR-0049); stop order is Held–Karp up to 12 POI stops and OR-Tools above; paths follow the graph's least-time next hops, with anchors where the robot's own BFS would leave them, in place of A\* smoothed in a corridor; estimates are travel time only, with energy and capture time `null` until input 4. The output is a plan (`humanagi.route-plan-result.v1`), not a `RouteVersion`: F-17 copies a plan into a route version. The priority lane is a plan-only worker slot polling every 200 ms on its own connection; there is no `NOTIFY` wake-up.

## Note from F-17a (2026-12-29)

[ADR-0059](0059-route-versions-and-validity.md) adds route versions and their validity across map versions. A route version is planned on one map version and is valid on others as recorded per (route version, map version, engine version), computed in `api` by walking the stored legs (drivability). Tenant admins and site managers publish route versions; operators plan only. Via-points, locked legs, the time window and dispatch are F-17b's and F-18's.

## Note from F-17b (2026-12-30)

[ADR-0060](0060-via-points-and-locked-legs.md) adds via-points and locked legs to the route planner: a via-point is built into the leg's joined node list, a lock keeps a stop right after the one before it, and "Re-plan unlocked" orders the free stops with each chain merged into one unit. Undo and redo, compare with any published version and the read-only stop heading are in the F-17b design.

## Amendment from F-18a (2027-01-01)

The legacy mission file is the form a mission package takes behind the shim until the native agent (F-33): `api` compiles a published route version into it and delivers it with the map version's graph file, signed, over Robot Link's config path and `Ingest.Fetch` ([ADR-0062](0062-mission-delivery-behind-the-shim.md)). "Dispatch now" from the route planner is F-18a; schedules are F-18b. Nothing above is rewritten.

## References

- Architecture Design Document: Route planner; Map editor; Robot edge agent and robot link; NFR-22, NFR-23; Risks R18, R19; UC-33 to UC-35
- Related: ADR-0003, ADR-0005, ADR-0006, ADR-0019, ADR-0023
