# ADR-0054: Zones compiled into the graph file until bundles

- **Status:** Accepted
- **Date:** 2026-12-26
- **Decision log:** — (refines D-23; no decision of its own)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amends:** [ADR-0023](0023-map-editor-signed-map-bundles.md) (how zones reach today's robots before signed bundles)
- **Design:** [F-15a](../designs/F-15a-map-editor.md) (F15a-D3, D4, D13, D17, D19, D23)

## Context

ADR-0023 has robots enforce keep-out and speed masks from signed bundles. Today's robots have no masks: they follow the route graph, with per-edge `edge_settings` (`blind`, `speed`) they apply in both directions. Rules 5 and 6 say virtual zones are not safety barriers, and that a robot never enters a keep-out area or exceeds a speed zone. Until bundles exist (F-15c), the only thing the platform can change on the robot is the graph file.

## Decision

- **Zones compile into the graph file** (F15a-D3). A speed zone lowers the speed of every edge whose corridor (0.7 m, the robot's arrival tolerance) touches it, with both node heights in the zone's optional height band (F15a-D17): the compiled speed is the lowest of the zone limits and the edge's own speed, which is its authored speed or, if it has none, the Map's assumed robot speed (0.5 m/s to start; F15a-D13). Walls and no-go zones produce no file content: an edge crossing one, or a node inside one, blocks publishing.
- **The interim position on rules 5 and 6.** The route graph avoids walls and no-go zones, and graph edges in a speed zone are written slower. Off the graph the robot is not limited: when it relocates, avoids an obstacle, plans between nodes, or makes its first hop (the robot applies an edge's speed only from a path's second node). The editor says this per zone kind and never says a zone makes an area safe.
- **Direction and cost** of an edge are planning-only, for F-16 (F15a-D4); the robot's file has no field for them.
- **Docks are a role on a route node** (F15a-D19); node 0 is the robot's recovery home.
- **Node height** comes from a multi-level ground index built by `map.grid` (F15a-D23); the publish job refuses a node placed on the platform with no ground under it.

## Options considered

### Option A — Compile zones into `edge_settings`, block graph edges through keep-out zones (chosen)

- Pros: works on today's robots unchanged; the platform's checks are real for graph driving.
- Cons: no limit off the graph or on the first hop.

### Option B — Wait for masks in bundles (ADR-0023)

- Pros: enforcement on the robot everywhere.
- Cons: nothing for today's robots until the rework.
- Why rejected: site managers need speed limits now, worded honestly.

### Option C — Remove edges inside no-go zones automatically

- Pros: no blocking finding for the person to fix.
- Cons: silently changes the graph the robot drives.
- Why rejected: rule 12, a person decides map changes.

## Consequences

**Positive**

- Speed zones take effect on today's robots for graph driving.

**Negative / costs we accept**

- The first hop and off-graph movement are not limited; the editor's wording and the risk list say so.
- The robot's footprint is not in the corridor test yet (RobotModel, team input 4).

**Follow-up work**

- F-15c: keep-out and speed masks in signed bundles; scheduled zones; closures.

## Revisit when

- Robots load bundles with masks (F-15c), or the edge team adds zone support to the robot.

## References

- [F-15a design](../designs/F-15a-map-editor.md), Technical Plan §4, §6, §13
- CLAUDE.md rules 5, 6 and 12
