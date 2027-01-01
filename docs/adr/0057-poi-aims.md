# ADR-0057: POIs at route nodes, and their aims

- **Status:** Accepted
- **Date:** 2026-12-27
- **Decision log:** — (refines D-23 and D-15; no decision of its own)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Design:** [F-15b](../designs/F-15b-points-of-interest.md) (F15b-D1, D2, D4, D7, D10, R3)

## Context

The architecture describes a POI as a point with an inspection pose (position, heading, sensor aim, height) and tasks. Today's robots stop only at route nodes, and their mission files aim sensors with joint angles: a body pitch (`body_tilt`) and gimbal pan and tilt (`gimbal`), then a capture per sensor (`docs/inputs/sensors/edge-code/`). Site C's missions take two thermal captures at one node with different pans. No descriptor carries a field of view, and the gimbal and body-pitch signs on the robot are open questions for the edge team. Something has to say where the aim lives and in which frame, before F-17 (inspection tasks) and F-18 (missions built on the platform) depend on it.

## Decision

- **A POI stands at one route node** (F15b-D1): its position and stop heading are the node's. One POI per node, by a unique index that can be dropped if a stop must inspect two assets (F15b-R3). A POI keeps a stable `poi_id` across versions and robot reviews.
- **The aim lives on the POI** (F15b-D2), not on an inspection task. It is an **ordered list of up to 8 steps** (F15b-D4); each step may set a body pitch, may set a gimbal pan and tilt, and names the sensor slots that capture in that position. Body pitch holds until a later step sets it again.
- **The stored frame** never changes by a constant: angles are relative to the robot standing at the node with the node's heading; pan positive turns clockwise seen from above; tilt positive looks up; body pitch positive is nose-down. The robot's own signs are converted only when F-18 builds a mission.
- **An aim names one sensor platform type and major version** (today `humanagi.a2w-inspection-kit` 1); the slots and gimbal limits come from the highest stored minor of that descriptor (ADR-0015: a minor only widens, adds or confirms, so a stored aim never becomes invalid within a major).
- **Confirmed limits block, unconfirmed limits warn** (F15b-D10). Gimbal limits come from the descriptor's actuator; body pitch ranges come from one cited table per robot model, today A2-W 0° to 34.4° nose-down, unconfirmed (`docs/inputs/sensors/edge-code/docs/BODY_TILT_PLAN.md`), moving to `robot_models` when the robot specs are confirmed.
- **No field-of-view wedge** (F15b-D7): each capturing step draws a ray labelled "Field of view unknown" until descriptors carry a sourced field of view. Target points (aim at a 3D point and let the platform solve the angles) are a later item.
- **Handoffs.**
  - F-18 maps each step to the legacy `measure` entries: a body pitch → `{"sensor": "body_tilt", "body_pose": {"pitch": p}}`; a gimbal → `{"sensor": "gimbal", "gimbal_pose": {"pan": …, "tilt": …}}` in the robot's signs (an open question for F-18); each captured slot → its legacy sensor name from `packages/sensor-schema/legacy-bindings.json`. Levelling the body and resetting the gimbal after a POI are F-18's to decide.
  - F-22 decides whether an aim change starts a new baseline.

## Options considered

### Option A — Ordered joint-angle steps on a node-anchored POI (chosen)

- Pros: what today's robots execute; two captures at one node with different pans fit; no invented optics.
- Cons: aims are angles, not targets; moving or turning the node re-points them (a warning says so).

### Option B — A free inspection pose with an aim point, as the architecture first described

- Pros: independent of the graph; aims at a target.
- Cons: robots stop only at nodes; solving angles needs mounts and signs the inputs don't have.
- Why rejected: inputs, not inventions (CLAUDE.md §5.2).

### Option C — The aim on the inspection task, one per sensor slot

- Pros: one pan and tilt per sensor.
- Cons: body pitch moves the whole robot; site C's two pans for one sensor don't fit.
- Why rejected: F15b-D2, D4.

## Consequences

**Positive**

- F-17 and F-18 build on one stored shape whose frame doesn't move when the edge team answers the sign questions.

**Negative / costs we accept**

- Every gimbal step warns until a descriptor minor sets `mount.parent`.
- A node moved or turned in the editor re-points its POI's aim; `poi_node_pose_changed` warns.

## Revisit when

- Descriptors carry a sourced field of view, or mounts are confirmed (wedges, target points).
- A stop must inspect two assets (drop the one-POI-per-node index).
- The robot specs confirm body pitch ranges.

## Note from F-15d (2026-12-31)

[ADR-0061](0061-poi-tasks.md) gives each slot an aim step captures with a task: the sensor type's POI action, with capture settings changed per POI in the map draft and stored per published version. Values under an unconfirmed descriptor field only warn, as this record's limits rule does. Nothing above is rewritten.

## Amendment from F-18a (2027-01-01)

F-18a compiles aims into today's legacy `measure` entries through a per-model conversion table of stated, unconfirmed assumptions (A2-W and GO2-W: pan and tilt ±60° from the PTU; body pitch 0–34.4° on A2-W; no body tilt on GO2-W), with gimbal and tilt resets after each stop; the console says aim directions are unconfirmed ([ADR-0062](0062-mission-delivery-behind-the-shim.md)). Nothing above is rewritten.

## References

- [F-15b design](../designs/F-15b-points-of-interest.md), Technical Plan §2–§4
- [ADR-0015](0015-sensor-descriptors.md)
