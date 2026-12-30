# ADR-0060: Via-points and locked legs

- **Status:** Accepted
- **Date:** 2026-12-30
- **Decision log:** — (refines D-24; no decision of its own)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Design:** [F-17b](../designs/F-17b-route-editing.md) (F17b-D1 to F17b-D13)

## Context

F-17a's planner always takes the cheapest path on the route graph and re-orders every stop when it plans again ([ADR-0059](0059-route-versions-and-validity.md)). A site manager cannot make a leg go through a particular door, and a hand-made order is lost at the next Auto-plan. The planner plans on the published route graph only, and the legacy robot drives between navigate targets with its own fewest-hop search: the planned node list reaches the robot through the anchors `anchorsOf` gives ([ADR-0058](0058-route-planning-on-the-graph.md)). Publish recomputes every leg and refuses when nodes or anchors differ; validity recomputes `anchorsOf` over the stored nodes. F-16's plan request refuses unknown fields, and its `partial` order says only "A somewhere before B".

## Decision

- **Via-points are part of the leg's node list.** A via-point is a route-graph node a leg passes through. The leg stays one leg: its nodes are the least-cost pieces from its start through each via-point to its end, joined, and its anchors and time are worked out over the whole list (`legVia` in `api`, `leg_via` in the worker, with a parity test). Nothing new is sent to the robot; validity needs no new rule. A via-point is a planning preference, not a barrier: during on-board recovery the robot may not pass it, and keeping a robot out of an area is a no-go zone.
- **Locks are flags on each stop.** A stop row's `locked` keeps it right after the row before it (or the start, for the first row), and its `via` lists the via-points of the leg into it; `end.locked`/`end.via` (request), `endLocked`/`endVia` (draft and version) and `end_locked`/`end_via` (`app.route_versions`) do the same for the leg into the end dock. Chains come from the array order, so a stop cannot have two successors and locks cannot form a cycle. A via-point always sits on a locked leg.
- **Chains are merged into units before solving.** Each chain becomes one unit (members, head, tail, weight = member count, tied to the start or end); both solvers order units on a tail → head cost matrix, and their search does not change. A unit's drop penalty is `DROP_PENALTY` × its weight; OR-Tools prices an impossible arc above the heaviest unit's penalty. `EXACT_MAX` counts free units. A chain that cannot be driven is left out whole with `chain_dropped` and a `{ cause, node, via }` detail; a plan never releases a lock. Without locks every unit is one stop of weight 1, so old requests give the same order, drops and legs.
- **The contract grows additively** (CLAUDE.md rule 18): `stops[].locked`, `stops[].via`, `end.locked`, `end.via` in the request; the echoed intent and `engine.chains` in the result. A request with precedence pairs and locks is refused (`pairs-with-locks`). The engine version is unchanged. An old worker reads only the fields it knows, so a locked plan whose result lacks `engine.chains` is read as `failed` with `engine_outdated`.
- **One lock rule.** An edit that changes either end of a locked leg unlocks it and removes its via-points, with a notice and undo; a chain's head moves its block. One pure function holds it (`applyEdit` in `packages/shared/src/routes/intent.ts`). A chain a plan could not drive stays in the draft, after the planned stops, and its blocking findings stop publish while its legs cannot be driven.
- **Via-points belong to a Map.** The draft records `viaMapId`; after a re-map, locks and via-points are cleared and publish reports `route_via_other_map` while any remain.

## Options considered

### Option A — Via-points in the node list, locks as flags, chains merged into units (chosen)

- Pros: no change on the robot, in validity or in the engine version; impossible lock states cannot be written; neither solver's search changes.
- Cons: each via-point removes the solver's freedom to separate its two stops; the solvers' inputs (units, weights) change.

### Option B — A via-point as an extra navigate target

- Pros: the robot is told about the door.
- Cons: validity's `anchorsOf` would not find a forced anchor again; the robot pauses at every navigate target; during recovery the robot leaves the path anyway.
- Why rejected: F17b-D5.

### Option C — A per-route "avoid this area" setting

- Pros: says what a site manager means for a busy corridor.
- Cons: per-route costs make the per-version travel tables wrong for that route; the robot only stays out if the anchors force it.
- Why rejected: F17b-D11; keeping out belongs to no-go zones, edge cost and F-15c closures.

### Option D — A hard "next stop" constraint inside OR-Tools

- Pros: no preprocessing.
- Cons: conflicts with the disjunctions that drop unreachable stops; can leave no first solution.
- Why rejected: F17b-D2.

### Option E — A separate chains list in the request, or intent stored on legs

- Pros: close to how the solver groups stops; or no version migration.
- Cons: checks for a POI in two chains, empty chains and two start-tied chains; or a second intent list in the draft that breaks when a stop is removed.
- Why rejected: F17b-D1.

## Consequences

- F-18 sends one navigate per anchor of the joined leg, as for any leg; via-points add nothing to the mission package.
- F-19's deviation policy should respect via-points during on-board re-planning.
- A rollback to F-17a code hides published locks and via-points (the old serializer drops them) and loses those of open drafts at the next autosave.

## References

- [F-17b design](../designs/F-17b-route-editing.md), Technical Plan §1–§12
- [ADR-0024](0024-route-planner-and-on-robot-replanning.md) (refined), [ADR-0058](0058-route-planning-on-the-graph.md) (noted), [ADR-0059](0059-route-versions-and-validity.md) (noted)
