# F-08 robot-link service

*   **Author:** Dragan Stankovski
*   **Status:** Building (build phases 1 and 2 done). Approved (2026-12-17), after the brainstorm, the draft and `/egm:egm-review` (round 1, Stages 5–9, and a Stage 9 re-audit, all findings resolved)
*   **Date:** 2026-12-17
*   **Amended by F-10 (2026-12-18):** presence v2 and the fleet read (§4, §8, and the note at the end of §8); `api` stops listening for poses until F-14 (Risks); a rollback runbook line (§8). See [F-10](F-10-fleet-dashboard.md), Technical Plan §2–§4.
*   **Backlog item:** F-08 (Full), [`docs/backlog.md`](../backlog.md)
*   **Implements:**
    *   UC-22: a robot connects, receives commands, reports status and position;
    *   Robot edge agent and Robot Link (CLAUDE.md §7);
    *   NFR-02 (robot status on screen ≤ 5 s after the robot reports it);
    *   NFR-03 (a command reaches a connected LAN robot ≤ 1 s);
    *   NFR-19 (credential revocation effective everywhere ≤ 60 s), with the exception of [ADR-0045](../adr/0045-robot-link-database-outage.md);
    *   decisions:
        *   D-03: the robot opens the connection;
        *   D-04: gRPC link in product phase 1;
        *   D-06: commands with ID, expiry and acknowledgement;
        *   D-08: one Fastify API for people;
        *   D-27: the robot CA and one current certificate per robot;
        *   D-29: robot protocol v1;
        *   D-30: TLS 1.3 on internal hops;
        *   D-37: database roles and the tenant entry point.
*   **ADRs relied on or amended:**
    *   relied on: [ADR-0030](../adr/0030-tls-on-internal-hops.md), [ADR-0041](../adr/0041-robot-protocol-v1-and-robot-side-shim.md), [ADR-0043](../adr/0043-robot-identity-package.md);
    *   amended: [ADR-0011](../adr/0011-live-events-listen-notify.md), [ADR-0035](../adr/0035-audit-hash-chain.md), [ADR-0037](../adr/0037-database-roles-and-tenant-context.md), [ADR-0042](../adr/0042-robot-hostname-and-pinned-enrollment.md);
    *   new: ADR-0044, ADR-0045.
*   **Sibling designs:** [F-05](F-05-audit-log.md), [F-06](F-06-protobuf-contract.md), [F-07](F-07-robot-registration.md), [F-09](F-09-live-events.md), [F-41](F-41-robot-shim.md)
*   **Rules:** "rule N" means the numbered non-negotiable rules in [CLAUDE.md §2](../../CLAUDE.md):
    *   1: the robot always opens the connection (§6);
    *   3: Stop is a software stop request (§7);
    *   4: commands carry an ID, an expiry and a revision; expired commands are never applied; repeated IDs are ignored (§7);
    *   7: resetting after a critical error needs an operator to confirm the area is safe, and is audited (§7);
    *   8: tenant data behind row-level security, with the tenant set on every request and job (§3, §4);
    *   13: TLS 1.3, and mutual TLS for robots, with tenant and robot ID from the client certificate (§5);
    *   14: outbound access only by allow-list; other containers have no route out (§11);
    *   15: no secrets in logs (§12);
    *   16: every command goes to the audit log (§7);
    *   17: revocation effective within 60 s (§5);
    *   18: no breaking contract change within a version (§10);
    *   19: reliability at the application level (§7).

--------------------------------------------------------------------------------

## Overview

`robot-link` is the only platform component that talks to robots (CLAUDE.md §3). Each robot dials it and keeps one long-lived gRPC stream open (`RobotLink.Connect`, protocol `humanagi.robot.v1`, "v1"). Every message in both directions is an `Envelope`. Today `services/robot-link` is an 8-line skeleton.

F-08 builds the service and the platform pieces around it:
- **Who may connect.** `robot-link` ends mutual TLS itself. It listens on port 8443, which installs publish on the robot hostname. It takes the tenant and robot from the client certificate, and accepts the robot only while that exact certificate is the robot's current one.
- **Commands.** An operator's command goes through `api` into a command table, together with its audit `requested` row. `robot-link` delivers it, re-offers it until it expires, and records each robot answer as an audited state change.
- **State and position.** `robot-link` keeps each robot's presence and latest state, publishes live events for the console, and stores a 1 Hz telemetry trail for replay. `api` offers one read of a robot's current state.

The robots that use it:
- **Field robots** (Unitree Go2-W and A2-W) run today's agent behind the F-41 shim, which speaks v1.
- **The simulated robot** (`SimRobot`, F-06) is used in CI and development.
- **The reworked agent** (F-33) comes later.

The console's command buttons, the robot pages and the live map come in F-10, F-14 and F-18. F-08 provides what they call and read.

## Terms

- **Product phase vs build phase.**
  - "Product phase 1 / 2" is the platform roadmap (CLAUDE.md §1). Product phase 2 adds MQTT, a warm standby and monitoring.
  - "Build phase 1–4" is the order in which this design is built (§1, Detailed Implementation Plan).
- **v1 and its rules:** the robot protocol in [`packages/proto/README.md`](../../packages/proto/README.md). The rules this design relies on:
  - **R2:** the order on connect is `Hello`, `ClockProbe`, `StateSnapshot`, `MissionInventory`, replayed events, then telemetry.
  - **R3:** `seq` counts per direction and per connection.
  - **R4:** a robot rejects an expired command as `EXPIRED`, and one it cannot judge yet as `CLOCK_UNKNOWN`.
  - **R5:** the robot remembers each final answer for the command's time-to-live plus 60 s, and returns it if the same command ID arrives again.
  - **R9:** events are replayed after a reconnect, and `StateSnapshot` is the authority on state.
  - **R10:** the newest stream for a robot wins.
  - **R11:** an unknown body is ignored and logged.
- **The clock round trip** (the README's "Time" rules).
  - A robot has no trustworthy wall clock, so it measures the platform's clock by sending a `ClockProbe`; `robot-link` answers at once with a `ClockSample` holding its current time.
  - Until the robot has accepted a sample on the current connection, it cannot judge a command's age and rejects every command as `CLOCK_UNKNOWN`. That is why `robot-link` sends commands only after it has answered the connection's first probe, and offers a `CLOCK_UNKNOWN` command again a second later.
  - The time in the sample must come from the same clock that stamps `Command.issued_at`. In product phase 1, `api` and `robot-link` run on the same host and both use `Date.now()`.
- **Revision:** what a command applies to (README "Revisions"):
  - dispatch: the mission file's SHA-256;
  - pause, resume, skip POI and end mission: the run ID;
  - reset: the latched `error_id`;
  - stop request: empty.

  A robot rejects a command whose revision does not match its state as `REVISION_MISMATCH`.
- **The seven v1 verbs:** dispatch, pause, resume, skip POI, end mission, stop request, reset.
- **The certificate list:** the rows of `app.robot_current_certificates()` (F-07): tenant, robot, the SHA-256 fingerprint of the robot's one current certificate, and its expiry (`not_after`). Robots that are retired, and robots of tenants that are not active, are not in it.
- **The cache:** `robot-link`'s in-memory copy of the certificate list, with each robot's site and the time of the last successful load.
- **Stale:** the cache's last successful load is more than 60 s old.
- **The command table:** `app.commands`, which holds each command `api` accepts, with its absolute expiry and its state.
- **F-05's rule for outside effects** ([F-05 §6](F-05-audit-log.md)). A change that cannot be rolled back is audited in steps:
  1. A transaction writes the database change and an audit row with stage `requested`.
  2. The effect happens.
  3. Later rows with a closing stage point back at the `requested` row through `correlates_seq`.

  For robot commands, the closing stages are the robot's answers (§7).
- **The audit commit check:** every tenant transaction that writes data must also write an audit row, or it fails at commit with `AuditMissing`. A transaction can be exempted with `auditExempt` and a reason. Today ESLint allows that only in the audit runner, the verifier and test fixtures.
- **Live event:** a message on F-09's live bus. It is PostgreSQL LISTEN/NOTIFY on one channel per event family (`hf_live_robot` for robot events), limited to 1 KiB, and `api` passes it to WebSocket subscribers filtered by tenant and site. It carries IDs only, except `robot.pose` (§9).
- **The database role model** (ADR-0037).
  - A service logs in as its own role, which cannot read tenant tables.
  - In each transaction it switches (`SET LOCAL ROLE`) to a tenant role and sets `app.tenant_id`. Row-level security then limits it to that tenant.
  - "INHERIT FALSE, SET TRUE" means the login may switch to the role but does not hold its rights otherwise.
  - `humanagi_robot_gateway` (F-07) is a role that may only run `app.robot_current_certificates()`.
- **Presence:** whether a robot is connected now, its latest state and when it was last seen (`app.robot_presence`).
- **Telemetry sample:** one row per robot per second in the `app.telemetry_samples` hypertable.
- **`@humanagi/db`:** the shared database package F-08 extracts from `services/api/src/db`. It holds the entry point, the audit writer and the PostgreSQL live bus.
- **Other items:**
  - F-10: fleet overview and robot dashboard;
  - F-12: `ingest`, the upload service;
  - F-14: live map;
  - F-15: map editor;
  - F-18: mission dispatch and execution;
  - F-19: on-robot re-planning and deviations;
  - F-22: thresholds and alarms;
  - F-27: Meet & Greet directory;
  - F-29: install tooling;
  - F-33: the reworked agent's link client;
  - F-36: mission executor;
  - F-42: field cutover of the shim.

## The Problem

The platform cannot talk to a robot yet. Three things are missing.

**1. Nothing accepts a robot's connection.**
- F-06 defined the protocol and built a simulated robot and a test server (`TestLinkServer`). That server is a test double: it does not check identity and is not built for many concurrent robots (`packages/robot-sim/src/testing/server.ts`).
- F-07 issues robot certificates and keeps one current certificate per robot. Nothing reads that list yet, so a revoked or superseded certificate would still be trusted by anything that only checks the CA.
- F-41's shim, which the field robots will run, dials `robot-link` at a fixed name. Nothing answers there.

**2. Operators cannot send a command, and nothing records what a robot did with one.**
- The protocol gives each command an ID, an expiry and a revision (rule 4), and robots answer accepted, rejected with a reason, or completed. The platform has no place to store a command, deliver it, re-offer it after a reconnect, or stop offering it once it expires.
- Every command must be audited (rule 16). A robot's answers arrive later, in another process, and can be repeated (R5).
- No role may send a command yet. Operators hold only `fleet.view`.

**3. Nothing shows where a robot is or what it is doing.**
- The console needs a robot's state on screen within 5 s of the robot reporting it (NFR-02), and its position as it moves.
- A command such as end mission needs the robot's current run ID as its revision, and nothing stores it.
- The live map's trail replay (F-14) needs a stored position history.
- The data model lists activity, connectivity and last seen for each robot. The `robots` table has none of them.

**Constraints that shape the solution:**
- **The database is down sometimes.** If `robot-link` closed connections whenever it could not reload the certificate list, a database outage longer than 60 s would disconnect every robot and refuse its reconnects, and the whole fleet would reconnect at once when the database returned. The author chose to keep connected robots connected, within the limits of Goal 2, as an exception to NFR-19 ([ADR-0045](../adr/0045-robot-link-database-outage.md)).
- **Only `api` may touch tenant data today.** ESLint confines the database driver to `services/api/src/db`. ADR-0037 says the second service that needs tenant data triggers moving that code into a shared package under its own ADR. `robot-link` is that service.
- **`robot-link` faces robots on customer sites.** It parses messages from devices on untrusted networks, so its database rights must be the least it needs (§4).
- **PostgreSQL carries the live events.** Every notification takes a cluster-wide lock at commit, and a stalled listener can fill PostgreSQL's notification queue. Once it is full, every notification on the server fails, including F-07's certificate-change event. 200 robots sending position at 5 Hz would be about 1,000 notifications a second, which is why poses are rate-limited and carried on their own channel (§9).
- **Robots reach the server from customer sites.** The robot hostname on 443 is already Nginx's, which ends TLS there for enrollment (ADR-0042). `robot-link` must end TLS itself to read the client certificate (rule 13), so it gets its own port.

## Goals

Each goal names how it is measured; every measure has a test in §14.

1. **Only robots with their current certificate connect.**
   - A robot connects only if its certificate:
     - chains to the install's robot CA;
     - has exactly one robot URI SAN that `robotIdentity()` accepts;
     - is unexpired;
     - has a SHA-256 fingerprint equal to the current fingerprint in the cache for that tenant and robot.
   - Certificates with no URI SAN, two URI SANs, or both client and server usages are refused.
   - Every message on a stream must name that robot and tenant, or be empty after `Hello`. A mismatch closes the stream.
   - **Measure:** unit tests with F-06's negative certificates, plus a superseded certificate (valid chain, old fingerprint).
2. **A certificate that stops being current is cut off within 60 s while the database is reachable, and connected robots stay connected during a database outage within five limits.**
   - The cache reloads at least every 30 s, retries 5 s after a failed load, and reloads early on `robot.certificate.changed`.
   - A robot whose certificate is revoked, superseded or retired, or whose tenant stops being active, is disconnected within 60 s of the change being committed, and cannot reconnect.
   - The five limits:
     1. **Who may reconnect while the cache is stale:** only robots whose fingerprint was connected at some time since the last successful load. Every other connection is refused once the cache is stale.
     2. **Certificate expiry:** each connection ends at its certificate's cached `not_after`, whether or not the cache is fresh.
     3. **Ceiling:** after 15 minutes of staleness, every connection closes, and all are refused until a load succeeds.
     4. **Fail closed on these errors:** only these database errors close every connection at once: login, permission and missing-object errors (SQLSTATE classes 28 and 3D, and 42501, 42883, 42P01). Every other failure counts as an outage, including timeouts and errors without a SQLSTATE.
     5. **Cold start:** a `robot-link` that starts during an outage has an empty cache and accepts no robot until a load succeeds.
   - From the moment staleness begins, `robot_link.cache.stale` is logged at error level once and then every minute, and `robot_link.stats` reports the cache age.
   - **Measure:**
     - cache unit tests with an injected loader and clock, covering every limit, a pool timeout and SQLSTATE 53300;
     - a stack test that revokes a connected robot's certificate and times the disconnect.
3. **Commands reach a connected robot within 1 s, are never delivered at or after their expiry, and every robot answer and every expiry is audited.**
   - `api` accepts all seven v1 verbs on `POST /v1/sites/{siteId}/robots/{robotId}/commands`, for holders of a new `robots.command` capability.
   - `api` stamps `issued_at` from `Date.now()`, then writes the command, its absolute expiry, the audit `requested` row and a wake-up for `robot-link` in one transaction (F-05's rule). If that transaction fails, nothing is stored and the answer is `503`.
   - `robot-link` sends the command only after it has answered the robot's first clock probe on that connection, offers it again after a reconnect until it expires, and never sends it at or after its expiry.
   - A repeated command ID for the same robot and request is answered with the stored command, not stored twice. A robot's repeated answer changes nothing.
   - A command's state moves only along the arrows of §7: `queued`, then `accepted`, `rejected` or `expired`; `accepted` or a late answer after `expired` can move on to `completed`. Each move writes one audit row:
     - `accepted`, `rejected` or `completed` as actor `robot`;
     - `expired` as actor `system`.

     An answer that `robot-link` could not write during a database outage, and then lost, is logged as `audit.outcome.unrecorded` instead (§7).
   - **Measure:**
     - with a robot connected to the stack on one host, the time from `api` committing the command to the robot receiving it is under 1 s at the 99th percentile of 100 commands (NFR-03), with one rerun allowed on a shared CI runner;
     - tests for expiry, re-offer after reconnect, a `robot-link` restart with pending commands, repeated answers, and answers buffered through an outage.
4. **State changes reach the live bus within 1 s, and position is published at a configurable rate.**
   - A change in a robot's activity, connectivity, run or error is written to presence and published as an IDs-only `robot.state` event within 1 s of `robot-link` receiving it. This leaves the rest of NFR-02's 5 s for F-10.
   - Position is published as a `robot.pose` live event that carries the pose, on its own channel `hf_live_pose`. This amends F-09's IDs-only rule for that one type.
   - The rate is set per install (`ROBOT_POSE_EVENT_HZ`, 1–5, default 1). The browser interpolates between points.
   - **Measure:**
     - a stack test from a `StateSnapshot` sent to the `robot.state` event delivered to a LiveBus subscriber, under 1 s at the 99th percentile;
     - a stack test at 200 robots and 5 Hz, in which published pose events stay within the notification budget.
5. **Position history is stored once a second.**
   - One telemetry sample per connected robot per second: pose, battery, activity, and the new link type and signal when the robot sends them.
   - Hypertable with 1-day chunks; after spike A, no compression and 90-day retention (§4).
   - **Measure:** a writer unit test with a fixed clock, and the telemetry stack test (190–210 rows a second at 200 robots).
6. **The platform handles a whole install reconnecting at once.**
   - 200 simulated robots reconnect together, as after a `robot-link` restart.
   - All are online again within 60 s, with no errors other than `UNAVAILABLE` during the restart, and the database connections stay within §13's budget.
   - **Measure:** the storm stack test, run in CI.
7. **A command can be followed through the logs.**
   - The correlation ID of a command request appears in `robot-link`'s log lines for that command.
   - Each connection has a connection ID in its log lines.
   - **Measure:** a stack test that sends a command with a known correlation ID and finds it in `robot-link`'s log.
8. **`robot-link` runs in the install like the other services.**
   - It has a Dockerfile and a Compose service with a health check.
   - It is published on `ROBOT_LINK_PORT` (8443 in installs; 9443 by default in dev, where Nginx already holds 8443).
   - Every internal hop uses TLS 1.3 (ADR-0030), and PostgreSQL connections use `verify-full`.
   - `check-isolation.sh` probes its port, both refusals and a valid handshake.
   - **Measure:** the `compose-stack` CI job and the isolation script.
9. **Robots can report their link type and signal.**
   - Optional link type (Wi-Fi, 4G, 5G, Ethernet, unknown) and signal level fields are added to v1, as an additive change (rule 18).
   - The shim leaves them empty, which means unknown. `SimRobot` sets them, and F-33's agent fills them in.
   - **Measure:** `buf breaking` passes; a compatibility test reads an old message without the fields.

## Non-Goals

- **Console wiring.**
  - The command bar, the StopButton and "not confirmed" after expiry belong to F-10. So does the operator prompt when a robot reconnects with a stop unconfirmed.
  - Pause, resume and skip in the UI belong to F-18.
  - F-08 provides the endpoint, the state read, the states and the live events those items need.
- **Mission runs and route dispatch** (F-18).
  - F-08 carries `dispatch` as a command by mission-file name, which is all v1 defines today.
  - Run states, mission packages and map bundles are F-18's.
- **Other message bodies:**
  - route deviations (F-19);
  - guest destination queries (F-27);
  - the config path, fields 30–39 (F-15, F-36).

  `robot-link` logs these if they arrive and does nothing else (R11).
- **Storing robot events.**
  - F-08 logs events and the mission inventory by count, and does not publish events live, because `StateSnapshot` is the authority on state (R9).
  - Storing and deduplicating events is for the first item that acts on them (F-19, F-22 or F-27).
- **More than one `robot-link` instance per install.** Product phase 1 runs one. A second would need each robot's commands routed to the instance that holds its stream.
- **An object-storage client.** No F-08 function stores files. The backlog's internal-TLS line for an object-storage client is recorded as not applicable to `robot-link`.
- **The production server certificate** for `robot-link`, which F-29's install tooling issues. F-08 uses the dev robot CA's server certificate.
- **The protocol freeze tag** `robot-proto-v1-frozen`.
  - F-08 cannot meet its condition: a non-dev install needs F-29, and field robots arrive with F-42.
  - F-42 sets it (ADR-0041). F-08 fixes [`packages/proto/README.md`](../../packages/proto/README.md), which still names F-41 or F-08.
- **The robot side of link type and signal** (F-33).
- **Per-page WebSocket subscriptions** (F-10). Until F-10 adds them, every console session with `fleet.view` on a site receives that site's pose events (§13).

## Departure from the backlog

- **"Audited with `runOutsideEffect`."** The helper runs an outside call synchronously and writes the outcome in the same process. A robot's answer arrives later, in `robot-link`. F-08 follows the rule the helper implements, F-05 §6, directly (§7). The criterion's intent, an audit row before the command and the robot's answers correlated to it, is met.
- **"New connections refused when its data is older than 60 s."** While the cache is stale, robots connected since the last successful load may still reconnect (Goal 2, limit 1). ADR-0045 records this together with the NFR-19 exception.
- **"50 simulated robots reconnecting at once."** The storm test uses 200, the sizing the author chose for an install.

## Open Questions

- **Spike A, TimescaleDB:** whether the pinned version compresses a hypertable that has RLS policies, and whether its background jobs run when owned by a NOLOGIN role (§4). Settled in build phase 1, before the telemetry migration is written.
- **Spike B, grpc-js:** whether grpc-js accepts the robots' 10 s keepalive pings and carries 200 streams with 5 Hz poses on one CPU core (§6). Settled in build phase 1.

## Critical User Journeys (CUJs)

### CUJ 1: A robot connects

*   **Given:**
    *   a robot is registered with a current certificate (F-07);
    *   `robot-link` is running, with a fresh cache.
*   **When:** the robot dials the robot hostname on `ROBOT_LINK_PORT` and sends `Hello`.
*   **Then:**
    *   `robot-link` checks the certificate against the cache and answers the robot's `ClockProbe`;
    *   it receives the `StateSnapshot` and `MissionInventory`;
    *   it writes presence and publishes `robot.state`;
    *   the robot's poses begin to arrive, are sampled into telemetry, and are published as `robot.pose`.

### CUJ 2: An operator stops a robot

*   **Given:**
    *   a robot is connected and inspecting;
    *   the operator holds `robots.command`.
*   **When:** the console posts a stop request for the robot.
*   **Then:**
    *   `api` stores the command with a 10 s time-to-live, its audit `requested` row and a wake-up in one transaction, and answers 202 with the command ID;
    *   `robot-link` sends the command within 1 s;
    *   the robot answers `ACCEPTED`, then `COMPLETED` once its error is latched;
    *   each answer moves the command's state and adds an audit row;
    *   the robot's `StateSnapshot` shows it latched in error until an operator confirms a reset (rule 7).

### CUJ 3: A command waits for an offline robot

*   **Given:** a robot has been offline for 3 s.
*   **When:** an operator sends end mission, with the robot's run ID from `GET /v1/sites/{siteId}/robots/{robotId}/state` and a 10 s time-to-live.
*   **Then:**
    *   if the robot reconnects within the 10 s, `robot-link` sends the command after it has answered the robot's first clock probe;
    *   otherwise, the command expires. It is never sent, its state becomes `expired` 5 s after its expiry, and the audit log records `expired`.

### CUJ 4: A certificate is revoked while the robot is connected

*   **Given:** a robot is connected.
*   **When:** a tenant admin revokes its certificate (F-07).
*   **Then:**
    *   the robot is disconnected within 60 s, and within 2 s when the `robot.certificate.changed` event triggers the early reload;
    *   its reconnects are refused;
    *   its pending commands expire unsent.

### CUJ 5: The database is down for five minutes

*   **Given:** 40 robots are connected.
*   **When:** PostgreSQL stops answering.
*   **Then:**
    *   the robots stay connected. When the cache goes stale, `robot_link.cache.stale` is logged at error level, once and then every minute;
    *   a robot whose Wi-Fi drops reconnects, because it was connected since the last successful load;
    *   a robot that was not connected in that time is refused;
    *   state and telemetry writes fail, and `robot-link` counts what it drops;
    *   robot answers to commands sent before the outage are buffered in memory;
    *   when the database returns:
        *   the buffered answers are written;
        *   the cache reloads, and revoked robots are closed;
        *   normal service resumes.

### CUJ 6: `robot-link` restarts with commands pending

*   **Given:** 200 robots are connected, with 3 commands pending.
*   **When:** `robot-link` restarts.
*   **Then:**
    *   all 200 robots reconnect within 60 s, with no errors other than `UNAVAILABLE` during the restart;
    *   at start-up, presence rows left connected are marked disconnected;
    *   the 3 commands are offered again if they have not expired. A robot that had already answered returns its remembered answer (R5).

## Technical Plan (Architecture)

### 1. Shape

```text
 robots (SimRobot in CI; F-41 shim; F-33 agent later)
   │  gRPC, mutual TLS 1.3, robot hostname : ROBOT_LINK_PORT (8443 in installs)
   ▼
 ┌──────────────────────────── robot-link ────────────────────────────┐
 │ TLS server ─► identity check ◄── certificate cache (reload ≤ 30 s, │
 │      │                            own DB connection, site per robot)│
 │  connection registry (one stream per robot, R10)                   │
 │      │            │                 │               │              │
 │  clock answer   command path     presence         pose sampler     │
 │                  (deliver,        (on change;     (1 s tick:       │
 │                   re-offer,        lease 60 s,     telemetry;      │
 │                   answers)         renewed 30 s)   pose events)    │
 └──────┬────────────────┬──────────────┬─────────────────┬───────────┘
        │ @humanagi/db, role humanagi_robot_link_rw
        ▼
 PostgreSQL: app.commands, app.robot_presence, app.telemetry_samples,
             app.audit_events; NOTIFY hf_live_robot, hf_live_pose
        ▲
        │ @humanagi/db, role humanagi_tenant_rw
 api: POST /v1/sites/{s}/robots/{r}/commands → one transaction: command
      row + requested + robot.command.queued ; GET …/robots/{r}/state ;
      WebSocket fan-out of robot.* events (listens on both channels)
```

- `robot-link` and `api` share nothing but PostgreSQL. `api` never calls `robot-link`, and `robot-link` serves no HTTP.
- `robot-link` listens on `hf_live_robot` (command wake-ups, certificate changes) and publishes poses on `hf_live_pose`, which only `api` listens to.
- **Build phases**, each committed after the author's go-ahead, with its phase gate green:
  1. records, spikes A and B, and the `@humanagi/db` extraction with no behaviour change;
  2. the link core: presence, the role and functions, the cache, identity, connections, `robot.state`, the state read, Dockerfile and Compose, the storm test;
  3. the command path: table, audit widening, capability, endpoint, wake-up, delivery, re-offer, answers;
  4. telemetry, pose events and the protocol fields.

### 2. Records

| Record | What it says |
| --- | --- |
| ADR-0044 Shared database package (new) | Extracts the tenant entry point, the audit writer and the PostgreSQL LiveBus from `services/api/src/db` into `packages/db` (`@humanagi/db`), as ADR-0037 requires for a second service. The tenant role is a parameter, so each service switches to its own. Named exempt methods (§3) live only in the package. ESLint and `tools/check_live_events.py` move their rules to the package path, and new lint blocks cover `services/robot-link` |
| ADR-0045 Robot link availability during a database outage (new) | The exception to NFR-19, and to the backlog's 60 s refusal rule: connected robots stay connected while the certificate list cannot be reloaded, within the five limits of Goal 2. Records the partial-outage risk and why a reachability check through `api` was rejected. Revisit when product phase 2 adds a warm standby or a second `robot-link` |
| ADR-0037 amendment | The entry point now lives in `@humanagi/db`; `robot-link` has its own login and tenant role |
| ADR-0042 amendment | Robots reach `robot-link` on port 8443 of the robot hostname, published by the `robot-link` container on a new network, `robot-edge`. In dev the published port is `ROBOT_LINK_PORT` (default 9443). Nginx keeps 443. This uses the revisit trigger ADR-0042 names ("gRPC services need their own names or ports") |
| ADR-0011 amendment, F-09 design note | `robot.pose` events carry a pose, on their own channel `hf_live_pose`. Every other event stays IDs-only, and the 1 KiB limit stands |
| ADR-0035 amendment, F-05 design note | Robot answers are closing stages of a command's `requested` row: `accepted`, `rejected`, `completed` and `expired`, each correlated to it (§7) |
| `architecture-design.md` and `CLAUDE.md` | The firewall table and §3: `robot-link` publishes 8443 on `robot-edge`. The data model: `RobotPresence` is its own entity. NFR-19 points to ADR-0045. Both files change in the same commit (`pnpm check:docs`) |
| `packages/proto/README.md` | The freeze tag is F-42's (ADR-0041). The platform-side paragraph names F-08's `robot-link`. The link fields (§10) |

### 3. `@humanagi/db`

**What moves from `services/api` to `packages/db`, unchanged:**
- the tenant transaction (`tx`, `runAuditedTx`, `TX_CONTEXT`), the audit append and the actor setting (`app.actor_kind` and `app.actor_id` for `person`, `robot` and `system`, which `api` already does);
- the audit entry check (`entry.ts`), the actions list (`actions.ts`, with `withTestActions` and its `NODE_ENV` guard) and `runOutsideEffect`;
- the core error types;
- `isUuid`;
- `PgLiveBus`, with its constructor, its `listenerPid()` and `publisherPid()`, and its default of listening on every channel in `LIVE_CHANNELS`.

**What stays in `api`:**
- the session, person, settings, platform, provisioning, audit-status and lock methods, and the email-lock pool;
- `LockPoolBusy` and `isLastAdminError`;
- the anchor runner and the verifier;
- the exported string `TX_PRELUDE = "BEGIN; SET LOCAL ROLE humanagi_tenant_rw"`, which the database tests run as SQL.

Every moved path in `services/api/src` stays as a one-line re-export, so no importer changes.

**The core API:**
- `createCoreDb(conn: DbConnectionConfig, options: CoreDbOptions): CoreDb`.
  - `DbConnectionConfig` holds host, port, database, user, password and CA file.
  - `CoreDbOptions` holds the pool size, the `application_name` prefix, the tenant role name, `onIdleError` and `onAfterCommitError`.
  - `CoreDb` has:
    - `tx`, which switches to the configured tenant role;
    - `pool` and `poolConfig`, for `api`'s own methods and its lock pool;
    - `close()`.

  `CoreDb` is returned only to the service that created it; the package never exports a pool of its own.
- `api` passes `humanagi_tenant_rw`. `robot-link` passes `humanagi_robot_link_rw`.
- `PgLiveBus(conn, {onWarning, applicationName, channels})`. `applicationName` defaults to today's `humanagi-api-live`, and `channels` to every channel in `LIVE_CHANNELS`.
- `openDedicatedClient(conn, {applicationName})`: one connection outside the pool, for `robot-link`'s certificate loader. It returns a client the caller passes back to the package's functions, and it reconnects on the next call after a failure. Errors are wrapped in `DbError`, which carries the SQLSTATE (or none), so the cache can classify them.

**New in the package, for `robot-link`** (`src/robot-link.ts`, exported from the package's index):
- `writePresence(core, tenantId, change, {bus?, requestId})` writes presence (the change carries the robot's site) and, given a bus, publishes `robot.state` through `bus.publish(event, q)` in the same transaction.
- `writeTelemetry(core, tenantId, rows, {requestId})` (build phase 4): one insert per call; it returns the rows sent.

Both are tenant transactions with the fixed reason "robot telemetry and presence", passed as `auditExempt` inside the package.
- `certificateList(client)`, `resetPresence(client)`, `dueCommands(client)` (build phase 3) and `pruneTelemetry(client)` (build phase 4) call the definer functions in §4 on the dedicated client; `notificationQueueUsage(client)` reads `pg_notification_queue_usage()` for the stats line.

Command reads, answers and site lookups are ordinary data access. They run through `core.tx` in `services/robot-link/src/repo.ts`.

**Lint** (target 10):
- `packages/db/src/**` may import `pg`.
- `auditExempt` and the audit SQL literals are banned in `services/robot-link/{src,test}/**`, and in `packages/db/src/**` except `core.ts`, `audited-tx.ts` and `robot-link.ts`, the three files that must contain them.
- `packages/db/src/audit/**` keeps today's rule for `services/api/src/audit/**`: SQL literals banned, `auditExempt` allowed.

**Build phase 1 changes no behaviour.** All existing `api` tests pass unchanged, and `check:workspaces` lists the new package.

### 4. Database

New migrations, forward-only (dbmate), in order: `20261220100000_robot_link_core.sql`, `20261220200000_robot_commands.sql`, `20261220300000_telemetry_samples.sql`, and `20261220400000_due_commands_correlation.sql` (a drift fix: the due-commands list gains the correlation ID).

**Roles** (in `robot_link_core`):
- `humanagi_robot_link_rw`, NOLOGIN: the tenant role for `robot-link`. It has:
  - USAGE on schema `app`;
  - SELECT, INSERT and UPDATE on `app.robot_presence`;
  - SELECT and UPDATE on `app.commands` (build phase 3);
  - INSERT on `app.telemetry_samples` (build phase 4);
  - EXECUTE on `app.current_tenant()` and `app.audit_append(...)`.

  `app.audit_append` is SECURITY DEFINER, owned by the schema owner, so the audit tables' policies need no change. The tenant policies of the three new tables name `humanagi_tenant_rw`, `humanagi_robot_link_rw` and `humanagi_owner`; the owner stays named, because the definer functions run as it under FORCE RLS. The role has no access to robots, certificates, tokens, people, memberships, grants or sites.
- `humanagi_robot_link`, created NOLOGIN (provisioning sets LOGIN and the password), with:
  - USAGE on schema `app`;
  - `humanagi_robot_gateway`, INHERIT TRUE;
  - `humanagi_robot_link_rw`, INHERIT FALSE and SET TRUE;
  - EXECUTE on the functions below;
  - `search_path = app, pg_catalog`, `statement_timeout = '30s'` and `idle_in_transaction_session_timeout = '60s'`.
- **`api`'s `humanagi_tenant_rw`** gets SELECT on `app.robot_presence` and `app.telemetry_samples`, for the state read, and SELECT and INSERT on `app.commands`.

**`app.robot_presence`** (tenant-owned, RLS, no DELETE):

| Column | Meaning |
| --- | --- |
| `tenant_id`, `robot_id` | Primary key; foreign key to `app.robots` |
| `site_id` | The robot's site when last written, for `robot.state` events |
| `connected`, `online_until` | A robot is online when `connected AND online_until > now()`. The lease (`online_until = now() + 60 s`, renewed every 30 s) covers `robot-link` stopping and staying down |
| `connected_at`, `last_seen_at` | |
| `activity`, `paused`, `run_id`, `manual_run`, `mission_result` | From the latest `StateSnapshot`. `activity` holds the v1 enum name without its prefix (`idle`, `charging`, …) |
| `error_id`, `error_since` | The latched error, if any |
| `battery_percent` | From the latest `StateSnapshot` |
| `link_type`, `signal_percent` | From `StateSnapshot.link` (§10). `link_type` is `wifi`, `cellular_4g`, `cellular_5g`, `ethernet` or null |
| `updated_at` | |

**`app.commands`** (tenant-owned, RLS, no DELETE; build phase 3):

| Column | Meaning |
| --- | --- |
| `tenant_id`, `id`, `robot_id` | Primary key `(tenant_id, id)`, where `id` is the command ID the client supplies; foreign key to `app.robots` |
| `verb` | One of the seven v1 verbs |
| `payload` | The serialized v1 `Command`, so a re-offer sends exactly the same command |
| `revision`, `issued_at`, `ttl_ms`, `expires_at` | `expires_at = issued_at + ttl_ms`, stored, so scans need no arithmetic |
| `state` | `queued`, `accepted`, `rejected`, `completed` or `expired` (§7) |
| `reject_reason`, `mission_result` | From the robot's answer (v1 enum names) |
| `requested_seq` | The audit `requested` row, for correlating answers |
| `request_hash` | SHA-256 of the canonical request (§7) |
| `issued_by` | The person who sent the command |
| `correlation_id` | The request's correlation ID, logged with each send and answer |
| `created_at`, `answered_at` | |

Indexes: `(tenant_id, robot_id, created_at DESC)` for reads, and a partial index on `expires_at` where `state = 'queued'` for the sweep. `api`'s `humanagi_tenant_rw` gets SELECT and INSERT on it.

**`app.telemetry_samples`** (tenant-owned, RLS, insert-only; build phase 4): a hypertable on `time`.
- **Columns:** `tenant_id`, `robot_id`, `time`, `frame` (`map`, `geo`, `unknown`), `x_m`, `y_m`, `heading_rad`, `map_version`, `confidence`, `latitude_deg`, `longitude_deg`, `accuracy_m`, `battery_percent`, `activity`, `link_type`, `signal_percent`.
- **Unique key:** `(tenant_id, robot_id, time)`.
- **Policies:** 1-day chunks. Spike A (build notes, phase 1) found that TimescaleDB refuses compression under RLS and runs no jobs for a NOLOGIN owner, so there is no compression and no job: `app.robot_link_prune_telemetry()`, called by `robot-link` at start-up and every 24 h, drops chunks older than 90 days.
- **Grants:** `humanagi_tenant_rw` gets SELECT, and `humanagi_robot_link_rw` INSERT.
- **Storage at 200 robots:** 17.3 million rows a day at about 175 bytes, so about 3 GB a day, or 1.1 TB a year uncompressed. TimescaleDB compression typically reduces this by 10× or more (about 110 GB a year).
- **Spike A** (build phase 1) checks two things, as a tenant role under RLS:
  - that the pinned TimescaleDB compresses this table and reads it back;
  - that its compression and retention jobs run when owned by the NOLOGIN schema owner.
  - **If compression fails:** it stays off, retention drops to 90 days (about 270 GB at 200 robots), and the disk need is recorded for F-29 in the build notes.

**Audit widening** (`robot_commands`, marked `-- audit-reviewed:` on every line that names an audit table), on both `app.audit_events` and `app.platform_audit_events` so the two stay alike:
- the stage CHECK gains `accepted`, `rejected`, `completed` and `expired`;
- the correlation CHECK becomes "an outcome stage (`succeeded`, `failed`, `accepted`, `rejected`, `completed`, `expired`) has `correlates_seq`". The CHECK is unnamed, so the migration finds its name in `pg_constraint` by its definition and drops it by that name;
- `STAGES` in `actions.ts` and the `needsRequest` rule in `entry.ts` change to match.

The change is one-way: once a new stage is written, the old CHECK cannot return. The chain verifier needs no change, because it hashes the stage as text.

**SECURITY DEFINER functions.** Each is owned by the schema owner, has `SET search_path = pg_catalog, app, pg_temp`, and is granted to `humanagi_robot_link` only. Tenant tables use FORCE RLS, so each function loops over tenants, setting and restoring `app.tenant_id` for each, as `app.robot_current_certificates()` does.
- `app.robot_link_certificates()`: the rows of `app.robot_current_certificates()` plus each robot's `site_id`. F-07's function is left unchanged.
- `app.robot_link_reset_presence()`: sets `connected = false` on every presence row, in every tenant. Runs at start-up.
- `app.robot_link_due_commands()` (build phase 3): `(tenant_id, robot_id, id, expires_at, correlation_id)` for commands in state `queued`, in active tenants. It is bounded by construction: a command leaves `queued` when the robot answers or 5 s after it expires, so at most the commands of the last 65 s (the 60 s maximum time-to-live plus the 5 s expiry grace) are listed. The correlation ID is the request ID of the expiry (§7).

### 5. The certificate cache and identity

**Cache** (`services/robot-link/src/certs/cache.ts`). Its loader and clock are injected. When F-12 needs the same cache, it moves to a package, as ADR-0037 did for the database code.
- Loads `app.robot_link_certificates()` into a map keyed by `(tenant, robot)`, holding `{fingerprint, notAfter, siteId}`. It runs on its own dedicated database connection, never the pool, so a busy pool cannot starve it.
- Reloads every 30 s. A failed load is retried after 5 s. A `robot.certificate.changed` event triggers a reload, debounced by 200 ms.
- After each successful load:
  - every open connection whose `(tenant, robot, fingerprint)` is no longer in the list is closed with reason `not_current` (§12's refusal reasons);
  - each robot's site is updated, so a moved robot's events go to its new site: presence is rewritten with the new site and `robot.state` is published there, and the old site gets a `robot.state` too, so its consoles drop the robot;
  - the reconnect set is reset to the robots connected now.
- **The reconnect set:** every fingerprint that has been connected at any time since the last successful load.
- **Failure classes:**
  - **fail closed:** SQLSTATE class 28 (login), class 3D (database), 42501 (permission), 42883 and 42P01 (missing function or table). Every connection closes, and new ones are refused until a load succeeds;
  - **outage:** every other failure, including connection errors, pool and statement timeouts, 53300, serialization errors, and errors without a SQLSTATE.
- **Stale** (no successful load for over 60 s):
  - only fingerprints in the reconnect set may connect;
  - `robot_link.cache.stale` is logged at error level once, then every minute, with the age;
  - at 15 minutes of staleness, every connection closes with reason `cache_stale`, and all are refused until a load succeeds.
- **Cold start:** the cache is empty and refuses every robot until its first successful load.
- **Each connection** has a timer at its certificate's `notAfter`, which closes it whether or not the cache is fresh.
- **Why not ask `api` whether the database is reachable** (a reachability check, to tell a full outage from a partial one): it would need an internal port, a certificate and an isolation probe, the costs for which an internal call from `api` was rejected (Alternatives). The fail-closed classes and the dedicated loader connection cover the partial outages `robot-link` causes itself.

**Identity check** at stream open:
1. TLS: the robot CA is the only trusted root, and TLS 1.3 is the only version. The credentials come from `@humanagi/robot-identity`'s `./tls` export, extracted from `robot-sim` and used by both `robot-sim` and `robot-link`.
2. The peer certificate comes from `call.getAuthContext().sslPeerCertificate.raw`.
3. `robotIdentity()` (`@humanagi/robot-identity`) gives the tenant and robot. The certificate must have exactly one robot URI SAN and client-auth usage only, so `both-usages`, `no-uri-san` and `two-uri-sans` fail here.
4. The SHA-256 of the DER bytes must equal the cached fingerprint, and `notAfter` must be in the future. When the cache is stale, the fingerprint must also be in the reconnect set.
5. A failure ends the stream with `UNAUTHENTICATED`. The log line gives the reason, the fingerprint prefix and the peer address, never the certificate.

### 6. Connections

- **Server:** `@grpc/grpc-js` on port 8443 in the container, with:
  - server keepalive every 10 s and a 5 s timeout;
  - `grpc.http2.min_ping_interval_without_data_ms` at 5 s, so the robots' 10 s pings are allowed (F-41).

  The options come from `@humanagi/robot-identity`'s `./tls` export, as `TestLinkServer`'s do.
  - **Spike B** (build phase 1): 200 `SimRobot` streams sending 10 s pings and 5 Hz poses for 5 minutes, recording CPU, memory and any `ENHANCE_YOUR_CALM`.
- **Per stream:**
  - **`Hello`** must arrive within 5 s; otherwise the stream closes with `DEADLINE_EXCEEDED`.
  - **Envelope `robot_id` and `tenant_id`** must equal the certificate's, or be empty after `Hello`. A mismatch closes the stream with `PERMISSION_DENIED`.
  - **`seq`** counts from 1 in each direction on each connection (R3). A gap or a repeat from the robot is logged, not fatal.
  - **R10:** a new stream for a robot that already has one closes the old one with reason `replaced`. The new one registers first, so a command is never sent on the closing stream.
  - **`ClockProbe`** is answered at once with a `ClockSample` holding `Date.now()`. The first answered probe marks the stream **ready**; pending commands are delivered from then on.
  - **`StateSnapshot`** updates presence (§8).
  - **`Pose`** replaces the robot's latest pose (§9).
  - **`MissionInventory`** and **`Event`** are logged by count and type. Nothing is stored or published (Non-Goals).
  - **`CommandAck`** goes to the command path (§7).
  - **Bodies F-08 does not handle** (`ResolveRequest`, `RouteDeviation`, unknown numbers) are logged once per type per stream and ignored (R11).
- **Close:**
  - presence is written as disconnected, with `last_seen_at`, and `robot.state` is published;
  - pending commands stay in the table and are offered again on the next connection while unexpired.

### 7. The command path

**Request:** `POST /v1/sites/{siteId}/robots/{robotId}/commands`. Capability `robots.command`, held at site level by tenant admins, site managers and operators, checked against the `siteId` in the path, as every robot route is. A robot that is not in that site gets `404`. Rate limit: 30 requests a minute per session (a per-route key on the session).
- **Body:**
  - `commandId` (UUID) and `verb` (one of the seven);
  - `ttlMs`, optional: default 10,000, or 30,000 for dispatch; maximum 60,000;
  - `revision`, where the verb needs one. The client reads the run ID and `error_id` from the state read (§8);
  - per verb:
    - dispatch: `missionName` and `runId`;
    - stop request: `reason`;
    - reset: `areaConfirmedSafe: true`. `api` fills `confirmed_by_person_id` and `confirmed_at` from the session (rule 7).
- **Answers:**
  - `202`, with the command ID, `state`, `issuedAt` and `expiresAt`;
  - a repeat with the same `commandId`, robot and `request_hash` gets the stored command (`200`);
  - the same `commandId` with a different robot or hash gets `409`, problem type `command-id-conflict`;
  - a retired robot, or one outside the caller's sites, gets `404`;
  - a failed transaction gets `503`, problem type `command-not-queued`. Nothing was stored; F-10 shows "Stop request not sent".
- `request_hash` is the SHA-256 of the canonical JSON (RFC 8785) of `{robotId, verb, ttlMs, revision, params}`.
- **Reads:**
  - `GET /v1/sites/{siteId}/robots/{robotId}/commands/{commandId}`;
  - `GET /v1/sites/{siteId}/robots/{robotId}/commands?limit=&cursor=`, with opaque cursors (base64 of `created_at` and `id`), newest first;
  - both need `fleet.view`.

**Queueing (F-05's rule):**
1. `api` stamps `issued_at` from `Date.now()` and builds the v1 `Command`.
2. One tenant transaction then:
   - looks up an existing row with that `commandId`, and answers as above if one exists;
   - otherwise writes the `requested` audit row: action `robots.command.issued`, target the robot, details `command_id`, `verb`, `ttl_ms`;
   - then inserts the `app.commands` row (state `queued`) with that row's number as `requested_seq`, through `q.afterAudit` in `@humanagi/db`, which runs after the audit appends and before COMMIT (the number is known only once the row is appended);
   - publishes `robot.command.queued` with `tenantId`, `siteId`, `robotId` and `commandId`.
3. A primary-key violation, from a simultaneous duplicate, rolls back the whole transaction, including its `requested` row. `api` then reads the stored row and answers as for a repeat.
- There is no `succeeded` row for commands: the robot's answers close the request.

**Delivery** (`robot-link`):
- **Triggers:**
  - a `robot.command.queued` event;
  - the robot's stream becoming ready;
  - a sweep every 1.5 s, using `app.robot_link_due_commands()`. The sweep covers any wake-up that was missed.
- On each trigger, `robot-link` loads that robot's `queued` commands in a tenant transaction, oldest first. It sends each command's stored `payload` if `expires_at > now()` and the stream is ready.
- A send changes no state, so it writes nothing. It is logged with the correlation ID.
- A command is never sent at or after `expires_at`.
- A `CLOCK_UNKNOWN` answer changes no state; the command is sent again 1 s later while it is unexpired.
- A reconnect offers every still-queued, unexpired command again, with the same `command_id`, `issued_at` and `ttl_ms`. A robot that already answered it returns its remembered answer (R5), so after a `robot-link` restart no answer to an unexpired command is lost.

**State moves**, written by `robot-link` in a tenant transaction with an audit row, only when the update changes a row:

| From | To | Audit stage | Actor |
| --- | --- | --- | --- |
| `queued` | `accepted`, `rejected` | the same | `robot` |
| `queued` | `expired` | `expired` | `system` |
| `expired` | `accepted`, `rejected`, `completed` | the same (a late answer) | `robot` |
| `queued` | `completed` | `completed` (a robot replaying its remembered final answer, R5, whose `accepted` the platform never recorded) | `robot` |
| `accepted` | `completed` | `completed` | `robot` |
| `rejected`, `completed` | none (final) | | |

- An answer that changes no row writes nothing. This covers R5 replays and duplicates.
- Every audit row uses action `robots.command.issued` and is correlated to `requested_seq`. Optional details are `reject_reason` and `mission_result`, as v1 enum names.
- `@humanagi/db` sets `app.actor_kind` and `app.actor_id` to `robot` and the robot's ID, or `system` and null, with no person. The request ID is the command's `correlation_id`.
- Each move publishes `robot.command.changed` with the `commandId`.
- `accepted` has no end of its own. If a robot accepts and then loses a command, the row stays `accepted`, and F-10 shows the latest state (Risks).

**Expiry:**
- The sweep moves a command still `queued` 5 s after its `expires_at` to `expired`. The 5 s matches the README's "the console shows 'not confirmed' when no acknowledgement arrives within the time-to-live plus 5 s".
- A later real answer still moves the state on, because the robot may have accepted the command just before expiry and its answer arrived late.

**Answers during a database outage:**
- An answer that cannot be written is kept in an in-memory buffer, in arrival order, bounded at 10,000 answers (about 1 MB).
- When the database returns, the buffer is written in order, through the same state moves and audit rows, before the sweep runs again. So a late answer wins over `expired`.
- If an answer is lost (the buffer overflows, or `robot-link` stops with answers still buffered), it is logged as `audit.outcome.unrecorded` with its command ID, robot ID and state. An answer to a command that is still unexpired is recovered by the re-offer above. Only answers to commands that have also expired are truly lost.

### 8. Presence, state events and the state read

- **On stream ready:** `robot-link` writes presence (`connected`, `online_until = now() + 60 s`, `connected_at`) with the robot's site from the cache, and publishes `robot.state`.
- **On each `StateSnapshot`:** if any presence field changed (activity, paused, run, manual run, result, error, battery in whole percent, or link), `robot-link` writes the change and publishes `robot.state` in the same transaction. Unchanged snapshots write nothing.
- **Every 30 s per connected robot:** `online_until` is renewed and `last_seen_at` refreshed.
- **At start-up:** `app.robot_link_reset_presence()` marks every row disconnected. The lease covers `robot-link` stopping and staying down; with `restart: unless-stopped`, a crash is otherwise followed by a restart.
- The `writePresence` named method (§3) is the only writer.
- **The state read:** `GET /v1/sites/{siteId}/robots/{robotId}/state` (`api`, `fleet.view` on that site; `404` when the robot is not in it) returns:
  - from presence: online (by the rule above), `lastSeenAt`, activity, paused, `runId`, `manualRun`, `missionResult`, `errorId`, battery and link;
  - the latest telemetry sample's pose.

  F-10 and the command clients read revisions from it.

**Amended by F-10 (2026-12-18):**
- **Presence v2.** `app.robot_presence` gains nullable columns: `supported_commands` (from `Hello`, with effects), `allowed_commands`, `error_reason`, `error_message`, `error_reset_required`, `maintenance_reason`, `charging`, `mission_name`, `progress_reached`, `progress_total` and `state_changed_at` (F-10 Technical Plan §2). `robot-link` writes them like the other presence fields; a lease renewal does not touch `state_changed_at`. The state read returns them, with `connected`, `onlineUntil`, `connectedAt`, `errorSince`, `serverTime` and the latest command per verb; F-10 adds the fleet read `GET /v1/fleet`.
- **Rollback runbook.** If `robot-link` is rolled back to a build without presence v2, run `UPDATE app.robot_presence SET supported_commands = NULL, allowed_commands = NULL, error_reason = NULL, error_message = NULL, error_reset_required = NULL, maintenance_reason = NULL, charging = NULL, mission_name = NULL, progress_reached = NULL, progress_total = NULL` as the schema owner, so no frozen value is shown.

### 9. Pose events and telemetry

- **The sampler** runs every 1 s. For each robot with a pose received in the last second, it takes the latest pose and builds one telemetry row:
  - sample time: the receive time minus `age_ms`;
  - battery, activity and link fields carried forward from the last `StateSnapshot`.

  It groups the rows by tenant and calls `writeTelemetry(tenantId, rows)`, one multi-row insert per tenant. A duplicate `(robot, time)` is ignored.
- **Pose events:** at `ROBOT_POSE_EVENT_HZ` (`.env`, default 1, allowed 1–5), the latest pose of each robot is published as `robot.pose` on `hf_live_pose`. Events normally go to their family's channel (the part of the type before the first dot), so `robot.pose` gets an explicit channel override in `@humanagi/shared` (target 36).
  - Fields: `tenantId`, `siteId`, `robotId`, `at`, `ageMs`, and `pose`, which is one of:
    - `{frame: "map", x, y, heading, mapVersion, confidence}`;
    - `{frame: "geo", lat, lon, heading, accuracy}`;
    - `{frame: "unknown"}`.
  - Events are published outside any transaction. At 1 Hz they come from the sampler's tick; above 1 Hz a separate timer runs.
- **Notification budget:** `ROBOT_POSE_NOTIFY_BUDGET` (default 400 a second for the install), enforced by a token bucket.
  - When the bucket is empty, the rest of that tick's poses are skipped, the next tick sends the latest, and a counter records the skips.
  - Telemetry is never skipped.
  - `robot_link.stats` reports `pg_notification_queue_usage()`, and a warning is logged above 0.1.
- **During an outage,** telemetry and presence writes fail. The sampler drops the second's rows and counts them. Nothing is buffered, because the trail is replay data, not a record; the integrity rule (rule 9) covers uploads.

### 10. The protocol addition

In `humanagi/robot/v1/state.proto`, `StateSnapshot` gains `LinkInfo link = 15`. Field 15 is free; the last used is 14.
- `LinkInfo` holds:
  - `LinkType type = 1`, with values `LINK_TYPE_UNSPECIFIED`, `LINK_TYPE_WIFI`, `LINK_TYPE_CELLULAR_4G`, `LINK_TYPE_CELLULAR_5G` and `LINK_TYPE_ETHERNET`;
  - `optional uint32 signal_percent = 2` (0–100).
- Unset means unknown. This is additive within v1 (rule 18):
  - `buf lint` and `buf breaking` pass;
  - the generated TypeScript and the Python package are regenerated;
  - the encoded-size bound and the README's "Size bounds" are updated;
  - a compatibility test decodes a snapshot written without the field.
- The F-41 shim does not set it. `SimRobot` sets it to `LINK_TYPE_WIFI` with `signal_percent` 80, so the path is tested.

### 11. Deployment

- `services/robot-link/Dockerfile`, built from the same base as `api`, running as a non-root user.
- **Compose service `robot-link`:**
  - networks `internal` and a new `robot-edge` (bridge, IP masquerade off, as `edge` is), so it accepts published connections but has no route out (rule 14);
  - port `${ROBOT_LINK_BIND:-127.0.0.1}:${ROBOT_LINK_PORT:-9443}:8443`. Installs set 8443 and the bind address (F-29); dev stays on loopback, and `.env` can name a LAN address for real robots;
  - `TLS_DIR=/etc/humanagi/tls`, mounted read-only from `deploy/compose/certs/robot-link/`, holding:
    - `ca.pem`, the internal CA (`dev-certs.sh`), for PostgreSQL;
    - `robot-server.pem` and `robot-server.key`, the server certificate and key from the dev robot CA (`dev-robot-ca.sh robot-link`, names `robot-link` and the robot hostname's name);
    - `robot-chain.pem`, the robot CA chain, for client verification;
  - PostgreSQL with `sslmode=verify-full` against the internal CA (ADR-0030);
  - `depends_on: postgres` (healthy). Like `api`, it does not depend on `migrate`: migrations run only as an explicit step (F-03, T6), `pnpm dev` in dev and `humanagi upgrade` on installs, which migrates before it restarts the services;
  - a Compose `healthcheck` that runs `node /app/services/robot-link/healthcheck.mjs`, as `api` does. It reads `/tmp/ready`, which `robot-link` writes with its cache state and age, and is unhealthy while the cache is cold or failed closed. No TLS probe is made, so no refusal is logged;
  - `restart: unless-stopped`.
- `robot-link` has no other port, so ADR-0030's internal-port rule needs nothing more.
- **`deploy/compose/scripts/check-isolation.sh` probes**, from inside the Docker network, as its other probes do:
  - `robot-link:8443` refuses TLS 1.2;
  - it refuses a connection without a client certificate;
  - it completes a TLS 1.3 handshake with a client certificate from the dev robot CA (`dev-robot-ca.sh probe-client`). The handshake comes before the identity check, so any robot-CA client certificate proves TLS;
  - `robot-link` cannot reach the internet, with the same Docker Desktop exception as Nginx;
  - `robot-link`'s PostgreSQL connections are TLS 1.3 (`pg_stat_ssl`, by `application_name`).
- `dev-robot-ca.sh probe-client` issues one client certificate, for the isolation probe only. This narrows the script's rule "this script issues no robot certificates"; the change is recorded in its header.
- **`.env.example` gains:**
  - `ROBOT_LINK_DB_PASSWORD`, marked `# secret`;
  - `ROBOT_LINK_BIND`;
  - `ROBOT_LINK_PORT` (9443);
  - `ROBOT_POSE_EVENT_HZ` (1);
  - `ROBOT_POSE_NOTIFY_BUDGET` (400).

### 12. Logs and counters

- Structured JSON through `@humanagi/shared`'s logger. `connection_id` and `command_id` are added to its field list.
- **Events:**
  - `robot_link.connected`, and `robot_link.disconnected` with `reason`;
  - `robot_link.refused`, with `reason` (`not_current`, `bad_identity`, `cache_stale`, `cache_empty`, `cache_failed`);
  - `robot_link.cache.loaded`, `robot_link.cache.failed` and `robot_link.cache.stale`;
  - `robot_link.command.sent`, `robot_link.command.answered` and `robot_link.command.expired`;
  - `robot_link.unknown_body`;
  - `audit.outcome.unrecorded`, for a buffered answer that is lost.
- **`robot_link.stats`, every 60 s:**
  - connected robots and the cache age;
  - refusals and disconnects by reason;
  - commands by verb and final state;
  - the 99th-percentile ack latency;
  - telemetry rows written and dropped;
  - pose events published and skipped;
  - NOTIFY errors and `pg_notification_queue_usage()`.

  Product phase 2's monitoring reads these.
- Certificates, payloads and text typed by people are never logged in full (rule 15). A stop reason is logged by length only.

### 13. Capacity at 200 robots

| Flow | Rate | Cost |
| --- | --- | --- |
| Poses received | 1,000 a second at 5 Hz | memory only: the latest pose per robot |
| Telemetry inserts | 200 rows a second, in about one transaction per tenant per second | the pool of 6 |
| Pose NOTIFY on `hf_live_pose` | 200 a second at 1 Hz; capped at 400 | the LiveBus publisher connection |
| Pose fan-out to consoles | each console with `fleet.view` on a site receives that site's poses: 200 robots × 1 Hz × about 250 bytes ≈ 50 KB/s per console at the default rate | `api` CPU; F-10's per-page subscriptions reduce it |
| Presence writes | on change, plus 200 lease renewals every 30 s: about 7 single-row writes a second | small |
| Command sweep | one query every 1.5 s | partial index |

**PostgreSQL connections**, against `max_connections` 100:
- `robot-link`: 6 (pool), plus 1 publisher, 1 listener and 1 cache loader, so 9;
- `api`: 10 (pool), plus 4 (lock pool) and 2 (live bus), so 16;
- Keycloak: about 20 (its default pool, estimated);
- provisioning jobs: about 5 (estimated, short-lived).

That is about 50 of 100.

### 14. Tests

**Unit** (Vitest, `services/robot-link/vitest.config.ts`, `src/**`):
- the cache, with a fake loader and clock:
  - reload timing and the early reload;
  - closing a connection that is no longer current;
  - the reconnect set;
  - the 15-minute ceiling and the `notAfter` timer;
  - both error classes, including a pool timeout and 53300;
  - cold start;
- identity, with F-06's certificates (generated by a global setup, as `robot-sim`'s `certs.setup.ts` does) plus a superseded one;
- the stream state machine: `Hello` timeout, identity mismatch, `seq`, R10, R11, and ready after the first probe;
- the state-move table, and the `CLOCK_UNKNOWN` retry;
- the sampler (sample time, carry-forward) and the token bucket;
- the outage buffer: order, overflow, and `audit.outcome.unrecorded`.

**Database** (the `api-test` container):
- RLS and cross-tenant tests for the three tables. The generic tests gain a per-table rule map, with key columns, `NO_UPDATE` and `NO_DELETE`, plus builders in `fixtures/synthetic/tenants.ts`;
- `catalog.int.test.ts`:
  - the two new roles, their memberships and role settings;
  - exact grants on the three tables;
  - the definer functions' grants and `search_path`;
- the definer functions: they work across tenants, and only `humanagi_robot_link` can run them;
- the audit widening: the new stages can be written, and old rows still verify;
- the hypertable's policies.

**API** (`services/api`): the endpoints:
- the capability check;
- idempotency, `409` and `404`;
- `503` when the transaction fails, with nothing stored;
- verb validation;
- the reset's person and time;
- the state read;
- an `audit-drivers.ts` driver for the route-coverage test.

**Stack.**
- **Where it runs:** a `robot-link-test` Compose service (profile `tools`, CI and dev only), built from `services/api/Dockerfile`'s `test` target, the same image as `api-test`. It runs `services/api/test/link/**` with `services/api/vitest.link.config.ts`, inside the Docker network on `internal`. It therefore reuses `api-test`'s fixtures (`seedTwoTenants` and the builders), `createSession`, direct PostgreSQL connections, and a LiveBus subscriber.
- **The Docker socket** is mounted at `/var/run/docker.sock`, with the Docker CLI in the image. The tests use it to:
  - `docker compose restart robot-link`;
  - `stop` and `start postgres`;
  - read `logs robot-link`.

  A container holding the socket controls the host, so this service exists only in the `tools` profile, never in an install; ADR-0045 records it as a test-only exception to the isolation model.
- **Robot certificates:**
  - the dev robot CA's intermediate certificate and key are mounted read-only;
  - tests issue each robot's certificate with `@humanagi/robot-identity`'s `issueRobotCertificate`;
  - they write it as the robot's current certificate through a new fixture builder, `seedRobotWithCertificate`, which stores the real fingerprint and PEM;
  - 200 robots are seeded in one transaction.
- **Sessions:** `createSession` from `services/api/test/support/sessions.ts`, as `audit-coverage.int.test.ts` does. Commands and revocations go through `api` at `https://api:8443`. Revocation therefore publishes `robot.certificate.changed`.
- **Robots:** `SimRobot` from `@humanagi/robot-sim` (a dev dependency of `services/api`), dialling `robot-link:8443`.
- **Build phase 2:**
  - F-06's CUJ 1 and this design's CUJ 1;
  - revocation (CUJ 4 without commands): under 60 s, and under 2 s with the early reload;
  - the state latency (Goal 4), from a `StateSnapshot` to a LiveBus subscriber;
  - the 200-robot storm (Goal 6).
- **Build phase 3:**
  - F-06's CUJs 2, 4 and 5, and this design's CUJs 2–6;
  - command latency (Goal 3);
  - the correlation ID in the log;
  - a restart with pending commands;
  - answers buffered through a 2-minute PostgreSQL stop.

  F-06's CUJ 3, a command stamped 40 s in the past, cannot be produced through `api`. It stays covered by F-06's tests against `TestLinkServer`.
- **Build phase 4:** 200 robots at 5 Hz for 60 s:
  - 190–210 telemetry rows a second;
  - pose events within the budget;
  - the link fields stored from `SimRobot`.

**Protocol:** `buf lint`, `buf breaking`, the regenerated Python and TypeScript, and the compatibility test.

**The shim against the real `robot-link`** (build phase 2):
1. A link test (`shim-fixture.test.ts`) seeds a robot with a certificate and writes its `cert.pem`, `key.pem` and `root.pem` into a bind-mounted folder, `deploy/compose/certs/link-test-out/` (git-ignored).
2. The `robot-link-stack` job then sets up uv and the shim's environment on Python 3.10, as the `edge-shim` job does.
3. It runs `packages/robot-sim/src/shim-real-link.test.ts` on the host. That test starts the F-41 harness with those certificates against `127.0.0.1:${ROBOT_LINK_PORT}`, then checks through `docker compose exec postgres psql` that the robot's presence row shows it connected with its state.
4. The test skips with a logged reason when `SHIM_REAL_LINK_CERTS` is unset; the job sets it.

Commands through the shim stay covered by F-41's conformance run against `TestLinkServer`.

## Risks & Mitigations

| Risk | Effect | Mitigation | Status |
| --- | --- | --- | --- |
| `robot-link` is compromised (it parses input from devices on customer sites) | An attacker acts with `robot-link`'s database rights | Its tenant role reaches only commands, presence, telemetry and audit appends. It cannot touch robots, certificates, enrollment tokens, people or grants, so it cannot enrol a robot or grant a role | Mitigated |
| A partial outage: `robot-link` cannot reach PostgreSQL but `api` can | Revocations commit but go unseen for up to 15 minutes | Login and permission errors fail closed; the loader has its own connection; the stale alert starts at 60 s; the ceiling is 15 minutes | Accepted (ADR-0045) |
| A restart during an outage | The whole fleet stays disconnected until the database returns | Documented; nothing is stored on disk | Accepted |
| `robot-link` restarts during an outage with answers buffered | Answers to commands that have also expired never reach the audit log | Logged as `audit.outcome.unrecorded`; answers to unexpired commands are recovered by the re-offer (R5) | Accepted |
| Spike A fails: no compression under RLS | Telemetry storage of about 3 GB a day at 200 robots | Retention cut to 90 days; disk need recorded for F-29 | Settled: spike A failed, so no compression and 90-day retention (build notes, phase 1) |
| Spike B: grpc-js rejects 10 s client pings, or 200 streams need more than one core | Robots disconnected with `ENHANCE_YOUR_CALM`, or CPU-bound | Ping and keepalive options set explicitly; measured in spike B | Settled: spike B passed, 0.04 of a core (build notes, phase 1) |
| NOTIFY load from poses | A stalled listener fills PostgreSQL's queue, and every notification fails | Poses on their own channel, which `robot-link` does not listen to; 1 Hz default; install-wide budget of 400 a second; queue usage reported and warned on | Reduced |
| Robot locations on a NOTIFY channel | Any database login that can `LISTEN` could read poses of every tenant | Only `api` and `robot-link` log in with network access to PostgreSQL; `api`'s fan-out filters by tenant and site (F-09) | Accepted |
| Pose fan-out to every console on a site | Bandwidth on slow console links | 1 Hz default; F-10 adds per-page subscriptions | Closed by F-10 (2026-12-18): `api` does not listen for poses until F-14 adds per-page subscriptions |
| A late answer after `expired` | The console shows expired while the robot acted | State moves on to the robot's answer; F-10 shows the latest state | Mitigated |
| A robot accepts and then loses a command | The row stays `accepted` with no completion | F-10 shows the latest state; no timeout logic in F-08 | Accepted |
| The link-test container holds the Docker socket | It controls the host's Docker daemon | `tools` profile only (CI and dev), never in an install; recorded in ADR-0045 | Accepted |
| One `robot-link` per install | A second instance would deliver a command twice or miss one | Product phase 1 runs one | Accepted |
| The `@humanagi/db` extraction breaks `api` | Regressions in sessions, audit or live events | Build phase 1 changes no behaviour; moved paths stay as re-exports; every existing `api` test must pass unchanged | Mitigated |
| The audit widening is one-way | Rows with new stages cannot be removed | Reviewed migration with marker; the verifier hashes stages as text | Accepted |
| Dev publishes `robot-link` on loopback only | Real robots cannot reach a dev install | `ROBOT_LINK_BIND` in `.env` names a LAN address when needed | Mitigated |

## Alternatives Considered

Review input is cited as "(F-08 review, 2026-12-17: `<stage>`)". The stage reports are kept, git-ignored, at the repository root.

### Close connections after 60 s of stale certificate data
- **Mechanism:** treat stale data as unusable: close every connection, and refuse new ones, once the cache is more than 60 s old.
- **Rejected by author:** any database outage longer than a minute would disconnect every robot, and the whole fleet would reconnect at once when the database returned. Robots stay connected within the five limits of Goal 2, recorded in ADR-0045. The review (Stage 8) argued that a kept connection carries little during a full outage; the author kept the exception and tightened it.

### Ask `api` whether the database is reachable
- **Mechanism:** while its own loads fail, `robot-link` asks `api` whether PostgreSQL can commit. If yes, it is a partial outage, so fail closed at 60 s; if no, keep the frozen set with no ceiling (F-08 review, 2026-12-17: Stage 5).
- **Rejected by author:** it needs an internal port, a certificate and an isolation probe, the costs for which an internal call was rejected. "Can commit" is hard to define and test. The fail-closed error classes and the dedicated loader connection cover the partial outages `robot-link` causes itself.

### A local journal for answers and the certificate list
- **Mechanism:** an append-only file on a volume holds buffered answers and the last good certificate list, so a restart during an outage loses nothing and starts in the stale state (F-08 review, 2026-12-17: Stage 5).
- **Rejected by author:**
  - `robot-link` would stop being a disposable container (volume, fsync, compaction, corruption handling);
  - a stored certificate list would be a tampering target on the identity path.

  The re-offer recovers answers to unexpired commands (R5).

### Nginx TLS passthrough on port 443
- **Mechanism:** an Nginx `stream` block reads the SNI name and passes `robot-link`'s connections through without ending TLS, with PROXY protocol for the robot's address.
- **Rejected by author:** the review of the brainstorm found three problems:
  - the robot hostname on 443 is already an Nginx `http` server that ends TLS for enrollment (ADR-0042), so passthrough needs a separate name;
  - every `http` listener would move behind the `stream` block, with PROXY protocol and `real_ip`, or the console, Keycloak and enrollment rate limits would all see Nginx's address;
  - grpc-js has no PROXY-protocol support.

  Publishing port 8443 directly needs no Nginx change.

### Live pose events with IDs only, and a REST read of the latest pose
- **Mechanism:** `robot.pose` names the robot; the console reads its latest pose.
- **Rejected by author:** the map would move in steps of a second, and every watching console would poll. Pose events carry the pose instead (an amendment to ADR-0011 and F-09).

### Pose events at the robot's own rate, without a budget
- **Mechanism:** every received pose is published.
- **Rejected by author:** 200 robots at 5 Hz is about 1,000 NOTIFY a second under PostgreSQL's commit lock. The rate is set per install, 1 Hz by default, under an install-wide budget, on its own channel.

### Pose events on the shared robot channel
- **Mechanism:** `robot.pose` on `hf_live_robot`, with every other robot event.
- **Rejected by author:** `robot-link` listens on that channel for wake-ups and certificate changes. At 200 robots up to 5 Hz, it would receive its own poses, and a lagging `robot-link` would hold up PostgreSQL's queue (F-08 review, 2026-12-17: Stage 7).

### Designing and testing at 50 robots, at a fixed 1 Hz
- **Mechanism:** the backlog's 50-robot storm, poses at a fixed 1 Hz, and no rate setting or budget (F-08 review, 2026-12-17: Stages 5 and 8).
- **Rejected by author:** installs of 200 robots are the sizing target, and small installs want more than 1 Hz. The rate setting and budget stay, and the storm and telemetry tests run at 200.

### One batched pose event per site
- **Mechanism:** one `robot.poses` event per site per tick carries every robot's pose (F-08 review, 2026-12-17: Stage 5).
- **Rejected by author:** it is a second exception to the 1 KiB rule, needs chunking for large sites and unpacking in `api`, and the separate channel and budget already bound the load.

### The pose rate set per site
- **Mechanism:** a site setting, with an install-wide cap.
- **Rejected by author:** it needs an API field, a reload path and a cap across sites. One `.env` value covers the small installs that want a higher rate.

### A REST endpoint on `robot-link` for commands
- **Mechanism:** the console calls `robot-link` directly.
- **Rejected by author:** D-08 says people reach the platform only through `api`, and `api` stamps `issued_at` (F-06).

### An internal mutual-TLS call from `api` to `robot-link`
- **Mechanism:** `api` calls `robot-link`, which sends at once and answers "sent" or "not connected".
- **Rejected by author:** it needs a new internal port, a certificate and an isolation probe, and it still needs the row for re-offer after a restart.

### Polling for commands
- **Mechanism:** `robot-link` reads pending rows every 250 ms.
- **Rejected by author:** a 250 ms poll uses up to a quarter of the 1 s target before any database work starts. The 1.5 s sweep stays only as a backstop for missed wake-ups.

### `succeeded` meaning "queued", in a second transaction
- **Mechanism:** transaction 1 writes `requested`; a second transaction inserts the command row and writes `succeeded`; the robot's answers follow.
- **Rejected by author after review:** it contradicts F-05 §6, which puts the database change with `requested`. It leaves a lone `requested` row behind a `503`, and adds a row per command (F-08 review, 2026-12-17: Stages 5 and 8).

### `succeeded` meaning "sent on the stream"
- **Mechanism:** `robot-link` writes `succeeded` when it sends the command.
- **Rejected by author:** a write on every send, up to four outcome rows per command, and a command that expires before it is sent would have no outcome.

### Waiting in `api` for the robot's answer
- **Mechanism:** `api` holds the HTTP request until the robot answers.
- **Rejected by author:** it holds a request for 10–30 s, and the answer arrives in another process.

### Only narrow definer functions for `robot-link`, with no shared package
- **Mechanism:** `robot-link` writes through a set of SECURITY DEFINER functions.
- **Rejected by author:**
  - it would need a function for each write path (telemetry, presence, commands, answers, audit);
  - it would not cover the audit chain or the live-bus publisher.

  The protection a narrow surface gives comes instead from `robot-link`'s own narrow tenant role (§4). Definer functions are kept only for the three cross-tenant reads and writes.

### `robot-link` with `api`'s tenant role
- **Mechanism:** `robot-link` switches to `humanagi_tenant_rw`, as `api` does.
- **Rejected by author after review:** that role reaches robots, certificates, enrollment tokens, memberships, grants and sites in every tenant, and `robot-link` sets the tenant itself, so RLS is no second layer. A compromise could enrol a forged robot (F-08 review, 2026-12-17: Stage 7).

### A copy of the database code inside `robot-link`
- **Mechanism:** `robot-link` gets its own transaction and audit code.
- **Rejected by author:** it breaks ADR-0037 and duplicates the audit-chain code.

### Presence as columns on `app.robots`
- **Mechanism:** activity, connection state and last seen on F-07's table.
- **Rejected by author:** frequent live writes and crash clean-up would contend with admin edits on `app.robots`, and would need `robot-link` to write F-07's table. A separate table with a lease keeps them apart.

### A table allow-list runner for unaudited writes
- **Mechanism:** a transaction runner that checks that the transaction wrote only to allow-listed tables.
- **Rejected by author:** a write through a trigger could slip past the check, and it lets callers write their own SQL without an audit. Named methods with a fixed reason are used instead.

### Exposing only stop request, end mission and reset
- **Mechanism:** the endpoint accepts the three verbs F-10 needs; F-18 adds the rest (F-08 review, 2026-12-17: Stages 5 and 8).
- **Rejected by author:** all seven verbs travel the command path now. The transport is the same for all of them, and F-18 then needs no API change to start using dispatch, pause, resume and skip.

### Splitting F-08 into several backlog items
- **Mechanism:** separate items for the database package, the link core, and commands with telemetry.
- **Rejected by author:** the shared decisions (the role, the command states, the outage rules) stay in one reviewed place. The cost is a longer review; the build is still split into four committed phases.

### Leaving link type and signal out of v1
- **Mechanism:** F-33 adds the fields when its agent can fill them.
- **Rejected by author:** adding them now saves a second contract change, regeneration and size-test update in F-33, and lets `SimRobot` exercise the telemetry columns. The cost is fields that the shim leaves empty until F-33.

## Detailed Implementation Plan

Targets are grouped by build phase, and each phase ends with its gate. A phase is committed after the author's go-ahead, with CI green.

**Every phase's commit also:**
- updates the F-08 status in `docs/backlog.md` and `docs/designs/README.md`;
- adds that phase's build notes to this design.

Each target names its files, marked (Create), (Modify) or (Delete), and the changes. A "Why" line is given where the reason is not stated earlier in this design. Paths are from the repository root.

### Build phase 1: records, spikes and `@humanagi/db`

#### 1. Spikes A and B (scratch, not committed; results go into the build notes)

*   **Proposed Changes:**
    - **Spike A, TimescaleDB.**
      - In the dev PostgreSQL image, create a hypertable with an RLS policy and enable compression segmented by `tenant_id, robot_id`. Compress a chunk and read it back as a tenant role with a tenant set.
      - Check that the compression and retention jobs run when owned by the NOLOGIN schema owner.
      - **Pass:** the chunk compresses and reads back, and both jobs run.
      - **If compression fails:** target 32 creates no compression policy and keeps retention at 90 days.
      - **If the jobs do not run under the owner:** target 32 runs `drop_chunks` (and `compress_chunk`, if compression passed) from a nightly job in `worker` (product phase 1's job queue; F-20). Until F-20, it runs from `robot-link`'s start-up and every 24 h, through a definer function granted to `humanagi_robot_link`.
    - **Spike B, grpc-js.**
      - A server with §6's keepalive options takes 200 `SimRobot` streams sending 10 s pings and 5 Hz poses for 5 minutes.
      - **Pass:** no `ENHANCE_YOUR_CALM`, no disconnects, and server CPU at or under one core.
      - **On failure:** adjust the keepalive options and rerun. Target 15 uses the last passing set, and the build notes record it.

#### 2. `docs/adr/0044-shared-database-package.md` (Create)

*   **Proposed Changes:** the decision of §2 and §3:
    - what moves, what stays, and the core API;
    - the named exempt methods, and why callers cannot pass `auditExempt`;
    - the lint blocks;
    - consequences: F-12 `ingest` uses the package.

#### 3. `docs/adr/0045-robot-link-database-outage.md` (Create)

*   **Proposed Changes:**
    - the exception to NFR-19 and to the backlog's 60 s refusal rule, with Goal 2's five limits and the error classes;
    - the partial-outage risk;
    - the rejected reachability check and local journal;
    - the test-only Docker-socket exception for `robot-link-test` (§14);
    - "Revisit when" product phase 2 adds a standby or a second `robot-link`.

#### 4. `docs/adr/0011-live-events-listen-notify.md` (Modify), `docs/adr/0035-audit-hash-chain.md` (Modify), `docs/adr/0037-database-roles-and-tenant-context.md` (Modify), `docs/adr/0042-robot-hostname-and-pinned-enrollment.md` (Modify)

*   **Proposed Changes:** a dated "Amended by: F-08" line and an amendment section in each:
    - ADR-0011: `robot.pose` carries a pose on `hf_live_pose`; the install-wide budget;
    - ADR-0035: the robot-answer stages;
    - ADR-0037: the entry point in `@humanagi/db`; `robot-link`'s login and tenant role;
    - ADR-0042: port 8443 on the robot hostname, published by `robot-link` on `robot-edge`; `ROBOT_LINK_PORT` in dev.
*   **Why:** accepted ADRs are amended, never rewritten (CLAUDE.md §5.3).

#### 5. `docs/architecture/architecture-design.md` (Modify), `CLAUDE.md` (Modify), `docs/adr/README.md` (Modify), `services/api/README.md` (Modify)

*   **Proposed Changes:**
    - **`architecture-design.md` and `CLAUDE.md`**, changed in the same commit so that `pnpm check:docs` passes:
      - the firewall table and §3: `robot-link` publishes 8443 on `robot-edge`;
      - the data model: `RobotPresence` is its own entity, and `Robot` loses activity, connectivity and last seen;
      - NFR-19 points to ADR-0045;
      - CLAUDE.md's ADR reference line gains ADR-0044 and ADR-0045;
      - CLAUDE.md §4 (repository layout) gains `packages/db`.
    - **`docs/adr/README.md`:** lists ADR-0044 and ADR-0045.
    - **`services/api/README.md`:** its `src/db`, `live-pg.ts` and `auditExempt` passages point to `@humanagi/db`.

#### 6. `docs/designs/F-05-audit-log.md` (Modify), `docs/designs/F-09-live-events.md` (Modify)

*   **Proposed Changes:** a short "Amended by F-08" note in each:
    - F-05: the robot-answer stages;
    - F-09: `robot.pose` with a pose, on `hf_live_pose`.

#### 7. `packages/proto/README.md` (Modify)

*   **Proposed Changes:**
    - the freeze tag is F-42's, matching ADR-0041. This fixes the "F-41 or F-08" line;
    - "The platform side" names what F-08 builds.

#### 8. `packages/db/` (Create)

*   **Files:**
    - `package.json`, `tsconfig.json`, `vitest.config.ts`;
    - `src/index.ts`, `src/core.ts`, `src/audited-tx.ts`, `src/errors.ts`, `src/uuid.ts`, `src/live-pg.ts`;
    - `src/audit/actions.ts`, `src/audit/entry.ts`, `src/audit/outside-effect.ts`;
    - tests: `src/audit/entry.test.ts`, `src/audit/outside-effect.test.ts`, `src/errors.test.ts` (the core-error cases of today's `errors.test.ts`), and `src/core.test.ts` (the `firstKeyword` cases of today's `db/index.test.ts`).
*   **Proposed Changes:**
    - the code of §3, moved without behaviour change, with the core API of §3;
    - **`package.json`:**
      - `main` is `./src/index.ts`, with export `.`;
      - a `files` field like `packages/shared`'s, for `pnpm deploy`;
      - scripts `test` (`vitest run`) and `typecheck`;
      - dependencies `pg`, `typebox` and `@humanagi/shared`;
      - dev dependencies `vitest`, `typescript`, `@types/node` and `@types/pg` (catalog versions).
*   **Why:** ADR-0037's trigger, a second service needing tenant data, is met; every service gets one entry point.

#### 9. `services/api/` (Modify, Delete)

*   **Files (Modify):** `src/db/index.ts`, `src/db/audited-tx.ts`, `src/db/live-pg.ts`, `src/db/errors.ts`, `src/db/errors.test.ts`, `src/audit/actions.ts`, `src/audit/entry.ts`, `src/audit/outside-effect.ts`, `package.json`.
*   **Files (Delete):** `src/db/index.test.ts`, `src/audit/entry.test.ts`, `src/audit/outside-effect.test.ts`.
*   **Proposed Changes:**
    - `index.ts` keeps `api`'s own methods, builds `Db` on `createCoreDb` with `humanagi_tenant_rw`, reaches its pools through `CoreDb.pool` and `poolConfig`, and keeps `export const TX_PRELUDE`;
    - every other moved file becomes a one-line re-export of `@humanagi/db`, so no importer of `db/index.js`, or of the other moved paths, changes. `src/index.ts` keeps `new PgLiveBus(...)` unchanged;
    - `errors.ts` keeps `LockPoolBusy` and `isLastAdminError`, and re-exports the rest. `errors.test.ts` keeps only the `isLastAdminError` cases;
    - `package.json` adds `@humanagi/db`.
*   **Why:** `api`'s behaviour and its importers do not change.

#### 10. `eslint.config.js` (Modify), `tools/check_live_events.py` (Modify), `tools/test_check_live_events.py` (Modify)

*   **Proposed Changes:**
    - `pg` imports are allowed in `packages/db/src/**`;
    - a new `no-restricted-syntax` block bans `AUDIT_EXEMPT` and `AUDIT_SQL_LITERAL` in `services/robot-link/{src,test}/**`. It repeats the colour rules, because a later block replaces earlier ones;
    - the same ban applies to `packages/db/src/**` except `core.ts`, `audited-tx.ts` and `robot-link.ts`;
    - `packages/db/src/audit/**` gets today's `services/api/src/audit/**` rule;
    - the messages that name `services/api/src/db` name `@humanagi/db`;
    - `check_live_events.py`'s `ALLOWED` list and its docstring name `packages/db/src/live-pg.ts`, and its test is updated.
*   **Why:** today these rules cover only `services/api`. Without the new blocks, `robot-link` could pass its own `auditExempt`.

#### 11. `deploy/compose/docker-compose.dev.yml` (Modify)

*   **Proposed Changes:** mount `packages/db/src` the way `packages/shared/src` is mounted, in `api`, `provision`, `provision-broker` and `realm-provision`.

**Gate for build phase 1:**
- `pnpm lint`, `typecheck` and `test`;
- `pnpm test:db`, unchanged and green;
- `check:docs` and `check:workspaces`;
- the existing CI jobs.

### Build phase 2: the link core

#### 12. `db/migrations/20261220100000_robot_link_core.sql` (Create)

*   **Proposed Changes:**
    - the roles `humanagi_robot_link_rw` and `humanagi_robot_link`, as in §4: USAGE on `app`, grants, memberships and role settings;
    - `app.robot_presence`, with:
      - an RLS policy naming `humanagi_tenant_rw`, `humanagi_robot_link_rw` and `humanagi_owner`;
      - grants (SELECT for `humanagi_tenant_rw`; SELECT, INSERT and UPDATE for `humanagi_robot_link_rw`);
      - indexes;
    - `app.robot_link_certificates()` and `app.robot_link_reset_presence()`, as SECURITY DEFINER functions looping per tenant, with EXECUTE granted to `humanagi_robot_link` only;
    - EXECUTE on `app.audit_append` and `app.current_tenant()` for `humanagi_robot_link_rw`. Every line naming an audit table or an audit function carries the `-- audit-reviewed:` marker.

#### 13. `deploy/compose/postgres/provision-roles.sql` (Modify), `deploy/compose/docker-compose.yml` (Modify), `deploy/compose/.env.example` (Modify)

*   **Proposed Changes:**
    - **`provision-roles.sql`:** `\getenv robot_link_password ROBOT_LINK_DB_PASSWORD`, with the unset and empty guards the other service roles have, then `ALTER ROLE humanagi_robot_link LOGIN PASSWORD`.
    - **`docker-compose.yml`:** the `db-provision` service's environment gains `ROBOT_LINK_DB_PASSWORD`.
    - **`.env.example`:** gains the §11 variables. `ROBOT_LINK_DB_PASSWORD` is marked `# secret`, so `dev-secrets.sh` generates it unchanged.

#### 14. `packages/db/src/robot-link.ts` (Create), `packages/db/src/robot-link.test.ts` (Create), `packages/db/src/index.ts` (Modify)

*   **Proposed Changes:**
    - `openDedicatedClient`, `DbError`, `writePresence` (with the bus and the site, publishing in the transaction), `certificateList` and `resetPresence`, as in §3;
    - the exempt reason is one constant in this file;
    - the unit test checks that the reason is fixed and that `DbError` keeps the SQLSTATE.

#### 15. `packages/robot-identity/src/tls.ts` (Create), `packages/robot-identity/package.json` (Modify), `packages/robot-sim/src/tls.ts` (Modify), `packages/robot-sim/src/testing/server.ts` (Modify), `packages/robot-sim/src/robot.ts` (Modify), `eslint.config.js` (Modify)

*   **Proposed Changes:**
    - `Tls13ServerCredentials`, `linkServerCredentials` and a new constant, `LINK_KEEPALIVE`, move to `@humanagi/robot-identity`'s new `./tls` export. `LINK_KEEPALIVE` holds the server and client keepalive values that `TestLinkServer` and `SimRobot` write inline today, as spike B confirmed them;
    - `robot-identity/package.json` gains the `./tls` export and `@grpc/grpc-js` (catalog version). `api` depends on `robot-identity`, so grpc-js enters `api`'s image; it is already in the lockfile;
    - `robot-sim` imports them and keeps its public API;
    - the console's lint rule on `@humanagi/robot-identity/*` covers `./tls`, so it stays out of the browser.

#### 16. `services/robot-link/src/` (Create, Delete)

*   **Files (Create):** `main.ts`, `config.ts`, `server.ts`, `certs/cache.ts`, `certs/identity.ts`, `connection.ts`, `presence.ts`, `repo.ts`, `ready.ts`, `stats.ts`, with a test beside each, and `services/robot-link/healthcheck.mjs`. The one-stream-per-robot registry is a map in `server.ts`, not a `registry.ts` (build notes, phase 2).
*   **Files (Delete):** `src/index.ts` and `src/index.test.ts`, the skeleton.
*   **Proposed Changes:**
    - **`config.ts`:**
      - **required**, failing start-up when missing: `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASSWORD` and `TLS_DIR` (which holds `ca.pem`, `robot-server.pem`, `robot-server.key` and `robot-chain.pem`);
      - **defaulted:** `DB_PORT` (5432), `ROBOT_POSE_EVENT_HZ` (1, allowed 1–5), `ROBOT_POSE_NOTIFY_BUDGET` (400, allowed 50–400) and `LOG_LEVEL` (`info`);
      - a value out of range fails start-up.
    - **`server.ts`:** the gRPC server on 8443 with the `./tls` credentials and `LINK_KEEPALIVE`.
    - **`certs/cache.ts` and `certs/identity.ts`:** §5, on the dedicated client.
    - **`connection.ts` and `registry.ts`:** §6.
    - **`presence.ts`:** §8.
    - **`repo.ts`:** `robot-link`'s own queries through `core.tx`.
    - **`ready.ts` and `healthcheck.mjs`:** the readiness file, and the Compose health check that reads it.
    - **`stats.ts`:** §12.
    - **`main.ts`:** the wiring, and `resetPresence` at start-up. On SIGTERM it:
      1. stops accepting streams and closes the open ones with `UNAVAILABLE`, so no answer arrives after the flush;
      2. flushes the answer buffer, logging what remains as `audit.outcome.unrecorded`;
      3. exits within 8 s, under Compose's default 10 s stop grace period.

#### 17. `services/robot-link/package.json` (Modify), `services/robot-link/tsconfig.json` (Modify), `services/robot-link/vitest.config.ts` (Create), `services/robot-link/test/setup/certs.ts` (Create), `services/robot-link/Dockerfile` (Create), `.gitignore` (Modify), `packages/proto/package.json` (Modify)

*   **Proposed Changes:**
    - **`services/robot-link/package.json`:**
      - `main` and `exports` point at `./src/main.ts`;
      - a `files` field for `pnpm deploy`;
      - scripts `start` (`node --import tsx src/main.ts`), `test` (`vitest run`) and `typecheck`;
      - dependencies `@grpc/grpc-js`, `@humanagi/proto`, `@humanagi/db`, `@humanagi/robot-identity`, `@humanagi/shared` and `tsx`;
      - dev dependency `@humanagi/robot-sim`. Tests import `@humanagi/robot-identity/testing`.
    - **`tsconfig.json`:** includes `test`.
    - **`vitest.config.ts`:** covers `src/**`, with the certificate global setup (`test/setup/certs.ts`, as `robot-sim`'s `certs.setup.ts` does, writing to `services/robot-link/.certs`).
    - **`.gitignore`:** adds `services/robot-link/.certs` and `deploy/compose/certs/link-test-out/`.
    - **Dockerfile:** modelled on `services/api/Dockerfile`: a build stage (`pnpm deploy --filter @humanagi/robot-link --prod --legacy`) and a runtime stage as a non-root user.
    - **`packages/proto/package.json`:** gains a `files` field that includes `gen`, so `pnpm deploy` packs the generated code into the image.

#### 18. `packages/shared/src/logger.ts` (Modify), `packages/shared/src/live/events.ts` (Modify), `packages/shared/src/live/schema.ts` (Modify), `packages/shared/src/live/schema/live-event.schema.json` (Modify), `packages/shared/src/live/schema.test.ts` (Modify)

*   **Proposed Changes:**
    - the logger fields `connection_id` and `command_id`;
    - the live-event type `robot.state` (IDs only);
    - the JSON Schema regenerated with `UPDATE_SCHEMAS=1`.

#### 19. `services/api/src/routes/robots.ts` (Modify), `services/api/src/routes/robot-schemas.ts` (Modify), `services/api/test/robots/robots.int.test.ts` (Modify, in build phase 4), `services/api/test/db/support/audit-drivers.ts` (Modify), `services/api/openapi/v1.json` (Modify)

*   **Proposed Changes:**
    - `GET /v1/sites/{siteId}/robots/{robotId}/state` (§8):
      - `fleet.view` with `siteParam: siteId`;
      - `404` when the robot is not in that site;
      - it reads presence only, with `pose: null` until build phase 4 (target 37);
    - a driver for the route-coverage test, if the route needs one (read routes need none today);
    - the OpenAPI document regenerated with `pnpm --filter @humanagi/api openapi:update`.

#### 20. `deploy/compose/docker-compose.yml` (Modify), `deploy/compose/scripts/dev-certs.sh` (Modify), `deploy/compose/scripts/dev-robot-ca.sh` (Modify), `deploy/compose/scripts/dev.sh` (Modify), `deploy/compose/scripts/wait-healthy.sh` (Modify), `deploy/compose/docker-compose.dev.yml` (Modify)

*   **Proposed Changes:**
    - **`docker-compose.yml`:**
      - the `robot-link` service and the `robot-edge` network, as in §11;
      - the `robot-link-test` service (profile `tools`), built like `api-test`, with the same environment plus the Docker socket, the dev robot CA's intermediate mounted read-only, and the `link-test-out` bind mount.
    - **`dev-certs.sh`:** issues `certs/robot-link/ca.pem` and `certs/robot-link-test/`.
    - **`dev-robot-ca.sh`:**
      - a `robot-link` subcommand: issues the server certificate for `robot-link` and the name in `ROBOT_HOSTNAME_NAME`, and copies it, its key and the robot CA chain into `deploy/compose/certs/robot-link/` at mode 644, as the `nginx` and `api` subcommands do;
      - a `probe-client` subcommand: one client certificate for `check-isolation.sh`, with the header's rule updated.
    - **`dev.sh`:** builds `robot-link` and calls both subcommands.
    - **`wait-healthy.sh`:** lists `robot-link`.
    - **`docker-compose.dev.yml`:** runs `robot-link` with `tsx watch`, mounting `packages/db/src`, `packages/robot-identity/src` and `packages/shared/src` as the other services do.

#### 21. `deploy/compose/scripts/check-isolation.sh` (Modify)

*   **Proposed Changes:** §11's probes, run from inside the Docker network against `robot-link:8443`.

#### 22. `services/api/test/link/` (Create), `services/api/vitest.link.config.ts` (Create), `services/api/package.json` (Modify), `services/api/Dockerfile` (Modify), `services/api/test/db/fixtures/synthetic/tenants.ts` (Modify), root `package.json` (Modify)

*   **Files:** `services/api/test/link/support.ts`, `connect.link.test.ts` (which also measures the state latency), `revoke.link.test.ts`, `storm.link.test.ts` and `shim-fixture.link.test.ts`.
*   **Proposed Changes:**
    - **`support.ts`:**
      - seeds with `seedTwoTenants` and the new `seedRobotWithCertificate` (in `tenants.ts`), which stores a real certificate's fingerprint and PEM;
      - issues certificates with `issueRobotCertificate` against the mounted dev robot CA;
      - writes console sessions directly with `db.sessionCreate`, as the audit-coverage drivers do, and calls `api` at `https://api:8443` with them;
      - drives `SimRobot`s against `robot-link:8443`;
      - controls the stack through the Docker CLI.
    - **The tests:** build phase 2's stack tests (§14), and `shim-fixture.test.ts` (§14).
    - **`package.json`:** script `test:link` (`vitest run --config vitest.link.config.ts`), and dev dependency `@humanagi/robot-sim`.
    - **Dockerfile:** the `test` stage gains the Docker CLI (`docker-cli` and its compose plugin).
    - **Root `package.json`:** `test:link`, which runs `docker compose --profile tools run --rm robot-link-test`, as `test:db` runs `api-test`.

#### 23. `packages/robot-sim/src/shim-real-link.test.ts` (Create), `.github/workflows/ci.yml` (Modify)

*   **Proposed Changes:**
    - `shim-real-link.test.ts`, as in §14. It skips with a logged reason when `SHIM_REAL_LINK_CERTS` is unset;
    - a `robot-link-stack` job:
      1. runs `dev.sh` as the `console-stack` job does, with `NODE_EXTRA_CA_CERTS` set to the dev CA;
      2. runs `pnpm test:link`;
      3. sets up uv and the shim's environment on Python 3.10, as the `edge-shim` job does;
      4. runs `shim-real-link.test.ts` with `SHIM_PYTHON` and `SHIM_REAL_LINK_CERTS` set;
    - the existing `compose-stack` job starts `robot-link` and runs `check-isolation.sh` with the new probes. The new job does not run it again.

#### 24. `services/api/test/db/robot-link-db.int.test.ts` (Create), `services/api/test/db/cross-tenant.int.test.ts` (Modify), `services/api/test/db/fail-closed.int.test.ts` (Modify), `services/api/test/db/catalog.int.test.ts` (Modify), `services/api/test/db/support/connections.ts` (Modify), `services/api/test/db/fixtures/synthetic/tenants.ts` (Modify), `deploy/compose/docker-compose.yml` (Modify, the `api-test` environment)

*   **Proposed Changes:**
    - **`robot-link-db.int.test.ts`:** RLS and cross-tenant tests for presence, as `robot-link`'s real login, and the definer functions: they work across tenants and refuse other roles.
    - **`cross-tenant.int.test.ts`:** a per-table rule map, with key columns, `NO_UPDATE` and `NO_DELETE`. `robot_presence` goes in `NO_UPDATE` and `NO_DELETE`, because `humanagi_tenant_rw` only reads it.
    - **`tenants.ts`:** a builder for presence, and `seedPresence`, which writes a presence row per seeded tenant as the superuser (only `robot-link`'s role may write presence); the cross-tenant test calls it after `seedTwoTenants`.
    - **`fail-closed.int.test.ts`:** presence is included in its tenant-table loop. SELECT inside the tenant role without a tenant set raises P0001, as for the other tables.
    - **`catalog.int.test.ts`:**
      - the tenant-policy check allows the policies of the three new tables to name `humanagi_robot_link_rw` as well;
      - `RUNTIME_ROLES` and the expected-roles list gain the two roles;
      - their memberships and role settings;
      - exact grants on presence;
      - the definer functions' grants and `search_path`.
    - **`connections.ts`:** `humanagi_robot_link`.
    - **The `api-test` environment:** `ROBOT_LINK_DB_PASSWORD`.

**Gate for build phase 2:**
- `pnpm lint`, `typecheck` and `test`;
- `pnpm test:db` and `pnpm test:link` (the build phase 2 tests);
- the oasdiff check on the OpenAPI document;
- `check-isolation.sh`;
- the `compose-stack` and `robot-link-stack` jobs.

### Build phase 3: the command path

#### 25. `db/migrations/20261220200000_robot_commands.sql` (Create)

*   **Proposed Changes:**
    - `app.commands` (§4), with RLS (naming the three roles), grants and indexes;
    - `app.robot_link_due_commands()`, as SECURITY DEFINER looping over active tenants, with EXECUTE granted to `humanagi_robot_link`;
    - the audit widening of §4 on both audit tables, finding the correlation CHECK by its definition in `pg_constraint`, with the marker on every line that names an audit table or audit function.

#### 26. `packages/db/src/audit/actions.ts` (Modify), `packages/db/src/audit/entry.ts` (Modify), `packages/db/src/audit/entry.test.ts` (Modify)

*   **Proposed Changes:**
    - `STAGES` adds `accepted`, `rejected`, `completed` and `expired`;
    - the action `robots.command.issued`:
      - target `robot`;
      - details `command_id`, `verb`, `ttl_ms`, and optional `reject_reason` and `mission_result`, as closed enums of the v1 names;
      - stages `requested`, `accepted`, `rejected`, `completed` and `expired`;
    - `needsRequest` covers every outcome stage, tested.

#### 27. `tools/fixtures/audit-migrations/` (Modify), `tools/test_check_audit_migrations.py` (Modify)

*   **Proposed Changes:** the marked fixture matches the real migration's shape: both CHECKs, and the marker on every line.

#### 28. `packages/shared/src/access/capabilities.ts` (Modify), `packages/shared/src/access/access.test.ts` (Modify)

*   **Proposed Changes:**
    - `robots.command` at site level for tenant admins, site managers and operators;
    - operators get their own entry (`fleet.view` and `robots.command`) instead of `VIEW_ONLY`, which analysts and viewers keep.

#### 29. `services/api/src/routes/commands.ts` (Create), `services/api/src/routes/commands.test.ts` (Create), `services/api/src/routes/robot-schemas.ts` (Modify), `services/api/src/server.ts` (Modify), `services/api/src/plugins/problem.ts` (Modify), `services/api/test/db/support/audit-drivers.ts` (Modify), `services/api/openapi/v1.json` (Modify), `packages/shared/src/live/events.ts` (Modify), `packages/shared/src/live/schema.ts` (Modify), `packages/shared/src/live/schema/live-event.schema.json` (Modify), `packages/shared/src/live/schema.test.ts` (Modify)

*   **Proposed Changes:**
    - §7's endpoints under `/v1/sites/{siteId}/robots/{robotId}/commands`, with `siteParam: siteId`, schemas in `robot-schemas.ts`, registered in `server.ts`;
    - a per-session rate limit (30 a minute) through a route `keyGenerator` on the session ID hash;
    - the problem types `command-not-queued` and `command-id-conflict` in `PROBLEM_TYPES`;
    - the queueing transaction, the canonical `request_hash` and the repeat handling;
    - building the v1 `Command` (`@humanagi/proto`) and storing it serialized;
    - the live-event types `robot.command.queued` and `robot.command.changed`, with an optional `commandId` allowed only for them, kept by `parseLiveEventClient`. The JSON Schema is regenerated;
    - a driver for the route-coverage test;
    - the OpenAPI document regenerated.

#### 30. `services/robot-link/src/commands.ts` (Create), `services/robot-link/src/commands.test.ts` (Create), `services/robot-link/src/answer-buffer.ts` (Create), `services/robot-link/src/answer-buffer.test.ts` (Create), `services/robot-link/src/connection.ts` (Modify), `services/robot-link/src/main.ts` (Modify), `services/robot-link/src/repo.ts` (Modify)

*   **Proposed Changes:** §7's delivery:
    - the triggers and the 1.5 s sweep;
    - sending only before `expires_at`;
    - the `CLOCK_UNKNOWN` retry;
    - the state moves with their audit rows;
    - `expired` 5 s after expiry;
    - the outage buffer for answers: up to 10,000, written in order before the next sweep, with `audit.outcome.unrecorded` on overflow or stop;
    - `robot.command.changed`;
    - logging with correlation IDs.

#### 31. Tests

*   **Files (Create):** `services/api/test/db/commands.int.test.ts`; `services/api/test/link/commands.link.test.ts`, `correlation.link.test.ts`, `restart.link.test.ts` and `outage.link.test.ts`.
*   **Files (Modify):** `services/api/test/db/audit-write.int.test.ts`, `services/api/test/db/cross-tenant.int.test.ts`, `services/api/test/db/catalog.int.test.ts` and `services/api/test/db/fixtures/synthetic/tenants.ts`.
*   **Proposed Changes:**
    - RLS and cross-tenant tests for commands;
    - a builder for commands, and `seedCommands`, a queued command per seeded tenant, called by the cross-tenant test (a command needs a `requested_seq`, which the other tests need not set);
    - `commands` in `NO_UPDATE` and `NO_DELETE`, because `humanagi_tenant_rw` has SELECT and INSERT only;
    - the grants on commands and on the due-commands function, in `catalog.int.test.ts`;
    - `audit-write.int.test.ts`: each of `accepted`, `rejected`, `completed` and `expired` is written with actor `robot` or `system`, and passes the chain verifier;
    - the build phase 3 link tests (§14).

**Gate for build phase 3:** as for build phase 2.

### Build phase 4: telemetry, pose events and the protocol fields

#### 32. `db/migrations/20261220300000_telemetry_samples.sql` (Create)

*   **Proposed Changes:**
    - the hypertable of §4, with RLS (naming the three roles) and grants;
    - chunk interval, compression and retention policies, or the fallbacks, as spike A decided (target 1).

#### 33. `packages/proto/humanagi/robot/v1/state.proto` (Modify), `packages/proto/src/examples.ts` (Modify), `packages/proto/src/size.test.ts` (Modify), `packages/proto/src/roundtrip.test.ts` (Modify), `packages/proto/README.md` (Modify, "Size bounds"), `packages/proto/fixtures/synthetic/state-snapshot-v1-without-link.bin` (Create)

*   **Proposed Changes:**
    - `LinkInfo` and `StateSnapshot.link = 15` (§10);
    - an example and the size bound;
    - a compatibility test that decodes the old-snapshot fixture.

    Generated code (`packages/proto/gen/**`, `packages/proto/python/src/**`) is git-ignored and regenerated by the build.
*   **Gate:** `buf lint`, the proto-breaking gate, and the `proto-python` job on Python 3.8 and 3.10.

#### 34. `packages/robot-sim/src/robot.ts` (Modify), `packages/robot-sim/src/robot.test.ts` (Create)

*   **Proposed Changes:** `SimRobot` sets `link` to `LINK_TYPE_WIFI` with `signal_percent` 80, with a test.

#### 35. `packages/db/src/robot-link.ts` (Modify)

*   **Proposed Changes:** `writeTelemetry(core, tenantId, rows)`: one multi-row insert with `ON CONFLICT DO NOTHING`.

#### 36. `services/robot-link/src/telemetry.ts` (Create), `services/robot-link/src/pose-events.ts` (Create), `services/robot-link/src/budget.ts` (Create), their tests (Create), `packages/shared/src/live/events.ts` (Modify), `packages/shared/src/live/schema.ts` (Modify), `packages/shared/src/live/schema/live-event.schema.json` (Modify), `packages/shared/src/live/schema.test.ts` (Modify), `services/api/src/index.ts` (Modify)

*   **Proposed Changes:**
    - §9's sampler, the pose publisher and the token bucket;
    - **the live-event type `robot.pose`:**
      - optional `pose` and `ageMs` fields, allowed only for that type and kept by `parseLiveEventClient`;
      - a new `LIVE_CHANNELS.pose = "hf_live_pose"`;
      - an explicit entry in a new `TYPE_CHANNELS` override that `channelOf` consults before the family rule, so `robot.pose` goes to `hf_live_pose`. The contract's description and `schema.test.ts` are updated, and the JSON Schema regenerated;
    - **listening:** `api`'s `PgLiveBus` listens on every channel, including the new one, by its default. `robot-link`'s bus is built with `channels: ["hf_live_robot"]`.

#### 37. Tests and the state read

*   **Files (Create):** `services/api/test/db/telemetry.int.test.ts`, `services/api/test/link/telemetry.link.test.ts` and `services/api/test/link/scale.link.test.ts` (Goals 4 and 5 at 200 robots).
*   **Files (Modify):** `services/api/test/db/cross-tenant.int.test.ts`, `services/api/test/db/catalog.int.test.ts`, `services/api/test/db/fixtures/synthetic/tenants.ts`, `services/api/test/db/fail-closed.int.test.ts`, `services/api/src/routes/robots.ts` and `services/api/test/robots/robots.int.test.ts`.
*   **Proposed Changes:**
    - RLS and cross-tenant tests for telemetry;
    - a builder, and `seedTelemetry`, a sample per seeded tenant, called by the cross-tenant and fail-closed tests;
    - `telemetry_samples` in `NO_UPDATE` and `NO_DELETE`;
    - its grants and the hypertable's policies;
    - the state read returns the latest telemetry sample's pose;
    - the build phase 4 link test (§14).

#### 38. `docs/backlog.md` (Modify)

*   **Proposed Changes:**
    - the F-08 line about the freeze tag points to F-42;
    - the object-storage line is marked not applicable, with its reason.

**Gate for build phase 4:** as for build phase 2, plus target 33's gate.

### Definition of done

- Every goal's measure passes in CI: the unit, database, API and link jobs, and `proto-python`.
- `check-isolation.sh` passes with the new probes.
- `/egm:egm-drift-report` on this design reports no drift that the build notes do not record.
- The copy of the architecture document on claude.ai has the same edits (a manual step for the author).

## Build notes

### Build phase 1 (2026-12-17)

- **Spike A, TimescaleDB 2.32.3 (`timescale/timescaledb-ha:pg17.12-ts2.32.3`), failed on both points.** Run in a throwaway database with throwaway roles, all dropped afterwards.
  - Compression is refused on any table with row-level security: "columnstore cannot be used on table with row security".
  - Background jobs need a LOGIN owner: "Hypertable owner must have LOGIN permission to run background tasks".
  - Inserts and reads under RLS, as a tenant role with the tenant set, work on the hypertable. A row for another tenant is refused.
  - A SECURITY DEFINER function owned by a NOLOGIN role can call `public.drop_chunks(...)` (the extension lives in `public`, so the call is schema-qualified). Called by another role, it dropped the expected chunks.
  - **So target 32 takes both fallbacks:**
    - no compression policy;
    - retention of 90 days (about 270 GB at 200 robots, recorded for F-29);
    - `drop_chunks` through a definer function, `app.robot_link_prune_telemetry()`, which `robot-link` calls at start-up and every 24 h until F-20's worker takes it over.
- **Spike B, grpc-js 1.14.7, passed.** 200 `SimRobot` streams at 5 Hz, with 10 s client keepalive pings, against a server with keepalive every 10 s and a 5 s timeout, ran for 5 minutes:
  - about 1,040 messages a second;
  - no disconnects;
  - no `ENHANCE_YOUR_CALM`;
  - 0.04 of a core.

  The test server's memory grew to 377 MB, because `TestLinkServer` keeps a transcript of every message; `robot-link` keeps none. The keepalive values `TestLinkServer` and `SimRobot` use today are the values `LINK_KEEPALIVE` will hold (target 15).
- **`@humanagi/db`.** The files moved with `git mv`, so their history follows them.
  - `createCoreDb` returns `tx`, `pool`, `poolConfig` and `close`, declared as function-typed properties, so `api` can destructure them under the `unbound-method` lint rule.
  - `connectionSettings` and `txPrelude` are exported for services that need them. `txPrelude` refuses a role name that is not a plain identifier.
  - `PgLiveBus` takes optional `applicationName` and `channels`. A channel not in `LIVE_CHANNELS` is refused, because channel names reach a `LISTEN` statement.
  - `api` keeps `TX_PRELUDE` as a string constant, its own `createDb`, and re-exports at every moved path.
- **Gate:**
  - `pnpm lint`, `typecheck` and `test` pass in every workspace (`packages/db` 35 tests, `api` 414);
  - `pnpm test:db` passes all 403 database tests in the rebuilt `api-test` image, so the image packs the new package;
  - `check:docs`, `check:workspaces`, `check:live`, and the `tools/` tests.

### Build phase 2 (2026-12-17)

- **Module layout.**
  - The one-stream-per-robot registry lives in `LinkServer` (`server.ts`) as a map; there is no separate `registry.ts`.
  - `repo.ts` is not created yet: build phase 2 has no queries of `robot-link`'s own beyond the package methods. It comes with the command path in build phase 3.
- **A bug the connection tests found.** `Connection.close()` emits the gRPC error, and the stream's own error listener then ended the connection first, with reason `closed`. Every disconnect would have been logged as `closed`, not as `replaced`, `no_hello` or a refusal. `close()` now records its reason before emitting the error.
- **The certificate cache.**
  - **Reload timing:** the 30 s reload, the 5 s retry and the 200 ms debounce, as designed.
  - **Reconnect set:** reset after each successful load to the robots connected at that moment; a robot connecting while the cache is fresh is added to it.
  - **Error classes:** a pool or connection timeout without a SQLSTATE counts as an outage, tested; SQLSTATE 28P01 fails closed, tested.
- **Presence.**
  - `error_since` is set when an `error_id` first appears, and cleared with it.
  - A replaced stream leaves presence to its successor, so R10 never writes "disconnected" for a robot that is still connected.
- **TLS and keepalive.**
  - `LINK_KEEPALIVE` in `@humanagi/robot-identity/tls` holds the values `TestLinkServer` and `SimRobot` used inline before. `robot-sim` now imports it, so the test server runs with the production settings.
  - `packages/proto` gained a `files` field that includes `gen/ts`, so `pnpm deploy` packs the generated code into the `robot-link` image.
- **The state read** returns `pose: null` until build phase 4.
- **The permission matrix** (`test/auth/sessions.int.test.ts`) lists the state read: tenant admin, site manager and viewer at the robot's site get 200; every other session gets 403.
- **Link stack tests.**
  - **Placement:** `services/api/test/link/*.link.test.ts`, run by `robot-link-test`. That container is built from a new `link-test` stage of `services/api/Dockerfile`: the `install` stage plus `docker-cli`, run as root because of the Docker socket.
  - **No table reset:** each test file seeds a fresh tenant and its robots, so the shim fixture's robot survives for the host-side shim test.
  - **Revocation:** done as F-07's revoke does it in the database, by ending the certificate and clearing the robot's current certificate. Then `robot.certificate.changed` is published as `api`, instead of going through `api`'s route with a session. The cut-off measured is the same.
  - **Early reload after seeding:** `seedFleet` publishes `robot.certificate.changed`, as `api` does on enrollment, so `robot-link` reloads at once. Without it, a just-seeded robot was refused as `not_current` until the next 30 s reload.
  - **State latency:** measured from a robot dialling to its first `robot.state` event at a LiveBus subscriber: under 3 s, covering TLS, `Hello`, the clock answer, the presence write and NOTIFY. The change-to-event path itself (a changed snapshot is written and published in one transaction) is covered by the presence unit tests.
  - **Measured locally:**
    - revocation with the event: 0.33 s;
    - revocation without it, through the regular reload: 30.0 s;
    - the 200-robot storm: all 200 online, `robot-link` restarted, and all 200 back, the whole test in 4.1 s, with no error lines and `robot-link`'s connections within 9.
- **The shim against the real `robot-link`.**
  - `packages/robot-sim/src/shim-real-link.test.ts` runs the F-41 harness on the host with the certificate the link fixture wrote. The harness reads the files from its fixed robot folder; the shim presents the certificate's own identity.
  - It passed locally in 2 s: admitted, presence recorded.
- **CI.**
  - A new `robot-link-stack` job runs `dev.sh`, then `pnpm test:link`, then the shim's environment on Python 3.10 and the shim test.
  - `compose-stack` starts `robot-link` through `dev.sh` and runs the isolation probes.
- **Isolation, run locally:** `robot-link` refuses TLS 1.2 and a client without a certificate, completes a verified TLS 1.3 handshake with the probe client's certificate (answer 415: HTTP/2 without gRPC), and reaches PostgreSQL over TLS 1.3 only. On Docker Desktop its route out is reported as the known exception that `nginx` already has.
- **Dev.**
  - `pnpm dev` builds and starts `robot-link`.
  - `dev-secrets.sh` adds the five new `.env` keys to an existing `.env`.
  - In the local run, Keycloak lost its database connections when the stack was recreated, and `realm-provision` answered 500 until Keycloak was restarted. CI starts from a clean stack.
- **Gate:**
  - `pnpm lint`, `typecheck` and `test` in every workspace (`robot-link` 56, `packages/db` 39, `api` 414);
  - `pnpm test:db`: 425 tests;
  - `pnpm test:link`: 6 tests;
  - the shim test;
  - `check-isolation.sh`;
  - `check:docs`, `check:workspaces`, `check:live`, and the migration checks.

### Build phase 3 (2026-12-17)

- **Queueing needs the `requested` row's number before COMMIT.** A command row records `requested_seq`, but `runAuditedTx` appends audit rows only after the handler returns.
  - `@humanagi/db` gained `q.afterAudit(fn)`: the callback runs after the appends and before COMMIT, with `tail.query` and `tail.seqOf(ref)`.
  - api's POST writes the `requested` row, then inserts the command in `afterAudit`, in the one transaction §7 asks for. A failed insert rolls back both, tested.
- **State moves.**
  - `completed` may follow `queued` directly as well as `accepted` and `expired`. A robot replaying its remembered final answer (R5) can send `completed` for a command whose `accepted` the platform never recorded.
  - An answer to an expired command still moves it on (§7).
- **Answers are written one at a time per robot, in arrival order.** The first stack run found `accepted` and `completed` written concurrently: `completed` committed first, and the late `accepted` then matched no row.
- **A move that matches no row rolls its transaction back.** An UPDATE that waited on a row another answer had changed has locked the row. That assigns a transaction ID, and the commit check took it for a change without an audit entry (`AuditMissing`). `Repo.move` now throws a private sentinel when nothing moved and returns `undefined`, so a duplicate answer writes nothing. A database test sends two identical answers at once.
- **Which failed answers are buffered.**
  - An answer is dropped as refused, and logged as `audit.outcome.unrecorded` with `why: "refused"`, only when the same write would fail again:
    - SQLSTATE classes 22, 23 or 42;
    - the entry errors from `@humanagi/db`.
  - Every other failure is buffered: an unresolvable or refused host, a pool timeout, 57P01, 57P03, or a commit with an unknown outcome.
  - The outage test caught a first version that used `isRetryableDbError`. That function does not count `ENOTFOUND` (a stopped PostgreSQL container) as retryable, so the buffered answer was lost.
  - A refused answer no longer blocks the buffer, so expiry goes on.
- **An unknown reject reason** from a newer robot is recorded as `unspecified`.
- **The rate limit** is per console session, 30 a minute, as §29 says. The key is the session cookie's SHA-256, never the cookie itself; a request without a cookie is keyed by its address. Tested: a second session at the same address keeps its own budget.
- **Tests.**
  - `services/api/test/db/commands.int.test.ts` exercises `robot-link`'s real `Repo`, through a `./repo` export of `@humanagi/robot-link` (a dev dependency of `api`), as `robot-link`'s own login.
  - Commands are seeded per tenant by `seedCommands`, which `cross-tenant.int.test.ts` calls, not by `seedTwoTenants`. A command needs a `requested_seq`, and the other database tests need none.
  - The link tests follow phase 2's naming: `commands.link.test.ts`, `correlation.link.test.ts`, `restart.link.test.ts` and `outage.link.test.ts`.
  - Commands go through the real `api` container at `https://api:8443`, as an operator with a session row written directly.
  - CUJ 6 queues its 3 commands while `robot-link` is stopped, then starts it. A robot answering a re-offer from memory (F-06's CUJ 4) cannot be produced through `api`, because the platform never loses an answer it was sent. It stays covered by F-06's tests against `TestLinkServer`.
  - The outage test stops PostgreSQL for `LINK_OUTAGE_MS` (default 120 s), so a dispatched run ends during the outage.
- **The phase 2 CI failure.** `robot-link-test` runs as root, so the shim fixture's files were root-owned, and on Linux the host-side shim test could not read `key.pem`. `pnpm test:link` now passes `LINK_OUT_OWNER=$(id -u):$(id -g)`, and the fixture sets the files' owner to it, so the key keeps mode 0600. Docker Desktop hid this locally.
- **Measured locally:**
  - stop request to the robot's answer, through `api`: under 1 s;
  - a 1 s command for an absent robot: expired about 6 s after the request, never sent;
  - CUJ 6: 200 robots back and the 3 commands completed, in 4.3 s;
  - the 2-minute outage: robots stayed connected, the buffered `completed` was written with its audit row, and nothing was logged as unrecorded.
- **Gate:**
  - `pnpm lint`, `typecheck` and `test` in every workspace (`robot-link` 79, `packages/db` 40, `shared` 90, `api` 427);
  - `pnpm test:db`: 445 tests;
  - `pnpm test:link`: 15 tests;
  - the shim test;
  - `check-isolation.sh`;
  - `check:docs`, `check:workspaces`, `check:live`, the migration checks and the `tools/` tests.
  - Intermittent: one full `test:db` run failed F-07's "refuses a used token with a different key, audited". It passed alone three times, and in the next full run.

### Build phase 4 (2026-12-17)

- **The telemetry table follows spike A's fallbacks.** `app.telemetry_samples` is a hypertable with 1-day chunks, and has no compression and no TimescaleDB jobs. `app.robot_link_prune_telemetry()` drops chunks older than 90 days; `robot-link` calls it at start-up and every 24 h.
  - **`map_version` is `bigint`,** checked to 0–2³²−1, because it is a `uint32` on the wire. An `integer` column would have failed a tenant's whole insert for one large version.
  - **CHECKs tie each frame to its coordinates:** a map row has x and y, a geographic row has latitude and longitude, and an unknown row has neither.
- **`writeTelemetry`** inserts a tenant's rows in one statement, with one array parameter per column.
  - It uses `ON CONFLICT DO NOTHING` without a named target: a named target needs SELECT on its columns, and `robot-link`'s role may only insert. The table's one unique key is (tenant, robot, time).
  - For the same reason there is no `RETURNING`, so the counter is `telemetry.sent`, the rows sent, not the rows inserted.
- **A pose with a non-finite or out-of-range value is treated as unknown,** in telemetry and in events. One bad pose would otherwise fail the tenant's insert (the CHECKs) or the event (the live schema). Confidence is clamped to 0–1.
- **The sampler and the publisher.**
  - **Where poses come from:** a pose arriving in a `StateSnapshot` counts as well as a `Pose` message. Each connection keeps its latest pose with its receive time, and the last snapshot's battery, activity and link.
  - **Overlap:** a sampler tick that finds the previous one still writing is skipped and counted.
  - **Fairness:** the publisher starts each tick one robot further on, so a short budget does not always skip the same robots.
  - **The age of a pose event:** the time since it arrived plus the robot's own `age_ms`.
- **Presence records the link** (`link_type`, `signal_percent`) from `StateSnapshot.link`. An unset or unknown type is stored as unknown, and the signal is clamped to 0–100.
- **`robot_link.stats`** reports `notify_queue_usage`, polled at start-up and every 60 s. A warning is logged above 0.1.
- **The state read** returns the latest sample's pose, with `at`, the time the robot took it. The pose has the same shape as a `robot.pose` event's.
- **Protocol.**
  - `LinkInfo` and `LinkType` are in `state.proto`.
  - **Compatibility fixture:** `fixtures/synthetic/state-snapshot-v1-without-link.bin` was encoded by code generated from the `.proto` files at the previous commit, so it is a snapshot from software that predates the field. The TypeScript and Python tests decode it.
  - `buf breaking` passes against `develop`.
- **The fail-closed test and the hypertable.** With no chunks, TimescaleDB plans an empty scan, so the policy's `current_tenant()` is never evaluated: a query without a tenant returns no rows instead of raising. Nothing leaks.
  - The test that empties every table checks plain tables as before.
  - A new test seeds a telemetry row and checks that the hypertable raises without a tenant and with an empty one.
- **The second CI failure of phase 3.** On a fresh checkout, `uv sync` builds the shim's editable `humanagi-robot-proto` before `generate.py` creates `src/humanagi`. hatchling then wrote no path entry, and the shim harness failed with "No module named 'humanagi'". A long-lived local environment hid it.
  - `dev-mode-dirs = ["src"]` in `packages/proto/python/pyproject.toml` makes the editable install point at `src/` whether or not the code exists yet.
  - Reproduced, and the fix verified, in a fresh worktree.
- **The backlog.** The object-storage part of F-08's internal-TLS line is marked not applicable, and the freeze-tag line points to F-42. `packages/proto/README.md` already named F-42 (phase 1).
- **Measured locally:**
  - 5 poses a second gave one telemetry row a second, with the carried battery, activity and link;
  - `robot.pose` reached an api-side subscriber about once a second, aged under 2 s;
  - during the 2-minute PostgreSQL stop, telemetry and pose events were dropped and counted, and resumed afterwards.
- **Gate:**
  - `pnpm lint`, `typecheck` and `test` in every workspace (`proto` 87, `robot-sim` 124, `shared` 91, `packages/db` 42, `robot-link` 93, `api` 427);
  - `pnpm test:db`: 462 tests;
  - `pnpm test:link`: 18 tests;
  - `buf lint`, `buf format` and `buf breaking`;
  - the Python proto tests: 39;
  - the shim's tests (53), its conformance scenarios (14) and the shim against the real `robot-link`;
  - `check-isolation.sh`;
  - `check:docs`, `check:workspaces`, `check:live`, the migration checks and the `tools/` tests.

### Drift fixes (2026-12-17)

`/egm:egm-drift-report` on this design, at `3657b05`, found 16 differences (1 High, 5 Medium, 10 Low). All are resolved: code changes where the code was short of the design, design corrections where the design was out of date.

- **A moved robot's site (High).** A connection kept the site it opened with, so after an F-07 move (which keeps the certificate) presence and events went to the old site until the robot reconnected. After each successful load, `LinkServer.revalidate("loaded")` now compares each stream's site with the cache. On a change, `robot_link.site_changed` is logged, presence is rewritten with the new site and `robot.state` is published there, and the old site gets a `robot.state` as well. Tested in `server.test.ts` and `presence.test.ts`.
- **The expiry's request ID.** `app.robot_link_due_commands()` gains `correlation_id` (migration `20261220400000_due_commands_correlation.sql`, which drops and recreates the function with its grants). The expiry is written with the command's correlation ID as its request ID, as every other move is. Tested in unit, database and link tests.
- **The stats line** reports commands by verb and final state (`commands.<verb>.<state>`), and `ack_latency_p99_ms`: the time from a command's send to the robot's first answer, over the stats period.
- **The Goal measures at full size.**
  - `commands.link.test.ts` sends 100 commands through four sessions (the rate limit is 30 a minute per session) and checks that the 99th percentile of commit-to-answer time is under 1 s, with one retry.
  - A new `scale.link.test.ts` runs 200 robots at 5 Hz. Pose events stay within the 400-a-second budget at about 200 a second, and telemetry lands at 190–210 rows a second.
- **The command API's `404` and `503`** are tested; the `503` test also checks that no `robot.command.queued` event is published.
- **`depends_on: migrate`** is a design correction, not a code change. `migrate` is a `tools`-profile step that runs only explicitly (F-03, T6); depending on it would make every `docker compose up` migrate, which T6 forbids. `api` follows the same rule. §11 now says so.
- **Low items:**
  - `mission_result` in the audit details is a closed list of the v1 names, tested in `entry.test.ts`;
  - `ready.test.ts` (with the Compose health check), `stats.test.ts` and `answer-buffer.test.ts` exist; the buffer's tests moved out of `commands.test.ts`;
  - `shim-real-link.test.ts` shows why it skipped, as a test that runs only when its variables are missing (vitest hides console output from a file whose tests all skip).
- **Design corrections:**
  - the close reasons `not_current` and `cache_stale` (§5);
  - the queueing order through `q.afterAudit`, and the `queued` → `completed` move (§7), already recorded in the phase 3 notes;
  - the shutdown order (target 16), stream close before the flush, so no answer arrives after it;
  - `DB_PORT` defaulted;
  - the test file names and the seeding helpers (targets 19, 22, 24, 31 and 37);
  - `@humanagi/db`'s robot-link functions (§3);
  - telemetry's policies after spike A (Goal 5, §4);
  - the Risks table's spike statuses;
  - the design index.

## Note from F-46 (2026-12-25)

Events, which F-08 counted and dropped (R9, Non-Goals), are stored from F-46 on in `app.robot_events` ([F-46 design](F-46-robot-event-recording.md)). They are still not published live and still not acknowledged.

## Review history

Review reports are kept, git-ignored, at the repository root.

- **Brainstorm:** a review by seven reviewer personas (`f08_brainstorm_report.md`). The author decided ten scope questions (`concepts_brief.md`).
- **`/egm:egm-review` round 1** (2026-12-17) ran five stages:
  - zoom-out and inventive catalyst;
  - comprehension;
  - critic;
  - intermediate zoom-out;
  - implementation readiness and codebase details.

  The findings were merged into 41 issues (`goldfish_review_report.md`). The author:
  - kept the outage exception, tightened (Issue 9a);
  - kept 200 robots and the pose-rate setting, with poses on their own channel (Issue 11a);
  - kept all seven verbs (Issue 12a);
  - accepted every other proposed fix.
- **Stage 9 re-audit** (2026-12-17; `implementation_readiness_report.md`). It confirmed most round-1 fixes in the text, and found two new Blockers:
  - the round-1 stack-test harness could not reach PostgreSQL or mint robot certificates;
  - the new routes had no site for their site-level capability.

  The author chose:
  - a link-test container built from the `api` test image, with the Docker socket mounted (test-only);
  - routes nested under `/v1/sites/{siteId}`.

  The remaining wiring findings (lint exceptions, the core API, the pose channel override, grants and test rules, package manifests, the build phase of each change) were applied.

## Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. The text above is kept as approved.

- **Corrected: the certificate cache and the peer check.** As §5 expected, F-12 moved them into `@humanagi/robot-identity` (`cache.ts`, and `peer.ts` in place of `identity.ts`), with their tests; `services/robot-link/src/certs/` no longer exists (F-12 §9).
- **Corrected: the health check path.** The Compose health check runs `node /app/healthcheck.mjs`: `pnpm deploy` puts the service package at `/app`, so `/app/services/robot-link/` does not exist in the image. What it checks is as designed.

### Drift report (2027-01-01)

F-18a changed these statements; the text above is kept as built and read with this note.
- **Grants (§4) and the compromised-robot-link risk.** `humanagi_robot_link_rw` also has SELECT and UPDATE on `mission_runs` and `deliveries`, SELECT on `delivery_files`, SELECT, INSERT and UPDATE on `robot_map_registries`, and INSERT on `app.commands`; the login runs `app.robot_link_due_deliveries()` and `app.robot_link_delivery_files_gc()`. A compromised robot-link can therefore also move dispatched runs and deliveries of robots it serves and queue dispatch commands for written deliveries.
- **Who creates commands and what robot-link audits.** `api` still inserts every command a person issues; robot-link inserts the dispatch command itself when a delivery is answered `WRITTEN`, correlated to the `requested` row `api` wrote at dispatch. It audits `missions.run.delivery_written` and `missions.run.failed` besides the command outcomes.
- **The dedicated client.** It serves the certificate loader, the command sweep, the delivery sweep (every 1.5 s), telemetry pruning, the nightly delivery-file cleanup and the queue-usage poll. Callers that find no connection share one attempt, and a failed query drops only the client it used (the 2027-01-01 outage fix). Its functions include `dueDeliveries` and `gcDeliveryFiles`.
- **Stream handling.** Bodies 18 (`MapRegistry`, stored) and 31 (`DeliveryAck`, answered in one audited transaction) are handled; body 30 is sent. `Hello`'s features and key IDs are written to presence. `StateSnapshot` and `Event` (`MISSION_STARTED`) also move a dispatched run and publish `site.run.changed`; robot events themselves are still not published. `robot.delivery.queued` wakes the delivery path.

## Note (2027-01-02, F-18b)

- **Presence gains two columns.** `agent_kind` (`v1_agent`, `shim`, `simulator`, or NULL), written from `Hello` field 3 with the other Hello facts when the stream becomes ready, and `progress_unit` (`waypoint` or `step`).
- **Progress.** `robot-link` stores step counts with unit `step` when `MissionProgress.total_steps` is present, otherwise waypoint counts with unit `waypoint`; a report of 0 of 0 is stored as no progress (F-18b §7).
- **Rollback runbook.** The UPDATE above also sets `progress_unit = NULL`. Presence has no check tying the unit to the counts (dropped by `20270203100000_presence_progress_unit_rollback.sql`), so a `robot-link` rolled back past F-18b still writes presence; until the new build returns, a robot whose unit was `step` may show its waypoint counts labelled "Step".
