# ADR-0055: The validation ratchet

- **Status:** Accepted
- **Date:** 2026-12-26
- **Decision log:** — (refines D-23; no decision of its own)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amends:** [ADR-0049](0049-display-grids-and-validation-severity.md) (a third severity, "blocks unless inherited")
- **Design:** [F-15a](../designs/F-15a-map-editor.md) (F15a-D5, D14, R5, R9)

## Context

ADR-0049 has two severities: errors block, warnings don't. Real robot graphs already break structural rules (islands, repeated names, no node 0) and robots drive them every day. Blocking every publish until those are fixed would block the first zone a site manager draws; letting them pass would let new defects in.

## Decision

- A third severity, **blocks unless inherited**: islands, a missing node 0 and repeated node names. A finding is inherited when the same identity appears when today's validator runs on the draft's base version; the person acknowledges each inherited finding in the publish dialog. A new one blocks.
- **Identity** (F15a-D14) is the rule plus one element: a node id, an edge's node pair or a zone id. Islands are measured from node 0, or from the lowest id without one.
- Zone findings (an edge across a wall or no-go zone, a node inside one, a self-intersecting zone, a speed below 0.1 m/s) always block (rule 6). Grid checks stay warnings (ADR-0049).
- Findings that arrive with an accepted robot review follow the same rule (F15a-R9): a defect a robot adds is fixed before publishing.
- No acknowledgement table: inheritance is computed from the base version's rows each time, so imported versions work the same as published ones.

## Options considered

### Option A — Ratchet against the base version (chosen)

- Pros: today's graphs publish; nothing gets worse.
- Cons: a finding fixed and then rolled back to returns as inherited.

### Option B — Block every structural finding

- Pros: clean graphs.
- Cons: blocks every real site's first publish.
- Why rejected: robots drive these graphs today.

### Option C — An acknowledgement table that survives rollback

- Pros: acknowledgements are kept per finding.
- Cons: a store of state to keep in step with versions.
- Why rejected after review (F15a-R5): the base version already holds the answer.

## Consequences

**Positive**

- The editor improves graphs without being blocked by their history.

**Negative / costs we accept**

- The person acknowledges inherited findings on each publish.

## Revisit when

- Sites ask to waive a structural rule permanently, or robots enforce graph rules themselves.

## References

- [F-15a design](../designs/F-15a-map-editor.md), Technical Plan §5

## Note from F-15b (2026-12-27)

F-15b adds POI rules to the shared validator, with ids in this record's form: `poi:<poi_id>` or `poi:<poi_id>:<step index>`. `poi_unreachable`, `poi_name_repeated`, `aim_slot_unknown` and `aim_no_gimbal` block; `aim_gimbal_limit` blocks when the limit is confirmed and warns otherwise; `aim_gimbal_mount`, `aim_body_pitch`, `poi_no_aim` and `poi_node_pose_changed` warn. None of them is structural, so none is inherited from the base version ([F-15b design](../designs/F-15b-points-of-interest.md), Technical Plan §4; ADR-0057).
