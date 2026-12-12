# ADR-0004: Robot link — gRPC in phase 1, MQTT in phase 2, same protobuf envelope

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-04
- **Phase:** 1–2
- **Deciders:** Dragan Stankovski

## Context

The robots' edge software already uses gRPC (the Edge Comms Agent). MQTT has strengths for large fleets on unreliable links: retained state, Last Will for offline detection, topic-based fan-out, and a natural path for LoRaWAN uplinks through a network server. Changing the transport immediately would delay phase 1 and discard working edge code.

## Decision

- **Phase 1:** the robot opens one long-lived bidirectional gRPC stream, `RobotLink.Connect`, to `robot-link`. Every message in both directions is a protobuf `Envelope` (message ID, robot, tenant, per-robot sequence number, timestamp, schema version, and a `oneof` body).
- **Phase 2:** an MQTT broker joins as a second robot entry point. The edge agent gets an MQTT adapter beside gRPC; a per-robot setting chooses the transport. Robots migrate one at a time, and rollback means flipping the setting back. MQTT payloads are the same `Envelope`. Topics: `v1/t/{t}/r/{r}/state|pose|events|cmd|cmd/ack|config`.
- **Reliability lives at application level, not in the transport:** sequence numbers on telemetry, a full state snapshot after every reconnect, commands re-offered only until they expire (ADR-0006). That is why the swap changes no behaviour.
- **Uploads never move to MQTT;** they stay on `Ingest.Upload` (ADR-0005).

## Options considered

### Option A — gRPC now, MQTT later, one envelope (chosen)

- Pros: reuses the edge code that exists; ships phase 1 sooner; the migration is contained to `robot-link` and the edge link client.
- Cons: two transports to support during the migration.

### Option B — MQTT from day one

- Pros: one transport long-term; broker features immediately.
- Cons: rewrite of working edge communication before the first release; a broker to operate on every phase 1 install.
- Rejected for phase 1.

### Option C — gRPC only, forever

- Pros: one transport, no broker.
- Cons: no LoRaWAN path; reimplementing presence, retained state and fan-out ourselves at scale.
- Rejected.

## Consequences

**Positive**

- Phase 1 builds on what the robots already run.
- The envelope and application-level reliability make the transport replaceable.

**Negative / costs we accept**

- Protobuf contracts must be versioned carefully (semver packages, compatibility tests in CI; risk R5).
- Phase 2 effort for the broker and adapter (risk R6, mitigated by the shared envelope).

**Follow-up work**

- Publish the `humanagi.robot.v1` protobuf package with semver.
- Phase 2: choose the broker (Mosquitto, EMQX or NATS) and describe topics in AsyncAPI.

## Revisit when

- MQTT pilots show no advantage for a customer's fleet size (keep gRPC there).
- A 5G direct channel for critical alerts is designed (phase 3).

## References

- Architecture Design Document: Robot edge agent and robot link; APIs and contracts (Phase 2 MQTT topics); Risks R5, R6
- Related: ADR-0003, ADR-0005, ADR-0006, ADR-0011
