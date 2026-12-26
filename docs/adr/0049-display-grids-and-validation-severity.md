# ADR-0049: Display grids and validation severity

- **Status:** Accepted
- **Date:** 2026-12-22
- **Decision log:** — (refines D-23; no decision of its own)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amends:** [ADR-0023](0023-map-editor-signed-map-bundles.md) (its validation list and bundle contents)
- **Amended by:** [ADR-0055](0055-validation-ratchet.md) (F-15a, 2026-12-26)

## Context

ADR-0023 treats the occupancy grid as the robot's: validation errors block publishing on occupied cells, and the grid goes in the signed bundle. Today's robots make no grid; F-13 derives one on the platform from the point cloud, seeding the ground from the route graph on sloped, multi-level sites with no ground truth to check against. Such a grid can mark a ramp as a wall or a gap as free.

## Decision

- Every grid has a **trust level**, stored on the grid (`map_grids.trust`). F-13's grids have trust `display`.
- A `display` grid is for people to look at (the live map, the editor's base layer). It is excluded from map bundles and from route planning (the planner uses the route graph only), and every grid-based validation check is a **warning**, never an error.
- Raising a grid to trust `planning` needs a new ADR, with the method and its acceptance on real sites.

## Options considered

### Option A — Trust levels, display grids only in phase 1 (chosen)

- Pros: the grid can't silently block or allow what the robot drives.
- Cons: no grid-based planning off the route graph in phase 1.

### Option B — Treat the derived grid as planning-grade

- Pros: grid-based checks and planning from day one.
- Cons: no ground truth; false errors on graphs the robot drives every day.
- Why rejected: no reader needs it in phase 1.

## Consequences

**Positive**

- F-15's validation and F-16's planner can't be misled by a display grid.

**Negative / costs we accept**

- Occupied-cell checks only warn until a planning-grade grid exists.

## Revisit when

- A planning-grade grid is needed (planning off the route graph, bundles with a grid).

## References

- F-13 design, Technical Plan §8; CLAUDE.md §9, §10

## Amended by ADR-0055 (2026-12-26)

F-15a adds a third severity, "blocks unless inherited", for structural findings (islands, a missing node 0, repeated node names): publishable only when the draft's base version has the same finding and the person acknowledges it. Grid checks stay warnings while grids are `display`; zone findings always block.
