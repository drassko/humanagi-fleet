# ADR-0015: New sensors are added by descriptor, without platform code changes

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-15
- **Phase:** 1
- **Deciders:** Dragan Stankovski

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

## References

- Architecture Design Document: Sensor and sensor-platform registry; UC-18, UC-20
- Related: ADR-0017
