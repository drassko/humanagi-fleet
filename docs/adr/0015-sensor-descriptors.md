# ADR-0015: New sensors are added by descriptor, without platform code changes

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-15
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amended by:** F-11 (2026-12-19; see the amendment below)

## Context

Inspection robots carry sensor platforms, for example an OAK-4S camera, an Ultramic 384K ultrasonic microphone, a Sorama L642V+ acoustic camera and an Optris PI 450i thermal camera. New sensors will keep arriving. A super admin must be able to add them, assign physical units to customers, and let customers attach them to robots, without a platform release.

## Decision

Sensors are described in three levels:

1. **Sensor type** (catalogue entry, once per model): capture actions and parameters, outputs with data kind and unit, the edge driver image, applicable analysers, and the viewer for each output.
2. **Sensor platform type:** a set of sensor types plus a control unit, with each sensor's mount pose.
3. **Physical unit:** serial-numbered, with calibration files; assigned to a tenant by the super admin and attached to a robot by the tenant admin.

Descriptors are YAML/JSON validated against a JSON Schema. The edge agent runs one driver container per sensor and calls `capture(action, params)` at each POI. The route editor offers each sensor's capture actions; results show in the viewer named by the descriptor.

**Limit of "no code change":** a sensor whose outputs use an existing data kind needs only a descriptor and an edge driver container. Existing kinds: image, thermal image, audio, spectrum, acoustic map, scalar, time series, point cloud, detections. A completely new data kind needs a new viewer in the console and, if analysed on the platform, a new analyser.

## Options considered

### Option A — Descriptor-driven registry with driver containers (chosen)

- Pros: new sensors without platform releases; drivers isolated in their own containers; customers assigned units, not code.
- Cons: the descriptor schema and driver contract must be designed carefully and versioned.

### Option B — Hard-coded sensor integrations

- Pros: simplest for the first four sensors.
- Cons: every new sensor is a platform release; does not meet the requirement.
- Rejected.

### Option C — Fully generic plug-ins including UI code

- Pros: even new data kinds without releases.
- Cons: runs third-party code in the console; security and support burden.
- Rejected.

## Consequences

**Positive**

- Adding a sensor is a configuration task for the super admin plus a driver image.

**Negative / costs we accept**

- Driver code still exists; it lives outside the platform and follows a small contract.

**Follow-up work**

- Publish the descriptor JSON Schema and the driver contract; write descriptors for the four launch sensors.

## Revisit when

- Sensors regularly need new data kinds (consider a viewer plug-in mechanism).

## Amendment from F-11 (2026-12-19)

The design of F-11 ([`docs/designs/F-11-sensor-registry.md`](../designs/F-11-sensor-registry.md), Technical Plan §2–§5) amends this record. Nothing above is rewritten.

1. **The fielded models.** The Context names an Optris PI 450i and an OAK-4S. The robots in the field carry an Optris **PI 400** and a Luxonis camera that the robot code calls **OAK-D**; the microphone's model is not known ("Ultramic 384K" was an inference). The launch descriptors describe the fielded hardware (`docs/inputs/sensors/SOURCE.md`). A later model is a new descriptor.
2. **Session actions.** An action has a scope (`poi` or `run`) and may open, close or require a named session, with the action to run if a run ends early (`onAbort`). The Luxonis camera's start, capture and stop are one such session.
3. **Pan-tilt actuators.** A sensor platform type declares its pan-tilt units with their axis limits. A slot's mount is relative to the robot base or to an actuator. Where aim lives (the POI or the inspection task) is decided in F-15.
4. **A `file` data kind.** Bytes to keep and offer for download (viewer `download`), with no analysis. When a real kind is defined for such an output, it is added as a new output; the `file` output stays.
5. **Unconfirmed and design values.** A value the inputs do not give is stored as null or as the best stated value and listed by JSON Pointer in the descriptor's `unconfirmed`; values chosen in the design are marked as design values.
6. **Immutable versions.** A stored version never changes; it is identified by ID, `MAJOR.MINOR` and SHA-256 over RFC 8785 canonical JSON. A minor version may only widen, add or confirm (the list is in the package README); anything else is a new major. Release IDs ship with a release; operators add sensor types on a running install with IDs that start with `local.`, which releases never use.
7. **Units and kits.** Sensor units are identified by a vendor serial or, without one, an asset tag. Only sensor kits (sets of sensor units in a sensor platform type's slots) are assigned to tenants and attached to robots. Assignments and attachments are tenant rows; the units are platform rows (ADR-0031, ADR-0037 notes from F-11).
8. **Calibration** is stored as metadata (file names, SHA-256, date, ranges, optic). The files stay on the robot until F-38.
9. **Loading.** Until F-28 adds screens, the super admin loads descriptors with a host command (`catalogue:import`). `pnpm dev` runs it; at install and upgrade it is run by hand until F-29's `humanagi install` and `upgrade` run it.
10. **Spelling.** The descriptor field is `analysers`, as in the original example.

## Amendment from F-12 (2026-12-19)

The design of F-12 ([`docs/designs/F-12-upload-integrity.md`](../designs/F-12-upload-integrity.md), §3, review decision RD9) amends item 6 of the F-11 amendment above. Nothing above is rewritten.

A minor version may also mark as unconfirmed an element it adds itself (for example a new output): an element that did not exist cannot have been confirmed. An element that already existed still cannot become unconfirmed in a minor version. Keyed arrays are matched on their key, so reordering doesn't count as adding. `luxonis.oak-camera` 1.1 uses this for its `image` output.

## Note from F-15d (2026-12-31)

[ADR-0061](0061-poi-tasks.md) adds one rule to the minor-version list: a minor version may not add a `scope: poi` action to a sensor type that already has one; a second POI action needs a new major. A POI's default capture action, its sensor type's single POI action, then never changes under it. Nothing above is rewritten.

The 2026-12-31 drift report moved that limit from the minor-version list into validation: a sensor type has at most one `scope: poi` action in any version (ADR-0061, amendment).

## References

- Architecture Design Document: Sensor and sensor-platform registry; UC-18, UC-20
- Related: ADR-0017
