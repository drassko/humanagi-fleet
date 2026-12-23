# ADR-0011: Internal live events via PostgreSQL LISTEN/NOTIFY in phase 1; the MQTT broker takes over in phase 2

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-11
- **Phase:** 1–2
- **Deciders:** Dragan Stankovski

## Context

Robot status, positions, mission progress and alarms must reach the console within seconds (NFR-02: ≤ 5 s). `robot-link`, `ingest`, workers and `api` run as separate containers and need a way to publish events to each other. Phase 1 has no message broker; phase 2 adds one for the robot link (ADR-0004).

## Decision

- **Phase 1:** services publish internal events with PostgreSQL `NOTIFY`; `api` listens and pushes them to browsers over WebSocket, filtered by tenant and site on the server. Large payloads are stored in tables and the notification carries only IDs.
- **Amended by:** F-08 (2026-12-17), F-10 (2026-12-18); see the amendments below
- **Phase 2:** once the MQTT broker exists, it becomes the internal event bus as well, and LISTEN/NOTIFY is retired for live events.

## Options considered

### Option A — LISTEN/NOTIFY now, broker later (chosen)

- Pros: no extra component in phase 1; events can be sent in the same transaction as the data change.
- Cons: payload size limit (8 KB) and no persistence; events are lost if no listener is connected.

### Option B — Redis Pub/Sub

- Pros: simple, fast.
- Cons: another container for phase 1; same lack of persistence.
- Rejected.

### Option C — Broker from day one

- Pros: one event mechanism from the start.
- Cons: a broker to operate before robots need it.
- Rejected for phase 1.

## Consequences

**Positive**

- Live updates with no new infrastructure in phase 1.

**Negative / costs we accept**

- Live events are best-effort: the console reloads state on reconnect, and nothing durable depends on an event arriving.
- A migration step in phase 2.

**Follow-up work**

- Keep event publishing behind one small internal interface, so the phase 2 switch touches one module.

## Revisit when

- Event rates or fan-out exceed what one PostgreSQL connection per `api` instance handles.

## Amendment from F-08 (2026-12-17)

The design of F-08 ([`docs/designs/F-08-robot-link.md`](../designs/F-08-robot-link.md), §9) amends this record. Nothing above is rewritten.

1. **`robot.pose` carries a pose.**
   - Every other live event stays IDs-only. `robot.pose` carries the robot's latest pose (map frame or geographic) and its age, so the live map can move without a read per update.
   - The 1 KiB limit stands.
2. **Poses have their own channel, `hf_live_pose`.**
   - Events normally go to their family's channel. `robot.pose` is routed by an explicit override to `hf_live_pose`, which `api` listens to and `robot-link` does not.
   - `robot-link` publishes up to one pose per robot per tick and listens on `hf_live_robot` for command wake-ups and certificate changes. It therefore never receives its own pose flood.
3. **Pose volume is bounded.**
   - The rate is set per install (`ROBOT_POSE_EVENT_HZ`, 1–5, default 1). An install-wide token bucket (`ROBOT_POSE_NOTIFY_BUDGET`, default 400 a second) caps NOTIFY.
   - `robot-link` reports `pg_notification_queue_usage()` and warns above 0.1. A stalled listener that fills the queue makes every notification fail.

## Amendment from F-10 (2026-12-18)

The design of F-10 ([`docs/designs/F-10-fleet-dashboard.md`](../designs/F-10-fleet-dashboard.md), Technical Plan §4) amends this record. Nothing above is rewritten.

1. **`api` does not listen on `hf_live_pose` until F-14.** `api`'s live bus is built with every channel except `hf_live_pose` (`API_LIVE_CHANNELS`), so no `robot.pose` reaches a console. `robot-link` keeps publishing poses.
2. **F-14 restores the channel** with per-page position subscriptions, so positions go only to the pages that show them.

## Amendment from F-14a (2026-12-23)

The design of F-14a ([`docs/designs/F-14a-live-map.md`](../designs/F-14a-live-map.md), Technical Plan §2 and §4) amends this record and carries out the F-10 amendment's point 2. Nothing above is rewritten.

1. **`api` listens on every channel again**, `hf_live_pose` included.
2. **Positions go only to pages that ask for them.**
   - A socket sends `{op:"positions", site, robots?}` for a site it is already subscribed to, with an optional list of 1–50 robots (all robots when absent), and `{op:"positions-off", site}` to stop. The api answers `positions` or `positions-refused` (`not-subscribed`); a separate type, because the console reads every `refused` as the answer to a site subscription.
   - The hub sends a `robot.pose` only to sockets whose tenant matches, whose granted sites include the event's site, and whose position request for that site is "all" or lists the robot. Unsubscribing a site, the re-check revoking it, or closing the socket ends its position request.
   - No new permission: a position request rides on the site subscription and its `fleet.view` check.
3. **`ready` carries `features`** (`["positions"]`). A console sends the new messages only to an api that lists the feature, so a newer console never makes an older api close the socket with 4400.
4. **Slow sockets skip positions.** While a socket has more than 256 KiB unsent, positions for it are skipped; positions never close a socket. Every other event keeps the 1 MiB rule (close with 4008).
5. **A `site` event family**, on channel `hf_live_site`, with `site.maps.changed` (standard fields). It is sent in the same transaction as every change of a site's current Map or version: by `app.map_import_commit` with `pg_notify`, and by make-current through the live bus. Pages watching the site re-read its maps and positions.
6. **`robot.moved`**, an ordinary robot event on `hf_live_robot` with the standard fields, published by the move route once for the old site and once for the new. Pages watching either site re-read; `robot-link` reloads its robot cache on it, as for `robot.certificate.changed`.
7. **Volume.** `robot-link`'s budget (400 notifications a second per install) bounds what `api`'s listener receives; `robot-link`'s queue warning stays the one warning. F-14a measures `api` once at that rate with 100 sockets (event-loop delay p99 under 50 ms, no bus gap) and records the result in its PR.

## References

- Architecture Design Document: System architecture; Technology stack; NFR-02
- Related: ADR-0004, ADR-0009
