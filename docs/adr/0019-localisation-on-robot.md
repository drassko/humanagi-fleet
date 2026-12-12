# ADR-0019: Localisation stays on the robot; positions over Wi-Fi and 4G/5G, LoRaWAN in phase 2

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-19
- **Phase:** 1–2
- **Deciders:** Dragan Stankovski

## Context

Operators need every robot's live position on the site map. Robots localise with SLAM on their LiDAR map indoors, GPS outdoors, or both. Navigation must keep working without a connection. Positions travel over links of very different capacity: Wi-Fi and 5G, 4G with data costs (risk R12), and possibly LoRaWAN where nothing else reaches.

## Decision

- The robot computes its own position; the platform stores maps, annotations and positions, and draws robots live.
- Position messages carry map-frame coordinates (x, y, heading, map version, confidence) or geographic coordinates (latitude, longitude, heading, accuracy). A geo-referenced map shows both on one view.
- **Rates:** Wi-Fi and 5G 2–5 positions per second; 4G 1 per second by default, configurable per tenant.
- **Phase 2 — LoRaWAN fallback:** one compact position (about 14 bytes) every few seconds to every few minutes, as the spreading factor and the EU868 1% duty cycle allow. Messages go through a LoRaWAN network server (such as ChirpStack) to the platform over MQTT.
- A silent robot stays at its last position, greyed and dashed, with its last-seen time. A 1-per-second trail is stored for replay.

## Options considered

### Option A — Localisation on the robot (chosen)

- Pros: navigation independent of connectivity; uses the robot's own SLAM and sensors; small messages.
- Cons: the platform depends on the robot's localisation quality and map version.

### Option B — Localisation computed on the platform from streamed sensor data

- Pros: central control and consistency.
- Cons: needs continuous high-bandwidth links; fails offline; duplicates what the robot already does.
- Rejected.

### Option C — External indoor positioning (UWB beacons)

- Pros: independent of the robot.
- Cons: infrastructure per site and cost.
- Not chosen; could be revisited per customer.

## Consequences

**Positive**

- Works across all link types, with graceful degradation to last-known position.

**Negative / costs we accept**

- The console must warn when a robot is localised on a different map version than its route.

**Follow-up work**

- Phase 2: LoRa module on the robot, gateway and network server integration.

## Revisit when

- A site has poor LiDAR features (e.g. long featureless corridors) where SLAM drifts.

## References

- Architecture Design Document: Maps, localisation and live position; UC-07, UC-25; Risk R12
- Related: ADR-0004, ADR-0023
