# ADR-0006: Commands carry ID, expiry, acknowledgement and revision; Stop is a software stop request, not an E-stop

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-06
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

Operators control robots through missions only: dispatch, pause, resume, skip a POI, return to dock, stop request, and live route edits for Meet & Greet. No joystick or teleoperation. Links drop and reconnect, so a command can arrive late or twice. A late "go to POI 4" after the route has changed is dangerous or confusing. Operators may also assume a "Stop" button in a web console is a safety function, which it cannot be: it depends on networks and software that are not safety-rated.

## Decision

**Command rules**

- Every command carries an ID, an expiry time and the mission or route revision it applies to.
- The robot accepts it, rejects it with a reason, or reports it completed (`CommandAck`).
- An expired command is never applied late; a repeated command ID is ignored.
- Unacknowledged commands are re-offered only until they expire.

**Safety boundary**

- The platform's Stop is a software stop request. Obstacle stopping and the emergency stop stay with the Unitree firmware and the hardware E-stop.
- The console says so next to the button.
- Resetting a robot after a critical error requires an operator to confirm the area is safe, and is audited.

## Options considered

### Option A — Idempotent, expiring, revision-bound commands; Stop labelled as a request (chosen)

- Pros: safe under reconnects and retries; transport-independent; clear legal and safety position.
- Cons: more fields and state on both sides.

### Option B — Fire-and-forget commands

- Pros: simplest.
- Cons: duplicates and late execution after reconnects.
- Rejected.

### Option C — Offer a remote E-stop from the console

- Pros: what some customers expect to see.
- Cons: cannot meet functional-safety requirements over networks and software; creates liability and false confidence.
- Rejected.

## Consequences

**Positive**

- Commands behave the same over gRPC and MQTT (ADR-0004).
- Every command is traceable: issued by, acknowledged when, outcome.

**Negative / costs we accept**

- Risk R9 (stop request mistaken for an E-stop) needs labelling, training and site E-stop procedures, not just software.

**Follow-up work**

- Choose default expiry times per command type.
- Operator training material on the stop request and the hardware E-stop.

## Revisit when

- A certified remote safety stop becomes available from Unitree and is assessed with a safety engineer.

## Note from F-06 (2026-12-16)

ADR-0041 sets the default time-to-live per command type, left above as follow-up work: 10 s, and 30 s for dispatch. Robots judge a command's age by a round-trip clock estimate, never by comparing the platform's time with their own (`packages/proto/README.md`, "Time").

## References

- Architecture Design Document: Robot edge agent and robot link (Command rules, Safety boundary); UC-04 to UC-06; Risk R9
- Related: ADR-0004, ADR-0023 (map zones are also not physical barriers)
