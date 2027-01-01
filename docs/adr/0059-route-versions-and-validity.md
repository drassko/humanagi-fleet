# ADR-0059: Route versions and validity across map versions

- **Status:** Accepted
- **Date:** 2026-12-29
- **Decision log:** — (refines D-24; no decision of its own)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Design:** [F-17a](../designs/F-17a-route-planner-workspace.md) (F17-D1 to F17-D13)

## Context

F-16 plans routes but keeps nothing: a plan is a proposal on the site's current map version, deleted after 7 days ([ADR-0058](0058-route-planning-on-the-graph.md)). F-18 needs a stable, named, reviewed object to dispatch, with an audit record of who published it. The architecture document tied a route version to one map version, but site managers publish new map versions as the site changes, and most changes do not alter the path a robot drives on a given route. Blocking every route at every map publish teaches people to re-publish without looking; comparing only the nodes and edges on a route's stored path misses changes elsewhere that move where the robot's own fewest-hop search leaves the path; re-planning each leg and comparing flags routes whenever a cheaper path appears, although the robot would still drive the stored one the same way. Inspection tasks on POIs had not been designed (F-15b left them to F-17), and the role table lets operators plan but gives routes to tenant admins and site managers.

## Decision

- **Routes and versions.** A route is a named record per site with at most one draft and immutable, numbered versions (r1, r2, …). A version stores its stops (POI and node), the legs the server computed (`legOf`, F-16's hop objects unchanged), its map version and engine version, and the plan it came from. Drafts use the F-15a lease, extracted into shared code (`services/api/src/db/draft-lease.ts`); they have no base version: the planner always works on the site's current map version.
- **Publish recomputes.** Publish locks the site's map rows and the route row, checks stops, docks and robot model, recomputes every leg on the current version, refuses when node lists or anchors differ from what the person saw (`legs-mismatch`), and stores the server's legs.
- **Validity per map version.** For any route version and map version of the same Map, `api` answers `valid` or `needs_replan` (with reasons), or `evaluating`, `tables_unavailable`, `map_replaced` or `no_map`. The answer is computed the first time it is asked for and stored once per (route version, map version, engine version) in `app.route_validity`, written only through `app.route_validity_put`, which appends `routes.validity.flagged` as the system for a `needs_replan` answer and publishes `site.route.changed`. The derived states are never stored. There is no worker job.
- **Drivability, not optimality.** Validity walks the stored legs on that version's travel tables: every hop must still be an arc in its direction, its blind status unchanged, `anchorsOf` over the stored nodes must give the stored anchors, and stops, docks and POIs must be in place. A speed-only change keeps the route `valid`, with the new travel time and the changed hops as a note. There is no `changed` state needing confirmation: re-publishing the same stops records the new hops.
- **Re-maps** write nothing: a route version on a replaced Map reads `map_replaced`, and its POIs fail publish until picked again.
- **F-18 dispatches** a route version only when `api`'s validity function answers `valid` for the robot's handover version.
- **Roles.** Tenant admins and site managers (`routes.edit`) create, publish and delete routes (a route only while it has no published version); operators plan only (`routes.plan`), with no draft. This settles the conflict between UC-33 and CLAUDE.md §6.
- **Tasks** move to a new item, F-15d: a list of tasks per POI keyed by aim slot, versioned with the map. Thresholds and the analysis location stay outside map versions (F-22). Route versions reference POIs and do not copy tasks.

## Options considered

### Option A — Validity computed on read in `api`, by drivability, stored once (chosen)

- Pros: one engine (TypeScript) decides both publish and validity; no job, sweep or ordering rules; any pair can be answered; the stored row answers "why is dispatch blocked?".
- Cons: the first read after a map publish does the work (about 3,000 leg walks for 100 routes of 30 legs, on cached tables); a GET writes rows.

### Option B — A worker job after each map publish

- Pros: answers are ready before anyone asks.
- Cons: needs an enqueue from every writer of travel tables (including plans that build them inline), a sweep for dead jobs, ordering between concurrent jobs, live events from SQL and two engines that must agree.
- Why rejected: F-17a review, Stage 8 (F17-D3, F17-D6).

### Option C — A new route version per route on every map publish

- Pros: F-18 compares one pinned map version.
- Cons: versions nobody reviewed multiply; "r3" stops meaning the version a person published.
- Why rejected: F17-D3.

### Option D — A `changed` state confirmed by a person for speed and blind changes

- Pros: every behaviour change is seen before the next dispatch, with one click.
- Cons: immutable versions are re-flagged on every later publish unless a baseline is stored per confirmation; confirmation races a newer `needs_replan`; one speed-zone edit needs one confirmation per route.
- Why rejected: F-17a review, Stage 8 (F17-D4): speed changes stay valid with a note; blind changes need a re-plan.

### Option E — Compare the stored path's nodes and edges, or re-plan each leg and compare

- Pros: cheap, or one call per leg.
- Cons: the first misses changes elsewhere that move an anchor; the second flags routes whenever a cheaper path appears.
- Why rejected: F17-D4.

## Consequences

- The architecture document's RouteVersion entity, UC-33 and the route planner section change: a route version is planned on one map version and is valid on others as recorded; operators plan only.
- F-18 depends on `api`'s validity function, on F-15d for tasks, and owns the time window, schedules, the live-map route layer and pass-through stops. F-19 owns corridor width and the deviation policy. F-17b owns via-points, locked legs and the F-16 contract change they need.
- The first editor publish after an import may flag routes planned on the imported version, because a publish writes neighbours sorted and the robot's search can change; the reason text says so without claiming the map was edited nearby.

## When to revisit

- A grid of trust `planning` exists and routes plan off the graph (ADR-0049): drivability must cover grid paths.
- The first read after a map publish becomes slow at real scale: precompute answers.
- Signed map bundles (F-15c) replace handovers: F-18's check moves to the bundle the robot acknowledged.

## Note from F-17b (2026-12-30)

Via-points add no validity rule ([ADR-0060](0060-via-points-and-locked-legs.md)): a route version stores the joined node lists, and validity walks them as any leg, so a via node that is gone shows as `hop_missing`. Route versions also store each stop's `locked` and `via`, and `end_locked`/`end_via`.

## Amendment from F-18a (2027-01-01)

A dispatch (F-18a) checks the route version's validity on the site's current published version, not the robot's handover version, and uses that version's stops, POIs and capture settings ([ADR-0062](0062-mission-delivery-behind-the-shim.md)). Nothing above is rewritten.

## References

- Architecture Design Document: Route planner; Map editor; UC-33
- Related: ADR-0024, ADR-0050, ADR-0053, ADR-0054, ADR-0057, ADR-0058
