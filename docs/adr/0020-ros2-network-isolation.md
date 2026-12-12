# ADR-0020: The robot's ROS 2 network is isolated; the edge agent is the only bridge

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-20
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

The robot's internal network carries ROS 2/DDS traffic, sensor data, navigation and Unitree firmware interfaces. DDS discovery and topics have no meaningful authentication by default. Anyone who reaches that network could move the robot. Robots also join customer LANs and mobile networks we do not control.

## Decision

- Network zones: zone 1 (robot internal: ROS 2/DDS, sensors, navigation, firmware) is reachable from nothing outside the robot.
- Zone 2, the edge agent on the Jetson, is the only bridge between zone 1 and any external network, and it only dials out (ADR-0003).
- The robot uses separate interfaces for internal and external traffic; ROS 2 never binds to the external interface.
- The edge agent's robot adapter is the only module that talks to the robot (Unitree SDK2 or ROS 2), and the only brand-specific module.

## Options considered

### Option A — Isolated ROS 2 network with the edge agent as the sole bridge (chosen)

- Pros: no remote path to robot motion except through our authenticated, audited command channel; brand-specific code contained in one module.
- Cons: every capability the platform needs must be exposed through the edge agent.

### Option B — Expose ROS 2 over the network with SROS2 security, or a rosbridge for the platform

- Pros: direct access to all topics and tools.
- Cons: large attack surface on factory networks; key management per robot; bypasses command rules and audit.
- Rejected.

## Consequences

**Positive**

- NFR-16 met: ROS 2 is unreachable from any network.
- Swapping robot brands or SDK versions touches only the robot adapter (risk R13).

**Negative / costs we accept**

- Remote diagnosis of ROS 2 needs edge agent features (logs, health), not direct access.

**Follow-up work**

- Hardening guide for the robot's network interfaces and the Jetson OS.

## Revisit when

- Field service needs live ROS 2 access; provide it through a time-boxed, audited support tunnel opened from the robot, not an open port.

## References

- Architecture Design Document: Network and security (Zones); Robot edge agent and robot link; NFR-16; Risks R10, R13
- Related: ADR-0003, ADR-0006
