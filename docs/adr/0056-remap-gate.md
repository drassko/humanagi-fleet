# ADR-0056: The re-map gate

- **Status:** Accepted
- **Date:** 2026-12-26
- **Decision log:** — (refines D-23; no decision of its own)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amends:** [ADR-0047](0047-legacy-map-import-platform-master.md) (a re-map that leaves zones, docks or notes behind needs a confirmation)
- **Design:** [F-15a](../designs/F-15a-map-editor.md) (F15a-D15, D16, R6)

## Context

ADR-0047 makes a new point cloud a new Map that replaces the old one; carry-over by registration is a later item. With F-15a the old Map carries zones, dock roles and notes the person drew. They are in the old Map's frame and can't be moved onto the new one automatically, and robots on the new Map would drive without those limits.

## Decision

- **The gate** (F15a-D15): an import whose point cloud isn't the current Map's lists the zones, extra docks and notes of the current version that stay behind, says the draft's unpublished edits are lost, and needs a confirmation. The confirmed counts travel with the import (`remapConfirmed`); the import is refused when they are missing (`remap_unconfirmed`) or no longer match (`remap_counts_changed`), at request time and again at commit. The commit closes the old Map's draft.
- **Annotations stay on the old Map.** The new Map records the Map it replaces.
- **Handovers of the new Map are refused** (F15a-D16) until a publish on it acknowledges the list of the old Map's zones, shown in its publish dialog.
- Making an older Map current again stays unsupported (`replaced_map`).

## Options considered

### Option A — Gate, leave annotations behind, acknowledge before handing over (chosen)

- Pros: nobody loses zones without seeing it; no robot gets the new Map before someone looked at the zones.
- Cons: zones are redrawn by hand.

### Option B — Carry zones over by registering the clouds

- Pros: no redrawing.
- Cons: registration on multi-level sites isn't reliable yet.
- Why rejected: a later item.

### Option C — A per-zone redraw checklist

- Pros: tracks each zone.
- Cons: a state machine for a rare event.
- Why rejected after review (F15a-R6).

## Consequences

**Negative / costs we accept**

- After a re-map, zones are redrawn before robots get the new Map.

## Revisit when

- Cloud registration (carry-over) is built.

## References

- [F-15a design](../designs/F-15a-map-editor.md), Technical Plan §12

## Note from F-15b (2026-12-27)

The gate counts the current version's POIs with its zones, docks and notes: `remapConfirmed.pois` carries the confirmed count, and a request without it while POIs exist is unconfirmed (`remap_unconfirmed`). POIs stay on the replaced Map; re-attaching them after a re-map is a later item (F15b-R4; [F-15b design](../designs/F-15b-points-of-interest.md), Technical Plan §6).
