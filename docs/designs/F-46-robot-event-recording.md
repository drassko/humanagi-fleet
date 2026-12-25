# F-46 Robot event recording

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-25; built in three phases, measurements and
    departures from the plan in [Build notes](#build-notes)). Approved
    (2026-12-25), after `/egm:egm-review` Stages 5–9 (2026-12-24) and a Stage 9
    re-audit (2026-12-25); every finding resolved with the author
*   **Date:** 2026-12-24
*   **Backlog item:** F-46; its entry was added to
    [`docs/backlog.md`](../backlog.md) at approval, as F-45's was (plan item
    5). Split from F-14b Position
    history by the author on 2026-12-24 (the F-14b brief, decision 9), so that
    events are stored before F-14b is built, as F-45 was for state changes.
*   **Implements:** robot history in the data model, alongside
    `RobotStateChange` (F-45), for F-14b's view of how a robot passed through
    its route. Until the backlog entry exists, the Goals are the acceptance
    criteria.
*   **Depends on:** F-08 (robot-link, [design](F-08-robot-link.md)), F-41
    (the robot-side shim, [design](F-41-robot-shim.md)), F-45 (state-change
    recording, [design](F-45-state-change-recording.md)).
*   **Used by:** F-14b Position history; later F-18 (mission runs), F-19
    (deviations) and F-23 (mission report) may read it.
*   **Related records:** [CLAUDE.md](../../CLAUDE.md) §15 (data model and
    retention); [ADR-0052](../adr/0052-robot-state-changes.md) (the 90-day
    exception for positions and state changes); the robot protocol's `Event`
    message (`packages/proto/humanagi/robot/v1/events.proto`,
    [ADR-0041](../adr/0041-robot-protocol-v1-and-robot-side-shim.md)).

--------------------------------------------------------------------------------

## Terms

| Term | Meaning |
| --- | --- |
| Event | A robot's `Event` message (`events.proto`): something that happened on the robot, with an `event_id`, a type, the run, a route graph node (id and name), a capture id, a reason, its age, and whether it comes from before the robot's last reboot. |
| Event types | Mission started, waypoint reached, waypoint skipped (a reason is required), capture done, mission finished, error raised, error cleared, arrived (Meet & Greet). |
| Event buffer | The robot's store of events. In the shim it is a SQLite table that survives restarts (`edge/shim/src/humanagi_shim/events.py`); in the simulator it is in memory (`packages/robot-sim/src/events.ts`). |
| Replay | After a reconnect, the robot sends its unsent events, kept up to 24 h from when the robot stored them, oldest first, after its `MissionInventory` (F-08 rule R9). |
| Re-offer | Events have no acknowledgement. The shim marks an event sent when it writes it to the stream, and marks the events sent in the last 30 s unsent again when the link drops and at every start-up, so they are replayed. |
| Age | `age_ms`: how old the event was when sent, on the robot's monotonic clock. It is 0 for an event from before the robot's last reboot. The shim ages an event by the robot status it came from, so an age can reach just under 7 days, the agent's age limit (`AGENT_AGE_CLAMP_MS` in `edge/shim/src/humanagi_shim/events.py`; F-41), though the shim keeps an event only 24 h after storing it. |
| Previous-boot event | An event with `from_previous_boot = true`: it happened before the robot's last reboot, so its age is unknown; only its place in the replay orders it. |
| robot-link | The service that holds every robot's gRPC stream (F-08). Today it counts events and drops them (`services/robot-link/src/connection.ts`; F-08 Non-Goals). |
| State-change row | A row of `app.robot_state_changes` (F-45): the robot's recorded state after a change, with gap rows where robot-link holds no record. |
| R9 | F-08's rule: events are replayed after a reconnect, and the state snapshot is the authority on state. |
| Happened time | An event's receive time minus its age: when it happened on the robot (Technical Plan §3). |
| Copy | A second arrival of an event already stored: same robot and `event_id` (Technical Plan §4). |
| Gap row | A stored event with `gap_before = true`: events before it may be missing (Technical Plan §5). |
| Gap memory | robot-link's note, per robot, that the robot's next stored event must be a gap row (Technical Plan §5). |

## Overview

robot-link stores the events robots send, from the day this ships, instead of
counting and dropping them. Each stored event says what happened on the robot
(a mission started or finished, a waypoint reached or skipped and why, a
capture done, an error raised or cleared, a guest's destination reached),
which run and route graph node it belongs to, and when it happened. Replayed
and re-offered copies of an event are stored once.

The record is kept 90 days with the stored positions and state changes, and
isolated by tenant. Nothing reads it yet; F-14b will, to show how a robot
passed through its route.

## The Problem

An operator looking back at a shift needs to see how the robot passed through
its route: which waypoints it reached and when, which it skipped and why,
where it captured data, and where its errors began and ended (the F-14b brief,
"What the operator needs"). Today the platform keeps:

*   **positions** about once a second, with activity, battery and link
    (`app.telemetry_samples`);
*   **state changes** since F-45 (2026-12-24): connected, site, activity,
    maintenance, paused, error, run, mission result, and **waypoints reached
    as a count** ("4 of 12");
*   **operator commands** with their outcome (`app.commands`);
*   **captures** that were uploaded, with their time and pose (F-12).

None of these says which waypoint the robot reached, or which it skipped and
why. The count says how many, not which; joining a count to node names would
invent data. Robots already send this as events:

*   **Today's robots, through the shim** (F-41): mission started and
    finished (with the mission result as its reason), error raised and
    cleared, and waypoint reached with the robot's
    current route graph node.
*   **The simulated robot** (robot-sim): the same, plus capture done and
    waypoint skipped with its reason.

robot-link drops every one of them. F-08 left events out because the state
snapshot is the authority on state; events were not needed for presence. That
still holds: events are not the authority on state.

Robots keep unsent events for 24 h, but that does not make it safe to wait
for F-14b before storing them:

*   **Sent means gone.** An event has no acknowledgement; once sent, only a
    re-offer (Terms) sends it again. Every event robot-link drops today is
    lost for good.
*   **No backfill.** Nothing on the platform can rebuild which node was
    reached from the positions or the count.

Storing events has its own traps:

*   **Copies are normal.** Re-offers and replays send the same event again,
    with the same `event_id` but a different age.
*   **Time is uncertain.** The age is on the robot's clock; an event from
    before a reboot has no age at all.
*   **Loss on the platform side is silent to the robot.** If robot-link fails
    to store an event (a database outage, a failed write) more than 30 s
    before the link drops, the robot has marked it sent and never offers it
    again.

## Goals

1.  **Store every event robots send, from release on:** its type, run, node
    id and name, capture id and reason as sent, with text cut to the
    protocol's limits (Technical Plan §2), empty values and node −1 stored
    as null, and unknown types as `unrecognized`, for every event type in
    `events.proto`, including types today's robots don't send yet. An event
    with an empty or over-long `event_id` cannot be stored; it is counted and
    marks a gap (Technical Plan §5).
2.  **Each event once.** A replayed or re-offered copy of an event already
    stored is not stored again.
3.  **A stated time for every event.** Each stored event says when it happened,
    by the rule of F46-D2, and which kind of time that is; a previous-boot event
    says that its time is not known.
4.  **Platform-side loss is marked.** When robot-link fails to store an
    event, or drops one for an invalid `event_id`, the robot's next stored
    event says that events before it may be missing. A loss that no later
    event follows shows only in robot-link's counter and log.
5.  **Storing events never waits on, or blocks, presence or command writes
    in robot-link:** event writes run in their own per-robot chain, and a
    failure never rolls back presence or a state-change row. They share
    robot-link's database pool: each statement is limited to 2 s, but the
    wait for a pool connection is not. The presence chain step's p95 may rise
    by at most 5 ms with events recorded, in steady running and during a
    fleet-wide replay (Verification Plan).
6.  **Same rules as every tenant table:** `tenant_id`, forced row-level
    security, robot-link inserts and never updates or deletes, a cross-tenant
    test, and each row carries the robot's site when robot-link received the
    event.
7.  **Kept 90 days (up to 92),** pruned with the stored positions and state
    changes, under the same retention exception as ADR-0052.
8.  **Row rate and size, measured.** The event rate is expected to be at
    most the state-change rate (Technical Plan §7); the build notes measure it
    and give the size at 200 robots over 92 days.

## Non-Goals

*   **Reading or showing events:** no API route and no console screen. F-14b
    designs the read with its timeline.
*   **Interpreting events:** what "reached node 14" means for a route, or
    joining events to runs, POIs or captures. F-14b, F-18 and F-23 do that.
*   **Changing the robot protocol or the shim:** no new event type or field,
    and the shim keeps sending what it sends. Capture done and waypoint
    skipped from today's robots come with F-18; deviations come with F-19
    (`RouteDeviation` is still a placeholder).
*   **Acknowledging events to robots:** the protocol has no event
    acknowledgement; adding one is a protocol change (ADR-0041).
*   **Publishing events live** to the console: F-08's rule R9 stands; the
    snapshot is the authority on state.
*   **Storing the mission inventory:** robot-link keeps counting it only.
*   **Rebuilding the past:** events sent before release are gone.
*   **Alerting on lost events:** a counter and a warning log are the signal,
    as for presence and state changes.
*   **More than one robot-link process:** product phase 1 runs one, as F-45
    assumes.

## Decisions

The author's decisions, made while drafting (2026-12-24):

*   **F46-D1, a separate table:** a new hypertable `app.robot_events` with a
    typed, checked column per `Event` field. F-45's table and coverage rules are
    not touched. A new event type needs no migration (`type` is text with a
    pattern check); a new `Event` field gets an additive migration in the item
    that adds it to the protocol.
*   **F46-D2, dated by happened time:** an event's `time` is robot-link's
    receive time minus its age, as stored positions are dated. A previous-boot
    event is dated by its receive time and marked as such.
*   **F46-D3, copies caught by a lookup on insert:** the insert writes nothing
    when the robot already has a row with the same `event_id` in the last
    8 days (the window was 48 h until the review found that shim events can
    arrive with ages of days; Technical Plan §4).
*   **F46-D4, platform-side loss is marked as a gap:** after a failed event
    write, and after every robot-link start, the robot's next stored event has
    `gap_before = true`.
*   **F46-D5, retention recorded as a note on ADR-0052:** its 90-day
    exception extends to `app.robot_events`.

Decided by the author in the design review (2026-12-24):

*   **F46-R1, copy window of 8 days:** shim events can arrive with ages of
    days (Terms, "Age"), so the lookup covers 8 days, not 48 h (Technical
    Plan §4).
*   **F46-R2, an invalid `event_id` marks a gap** (Technical Plan §5).
*   **F46-R3, the shared pool is measured, not capped:** a fleet-wide replay
    with a 5 ms p95 stop rule; at most two concurrent event writes only if it
    fails (Verification Plan, measurement 3).
*   **F46-R4, no retry of a failed write** (Alternatives Considered, F46-D4).
*   **F46-R5, previous-boot order is a reader rule:** readers order
    previous-boot rows by arrival within their replay; their times are not
    changed (Technical Plan §3).

## Open Questions

*   **Which node the shim reports** (input to ask the team for). The shim
    sends the robot's `current_node_id` when its completed count rises. The
    team's proto keeps it apart from `target_node_id` ("Current node ID"), so
    it is likely the node reached, but no robot trace confirms it. F-46 stores
    the node as sent; F-14b must not show it as "reached" until the team
    confirms it.
*   **Node 0 on events without a node** (input to ask the team for). The
    protocol says `node_id` is -1 when there is none; the shim sends 0 on
    mission, error and other events without a node. F-46 stores it as sent
    (Risks). Fixing the shim is a change to F-41's code, outside this item.

## Critical User Journeys (CUJs)

F-46 has no screen; its journeys are those of the record. F-14b is the first
reader.

### CUJ 1: A waypoint is stored once, at the time it happened

*   **Given:** robot Q-07 is connected and running a mission.
*   **When:** it reaches a waypoint; the event reaches robot-link 300 ms
    later with `age_ms = 300`.
*   **Then:** one row with type `waypoint_reached`, the run, the node as sent,
    and `time` 300 ms before robot-link received it.

### CUJ 2: Events kept through an outage arrive late and land in place

*   **Given:** Q-07 loses its link for 40 minutes while it keeps running, and
    reaches six waypoints offline.
*   **When:** it reconnects and replays the six events, oldest first.
*   **Then:** six rows, each dated when it happened (receive time minus age),
    in the order they happened, though all arrived within a second.

### CUJ 3: A re-offered copy is not stored again

*   **Given:** Q-07 sent a `waypoint_reached` event 10 s before its link
    dropped, and robot-link stored it.
*   **When:** Q-07 reconnects and re-offers that event, same `event_id`.
*   **Then:** no new row. The copy is counted as a duplicate.

### CUJ 4: A failed write is marked

*   **Given:** the database is unavailable for two minutes while Q-07 is
    connected; robot-link fails to store two of its events, which Q-07 has
    marked sent.
*   **When:** writes succeed again and Q-07 sends its next event.
*   **Then:** that event's row has `gap_before = true`: events between the
    robot's previous stored event and this one may be missing. The two lost
    events are not rebuilt.

### CUJ 5: robot-link restarts

*   **Given:** 12 robots are connected and sending events.
*   **When:** robot-link is upgraded or crashes, starts again, and the robots
    reconnect and re-offer the events they sent in the last 30 s.
*   **Then:** re-offered events already stored are not stored again as copies;
    each robot's first newly stored event after the start has `gap_before =
    true`, because events in flight at the stop may have been lost.

### CUJ 6: An event from before a reboot

*   **Given:** Q-07 rebooted while offline, with two unsent events from before
    the reboot.
*   **When:** it reconnects and replays them with `from_previous_boot = true`
    and `age_ms = 0`.
*   **Then:** two rows dated by their receive time, with `from_previous_boot =
    true`, ordered by their place in the replay, before the current-boot
    events replayed after them: a reader orders them by `received_seq`, not
    by `time` (Technical Plan §3). A reader knows their real time is unknown
    and earlier than that.

## Technical Plan (Architecture)

### 1. Where recording sits

```text
robot ── Event ──▶ robot-link  connection.ts
                       │
                       ▼
                   DbEvents  (services/robot-link/src/events.ts)
                       │  per-robot chain, one write at a time
                       │  gap memory per robot
                       ▼
                   recordEvent  (packages/db/src/robot-link.ts)
                       │  one transaction, 2 s limit
                       │  insert unless a copy exists (§4)
                       ▼
                   app.robot_events  (hypertable, 1-day chunks)
```

*   `connection.ts` stops dropping events. For every `Event` it hands the
    event, its receive time and the Envelope's `seq` to `DbEvents`, with the
    robot's tenant, robot and site from its client certificate, and goes on
    reading the stream at once. The mission inventory is still only
    counted.
*   `DbEvents` is a new class beside `DbPresence`, with its own per-robot
    chain. Event writes never wait for presence writes, and presence writes
    never wait for event writes (Goal 5). Nothing orders events against state
    rows: they are in different tables, on different clocks.
*   Events are not published live (F-08 rule R9 stands).

### 2. The table

`app.robot_events`, a hypertable on `time` with 1-day chunks.

| Column | Type | Meaning |
| --- | --- | --- |
| `tenant_id` | uuid not null | Tenant (row-level security) |
| `robot_id` | uuid not null | `(tenant_id, robot_id)` references `app.robots (tenant_id, id)` |
| `time` | timestamptz not null | When it happened: `received_at` minus `age_ms`; `received_at` for a previous-boot event (Technical Plan §3) |
| `received_at` | timestamptz not null | When robot-link received it |
| `received_seq` | bigint not null | The Envelope's `seq`: the order of arrival on its connection |
| `from_previous_boot` | boolean not null | The event is from before the robot's last reboot; `time` is its arrival, not when it happened |
| `site_id` | uuid null | The robot's site when robot-link received it; no foreign key, as for samples and state changes |
| `event_id` | text not null | As sent; 1–64 bytes |
| `type` | text not null | The event type's name without its prefix, in lower case (`waypoint_reached`); `unrecognized` for a type this robot-link does not know |
| `run_id` | text null | As sent; null when empty; at most 64 bytes |
| `node_id` | integer null | As sent; null when -1 |
| `node_name` | text null | As sent; null when empty; at most 256 bytes |
| `capture_id` | text null | As sent; null when empty; at most 64 bytes |
| `reason` | text null | As sent; null when empty; at most 256 bytes |
| `gap_before` | boolean not null default false | Events between this robot's previous stored event and this one may be missing (Technical Plan §5) |

*   **Checks:** `time <= received_at`; `type ~ '^[a-z_]{1,32}$'`; the byte
    limits above, which are the protocol's. A `from_previous_boot` row has
    `time = received_at`.
*   **Robot-written text** longer than its limit is cut to the limit on a
    UTF-8 character boundary with presence's helper (`cutUtf8` in
    `services/robot-link/src/presence.ts`, F-10), so one long reason never
    loses an event. An empty or over-long `event_id` is not cut, because a
    cut id could match another event: the event is not stored, it is counted
    (`events_invalid`) and logged, and the robot's next stored event carries
    a gap (Technical Plan §5).
*   **Unknown event types** (a robot newer than robot-link) are stored as
    `unrecognized`, so the record shows something happened; the type's
    number is logged once per robot and type. Type 0 (unspecified) is stored
    as `unspecified`.
*   **Indexes:** `(tenant_id, robot_id, time)` for reads per robot, and
    `(tenant_id, robot_id, event_id)` for the copy lookup (Technical Plan §4).
    There is no unique key: TimescaleDB requires the time column in one, and
    a copy's time can differ from the original's.

### 3. Time and order

*   **Happened time (F46-D2):** `time = received_at − age_ms`, computed in
    robot-link with the same rule as stored positions (`telemetry.ts`).
    `received_at` is robot-link's clock when the Envelope was read. Positions
    and events are therefore on one clock; F-45's state rows use the
    database's insert time, a few milliseconds to about 15 s apart (F-45
    Technical Plan §3).
*   **Previous-boot events:** `time = received_at` and
    `from_previous_boot = true`. Their real time is unknown and earlier.
*   **Order:** a robot's events are read by `time`, then `received_at`, then
    `received_seq`, except previous-boot rows. They have no real time: a
    reader places them by arrival among the rows of the same replay (same
    connection, by `received_seq`), before the first current-boot row of that
    replay, as `events.proto` orders them by their position in the replay
    (author's decision in the design review). Replayed events arrive oldest
    first, so `received_seq` keeps their order.
*   **Age limit:** the shim keeps an event 24 h after storing it, but ages it
    by the robot status it came from, so an age can reach just under 7 days,
    the agent's age limit (Terms, "Age"). An age over 7 days is not expected.
    Such an event is stored with its computed time and logged
    (`robot_link.event.old`); it is not rejected, because the robot's report
    is all there is, but a copy of it may escape the lookup (§4).

### 4. Copies

*   **The lookup (F46-D3):** `recordEvent` runs one `INSERT … SELECT … WHERE
    NOT EXISTS` a row of the same tenant, robot and `event_id` with `time`
    from 8 days before the new row's `received_at` up to that `received_at`.
*   **Why 8 days:** the original row's `time` is at most its age before its
    own `received_at` (under 7 days, §3), and a copy arrives at most 24 h
    after the original (the shim keeps events 24 h after storing them). So
    every copy finds its original within 8 days before the copy's
    `received_at`. The time bound lets TimescaleDB read only the eight or
    nine daily chunks it covers, through the index; the chain-step
    measurement covers the cost.
*   **No race:** one robot's events run one at a time in its `DbEvents` chain,
    in one robot-link process (Non-Goals), so no two copies are checked at
    once.
*   **A copy found** writes nothing and counts `events_duplicate`. It leaves
    the gap memory as it was (Technical Plan §5): a copy re-offered after a
    restart does not clear the gap mark the next new event should carry.

### 5. Gaps and coverage

*   **Gap memory (F46-D4):** per robot, in `DbEvents`: whether the robot's
    next stored event must carry `gap_before`. It is set for every robot when
    robot-link starts (empty memory means "gap due"), and set again after a
    failed event write and after an event dropped for an invalid `event_id`.
    Only an inserted row clears it; a copy found does not.
*   **The rule:** a row has `gap_before = true` exactly when a gap was due for
    its robot.
#### Coverage rules for readers

1.  Events are recorded from F-46's release; a robot's first row is a gap
    row.
2.  Before a gap row, back to the robot's previous row **in arrival order**
    (`received_at`, `received_seq`), events may be missing; the missing
    events could have happened at any time before the gap row arrived.
    Outside such spans, every event robot-link received with a valid
    `event_id` is stored once.
3.  Events robot-link never received (the robot never sent them, or dropped
    them from its own buffer after 24 h) leave no mark: the record cannot
    know about them.
4.  A `from_previous_boot` row happened at an unknown time before its
    `time`; a reader orders it by arrival within its replay (`received_seq`),
    before the current-boot rows of that replay (§3).

### 6. Writes and failure

*   **One transaction per event,** started with `SET LOCAL statement_timeout =
    '2s'`, holding only the insert. A timeout or any other failure is a failed
    write: counted (`events_dropped`), logged as a warning
    (`robot_link.event.dropped`, with the robot, tenant, event type and error
    code, never the robot's text), and the robot's gap is due again.
*   **Never waits on or blocks other writes (Goal 5):** the event write runs
    in its own chain and its own transaction; a failure touches no presence
    or state-change row and does not close the stream.
*   **A replay burst** (up to a day of events after a long outage) queues in
    the robot's chain and is written one event at a time. Each robot's chain
    has at most one event write waiting for robot-link's six pool
    connections, so after a fleet-wide reconnect a presence write waits
    behind about (replaying robots ÷ 6) event writes. The build measures a
    fleet-wide replay with a stop rule; if it fails, at most two event writes
    run at once across robots (Verification Plan, measurement 3). The chain
    is not capped, as `DbPresence`'s is not: it grows only while the
    database fails, at the live event rate.
*   **Graceful stop:** robot-link drains `DbEvents` with the other writers
    (`link.close()`, then `commands.drain()`, then presence and events
    drained together).
    Writes cut off by the stop deadline are lost, and the restart makes every
    robot's next stored event a gap row.

### 7. Roles, security, size and retention

*   **Row-level security:** forced, with the same `tenant_isolation` policy as
    every tenant table; `humanagi_robot_link_rw` gets INSERT and SELECT
    (the copy lookup reads the table); `humanagi_tenant_rw` gets SELECT. No
    role gets UPDATE or DELETE, and an append-only trigger
    (`app.maps_append_only()`, as F-45) refuses them.
*   **Rate:** most event types coincide with a state change: a mission
    starting or finishing with the run and mission result, a waypoint reached
    with progress, an error raised or cleared with the error, and
    `capture_done` with an activity change in the simulator.
    `waypoint_skipped` and `arrived` have none. F-45's rows also hold changes
    without an event (activity, connected, paused, gap rows), so the
    state-change rate is an expected upper bound, measured by the build.
*   **Size:** at the state-change rate (about 220 rows per robot per hour in
    the dev fleet, F-45's build notes, an upper bound rather than a
    forecast), 200 robots and 92 days give about 97 million rows. F-45
    measured 369 bytes a row with its index and chunk overhead for a narrower
    row. This row has more text and a second index, so expect more than
    36 GB; the build measures it (Goal 8).
*   **Not compressed:** TimescaleDB refuses compression on tables with
    row-level security (F-08 spike A).
*   **Retention (F46-D5):** `app.robot_link_prune_telemetry()` drops this
    table's chunks that ended more than 90 days ago too, from robot-link's
    daily job, so rows are kept 90–92 days. A "Note from F-46" on ADR-0052
    extends its exception to this table.

### 8. Observability

*   Counters: `events_written`, `events_gap` (rows stored with `gap_before
    = true`), `events_duplicate`, `events_dropped`, `events_invalid`, beside
    the existing per-stream body counts.
*   Warning logs: `robot_link.event.dropped` (a failed write),
    `robot_link.event.invalid` (an empty or over-long `event_id`),
    `robot_link.event.old` (an age over 7 days); info, once per robot and
    type: `robot_link.event.unrecognized`.

### 9. Rollout and version skew

*   The migration runs first, then robot-link. An older robot-link ignores
    the table and keeps counting and dropping events; a newer one needs it,
    as for any robot-link migration. Robots and the shim do not change.

### 10. Documents changed by this design

*   ADR-0052: a "Note from F-46" section, and F-46 on its "Amended by" line.
*   ADR-0037 and ADR-0044: a "Note from F-46" each, as F-45 added: robot-link
    may also read this table, and `recordEvent` is a fourth unaudited write.
*   CLAUDE.md and the architecture document: a `RobotEvent` data-model row,
    the hypertable sentence and NFR-06 extended to robot events; the claude.ai
    original of the architecture document gets the same edits.
*   F-08's design: a note that F-46 stores events, which F-08 left out.
*   `docs/backlog.md`: the F-46 entry, before F-14b; F-14b's entry gains
    "reads `app.robot_events` (F-46)" with this design's inputs to F-14b:
    read a node only on `waypoint_reached` and `waypoint_skipped`; don't show
    "reached" until the team confirms the node is the one reached; show gap
    rows as "may be missing" over spans in arrival order; order previous-boot
    rows by arrival within their replay.

## Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| The shim sends node 0 on events without a node, so a reader could take it as a real node | Stored as sent; listed as an input to ask the team for (Open Questions); an input to F-14b: read a node only on `waypoint_reached` and `waypoint_skipped` |
| The node on `waypoint_reached` may be the target, not the node reached | Stored as sent; F-14b must not show "reached" until the team confirms (Open Questions) |
| A fleet-wide replay makes presence and command writes wait for the shared database pool | One event write per robot at a time; measured fleet-wide with a 5 ms p95 stop rule; fallback: at most two event writes at once across robots |
| The copy lookup adds a read to every write | An index on `(tenant_id, robot_id, event_id)` over eight or nine chunks; the chain step is measured before release with the same 5 ms p95 limit as F-45 |
| A gap is marked after every restart even when nothing was lost | Accepted: the mark says "may be missing", which is true after a restart; an input to F-14b: show it as such |
| Robot-written text is stored in a tenant table | Byte limits checked in the table and cut in robot-link (§2); never logged (§6); forced row-level security and append-only (§7) |
| A robot sends no further event after a failed write, so no gap row appears | As F-45: the gap shows on the robot's next stored event; until then the record says nothing after its last row |

## Alternatives Considered

Two alternatives, marked "Not put to the author", fail on a mechanism the
design cannot change. "Retry the write in memory" was decided by the author
in the design review. The others were put to the author at the decision gates
on 2026-12-24.

### Where events are stored (F46-D1)

*   **Event rows in `app.robot_state_changes`, with a kind column.** One stream
    for F-14b to read, with no merge. Rejected by author: F-45's contract says
    each row is a full state that holds until the next row, `changed` is never
    empty, and every row is dated by insert time. An event row breaks all
    three. F-45's checks, writer and coverage rules would have to be reopened,
    and a reader that applies F-45's rules to an event row gets a wrong state.
*   **A generic table with typed key columns and the rest of the `Event` as
    JSON.** A field that F-18 or F-19 adds later would need no migration.
    Rejected by author: the checks on robot-written text would be weaker, and
    F-14b could not read by node through an index. With the chosen table, a new
    event type still needs no migration, because `type` is text with a pattern
    check, so JSON would only save an additive migration per new field.

### Which time an event is dated by (F46-D2)

*   **Insert time, as F-45 dates state rows, with `age_ms` stored beside it.**
    One clock for events and state rows, and no age arithmetic in the write.
    Rejected by author: an event replayed after an outage would sit at its
    arrival, a day or more after it happened, unless every reader subtracted the
    age itself. A reader that forgets shows waypoints hours late.
*   **Both times: partitioned and pruned by insert time, with a happened-time
    column.** Each reader picks its clock. Rejected by author: two times to keep
    apart, and every read by happened time would have to widen its
    insert-time window by up to 8 days to find replays. A reader that does
    not widen it misses late events without any sign.

### How copies are kept out (F46-D3)

*   **Recent event IDs kept in robot-link's memory.** No extra read per write.
    Rejected by author: the memory is empty after every robot-link start, and a
    start is when robots reconnect and re-offer events. Copies would be stored
    after every restart and crash, which fails Goal 2.
*   **Store every copy and let readers take one row per `event_id`.** No read
    before the insert. Rejected by author: Goal 2 becomes a rule that every
    reader (F-14b, F-18, F-23, exports) must remember, and any count is wrong in
    a reader that forgets.
*   **A unique key on the robot and `event_id`, with `ON CONFLICT DO
    NOTHING`.** Not put to the author. A unique index on a TimescaleDB
    hypertable must include the partitioning column `time`, and two copies of
    one event get happened times a few milliseconds apart, because each is
    dated by its own receive time minus its own age. The key would not see them
    as the same event.

### What happens when an event write fails (F46-D4)

*   **Close the robot's stream so the robot re-offers the event.** The robot
    re-offers events sent in the last 30 s after a link drop, and the lookup
    finds any copy, so loss would be prevented rather than marked, except for a
    write cut off by a crash. Rejected by author: during a database outage every
    robot that sends an event would be disconnected and would reconnect in a
    loop. [ADR-0045](../adr/0045-robot-link-database-outage.md) exists so that a
    database outage neither drops the fleet nor causes a reconnect storm; this
    alternative would bring back both, and cut commands while it lasts.
*   **Count and log the failure, nothing more.** No per-robot memory. Rejected
    by author: readers could not tell a missing waypoint from one never sent,
    because F-45's gap rows mark only lost state rows. Goal 4 would be dropped.
*   **Retry the write in memory.** robot-link still holds the event when its
    write fails; it could retry, a few times over seconds or with backoff
    until the database returns, and the copy lookup would make a retry after
    a commit harmless. Rejected by author (design review, 2026-12-24): the
    gap mark meets Goal 4, and ADR-0045 treats a database outage as degraded
    operation; a retry would delay the robot's later events and add load when
    the database returns.
*   **Acknowledge each event, so the robot resends until it is stored.** Not put
    to the author. It changes the robot protocol and the shim, which is a
    Non-Goal: F-46 must work with robots as they are today.

### How retention is recorded (F46-D5)

*   **A new ADR-0053 for the events table and its retention.** Each table's
    record would stand alone. Rejected by author: the reasoning is the same as
    ADR-0052's, so the 90-day exception would be split over two records without
    new reasoning, and the ADR index and the drift check would gain an entry.

## Detailed Implementation Plan

Three phases, as in F-45, each ending with its gate. No production code before
the design is approved. Every test fixture is synthetic (CLAUDE.md §5.2).

### Phase P1: documents

Gate: `pnpm check:docs`. Items 5 and 6 were done at approval.

#### 1. `docs/adr/0052-robot-state-changes.md` (Modify)

*   **What:**
    *   a header line **Amended by:** F-46 (`app.robot_events`, <merge date>;
        see the note below), after "Written in";
    *   a section `## Note from F-46 (<merge date>)` before `## References`:
        F-46 (link to its design) adds `app.robot_events`, one row per robot
        event, written by robot-link. The 90-day exception, the reason it is
        not compressed (row-level security) and the daily prune apply to it
        unchanged; `app.robot_link_prune_telemetry()` now drops old chunks of
        three tables. Unlike state rows, events are dated by when they
        happened (receive time minus age; receive time for previous-boot
        events), so the prune drops them by that time.
*   **Why:** F46-D5.

#### 2. `docs/adr/0037-database-roles-and-tenant-context.md`, `docs/adr/0044-shared-database-package.md` (Modify)

*   **What:**
    *   both ADRs append "F-46 (ADR-0052 note, `app.robot_events`, <merge
        date>; see the note below)" to their existing "Amended by" line;
    *   ADR-0037: a `## Note from F-46 (<merge date>)` before
        `## References`: a fifth tenant
        table whose policy names `humanagi_robot_link_rw` (after
        `robot_presence`, `commands`, `telemetry_samples` and
        `robot_state_changes`). Unlike `telemetry_samples` and
        `robot_state_changes`, the role may also SELECT from it, for the copy
        lookup; row-level security limits the read to the robot's tenant;
    *   ADR-0044: a `## Note from F-46 (<merge date>)` before
        `## References`: `recordEvent`
        in `src/robot-link.ts`, a fourth named unaudited write for robot-link,
        with the same fixed reason ("robot telemetry and presence"), which
        covers events as robot telemetry.
*   **Why:** robot-link's grants and the shared package's writes are recorded
    in these ADRs; F-45 noted both for the same kind of change.

#### 3. `CLAUDE.md`, `docs/architecture/architecture-design.md` (Modify)

*   **What, in both files:** a data-model row after `RobotStateChange`:

    ```markdown
    | RobotEvent *(hypertable)* | time (happened), received time and order, previous-boot mark, site, event ID, type, run, node ID and name, capture ID, reason, gap mark | Robot |
    ```

Each quoted fragment below replaces the matching text in place; the rest of
the sentence or row is unchanged.

*   **What, in `CLAUDE.md` only:**
    *   §15, the hypertable sentence: "…except telemetry samples, robot state
        changes and robot events, kept 90 days and not compressed
        (ADR-0052)…";
    *   §19, NFR-06: "Retention per license tier (default 12 months, 10 TB);
        telemetry samples, robot state changes and robot events 90 days
        (ADR-0052)";
    *   the ADR list in "Reference material": "; F-46 noted ADR-0052,
        ADR-0037 and ADR-0044" after "…in F-45, which also noted ADR-0037 and
        ADR-0044".
*   **What, in the architecture document only:**
    *   the "Hypertables" paragraph: "Telemetry samples, robot state changes
        and robot events are exceptions: kept 90 days and not compressed…";
    *   the NFR-06 row's third column: "Per license tier; default 12 months
        and 10 TB; telemetry samples, robot state changes and robot events 90
        days (ADR-0052)".
*   **Why:** the two files must stay identical where they overlap (CLAUDE.md,
    top). `pnpm check:docs` compares entity names and NFR IDs; the row text,
    the retention exception and the NFR-06 value are compared by reading both,
    as in F-45.
*   **Manual:** the author applies the architecture document's edits to its
    claude.ai original, or approves Claude applying them.

#### 4. `docs/designs/F-08-robot-link.md` (Modify)

*   **What:** a `## Note from F-46 (<merge date>)` after `## Build notes`
    and before `## Review history`: events, which F-08 counted
    and dropped (R9, Non-Goals), are stored from F-46 on in
    `app.robot_events`; they are still not published live and still not
    acknowledged.
*   **Why:** a reader of F-08 must not conclude that events are lost.

#### 5. `docs/backlog.md` (Modify; done at approval, 2026-12-25)

*   **What:**
    *   this entry after F-45 and before F-14b:

        ```markdown
        ### F-46 Robot event recording — Full — approved
        Implements: data model (robot events for F-14b, F-18, F-19, F-23); NFR-06 exception (ADR-0052 note). Design: [`docs/designs/F-46-robot-event-recording.md`](designs/F-46-robot-event-recording.md).
        Depends on: F-08, F-41, F-45. Inputs: none.
        - robot-link stores every robot `Event` in an append-only `app.robot_events`, one row per event, dated by when it happened (receive time minus age; receive time for previous-boot events, which are marked).
        - Outside the spans before gap rows (Technical Plan §5), every event robot-link receives with a valid `event_id` is stored once: copies are not stored again (an 8-day lookup, Technical Plan §4).
        - A failed write, an invalid `event_id`, and every robot-link start mark the robot's next stored event as a gap.
        - Event writes run in their own per-robot chain and never wait on presence or command writes; they share robot-link's database pool, and the presence chain step rises by at most 5 ms at p95, in steady running and during a fleet-wide replay.
        - Kept 90 days with the stored positions and state changes; row-level security; cross-tenant and fail-closed tests.
        ```

    *   F-14b's entry: its line becomes "Depends on: F-14a, F-45, F-46.
        Inputs: 5.", and a bullet after the status-timeline bullet: "Robot
        events: reads `app.robot_events` (F-46), following its inputs to
        F-14b: read a node only on `waypoint_reached` and `waypoint_skipped`;
        don't show 'reached' until the team confirms the node is the one
        reached; show gaps as 'may be missing' over spans in arrival order;
        order previous-boot rows by arrival within their replay.";
    *   the out-of-order note near the top of the backlog: "F-45 comes before
        F-14b" is replaced by "F-45 and F-46 come before F-14b".
*   **Why:** the backlog is the build order (CLAUDE.md §5.1).

#### 6. `docs/designs/F-46-robot-event-recording.md`, `docs/designs/README.md` (Modify; done at approval, 2026-12-25)

*   **What:** set Status to "Approved (<merge date>)" in this design and in its
    row of `docs/designs/README.md`.
*   **Why:** CLAUDE.md §5.1 step 4.

### Phase P2: database and `packages/db`

Gate: `pnpm check:migrations`, `pnpm lint`, `pnpm typecheck`, `pnpm test`,
`pnpm test:db`. At the start of P2, set F-46 to `building` in
`docs/backlog.md`.

#### 7. `db/migrations/20261231200000_robot_events.sql` (Create)

The timestamp sorts after `20261231100000_robot_state_changes.sql`, which is
the model for this file.

*   **Header comment:** what the table records; dated by happened time; pruned
    with telemetry and state changes at 90 days; not compressed (row-level
    security; F-08 spike A); robot-link may read it for the copy lookup.
*   **Shape:** `-- migrate:up` under `SET LOCAL ROLE humanagi_owner;` ending
    with `RESET ROLE;`, and the forward-only `-- migrate:down` marker.
*   **The table:** `CREATE TABLE app.robot_events` with the columns of
    Technical Plan §2, and inline:
    *   `CHECK (time <= received_at)`;
    *   `CHECK (NOT from_previous_boot OR time = received_at)`;
    *   `CHECK (received_seq >= 0)`;
    *   `CHECK (type ~ '^[a-z_]{1,32}$')`;
    *   `CHECK (octet_length(event_id) BETWEEN 1 AND 64)`;
    *   for `run_id` and `capture_id`: `octet_length(x) BETWEEN 1 AND 64`;
        for `node_name` and `reason`: `BETWEEN 1 AND 256` (a null passes;
        robot-link writes empty text as null, and the check rejects an empty
        string);
    *   `FOREIGN KEY (tenant_id, robot_id) REFERENCES app.robots (tenant_id,
        id)`; no unique key (Technical Plan §2).
*   **Hypertable:** `SELECT public.create_hypertable('app.robot_events',
    by_range('time', INTERVAL '1 day'));`; no compression, no TimescaleDB jobs.
*   **Indexes:** `robot_events_robot_time ON app.robot_events (tenant_id,
    robot_id, time)` and `robot_events_robot_event ON app.robot_events
    (tenant_id, robot_id, event_id)`.
*   **Security:**
    *   `ENABLE` and `FORCE ROW LEVEL SECURITY`; policy `tenant_isolation` for
        `humanagi_robot_link_rw`, `humanagi_tenant_rw` and `humanagi_owner`,
        written as on `robot_state_changes`;
    *   `GRANT INSERT, SELECT` to `humanagi_robot_link_rw`; `GRANT SELECT` to
        `humanagi_tenant_rw`;
    *   `CREATE TRIGGER robot_events_append_only BEFORE UPDATE OR DELETE ON
        app.robot_events FOR EACH ROW EXECUTE FUNCTION app.maps_append_only();`
        (the shared append-only function, named for its first table, as F-45
        uses it).
*   **The prune function:** `CREATE OR REPLACE FUNCTION
    app.robot_link_prune_telemetry()` restating every attribute of F-45's
    version (`RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET
    search_path = pg_catalog, app, pg_temp`); the body returns the sum of
    three `drop_chunks` counts, `older_than => INTERVAL '90 days'`, for
    `telemetry_samples`, `robot_state_changes` and `robot_events`. `COMMENT ON
    FUNCTION` names the three tables.

#### 8. `packages/db/src/robot-link.ts`, `robot-link.test.ts`, `index.ts` (Modify)

*   **`EventRow`** (new type): `robotId: string`, `siteId: string | null`,
    `time: Date`, `receivedAt: Date`, `receivedSeq: bigint`,
    `fromPreviousBoot: boolean`, `eventId: string`, `type: string`, `runId:
    string | null`, `nodeId: number | null`, `nodeName: string | null`,
    `captureId: string | null`, `reason: string | null`, `gapBefore: boolean`.
*   **`COPY_WINDOW`** (new constant): `'8 days'` (Technical Plan §4).
*   **`recordEvent(core, tenantId, row, options): Promise<"inserted" |
    "duplicate">`** (new):
    *   `options`: `{ requestId: string }` (`robot-link:<connection id>`);
    *   one `core.tx` in robot-link's tenant role with the existing
        `UNAUDITED` reason; first statement `SET LOCAL statement_timeout =
        '2s'`;
    *   then one statement, `EVENT_SQL`:

        ```sql
        INSERT INTO app.robot_events (tenant_id, robot_id, site_id, time,
          received_at, received_seq, from_previous_boot, event_id, type,
          run_id, node_id, node_name, capture_id, reason, gap_before)
        SELECT $1::uuid, $2::uuid, $3::uuid, $4::timestamptz,
          $5::timestamptz, $6::bigint, $7::boolean, $8::text, $9::text,
          $10::text, $11::integer, $12::text, $13::text, $14::text,
          $15::boolean
        WHERE NOT EXISTS (
          SELECT 1 FROM app.robot_events
           WHERE tenant_id = $1::uuid AND robot_id = $2::uuid
             AND event_id = $8::text
             AND time >= $5::timestamptz - INTERVAL '8 days'
             AND time <= $5::timestamptz)
        RETURNING 1
        ```

        The interval is written from `COPY_WINDOW`; `received_seq` is passed
        as a decimal string. `query()` in `core.tx` returns rows only
        (`packages/db/src/audited-tx.ts`), so `RETURNING 1` is how the caller
        learns whether a row was written; the lookup and `RETURNING` need
        SELECT on the table, which item 7 grants;
    *   it resolves `"inserted"` when the statement returns one row and
        `"duplicate"` when it returns none; errors are wrapped by `wrap()`
        into `DbError`.
*   **Exports from `index.ts`:** `recordEvent`, `COPY_WINDOW` and the type
    `EventRow`.
*   **`pruneTelemetry`'s doc comment:** "Drops telemetry, state-change and
    event chunks older than 90 days"; the file header lists the unaudited
    writes: presence, telemetry, state changes and events.
*   **`robot-link.test.ts`** (with the `recordingCore` fake from F-45):
    *   `recordEvent` → `SET LOCAL statement_timeout = '2s'`, then one
        statement containing `WHERE NOT EXISTS`, `INTERVAL '8 days'` and
        `RETURNING 1`, with 15 params in column order and `received_seq` as a
        string;
    *   `respond` returns `[{}]` → `"inserted"`; `[]` → `"duplicate"`;
    *   the statement throws → it rejects with `DbError`.

#### 9. Database tests (Modify)

*   **`services/api/test/db/robot-link-db.int.test.ts`,** through robot-link's
    login unless stated otherwise, with synthetic event IDs:
    *   **Stored:** `recordEvent` with every column set → `"inserted"`; the
        row reads back as given.
    *   **A copy:** the same `event_id` again, with `received_at` 1 h later and
        `time` 10 ms different → `"duplicate"`; one row.
    *   **An old copy:** as superuser, a row with `time` 6 days before the next
        call's `received_at`; `recordEvent` with the same `event_id` →
        `"duplicate"`.
    *   **Outside the window:** as superuser, a row with `time` 9 days before
        the next call's `received_at`; `recordEvent` with the same `event_id`
        → `"inserted"`; two rows.
    *   **Another robot:** the same `event_id` for a second robot of the same
        tenant → `"inserted"`.
    *   **A failure and the timeout:** F-45's `withTrigger` moves to file scope
        as `withTrigger(fnBody, body, table = "app.robot_state_changes")`; the
        table parameter replaces the table in both the CREATE and the DROP. The
        F-46 cases go in a new `describe("events (F-46)")` and pass
        `app.robot_events` (the schema stays `f45_test`, a test detail the
        catalog checks ignore). A raising trigger → `recordEvent` rejects, no
        row; `pg_sleep(3)` → SQLSTATE 57014, no row.
    *   **The checks,** as superuser, direct INSERTs → each 23514: `time`
        after `received_at`; a previous-boot row with `time <> received_at`;
        `type = 'Waypoint'`; an empty `event_id`; a 65-byte `event_id`; a
        257-byte `reason`; an empty `run_id`.
    *   **Append-only:** as superuser, UPDATE and DELETE on a seeded row →
        P0001 with hint `humanagi:immutable`. As robot-link's role, UPDATE and
        DELETE → 42501.
    *   **Cross-tenant:** under tenant A, `recordEvent` for tenant B's robot
        → 23503; a direct INSERT with tenant B's `tenant_id` → 42501; under
        tenant A, `SELECT` from the table sees none of tenant B's seeded rows,
        and an event with tenant B's `event_id` under tenant A's robot is
        `"inserted"`.
*   **`services/api/test/db/telemetry.int.test.ts`:** rows 100 days and 1
    day old in `robot_events` too, with the row builder's values and `time`
    and `received_at` set to the test's times; after the
    prune the old rows of all three tables are gone, the recent ones remain,
    and the return value is at least 3. The test's title says "of the three
    tables".
*   **`services/api/test/db/fixtures/synthetic/tenants.ts`:**
    `rowBuilders.robot_events` (an INSERT of `tenant_id, robot_id, site_id,
    time, received_at, received_seq, from_previous_boot, event_id, type,
    gap_before` with the robot's site, `now(), now(), 1, false,
    gen_random_uuid()::text, 'mission_started', false`, with the same
    comment as the other robot-link builders: api's tenant role is refused
    with 42501), and
    `seedEvents(superuser, seed)`: one row per tenant (A and B), matching
    `seedStateChanges`.
*   **`services/api/test/db/cross-tenant.int.test.ts`:** `KEY.robot_events =
    "robot_id"`; the table in `NO_UPDATE` and `NO_DELETE`; `seedEvents` in
    `beforeEach`.
*   **`services/api/test/db/catalog.int.test.ts`:**
    *   `ROBOT_LINK_TABLES` gains `robot_events`;
    *   its grants are exactly `INSERT` and `SELECT` to
        `humanagi_robot_link_rw` and `SELECT` to `humanagi_tenant_rw`;
    *   it is a hypertable with 1-day chunks and no jobs, and both indexes
        exist.
*   **`services/api/test/db/fail-closed.int.test.ts`:** `HYPERTABLES` gains
    `robot_events`; the hypertable test calls `seedEvents` beside
    `seedTelemetry` and `seedStateChanges`, and both its raise loop and its
    "empty returns nothing" check iterate over the three hypertables. Its
    title stays "raises tenant context not set on the hypertables once they
    have rows".

### Phase P3: robot-link

Gate: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:link`. When the
gate passes and the definition of done is met, set F-46 to `done` and add a
`## Build notes` section with the measurements and departures from the plan.

#### 10. `services/robot-link/src/events.ts`, `events.test.ts` (Create)

*   **`EVENT_LIMITS`:** `{ eventId: 64, runId: 64, nodeName: 256, captureId:
    64, reason: 256 }` (bytes, the protocol's).
*   **`OLD_AGE_MS`:** 7 days, the agent's age limit (Technical Plan §3).
*   **`eventTypeName(type: EventType): string`:** `eventTypeToJSON(type)`
    with the `EVENT_TYPE_` prefix removed, in lower case; `"unrecognized"`
    when it returns `UNRECOGNIZED` (a value this robot-link does not know).
    Type 0 becomes `"unspecified"` (Technical Plan §2).
*   **`eventRow(target, event, receivedAt, seq): Omit<EventRow, "gapBefore"> |
    null`** (pure): `null` when `eventId` is empty or over 64 bytes.
    Otherwise:
    *   `eventId` as sent; `type: eventTypeName(event.type)`; `receivedAt` as
        given; `receivedSeq: seq`; `fromPreviousBoot: event.fromPreviousBoot`;
    *   `time`: `receivedAt` for a previous-boot event; else `new
        Date(receivedAt.getTime() - event.ageMs)`;
    *   text fields: empty → null; over the limit → `cutUtf8(text, limit)`;
    *   `nodeId`: -1 → null, any other value as sent;
    *   `siteId`, `robotId` from the target.
*   **`EventSink`** (interface): `received(target: PresenceTarget, event:
    Event, receivedAt: Date, seq: bigint): void`.
*   **`DbEvents implements EventSink`:** `constructor(core, stats, log:
    Pick<Logger, "info" | "warn">)`.
    *   **State:** `pending: Map<robotId, Promise<void>>` (as `DbPresence`);
        `recorded: Set<robotId>`, the robots with a stored row since the last
        start, failure or invalid event (a robot not in it has a gap due); and
        `loggedTypes: Set<string>` of keys `robotId:<type number>` already
        logged as unrecognized, kept for the life of the process.
    *   **`received`:** builds the row with `eventRow`. On `null`:
        `recorded.delete(robotId)`, `events_invalid`, a
        `robot_link.event.invalid` warning with robot, tenant and the ID's
        byte length; return. If the type is `"unrecognized"` and
        `robotId:<number>` is not in `loggedTypes`: add it and log
        `robot_link.event.unrecognized` (info) with robot, tenant and the
        number. If `ageMs > OLD_AGE_MS` and not previous-boot: a
        `robot_link.event.old` warning with robot, tenant, type and age. Then
        it chains a step on the robot's promise and returns at once.
    *   **The step:** `gapBefore = !recorded.has(robotId)`; `recordEvent`.
        On `"inserted"`: `recorded.add`, `events_written`, and `events_gap`
        when `gapBefore`. On `"duplicate"`: `events_duplicate`; `recorded`
        untouched. On a rejection: `recorded.delete`, `events_dropped`, a
        `robot_link.event.dropped` warning with robot, tenant, type and
        `code` only: never `err`, whose detail can hold the row's text, and
        never the robot's text.
    *   **`drain()`:** as `DbPresence.drain()`.
    *   The chain is not capped, as `DbPresence`'s is not (Technical Plan
        §6).
    *   **Accepted failures,** each a failed write (dropped, with a gap), as
        for presence today: a NUL character in robot text (PostgreSQL refuses
        it, 22021), and a `seq` of 2^63 or more (22003; sequences start at 1
        per connection, so it is not expected).
*   **Tests** (fake core, setup → expected):
    *   the first event → `gap_before = true`; `events_written` 1,
        `events_gap` 1; a second → `false`;
    *   an age of 1,500 ms → `time` is `receivedAt` minus 1.5 s; a
        previous-boot event with an age → `time = receivedAt`;
    *   an empty `eventId`, and a 65-byte one → no write; `events_invalid` 2;
        a valid event after an invalid one → `gap_before = true`;
    *   a 300-byte reason with a multi-byte character at the cut → stored cut
        at 256 bytes on a character boundary; `node_name`, `run_id` and
        `capture_id` over their limits → cut at 256, 64 and 64 bytes; a
        64-byte `event_id` → written;
    *   a failed write → the warning object has `code` and no `err` and no
        robot text;
    *   `nodeId` -1 → null; 0 → 0; empty strings → null;
    *   type 9 → `"unrecognized"`; type 0 → `"unspecified"`; type 2 →
        `"waypoint_reached"`; two type-9 events of one robot → both written,
        one `robot_link.event.unrecognized` line;
    *   a failed write, then an event → the second has `gap_before = true`;
        `events_dropped` 1;
    *   a fresh `DbEvents`, a `"duplicate"`, then an insert → the insert has
        `gap_before = true` (a copy does not clear the gap);
    *   two events of one robot with the first held → the second waits;
        another robot's event does not;
    *   an age over 7 days → logged as old and written; an age of 3 days →
        not logged;
    *   `drain()` resolves only after a held write finishes.

#### 11. `services/robot-link/src/connection.ts`, `connection.test.ts` (Modify)

*   **What:**
    *   `ConnectionDeps` gains `events: EventSink`;
    *   the event branch becomes a single hand-off: `if (envelope.event) {
        this.deps.events.received(this.target, envelope.event, now,
        envelope.seq); return; }`, where `now` is `this.deps.now?.() ?? new
        Date()`, taken when the Envelope is read. There is no Hello gate, as
        for snapshots: the target comes from the client certificate;
    *   the mission inventory is still only counted; the branch's comment
        cites F-46;
    *   the file's header comment: events are stored (F-46).
*   **Tests:** the existing fakes gain a recording `events` sink. Cases: an
    event → handed over once with the fake `now()` and the Envelope's `seq`;
    an inventory → nothing handed over.
*   **Why:** robot-link stops dropping events (Technical Plan §1).

#### 12. `services/robot-link/src/server.ts`, `server.test.ts` (Modify)

*   **What:** `LinkServerDeps` gains `events: EventSink`, passed to each
    `Connection`.
*   **Tests:** the deps gain a recording sink; a new test: a `SimRobot` that
    calls `latchError(...)` → the sink receives an `EVENT_TYPE_ERROR_RAISED`.
*   **Why:** each connection must be able to hand its events to `DbEvents`
    (Technical Plan §1); the test checks that a real stream hands events to
    the sink (CUJ 1's storing and dating are covered by item 14, case 1).

#### 13. `services/robot-link/src/main.ts` (Modify)

*   **What:**
    *   `const events = new DbEvents(core, stats, log)`, passed to the link
        server;
    *   `stop()`: after `await commands.drain()`, `await
        Promise.all([presence.drain(), events.drain()])`, inside the existing
        8 s deadline; the rest unchanged;
    *   the daily prune's log message: "old telemetry, state changes and
        events dropped"; the retention comment above it: "telemetry, state
        changes and events older than 90 days"; the file header's list of
        what robot-link does gains "stores robot events (F-46)".
*   **Why:** the graceful stop drains events with presence before the pool
    closes (Technical Plan §6).

#### 14. Link tests (Create / Modify)

*   **`services/api/test/link/support.ts` (Modify):** `eventRows(superuser,
    robotId)` returns `{ time; receivedAt; fromPreviousBoot; eventId; type;
    gapBefore }[]` ordered by `time, received_at, received_seq`; and
    `sentEventIds(sim, since)`: the `event_id`s in `sim.transcript` sent
    after an index, in order.
*   **`services/api/test/link/events.link.test.ts` (Create),** with
    `seedFleet` and `simRobot`, waiting with `until(...)` for each expected
    row; the reconnect is the robot online again (`onlineRobots`):
    1.  **Stored once (CUJ 1, with error events standing in for a
        waypoint):** `latchError(...)` then `clearError()` → two
        rows, `error_raised` (`gap_before = true`) then `error_cleared`
        (`false`), each `time` within 1 s of its `received_at`.
    2.  **A re-offered copy (CUJ 3):** right after step 1, `offlineFor(5_000)`.
        The simulator re-offers both events, sent less than 30 s before the
        drop (its replay window). After the reconnect, the transcript shows
        both IDs sent again. The row count per `event_id` (still one) is
        checked after step 3's `error_raised` row has appeared: one robot's
        events are written in order, so the copies were handled before it.
    3.  **Late, in place (CUJ 2):** `offlineFor(10_000)`, then `latchError`
        immediately; after the reconnect, its row has `received_at - time` of
        at least 5 s.
    4.  **Previous boot (CUJ 6):** `offlineFor(10_000)`, then `clearError()`
        and `restart()` during the hold. After the reconnect, the transcript
        shows step 3's `error_raised` sent again, and the row of that
        `error_cleared` event (its ID from the transcript) has
        `from_previous_boot = true` and `time = received_at`; step 3's
        `error_raised`, re-offered as a previous-boot copy, adds no row.
*   **`services/api/test/link/restart.link.test.ts` (Modify, CUJ 5):** the
    test queues a `stop_request` through the API for three robots while
    robot-link is down; robot-link delivers it after the restart, and the
    simulator latches an error and sends `error_raised`.
    *   Before `beforeStop`, each of the three robots runs `latchError(...)`
        then `clearError()`, and the test waits for both event rows (the first
        with `gap_before = true`, the second `false`) and for each robot's
        state-change row that clears the error.
    *   After the restart, the test first waits, for each of the three, for
        the stop request's `error_raised` row with `time > beforeStop`; it has
        `gap_before = true`. Then each of the two pre-stop events still has
        one row (the re-offered copies were not stored).
*   **`services/api/test/link/outage.link.test.ts` (Modify, CUJ 4):**
    *   `robotLinkLogs(stoppedAt)` (the test's ISO timestamp taken just
        before `docker("stop", "postgres")`) has at least one
        `robot_link.event.dropped` line for the dispatched robot: its run is
        accepted before the database stops and ends during the 120 s outage
        (its COMPLETED answer is buffered), so its waypoint and
        mission-finished events arrive inside the outage;
    *   after the database is started again and the robots are online,
        `sims[0].latchError(...)`; its `error_raised` row has `gap_before =
        true`. Not gated on `OUTAGE_MS`, unlike F-45's idle-robot check.

### Verification Plan

*   `pnpm lint`, `pnpm typecheck`, `pnpm check:docs`, `pnpm check:migrations`.
*   `pnpm test`, `pnpm test:db`, `pnpm test:link`.
*   CI: every job green, `robot-link-stack` included.
*   **One-off measurements,** as in F-45's build notes (a mounted `tsx watch`
    robot-link with an uncommitted timing patch, the dev fleet of F-43, 30
    minutes per run), results in the build notes:
    1.  **Presence is not slowed:** the p95 of a recordable presence chain
        step with F-46 against the commit before F-46's P3. **Limit:** a rise
        of at most 5 ms; above it, stop and return the design to review.
    2.  **The event write:** p50, p95 and p99 of `recordEvent`'s duration, for
        information.
    3.  **A fleet-wide replay:** robot-link restarted with the whole dev fleet
        connected. Just before the stop, every robot gets the fleet control
        commands `<robot> error <reason>` then `<robot> clear` (F-43), so each
        re-offers events on reconnecting. Before the stop, a scripted robot is
        held with `<robot> offline 1800` and keeps emitting events while
        held.
        *   **Measured:** the presence chain-step p95 during the replay,
            against measurement 1's baseline; and, for information, the time
            from reconnect to the held robot's last replayed row.
        *   **Limit:** a rise of at most 5 ms. Above it, add
            `EVENT_WRITE_SLOTS = 2` in `events.ts` (a semaphore: at most two
            `recordEvent` calls at once across robots, with a unit test) and
            measure again. If it still exceeds 5 ms, stop and return the
            design to review.
    4.  **Row rate and size:** event rows per robot per hour, and bytes per
        row from `hypertable_size('app.robot_events')` divided by the row
        count. The build notes give the size at 200 robots over 92
        days (Goal 8). **Limit:** at most the state-change rate measured in
        the same run; above it, the author decides whether to keep the design
        or reduce what is stored.
*   **Manual:** the claude.ai edits of plan item 3.

## Build notes

Built in three phases on `develop`: P1 `3f520e2` (documents), P2 `d90b4ae`
(migration, `packages/db`, database tests), P3 `5f71fa3` (robot-link, link
tests). The claude.ai original of the architecture document got plan item 3's
edits on 2026-12-25.

### Checks

*   `pnpm lint`, `pnpm typecheck`, `pnpm check:docs` and
    `pnpm check:migrations` are clean.
*   `pnpm test` passes (`packages/db` 72, robot-link 119, api 508, and the
    other workspaces), `pnpm test:db` 746 of 746, and `pnpm test:link` 23 of
    23. The restart link test reported "200/200 robots had a close row;
    drain 102 ms".
*   CI for `5f71fa3` failed in `robot-link-stack`: the outage test's last
    assertion (see Departures). The corrected test is in the commit with these
    notes.

### Measurements (2026-12-25)

How they were run:

*   As in F-45's build notes, both versions ran in the dev stack's robot-link
    container, which mounts `services/robot-link/src` and `packages/db/src`
    and reloads them with `tsx watch`, with an uncommitted timing patch: an
    info line `f46.chain` with `ms` for each chain step that publishes (connect,
    snapshot changes, close; renewals record nothing), and `f46.event` with
    `ms` and the result for each `recordEvent`. The baseline (run B) is the
    commit before P3: `connection.ts`, `server.ts` and `main.ts` from
    `d90b4ae`. Afterwards every file was restored from `HEAD`.
*   `pnpm test:db` resets the dev database's tenant tables, so the dev tenant
    and the sensor catalogue were gone. The fleet ran on a synthetic test
    tenant by ID, after `pnpm catalogue:import`; 15 of its 16 robots connect.
*   Each run was 30 minutes of dev-fleet traffic, through a control pipe. One
    minute in, the scripted robot SIM-14 was held offline for 1,800 s
    (`SIM-14 offline 1800`); it keeps emitting events while held. At 29.5
    minutes nine unscripted robots raised and cleared an error, so each
    re-offers recent events; at 30 minutes robot-link was restarted
    gracefully, and the 3 minutes after it are the fleet-wide replay. Run B
    did the same, so the replay window has a baseline too.

| Chain step time | Steps | p50 | p95 | p99 |
| --- | --- | --- | --- | --- |
| Baseline (`d90b4ae`), 29.6 min steady | 1,544 | 7.66 ms | 14.60 ms | 27.88 ms |
| F-46, 29.6 min steady | 1,530 | 8.79 ms | 15.45 ms | 40.80 ms |
| Baseline, 3 min after the restart | 69 | 10.53 ms | 50.78 ms | 56.14 ms |
| F-46, 3 min after the restart | 69 | 11.11 ms | 45.02 ms | 49.95 ms |

*   **Measurement 1, presence is not slowed: within the limit.** Steady p95
    rose by 0.85 ms, under the 5 ms limit. Neither run logged a warning or an
    error.
*   **Measurement 2, the event write.** 1,744 writes in the steady window:
    p50 5.06 ms, p95 10.98 ms, p99 14.09 ms. Over the whole run, 1,893
    inserts and 51 copies found.
*   **Measurement 3, the fleet-wide replay: within the limit.** The
    presence p95 in the 3 minutes after the restart was 45.02 ms against the
    baseline's 50.78 ms: the reconnect burst slows presence with or without
    events, and events added nothing measurable. The concurrency limit
    (`EVENT_WRITE_SLOTS`) was not needed. SIM-14 reconnected to the new
    process with 131 events from 29 minutes held offline; the write log shows
    them stored within about 0.1 s, and its first stored event carried the
    gap. After the restart, 162 events were stored and 21 copies found.
*   **Measurement 4, row rate and size: above the Goal 8 limit.** In the
    steady window of run A, the fleet wrote 1,717 event rows against 1,506
    state-change rows: 14% more. That is about 3,500 events an hour, or about
    230 per robot per hour across the 15 robots. By type: `waypoint_reached`
    713, `capture_done` 493, `mission_started` 242, `mission_finished` 240,
    `error_raised` 20, `error_cleared` 9. `capture_done`, 29% of the events,
    matches no state-change field of its own, which is why the rate is above
    the state-change rate (Technical Plan §7 "Rate"). As in F-45, the dev
    fleet's scripts repeat short missions back to back, so this is an upper
    bound rather than a forecast.
*   **Size.** The average stored row is 213 bytes (`pg_column_size`; F-45's
    was 193). `hypertable_size` gives 638 bytes a row, but over only 1,926
    rows in one chunk, so fixed page and index overhead dominates; F-45
    measured 369 bytes on 18,128 rows. Scaling F-45's figure by the row width
    and adding the second index gives about 450 bytes a row, an estimate. At
    230 rows per robot per hour, 200 robots and 92 days: about 102 million
    rows and about 46 GB.
*   **Decision on the Goal 8 limit (2026-12-25, by Claude on the author's
    delegation to finish F-46 without approval gates).** The design is kept:
    the excess is 14%, it comes from one event type that F-14b needs (where
    the robot captured data), and dropping or sampling `capture_done` would
    lose the very facts F-46 exists to keep. The author can reverse this;
    the options would be to stop storing `capture_done` (about 30% fewer
    rows) or to shorten its retention.

### Departures from the plan

*   **The gap for an invalid `event_id` goes through the robot's chain.**
    Plan item 10 cleared the gap memory at once in `received`. A unit test
    showed the gap was lost when an earlier event's write was still queued:
    when that write finished it marked the robot recorded again. The
    clearing now runs as a step in the robot's chain, after the writes
    before it.
*   **Outage link test.** Plan item 14 asserted that the error raised after
    the outage is a gap row. CI showed otherwise: event writes still waiting
    for a pool connection when the database came back succeed (the wait has
    no limit, Technical Plan §6), and the first of them stored after a failed
    write is the gap row. The test now asserts that some event received after
    the database stopped carries the gap, after at least one
    `robot_link.event.dropped` line; the error raised after the outage makes
    sure one is stored.
*   **Connection unit test.** It sets the fake clock with `vi.setSystemTime`
    instead of passing a fixed `now` in the shared helper, which also times
    poses and broke an existing test.
*   **Measurement 3 setup.** Instead of the fleet-control `error` then
    `clear` on every robot and `offline 1800` before the stop, the held robot
    was put offline one minute into the run, so its 30-minute hold ended
    with the restart, and the unscripted robots raised and cleared an error
    (SIM-09 is not started in the scene). The held robot's replay was timed
    from the write log, because `received_at` is the time robot-link read the
    Envelope, not when the row was written.
*   **The dev database reset.** On a database reset by `pnpm test:db`,
    `pnpm dev:fleet` needs a tenant and `pnpm catalogue:import` first (as F-45
    noted for the catalogue).
