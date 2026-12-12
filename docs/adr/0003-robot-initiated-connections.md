# ADR-0003: The robot always opens the connection to the platform

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-03
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

Robots work on factory LANs, roam between Wi-Fi access points, and fall back to 4G/5G. They sit behind NAT, customer firewalls and mobile carrier networks, and their addresses change. Customers' security teams resist opening inbound ports to devices on the plant floor. The robot's control network (ROS 2) must stay unreachable (ADR-0020).

## Decision

Every connection is opened from the less trusted side towards the platform. The robot's edge agent dials out to two platform services only — `robot-link` (commands and status) and `ingest` (uploads) — over gRPC with mutual TLS on two fixed ports. The platform never opens a connection to a robot; commands travel down the stream the robot opened. The same rule applies to people and external systems, which reach the platform only through Nginx on HTTPS 443.

## Options considered

### Option A — Robot dials out (chosen)

- Pros: works unchanged on factory LANs, over 4G/5G and to our cloud; no inbound firewall rules at the customer; no need to know robot addresses; a smaller attack surface on the robot.
- Cons: the platform must hold one long-lived stream per robot; reconnect logic lives in the edge agent.

### Option B — Platform connects to robots (robot runs a server)

- Pros: matched the earlier edge design, where the Edge Comms Agent was a gRPC server.
- Cons: needs inbound ports, static addresses or VPNs on every site; breaks on mobile networks and NAT; exposes the robot.
- Rejected.

### Option C — Site VPN between robots and platform

- Pros: allows either direction.
- Cons: VPN setup per customer, another component to support, and still an inbound path to robots.
- Rejected.

## Consequences

**Positive**

- Firewall rules stay short: robot → two ports outbound; nothing inbound to robots.
- The same robot configuration works on site and against our cloud.

**Negative / costs we accept**

- The existing Edge Comms Agent changes from a gRPC server into a gRPC client (the protobuf messages carry over).
- `robot-link` must handle reconnect storms, e.g. when a site's Wi-Fi recovers.

**Follow-up work**

- Keepalives and backoff tuned for roaming between access points and between Wi-Fi and 4G/5G.
- Certificate provisioning and revocation per robot. → Decided in ADR-0027.

## Revisit when

- Never expected to change; MQTT in phase 2 (ADR-0004) keeps the same direction.

## References

- Architecture Design Document: Network and security (Zones, Firewall rules); Robot edge agent and robot link
- Related: ADR-0004, ADR-0005, ADR-0020
