# ADR-0023: Maps are edited in the console and published as versioned, signed bundles that robots enforce

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-23
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amended by:** [ADR-0049](0049-display-grids-and-validation-severity.md); [ADR-0054](0054-zones-compiled-into-the-graph.md) (F-15a, 2026-12-26)

## Context

Site managers need to shape where robots may go and what they do: virtual walls, no-go zones (including ATEX and restricted areas), speed zones, the route graph, POIs with inspection poses, docks and Meet & Greet places. Operators need to close a corridor temporarily. Robots navigate with their own stack (ROS 2 Nav2 or Unitree navigation) and must keep working offline, so the rules must live on the robot, not only in the platform. A wrong edit can send a robot somewhere it must not go.

## Decision

**Editing.** A 2D map editor in the console, built on deck.gl editable layers in map-frame metres over the occupancy grid. Layers:

- base-map clean-up (creates a derived base version);
- virtual walls, no-go zones (optionally scheduled) and speed zones;
- waypoints and the route graph;
- POIs with inspection pose, sensor aim and height, and a field-of-view preview;
- docks and Meet & Greet places;
- temporary closures and notes.

Geometry is stored in PostGIS.

**Validation before publish.** Errors block publishing: edges crossing walls, zones or occupied cells; features in occupied or no-go space; unreachable POIs; graph islands; self-intersecting zones. Narrow passages and POIs near zone edges are warnings only.

**Versions.** Draft (one editor at a time, autosaved) → validate → publish a new map version with a change note → compare any two versions → roll back by republishing. Every step is audited.

**Sync to robots.** Each published version is compiled into a signed map bundle:

- the occupancy grid;
- a keep-out mask (walls and no-go zones rasterised);
- a speed mask;
- the route graph, POIs and docks;
- a version and checksum.

`robot-link` pushes it on the config channel; robots verify, load and acknowledge, and the console shows each robot's version. A robot on an older version than a route needs cannot be dispatched on it. During a mission the switch waits for the mission's end, except new walls and no-go zones, which apply immediately after operator confirmation.

**Enforcement.** The masks feed the robot's own navigation (Nav2 keep-out and speed filters, or the Unitree equivalent through the robot adapter). Temporary closures go to robots immediately as live constraints, without a new version, and expire on their own.

**Safety.** Virtual zones do not replace physical barriers or permits in hazardous areas.

**Phasing.** Phase 1: the 2D editor, validation, versions, sync and closures. Phase 2: POI targets in 3D and geo-referencing. Phase 3: real-time co-editing.

## Options considered

### Option A — Console editor with signed bundles enforced on the robot (chosen)

- Pros: one source of truth for maps; rules hold offline; versioned and auditable; brand-independent through the robot adapter.
- Cons: we build an editor and a bundle compiler; enforcement differs slightly by robot stack.

### Option B — Annotations only in the platform; robots receive waypoints, not zones

- Pros: simpler.
- Cons: a robot replanning around an obstacle could enter a no-go zone; no protection offline.
- Rejected.

### Option C — Edit maps in vendor tools (Unitree apps, RViz) and import them

- Pros: no editor to build.
- Cons: different tools per brand; no versioning, validation, audit or multi-tenant access; not usable by site managers.
- Rejected.

## Consequences

**Positive**

- Site managers own their maps; changes reach online robots within a minute (NFR-21).

**Negative / costs we accept**

- Risk R17 (a virtual zone treated as a physical barrier), mitigated by robot-enforced masks, labelling in the editor and site procedures.
- Bundle signing keys must be managed per install.

**Follow-up work**

- Verify keep-out and speed filter support on each Unitree model through SDK2.

## Revisit when

- Several editors regularly need the same map at once (phase 3 co-editing).

## References

- Architecture Design Document: Map editor; Maps, localisation and live position; NFR-21; Risk R17; UC-15, UC-31, UC-32
- Related: ADR-0006, ADR-0009, ADR-0019

## Note from F-13 (2026-12-22)

Today's robots don't upload a grid. [ADR-0047](0047-legacy-map-import-platform-master.md) records how maps are imported from the robot's own files and that the platform is the master of maps and route graphs. [ADR-0049](0049-display-grids-and-validation-severity.md) amends this ADR's validation list and bundle contents: grids derived on the platform have trust `display`, go in no bundle, and grid-based checks are warnings while grids are `display`. Option C above ("edit maps in vendor tools and import them") stays rejected as the way to edit maps; ADR-0047's import is a bridge for today's robots, not a second editor.

## Amended by ADR-0054 (2026-12-26)

Until signed bundles reach robots (F-15c), zones reach today's robots compiled into the graph file: speed zones lower the `edge_settings` speed of graph edges whose corridor touches them, and walls and no-go zones block publishing any edge or node they cross. Off the graph and on a path's first hop the robot is not limited; the editor says so per zone kind. Docks are a role on a route node.
