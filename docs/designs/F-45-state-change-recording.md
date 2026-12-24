# F-45 State-change recording

*   **Author:** Dragan Stankovski
*   **Status:** Proposed; revised after the fourth review
*   **Date:** 2026-12-24
*   **Backlog item:** F-45 (new; its entry is added to
    [`docs/backlog.md`](../backlog.md) in phase P1), split from F-14b Position
    history by the F-14b brainstorm (2026-12-23) so that recording starts before
    F-14b is designed and built.
*   **Implements:** the data model's robot history (a `RobotStateChange` entity)
    for F-14b's status timeline (screen 03, history); the NFR-06 retention
    exception (ADR-0052).
*   **Depends on:** F-08 (robot-link and presence,
    [design](F-08-robot-link.md)), F-10 (presence v2,
    [design](F-10-fleet-dashboard.md)), F-14a (the site on stored positions,
    [design](F-14a-live-map.md)).
*   **Used by:** F-14b Position history (its status timeline).
*   **Related records:** [CLAUDE.md](../../CLAUDE.md) §15 (data model and
    retention); ADR-0052 (new, written in phase P1).
*   **Review history:** four design reviews on 2026-12-24 (the EGM workflow,
    CLAUDE.md §5.1). The author's decisions are F45-D1 to F45-D11; the other
    changes the reviews required are listed under [Decisions](#decisions),
    "Required by the reviews". The review reports and the F-14b brainstorm notes
    are working files and are not kept in the repository.

--------------------------------------------------------------------------------

## Terms

| Term | Meaning |
| --- | --- |
| robot-link | The service that holds every robot's gRPC stream, writes the robot's current state and publishes live events (F-08). |
| `DbPresence` | robot-link's presence writer (`services/robot-link/src/presence.ts`): one method per kind of write, and the per-robot chain. |
| Presence | One row per robot in `app.robot_presence`: its connection and current state, overwritten on every change. `connected` is a stored column, set by robot-link. |
| Startup reset | `app.robot_link_reset_presence()`, run once when robot-link starts: it sets `connected = false` and clears `online_until` on every presence row, because no stream survives a restart. It changes no other column. |
| Ready stream | A stream whose robot has sent its Hello and its first ClockProbe; only then does robot-link write the connect (F-08, `connection.ts`). |
| Lease renewal | robot-link's write every 30 s that extends `online_until` while a ready stream is open. |
| Snapshot | A robot's `StateSnapshot` message: its full state, sent after every reconnect and whenever it changes. |
| Close | robot-link's presence write when a stream ends: it sets only `connected = false`, `online_until = null` and `last_seen_at` (the time of the close). |
| Move | A robot reassigned to another site while connected (`DbPresence.moved`, F-08 §5). |
| Replaced stream | A robot reconnects while robot-link still holds its old stream; the new stream takes over and the old one is closed without a close write (F-08, `server.ts`). |
| Per-robot chain | `DbPresence`'s queue of one robot's writes (`DbPresence.pending`): each write waits for the robot's previous one. |
| Recordable write | A presence write from a connect, a snapshot, a close or a move; never a lease renewal. |
| State-change row | One row of `app.robot_state_changes`: the robot's full recorded state after a change. |
| Comparison base | Per robot, in robot-link's memory: the recorded state of the last row this robot-link process committed for the robot, or of the last state it found unchanged. Empty when the process starts; deleted when a recordable write fails. |
| Gap row | A row with `gap_before = true`: robot-link had no comparison base, so the state between the robot's previous row and this one was not recorded. It lists every name in `changed`. Not to be confused with [F-09](F-09-live-events.md)'s `resync` message. |
| Unknown span | A period whose state the record doesn't hold; the coverage rules say where they are. |
| Stored positions | `app.telemetry_samples`: position, activity, battery and link, about once a second. |

## Overview

robot-link records each robot's state changes in a new append-only table,
`app.robot_state_changes`, from the day this ships. A row says that at a given
moment a robot:

*   connected or disconnected;
*   moved to another site;
*   changed activity, or entered or left maintenance;
*   was paused or resumed;
*   latched or cleared an error;
*   started or ended a run, with how it ended;
*   reported more waypoints reached.

Rows are written right after the presence write they belong to, in a second
short transaction, so a failed history write never rolls back presence.
robot-link compares each new state with the last state it recorded for the
robot, held in memory; whenever it has none (after a start or a failed write),
the next row is a gap row. Rows are kept 90–92 days and isolated by tenant.

Nothing reads the table yet; F-14b's status timeline will. Shipping the record
first means F-14b has history when it arrives.

## The Problem

Operators want to find out why a robot was late, where it got stuck, and
whether it did what its run asked. F-14b will answer that with a status
timeline. Most of what that timeline needs isn't kept today:

*   **Presence overwrites the past.** robot-link writes `app.robot_presence` on
    connect, on every snapshot that changes a field, on each lease renewal and
    on close, replacing the previous values. When an error is reset, nothing
    records that it happened.
*   **Some history exists, but not this.** Stored positions keep position,
    activity, battery and link about once a second for 90 days; `app.commands`
    keeps every command with its time and outcome. Neither says:
    *   which error was latched, why, and when it was cleared;
    *   when a run started and ended, and how it ended;
    *   how many waypoints were reached, and when;
    *   when a robot connected and disconnected. A gap in the samples doesn't
        prove the robot was offline: robot-link stores a sample only when a new
        position arrived, and drops samples when it is busy.
*   **`app.mission_runs` is not a run log.** It has a row only for runs that
    uploaded data ([F-12](F-12-upload-integrity.md)).
*   **No backfill is possible.** Once presence is overwritten, the values are
    gone. For each day before recording starts, F-14b can show positions and
    activity from the samples, but never errors, runs, progress or connects.

Recording through today's presence writes unchanged would produce wrong
history:

*   **Failed writes are dropped on purpose,** so a history row written the same
    way could be lost without trace.
*   **robot-link's copy of the last snapshot is reset on every reconnect,** so
    each one would look like a change.
*   **The change test compares battery and signal too,** so a 1 % battery step
    would become a row.

## Goals

1.  **Record what F-14b's timeline needs, from release on.** For every robot, a
    row for each change of: connected; site (a move); activity; maintenance;
    paused; the error (id, reason, message, reset required); the run (id,
    mission name, manual or not); how the last run ended; waypoints reached of
    total. Site, activity, maintenance and paused are added to the brainstorm's
    list (connect, error, run, progress): they cost one column each, and a field
    not recorded now can never be added for the past. One limit is in §2
    (maintenance without a reason).
2.  **Never invent a change.** A row is written only when a recorded field
    differs from the robot's comparison base, or as a gap row when there is no
    base. The base is the state robot-link itself last committed for the robot
    in this process, so a reconnect can't create a false change, and a restart
    or a failed write produces a gap row, never a false change. A gap row lists
    every name in `changed`: it records the state, not a change.
3.  **Mark every gap robot-link can cause.** A row is gap-marked exactly when
    robot-link holds no comparison base for the robot: on the robot's first
    recordable write since this robot-link process started, and on its first
    recordable write after a failed one. That covers crashes, planned restarts,
    downgrades, failed presence or history writes, and close writes cut off by
    the stop deadline. The one case not covered is a second robot-link process
    (Non-Goals).
4.  **No history row without its presence write, and history never holds
    presence for long.** The history write runs only after its presence write
    has committed; if it fails, presence and the `robot.state` event stand. It
    runs in the per-robot chain with a 2 s statement timeout; a timeout is a
    failed history write, so the next row is a gap row. Before release, the p95
    of a recordable presence write may rise by at most 5 ms (Verification
    Plan).
5.  **Same rules as every tenant table:** `tenant_id`, forced row-level
    security, robot-link inserts and never updates or deletes, a cross-tenant
    test, and a test that each row carries the robot's site at write time. The
    same-tenant cross-site read test comes with F-14b's read.
6.  **Kept 90–92 days,** pruned with the stored positions (§6).
7.  **Row rate and size:** an estimated 10–100 rows per robot per hour (from
    the snapshot cadence of the dev fleet; to be measured), about 1.1–13 GB at
    200 robots over 92 days (§6). If the measured rate exceeds 100 rows per
    robot per hour, the build notes re-estimate the size.
8.  **ADR-0052** records the new table and extends the existing 90-day
    exception to D-18 (retention per license tier) from stored positions to
    state changes. Stored positions have been kept 90 days since F-08, against
    CLAUDE.md §15 and NFR-06. No new decision-log entry.
9.  **A planned restart writes close rows.** robot-link's graceful stop drains
    the command answers and then its presence writes within the 8 s stop
    deadline. Each robot whose close write finishes gets an unmarked close row;
    after the restart its connect is a gap row, so only the restart window
    itself is unknown.

## Non-Goals

*   **Reading or showing the record:** no API route and no console screen.
    F-14b designs the read with its timeline, and decides how to show the time
    after a robot's last row.
*   **Rebuilding the past:** samples carry activity and positions from before
    release, which F-14b reads; errors, runs and progress can't be rebuilt.
*   **Battery and link history:** stored positions keep them already.
*   **Positions, stops and gaps in samples:** F-14b's read.
*   **Operator commands:** `app.commands` keeps them already.
*   **Robot events** (POI reached, capture done, arrived): not in the snapshot;
    F-18 and F-23 own runs and reports.
*   **What a run or a waypoint means:** F-18 will define runs for dispatched
    missions. This item records what robots report today, as reported.
*   **Changing the robot protocol:** no new message or field.
*   **A maintenance flag in presence:** a flag column belongs with presence
    (F-10).
*   **Retention per license tier:** 90 days, as decided; ADR-0052 records the
    exception.
*   **Alerting on history faults:** the counter and the warning log are the
    signal, as for presence today; alerting belongs with the monitoring items.
*   **More than one robot-link process:** phase 1 runs one: it listens on one
    port on one host, and `humanagi upgrade` stops the old container before
    starting the new one. Row order and the in-memory comparison base both rest
    on it (Risks).

## Decisions

The author's decisions:

*   **F45-D1, row shape: the full recorded state per change** (draft). Each row
    holds every recorded field after the change and lists which fields changed.
    The state at a moment is the last row at or before it.
*   **F45-D2, the comparison lives in robot-link's TypeScript** (draft). It
    sits in `packages/db` next to `writePresence`, works on the values
    `snapshotFields` has already normalised for presence, and is unit-tested
    there; a database function would repeat that normalisation in SQL.
*   **F45-D3, a TimescaleDB hypertable,** pruned with the stored positions
    (draft).
*   **F45-D4, a history failure never rolls back presence** (first review).
*   **F45-D5, history in a second transaction after presence commits** (second
    review). The shared transaction wrapper is not changed.
*   **F45-D6, 1-day chunks,** matching CLAUDE.md §15 and `telemetry_samples`
    (first review).
*   **F45-D7, the comparison base is kept in memory** (third review). robot-link
    compares in memory and opens the history transaction only when a recorded
    field changed or a gap row is due.
*   **F45-D8, every write from an open stream sets `connected = true`** (third
    review). Snapshot, move and renewal writes set it as well as the connect;
    only a close sets it false.
*   **F45-D9, `history_dropped` counts history-write failures only** (third
    review). Presence failures keep their own counter, `presence_dropped`.
*   **F45-D10, a row is gap-marked exactly when robot-link holds no comparison
    base for the robot** (fourth review). The base is never read from the
    database: it starts empty, is set by each committed or unchanged state, and
    is deleted by a failed recordable write.
*   **F45-D11, robot-link writes the close whenever the ending stream is the
    robot's current one** (fourth review), ready or not. A replaced stream still
    writes none.

Required by the reviews:

*   **One clock:** every row's time is set by the database at insert (§3).
*   **The gap column name** `gap_before`, because F-09 already has a `resync`
    message.
*   **Coverage rules** for readers, three of them (§4); the time after a
    robot's last row is left to F-14b.
*   **robot-link drains its presence writes on a graceful stop,** after the
    command answers (§5).
*   **A 2 s statement timeout on the history transaction** (§5).

## Open Questions

None for this item. The F-14b questions (the read, the timeline, re-maps) stay
with F-14b.

## Critical User Journeys (CUJs)

F-45 has no screen. Its journeys are those of the record itself; F-14b's
timeline is the first reader. Times in the journeys are write times (§3).

### CUJ 1: An error and its reset are kept

*   **Given:** robot Q-07 is connected and recording is live.
*   **When:** Q-07 latches error `e-9` (reason `stop_request`) at 10:42, and an
    operator resets it at 10:51.
*   **Then:** two rows exist:
    *   written just after 10:42: `error_id = e-9`, its reason and message,
        `changed` contains `error` (and `activity`, if the robot reports a
        different activity while in error);
    *   written just after 10:51: the error fields empty, `changed` contains
        `error`.

    Presence shows only the current state, as today.

### CUJ 2: A reconnect is not a change

*   **Given:** Q-07 is idle and recorded; robot-link has run since before its
    last row.
*   **When:** its link drops, robot-link closes the stream, and Q-07 reconnects
    20 s later, still idle.
*   **Then:** two rows, each with `changed = {connected}`: false at the close,
    true at the reconnect, neither a gap row. A close changes only `connected`
    (Terms), so nothing else differs. The first snapshot after the reconnect
    writes no row: nothing differs.

### CUJ 3: A lost write is marked, not hidden

*   **Given:** robot-link's writes fail for two minutes (the database is
    unavailable), during which Q-07 pauses and resumes.
*   **When:** writes succeed again, and Q-07's next snapshot arrives.
*   **Then:** that snapshot's row is a gap row. A reader knows the state between
    the previous row and this one was not recorded. No rows are reconstructed
    for the pause and resume.

### CUJ 4: robot-link is upgraded

*   **Given:** 12 robots are connected.
*   **When:** `humanagi upgrade` stops robot-link (SIGTERM) and starts the new
    version, and the robots reconnect.
*   **Then:** each robot whose close write finished within the stop deadline has
    an unmarked close row; after the restart, each robot's connect is a gap row.
    The few seconds of the restart are unknown. A robot whose close was cut off
    has only the gap row, so its unknown span reaches back to its previous row.

### CUJ 5: robot-link crashes

*   **Given:** 12 robots are connected.
*   **When:** robot-link is killed, starts again, and the robots reconnect.
*   **Then:** each robot's connect is a gap row: the new process holds no base.
    The span back to each robot's previous row is unknown (coverage rule 1).

### CUJ 6: A robot roams

*   **Given:** Q-07 is connected and recorded.
*   **When:** it roams to another access point and opens a new stream before
    robot-link has noticed the old one is dead, so the new stream replaces the
    old.
*   **Then:** no close row and, if nothing else changed, no row at all: the
    connect compares equal to the base. The record keeps Q-07 connected
    throughout.

### CUJ 7: Positions and changes are pruned together

*   **Given:** 1-day chunks that ended more than 90 days ago.
*   **When:** robot-link's daily prune runs.
*   **Then:** those chunks of `telemetry_samples` and of `robot_state_changes`
    are dropped.

## Technical Plan (Architecture)

### 1. Where recording sits

```text
 robot ──StateSnapshot──▶ robot-link  DbPresence: connected / snapshot /
                                        disconnected / moved   (recordable)
                                        renew                  (not recordable)
                                                │  per-robot chain
                                                ▼
   transaction 1  writePresence(...)                         (today, + RETURNING)
                    upsert app.robot_presence … RETURNING the recorded columns
                    publish robot.state
                  → the robot's recorded state
                                                │  only for a recordable write
                                                ▼
   in memory      compare with the robot's comparison base     (new)
                  a base, and nothing changed → no transaction
                                                │  otherwise
                                                ▼
   transaction 2  recordStateChange(...)                      (new)
                    SET LOCAL statement_timeout = '2s'
                    insert a gap row (no base) or a change row
                  → { outcome: written | unchanged, gapBefore }, or rejects

 graceful stop ── commands.drain(), then DbPresence.drain(), then the pool closes
 daily prune ──── app.robot_link_prune_telemetry() also drops
                  robot_state_changes chunks older than 90 days       (changed)
```

robot-link's startup reset is unchanged. Nothing else writes the table, and
robot-link never reads it.

### 2. The table

`app.robot_state_changes`, a hypertable on `time` with 1-day chunks.

| Column | Type | Meaning | `changed` name |
| --- | --- | --- | --- |
| `tenant_id` | uuid not null | Tenant (row-level security) | |
| `robot_id` | uuid not null | The robot; `(tenant_id, robot_id)` references `app.robots (tenant_id, id)` | |
| `time` | timestamptz not null default `clock_timestamp()` | When the row was written (§3) | |
| `connected` | boolean not null | The robot's stream to robot-link is open | `connected` |
| `site_id` | uuid null | The robot's site; no foreign key, as for samples (F-14a §3) | `site` |
| `activity` | text null | As in presence (`idle`, `navigating`, …); null when not reported | `activity` |
| `maintenance_reason` | text null | Set while maintenance is active with a reason; null otherwise | `maintenance` |
| `paused` | boolean not null | The run is paused on the robot | `paused` |
| `error_id` | text null | The latched error | `error` |
| `error_reason` | text null | Its reason code | `error` |
| `error_message` | text null | The robot's message | `error` |
| `error_reset_required` | boolean null | Whether an operator must reset it | `error` |
| `run_id` | uuid null | The robot's run, kept after the run ends, as presence keeps it | `run` |
| `mission_name` | text null | The run's mission file | `run` |
| `manual_run` | boolean not null | Started on the robot, not dispatched; false with no run | `run` |
| `mission_result` | text null | How the last run ended; kept until a new result | `mission_result` |
| `progress_reached` | integer null | Waypoints reached, as the robot counts them | `progress` |
| `progress_total` | integer null | Waypoints in the run | `progress` |
| `changed` | text[] not null | The names whose columns differ from the comparison base; every name on a gap row | |
| `gap_before` | boolean not null default false | The gap mark (Terms, "Gap row") | |

*   **Recorded names:** nine, in this order ("§2 order"): `connected`, `site`,
    `activity`, `maintenance`, `paused`, `error`, `run`, `mission_result` and
    `progress`. A name counts as changed when any of its columns differs. The
    table above is the contract F-14b reads; `packages/db` exports it as
    `RECORDED_FIELDS`.
*   **Why `changed` is stored:** a convenience for F-14b's filters ("rows where
    the error changed"); it could be recomputed from consecutive rows, but the
    writer compares anyway.
*   **Values** are those presence holds, so the same CHECKs as presence apply,
    and one normalisation (`snapshotFields`) serves both tables. Two CHECKs
    guard `changed`: only the nine names, and never empty.
*   **Maintenance without a reason:** presence stores maintenance with an empty
    reason as no maintenance, so the record does too. It shows in `activity` if
    the robot reports the maintenance activity.
*   **Key and index:** unique `(tenant_id, robot_id, time)`. TimescaleDB
    requires the time column in a unique key; it also serves F-14b's reads per
    robot.
*   **Not recorded:** battery, link, signal, charging, and allowed and
    supported commands. Stored positions keep battery and link; F-14b's
    timeline doesn't use the rest.

### 3. Time and order

*   **One clock:** every row's `time` is the database's `clock_timestamp()` at
    insert. It is the time the row was written, not the time the robot changed.
    It includes the presence transaction and the wait in the per-robot chain
    and, for a close, the time robot-link took to notice the stream ended: up
    to about 15 s (a 10 s keepalive with a 5 s timeout, F-08 §6).
*   **The offset against stored positions:** samples are dated by receive time
    minus the robot's `age_ms`, usually milliseconds. Assuming F-14b shows an
    8-hour shift across about 1,000 pixels (about 29 s per pixel), such an
    offset moves a row by at most one pixel.
*   **Order:** a robot's rows are in order because the per-robot chain runs one
    robot's writes one at a time, in one robot-link process (Non-Goals). The
    database doesn't enforce it: the history write runs in its own transaction.
*   **A clash on the unique key** (two rows of one robot in the same
    microsecond) fails the history write (§5); the next row is a gap row.

### 4. Changes, gaps and coverage

*   **Recordable writes:** `DbPresence` runs the history step after
    `connected`, `snapshot`, `disconnected` and `moved`, never after `renew`.
*   **The new state:** the presence upsert returns the robot's recorded columns
    (`RETURNING`), so every row holds the full state, whatever part of it the
    write carried. Every presence write names `site_id`, so the upsert always
    updates and returns a row.
*   **`connected` in presence (F45-D8):** connect, snapshot, move and renewal
    writes set `connected = true`; only a close sets it false. After a failed
    connect write, `connected_at` keeps its older value.
*   **The close (F45-D11):** robot-link writes the close whenever the ending
    stream is the robot's current one, whether or not it became ready. Today
    (F-08) it writes one only for a ready stream; a stream that sent a snapshot
    and ended before its ClockProbe would otherwise leave presence, and the
    record, saying connected. A replaced stream still writes none.
*   **The comparison base (F45-D7, F45-D10):** as in Terms. The base is set
    after each recordable write that was written or found unchanged, and deleted
    after each failed one. A connect doesn't touch it, so a reconnect or a
    replaced stream compares against the state robot-link last recorded.
*   **The history step:**
    *   **with a base:** robot-link compares in memory. If no recorded name
        differs, nothing more happens (`unchanged`); otherwise transaction 2
        inserts a row with the changed names, not gap-marked;
    *   **with no base:** transaction 2 inserts a gap row with every name.
*   **A gap row records the state, not a change.** The state between the
    robot's previous row and the gap row is unknown.
*   **The outcomes,** as `DbPresence` sees them:

    | Outcome | Meaning | Base | Counted |
    | --- | --- | --- | --- |
    | written | a row was inserted | set to the new state | `history_written`, and `history_gap` for a gap row |
    | unchanged | a base, and nothing differed: no row, no transaction | set (unchanged) | none |
    | dropped | the history write failed (including a timeout) | deleted | `history_dropped` |
    | not attempted | the presence write of a recordable write failed | deleted | `presence_dropped` (as today) |
    | skipped | a lease renewal: no history step | untouched | none |

*   **After a failed recordable write,** `DbPresence` also forgets its
    in-memory copy of the robot's last snapshot (`last`, as it does after any
    failed presence write), so the next snapshot is written rather than skipped
    as identical, and the gap row comes with it.
*   **Coverage rules, for readers, in order of precedence:**
    1.  A robot's state is recorded from a row up to its next row, unless that
        next row is a gap row. Before a gap row, back to the previous row, the
        state is unknown. A robot's first row is a gap row, so nothing is known
        before it.
    2.  After a `connected = false` row that is followed by an ordinary
        (non-gap) row, the robot had no stream to robot-link until that row.
    3.  While `connected = false`, and on a connect row until the robot's first
        snapshot after the connect, the state columns are the last state the
        robot reported, not observed state. If that snapshot differs, it writes
        a row; if it doesn't, the state is confirmed.

    After a robot's last row, the record says nothing; F-14b decides how to show
    the present, using presence. F-45 only writes the rows that make these rules
    true.

### 5. Transactions and failure

*   **Two transactions, one after the other, inside the per-robot chain:**
    1.  `writePresence` upserts presence and publishes `robot.state`, as today,
        and returns the recorded columns;
    2.  for a recordable write whose presence write committed, and unless the
        in-memory comparison found nothing to record, `recordStateChange`
        inserts the row in its own transaction.

    The second waits for the first, so no history row commits without its
    presence write. If the second fails, presence and the event stand.
*   **Latency:** transaction 2 sets `SET LOCAL statement_timeout = '2s'`, below
    robot-link's 30 s login default (`20261220100000_robot_link_core.sql`). A
    timeout is a failed history write: the base is deleted and the next row is a
    gap row. A slow history write delays that robot's next presence write by up
    to the timeout per statement. It still waits for a connection from
    robot-link's pool (6 connections, shared with presence, telemetry and
    commands; no limit on the wait), as every robot-link write does today.
*   **Crashes:** a crash loses every robot's base, so each robot's next row is a
    gap row (CUJ 5). This includes a crash between the two transactions of any
    write.
*   **The graceful stop:** on SIGTERM, robot-link closes every stream
    (`link.close()`, up to 2 s), and each close queues a close write. It then
    drains the command answers (`commands.drain()`, which records audited
    answers) and then `DbPresence.drain()`, which waits for every robot's chain
    to empty, before the database pool closes. All of this shares the 8 s stop
    deadline (`STOP_DEADLINE_MS`). A close write cut off by the deadline is
    simply missing: the robot's next row is a gap row anyway.
*   **The shared transaction wrapper is unchanged.** `recordStateChange` runs
    in robot-link's tenant role with the same audit-exemption reason as
    `writePresence` (ADR-0044); the Python twin (`humanagi_db`, ADR-0051) is not
    affected.
*   **Cost:** no database reads. Transaction 2 runs only when a recorded name
    changed or a gap row is due; battery and signal snapshots add no database
    work.

### 6. Roles, security, size and retention

*   **Row-level security forced,** policy `tenant_isolation` for
    `humanagi_robot_link_rw`, `humanagi_tenant_rw` and `humanagi_owner`, as on
    `telemetry_samples`.
*   **Grants:** `SELECT, INSERT` to `humanagi_robot_link_rw`, as on its other
    tables; `SELECT` to `humanagi_tenant_rw` (for F-14b). No `UPDATE` or
    `DELETE` for anyone. The trigger `robot_state_changes_append_only` uses
    `app.maps_append_only()`, the generic "rows never change" function that
    also guards `site_map_periods`. `drop_chunks` fires no row triggers, so
    pruning is unaffected.
*   **Audit:** not audited, like presence and samples. These are records of
    what robots report, not changes made through the platform (CLAUDE.md §2
    rule 16).
*   **Size:** about 250–300 bytes a row with its index entry (more for long
    error messages), to be checked against the measured table. At 200 robots
    (F-08 §13's capacity basis), 10–100 rows per robot per hour and 92 days:
    about 4–44 million rows, 1.1–13 GB. The table is not compressed: TimescaleDB
    refuses compression on tables with row-level security (spike A, a
    measurement in F-08's build; `20261220300000_telemetry_samples.sql`).
*   **Retention:** `app.robot_link_prune_telemetry()` also drops this table's
    chunks that ended more than 90 days ago, from robot-link's existing daily
    job. A chunk holds one day and the job runs daily, so rows are kept 90–92
    days. The name is kept, so an older robot-link can still call it.
*   **ADR-0052** records the table and the retention exception (Goal 8).

### 7. Observability

*   **Counters:** robot-link's `robot_link.stats` line gains `history_written`,
    `history_gap` and `history_dropped`, named like today's `presence_written`
    and `presence_dropped`.
*   **Log:** each failed history write is logged at warning level as
    `robot_link.history.dropped`, with the robot, the tenant and the error's
    SQLSTATE, as failed presence writes are logged as
    `robot_link.presence.dropped` today. An increase in `history_dropped` means
    rows were lost while presence succeeded.

### 8. Rollout and version skew

*   **Order:** the migration (table, grants, the changed prune function), then
    robot-link. `humanagi upgrade` runs migrations before it restarts
    services.
*   **An older robot-link on the new schema** writes no rows, and its prune
    call works: the function keeps its signature.
*   **The new robot-link needs the new schema.**
*   **A downgrade and an upgrade again:** the older version writes no rows; when
    the new one starts, each robot's first row is a gap row, so that time shows
    as unknown.
*   **No reader yet:** nothing reads the table before F-14b.

### 9. Documents changed by this design

*   **Backlog:** F-45 State-change recording (M5, before F-14b); F-14b's entry
    depends on F-45, and its timeline reads `app.robot_state_changes`.
*   **ADR-0052** (new) and the ADR index (`docs/adr/README.md`).
*   **ADR-0037 and ADR-0044:** a "Note from F-45" each.
*   **CLAUDE.md and the architecture document:** a `RobotStateChange` entity;
    the 90-day exception in the hypertable text and NFR-06; CLAUDE.md's
    reference list names ADR-0052.
*   **The designs index** (`docs/designs/README.md`).
*   **The claude.ai original of the Architecture Design Document** (linked at
    the top of CLAUDE.md) gets the same edits, so the next re-export keeps
    them. This step is outside the repository: the author applies it, or
    approves Claude applying it.

## Risks and Mitigations

| Risk | Mitigation or limit |
| --- | --- |
| A recurring fault in the history write (a CHECK, a grant, a bug) records nothing while presence works | `history_dropped` and the `robot_link.history.dropped` log line show it; once fixed, each robot's next row is a gap row. No alert: alerting belongs with the monitoring items |
| Every robot-link start, planned or not, makes each robot's next row a gap row, so each restart shows as a short unknown span | Accepted: robot-link can't know what happened while it wasn't running. The drained close rows bound the span to the restart window |
| The graceful stop's drain is cut off by the 8 s deadline | Those robots have no close row; their next row is a gap row, so the unknown span reaches back to their previous row |
| A slow history write holds a pool connection shared with presence, telemetry and commands | The 2 s statement timeout; a timeout becomes a gap row (§5) |
| More than one robot-link process (two running during an upgrade) would interleave a robot's rows and make the in-memory base stale | Phase 1 runs one robot-link at a time (Non-Goals) |
| A robot that flaps (a field changing back and forth, or a link that keeps dropping) writes a row per flap | As presence does today; the row rate is measured before release (Goal 7) |
| Tenant isolation fails, so one tenant's rows reach another | Forced row-level security with the `tenant_isolation` policy; cross-tenant and fail-closed tests (plan item 10) |
| The added transaction slows presence writes | No reads; the transaction runs only on a change; the write time is measured before release, with a 5 ms p95 limit (Goal 4) |

## Alternatives Considered

Each entry gives the mechanism and why it wasn't taken. "Rejected by author"
marks the author's choices, with the decision's ID where there is one; the
others were turned down while drafting or by a review, for the reason given.

### Scope

#### Record nothing new: derive history from what is stored

*   **Mechanism:** build F-14b's timeline from stored positions (activity, and
    gaps as offline) and `app.commands`.
*   **Why not:** the error's details, run boundaries, waypoint progress and real
    connects and disconnects are in neither, and a gap in samples doesn't prove
    the robot was offline. Rejected by author.

#### Record inside F-14b, as its first phase

*   **Mechanism:** one design and one review for the record, the reads and the
    screens.
*   **Why not:** the record would wait for all of F-14b (see The Problem).
    Rejected by author.

#### Record battery, link and allowed commands too

*   **Mechanism:** more columns, and their names in `changed`.
*   **Why not:** stored positions keep battery and link every second, and
    F-14b's timeline doesn't use the rest. A 1 % battery step would become a
    row.

#### Record a maintenance flag beside the reason

*   **Mechanism:** a `maintenance_active` column, from a new presence column or
    carried beside `RETURNING`.
*   **Why not:** it widens F-45 into the presence schema for the rare case of
    maintenance without a reason; the fix belongs with presence (F-10).

### Row shape

#### One row per changed field ("event" rows)

*   **Mechanism:** a row is a kind with its values in JSON; a snapshot that
    changes three fields writes three rows.
*   **Why not:** the state at a moment would need the last row of every kind,
    and a gap would need a full set of rows at once. Rejected by author
    (F45-D1).

#### Event rows with full-state checkpoints

*   **Mechanism:** event rows, plus a full-state row now and then.
*   **Why not:** two kinds of row and rules to keep them consistent; at an
    estimated 10–100 rows per robot per hour, checkpoints save no lookups.
    Rejected by author (F45-D1).

### The comparison and the gap rule

#### A database function, `app.robot_state_record(...)`

*   **Mechanism:** robot-link calls a function that reads the last row,
    compares and inserts.
*   **Why not:** the normalisation `snapshotFields` applies would be repeated in
    SQL. Rejected by author (F45-D2).

#### Compare against the robot's last row in the database

*   **Mechanism:** the third review's design. robot-link read the robot's last
    row (looking back 92 days) on each connect and after a failure; a connect
    over a last row saying connected was gap-marked, an in-memory flag marked
    rows after a failure, and a replaced stream was exempted. Closing its last
    hole (a flag lost in a restart after a failed connect) would have needed a
    further check comparing presence's `connected_at` with the last row's time.
*   **Why not:** every rule was a patch on the inference "the last row says
    connected, so no close was recorded", which a restart breaks; and each read
    probed up to 93 chunks. "No base in memory means a gap" covers every restart
    with one rule and no reads. Rejected by author (F45-D10).

#### Read the last row on every recordable write

*   **Mechanism:** transaction 2 runs for every recordable write and reads the
    robot's last row each time.
*   **Why not:** the read would run at snapshot rate, battery and signal
    snapshots included, on robot-link's 6-connection pool. Rejected by author
    (F45-D7).

#### Use `DbPresence.last` as the comparison base

*   **Mechanism:** compare with the in-memory copy of the last snapshot that
    `DbPresence` already keeps.
*   **Why not:** `last` holds a snapshot's fields (battery, signal and allowed
    commands included), is set before the write commits, and has no `connected`
    or site. The base must be the committed recorded state.

#### A one-row-per-robot "record head" table

*   **Mechanism:** a mutable row per robot holding the last recorded state,
    updated with every history row.
*   **Why not:** a mutable table next to the append-only record, with its own
    grants, row-level security, tests and backfill, and two sources of truth.

#### A trigger on `app.robot_presence`

*   **Mechanism:** every presence update inserts a history row by trigger.
*   **Why not:** it hides the coupling, can't tell a lease renewal from a change
    without filtering in SQL, and can't know robot-link's comparison base.

### Restarts, closes and gaps

#### Write `disconnected` rows at robot-link's startup

*   **Mechanism:** the startup reset returns the robots it marks disconnected,
    and robot-link writes a gap-marked close row for each.
*   **Why not:** the reset and the rows commit separately, so a crash between
    them leaves the record unmarked; and the new process's empty base already
    makes each robot's next row a gap row.

#### Persistent markers ("stopped cleanly", a version marker)

*   **Mechanism:** robot-link records that it stopped cleanly, or which version
    ran, and gap-marks rows when the marker shows a crash or a downgrade.
*   **Why not:** every robot-link start already gap-marks each robot's next row.

#### Write a close row for a replaced stream

*   **Mechanism:** when a new stream replaces an old one, record a close for the
    old stream before the new connect.
*   **Why not:** no presence write stands behind that close, which breaks Goal
    4; and the robot was connected throughout, so the close would be invented.

#### Record only ready streams

*   **Mechanism:** pass a stream's readiness to `DbPresence`; ignore snapshots
    and moves before it is ready.
*   **Why not:** it threads readiness through robot-link for a rare case; writing
    the close for any current stream (F45-D11) keeps presence and the record
    true with one condition removed. Rejected by author (F45-D11).

#### Store "known until" (`last_seen_at`) on gap rows

*   **Mechanism:** the presence row keeps `last_seen_at`, the last time the
    robot was heard from; a gap row could store it, narrowing the unknown span.
*   **Why not:** the drained close rows already bound a planned restart's span,
    and the column would mean different things on different rows. F-14b can ask
    for it if crash gaps turn out to matter.

#### A lease renewal writes the pending gap row

*   **Mechanism:** after a failure, the next renewal inserts the gap row from
    the state its upsert returns.
*   **Why not:** a renewal carries no new state from the robot, so the row would
    repeat presence's last values, which may be stale; the gap row comes with
    the next snapshot.

#### Re-send a failed connect write with the next write

*   **Mechanism:** keep a failed connect's fields and merge them into the
    robot's next write.
*   **Why not:** it needs rules for renewals, timing and precedence; setting
    `connected = true` on every write from an open stream fixes presence for
    every reader. Rejected by author (F45-D8).

### History failures

#### Full atomicity (history and presence commit together)

*   **Mechanism:** the presence upsert and the history row in one transaction.
*   **Why not:** a recurring history fault would stop the robot's presence and
    the live map, for a table with no reader yet. Rejected by author (F45-D4).

#### A savepoint inside the presence transaction

*   **Mechanism:** one transaction; the history step runs in a savepoint that
    rolls back alone.
*   **Why not:** it changes the transaction wrapper every service uses, for one
    caller, and needs rules for audit rows, callbacks, nesting and failed
    rollbacks. Rejected by author (F45-D5).

#### A separate history pool or queue

*   **Mechanism:** history on its own small connection pool, or in a per-robot
    queue apart from the presence chain, bounded and collapsing on overflow.
*   **Why not:** a second pool or chain, with drain and overflow rules, for a
    table nobody reads yet; the 2 s statement timeout keeps a slow history write
    from holding the shared pool for long, through the existing failure path.

#### An insert-only database function with an exception block

*   **Mechanism:** TypeScript compares; a PL/pgSQL function inserts inside an
    exception block.
*   **Why not:** the columns would be spelled in SQL too, for no gain once the
    second transaction isolates failures.

#### Alert on a run of dropped history writes

*   **Mechanism:** after N drops in a row, log at error level and report history
    as degraded on a health surface.
*   **Why not:** a new state machine and health dimension for a table nobody
    reads yet. Alerting belongs with the monitoring items.

### Time

#### Date snapshot rows by receive time minus `age_ms`, as samples are

*   **Mechanism:** snapshot rows back-dated by `age_ms`, others at robot-link's
    time, with a 1 µs push to keep rows in order.
*   **Why not:** a JavaScript `Date` holds only milliseconds, so the 1 µs push
    would need a separate microsecond representation, and two clocks need two
    time columns.

### Storage

#### 7-day chunks

*   **Mechanism:** the hypertable with 7-day chunks.
*   **Why not:** rows would be kept 90–97 days against positions' 90–92, and
    would differ from CLAUDE.md §15. Rejected by author (F45-D6).

#### A plain table with a daily `DELETE`

*   **Mechanism:** an ordinary table; the daily job deletes rows older than 90
    days.
*   **Why not:** deletes leave dead rows, while stored positions are already
    pruned by dropping chunks. Rejected by author (F45-D3).

### Retention

#### State changes follow the license tier (12 months by default)

*   **Mechanism:** CLAUDE.md §15's rule; only positions keep the exception.
*   **Why not:** 90 days for both, so the timeline and the stored positions
    cover the same span; and no service yet exposes a tenant's license-tier
    retention period. Rejected by author.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Three phases, each ending with its gate. No production code before the design
is approved.

### Phase P1: documents

Gate: `pnpm check:docs`.

#### 1. `docs/adr/0052-robot-state-changes.md` (Create)

*   **What:** the ADR, from `docs/adr/template.md`, titled "ADR-0052: Robot
    state changes", with this header:
    *   **Status:** Accepted
    *   **Date:** the merge date
    *   **Decision log:** none of its own; an exception to D-18 and NFR-06
        (Architecture Design Document)
    *   **Phase:** 1 (product phase 1; not plan phase P1)
    *   **Deciders:** Dragan Stankovski
    *   **Written in:** F-45 (link to this design)
*   **Context:** presence is overwritten; F-14b needs history; stored positions
    are already kept 90 days (since F-08), contrary to CLAUDE.md §15 and NFR-06.
*   **Decision,** as bullets:
    *   storage: an append-only hypertable `app.robot_state_changes` with 1-day
        chunks and row-level security; uncompressed, because TimescaleDB refuses
        compression on tables with row-level security;
    *   rows: one full-state row per change;
    *   writer: robot-link, in a second transaction after each recordable
        presence write that changed a recorded field. It compares with the last
        state it recorded for the robot, kept in memory; when it has none (after
        a start or a failed write) it writes a gap row (this design, Technical
        Plan §4);
    *   retention: chunks dropped once they ended more than 90 days ago, for
        `telemetry_samples` and `robot_state_changes`, pruned together.
*   **Options considered:** the chosen option; derive history from stored data;
    event rows; comparing against the last row in the database; a savepoint in
    the presence transaction; license-tier retention. Each with its reason from
    this design's Alternatives.
*   **Consequences:** the record starts at release; robot-link versions released
    before F-45 write no rows; every robot-link start makes each robot's next
    row a gap row.
*   **Revisit when:** a second robot-link process is planned; a service exposes
    license-tier retention; F-14b finds the coverage rules insufficient; the p95
    of a recordable presence write rises by more than 5 ms over the pre-F-45
    baseline (the F-45 build notes).
*   **References:** this design; F-08; F-14a; CLAUDE.md §15; NFR-06.
*   **Why:** new storage and a retention exception need a record (CLAUDE.md
    §5.3).

#### 2. `docs/adr/README.md` (Modify)

*   **What:** a row after ADR-0051's, with "—" in the decision-log column
    because the ADR records no decision of its own: `|
    [0052](0052-robot-state-changes.md) | — | Robot state changes: an
    append-only record of each robot's state changes, kept 90 days with the
    stored positions; an exception to D-18 and NFR-06; notes on ADR-0037 and
    ADR-0044 | 1 | Accepted |`.
*   **Why:** the index lists every ADR.

#### 3. `docs/adr/0037-database-roles-and-tenant-context.md`, `docs/adr/0044-shared-database-package.md` (Modify)

*   **What:** a "Note from F-45 (merge date)" section in each, after the
    existing notes and before `## References`:
    *   ADR-0037: "`humanagi_robot_link_rw` also inserts into
        `app.robot_state_changes`, whose `tenant_isolation` policy names it
        (ADR-0052)."
    *   ADR-0044: "`recordStateChange` is a third named unaudited write for
        robot-link, with the same fixed reason as `writePresence` (ADR-0052)."
*   **Why:** both ADRs list robot-link's tables or unaudited writes; accepted
    ADRs get notes, never rewrites (CLAUDE.md §5.3).

#### 4. `CLAUDE.md` (Modify)

*   **What,** with this exact text:
    *   **§15 data-model table:** after the `TelemetrySample` row, add `|
        RobotStateChange *(hypertable)* | time, connected, site, activity,
        maintenance, paused, error, run, mission result, waypoint progress,
        changed fields, gap mark | Robot |`.
    *   **§15 hypertable line:** replace "retention from the license tier
        (default 12 months);" with "retention from the license tier (default 12
        months), except telemetry samples and robot state changes, kept 90 days
        and not compressed (ADR-0052);".
    *   **§19 NFR-06 row:** `| NFR-06 | Retention per license tier (default 12
        months, 10 TB); telemetry samples and robot state changes 90 days
        (ADR-0052) |`.
    *   **Reference list:** "ADR-0001 … ADR-0051" becomes "ADR-0001 …
        ADR-0052"; and "; ADR-0052, an exception to D-18 and NFR-06 with no
        decision of its own, in F-45, which also noted ADR-0037 and ADR-0044" is
        added immediately before the text ") and the template." that closes the
        list of ADRs written per item.
*   **Why:** CLAUDE.md and the Architecture Design Document must stay identical
    where they overlap. `pnpm check:docs` compares entity names and NFR IDs; the
    row text and the hypertable sentences are compared by reading both.

#### 5. `docs/architecture/architecture-design.md` (Modify)

*   **What,** with this exact text:
    *   **Data-model table:** after the `TelemetrySample` row, the same
        `RobotStateChange` row as in CLAUDE.md.
    *   **Hypertables paragraph:** after "retention from the tenant's license
        tier (default 12 months).", add "Telemetry samples and robot state
        changes are exceptions: kept 90 days and not compressed, because
        TimescaleDB refuses compression on tables with row-level security
        (ADR-0052)."
    *   **NFR-06 row:** `| NFR-06 | Retention and storage | Per license tier;
        default 12 months and 10 TB; telemetry samples and robot state changes
        90 days (ADR-0052) | Timescale compression and retention policies;
        object lifecycle rules |`.
*   **Manual step, outside the repository:** the same three edits in the
    claude.ai original of the Architecture Design Document. The author applies
    them, or approves Claude applying them.
*   **Why:** the Architecture Design Document is the source of truth (CLAUDE.md,
    "Source of truth").

#### 6. `docs/backlog.md` (Modify)

*   **What:**
    *   a new entry before F-14b in M5:

        ```text
        ### F-45 State-change recording — Full — approved
        Implements: data model (robot state history for F-14b's timeline); NFR-06 exception (ADR-0052). Design: docs/designs/F-45-state-change-recording.md.
        Depends on: F-08, F-10, F-14a.
        - robot-link records each robot's state changes (connected, site, activity, maintenance, paused, error, run, mission result, waypoint progress) in an append-only `app.robot_state_changes`, one full-state row per change, with a gap row whenever robot-link has no record of the robot's last state (after a start or a failed write).
        - A failed history write never rolls back presence; a graceful stop writes a close row for each robot whose write finishes within the stop deadline.
        - Kept 90 days with the stored positions; row-level security; cross-tenant and fail-closed tests.
        ```

        Status `approved` (CLAUDE.md §5.1 step 4); it becomes `building` at the
        start of P2 and `done` when the backlog's definition of done is met;
    *   F-14b's entry: `Depends on: F-14a, F-45. Inputs: 5.`, and a bullet "The
        status timeline reads `app.robot_state_changes` (F-45).";
    *   the out-of-order note near the top of the backlog mentions that F-45
        comes before F-14b.
*   **Why:** the backlog is the build order (CLAUDE.md §5.1).

#### 7. `docs/designs/F-45-state-change-recording.md`, `docs/designs/README.md` (Modify)

*   **What:** set Status to "Approved (date)" in this design and in its row of
    `docs/designs/README.md`.
*   **Why:** CLAUDE.md §5.1 step 4.

### Phase P2: database and `packages/db`

Gate: `pnpm check:migrations`, `pnpm lint`, `pnpm typecheck`, `pnpm test`,
`pnpm test:db`. At the start of P2, `docs/backlog.md` sets F-45 to `building`.

#### 8. `db/migrations/20261231100000_robot_state_changes.sql` (Create)

The timestamp sorts after `20261230100100_telemetry_site_index.sql`. The file is
modelled on `20261220300000_telemetry_samples.sql`:

*   **Header comment:** what the table records; that it is pruned with
    `telemetry_samples` at 90 days; that it isn't compressed (row-level
    security; spike A); that the prune function now covers both tables
    (ADR-0052).
*   **Shape:** a `-- migrate:up` section that runs under `SET LOCAL ROLE
    humanagi_owner;` and ends with `RESET ROLE;`, so every object is owned by
    `humanagi_owner` (the catalog test checks this), and the repository's
    forward-only `-- migrate:down` marker.
*   **The table:** `CREATE TABLE app.robot_state_changes` with the columns of
    Technical Plan §2, and inline:
    *   **CHECKs copied from presence** (`20261220100000_robot_link_core.sql`,
        `20261221100000_robot_presence_v2.sql`):
        *   `activity`, `mission_result` and `error_reason` `~
            '^[a-z_]{1,32}$'`;
        *   `error_id` between 1 and 128 characters;
        *   `octet_length(error_message) <= 512`,
            `octet_length(maintenance_reason) <= 256`,
            `octet_length(mission_name) <= 128`;
        *   `CONSTRAINT robot_state_changes_progress CHECK` with presence's rule:
            both progress columns null, or `progress_total >= 0 AND
            progress_reached BETWEEN 0 AND progress_total`.
    *   **`changed`:** `CHECK (changed <@ ARRAY['connected','site','activity',
        'maintenance','paused','error','run','mission_result',
        'progress']::text[])` and `CHECK (cardinality(changed) > 0)`.
    *   **Foreign key:** `FOREIGN KEY (tenant_id, robot_id) REFERENCES
        app.robots (tenant_id, id)`.
    *   **Unique:** `UNIQUE (tenant_id, robot_id, time)`.
*   **Hypertable:** `SELECT public.create_hypertable('app.robot_state_changes',
    by_range('time', INTERVAL '1 day'));`. No compression and no TimescaleDB
    background jobs (no retention policy: the prune function drops chunks).
*   **Security:**
    *   `ENABLE` and `FORCE ROW LEVEL SECURITY`; policy `tenant_isolation` for
        `humanagi_robot_link_rw`, `humanagi_tenant_rw` and `humanagi_owner`,
        written as on `telemetry_samples`;
    *   `GRANT SELECT, INSERT` to `humanagi_robot_link_rw`; `GRANT SELECT` to
        `humanagi_tenant_rw`;
    *   `CREATE TRIGGER robot_state_changes_append_only BEFORE UPDATE OR DELETE
        ON app.robot_state_changes FOR EACH ROW EXECUTE FUNCTION
        app.maps_append_only();`.
*   **The prune function:** `CREATE OR REPLACE FUNCTION
    app.robot_link_prune_telemetry() RETURNS integer LANGUAGE plpgsql SECURITY
    DEFINER SET search_path = pg_catalog, app, pg_temp`, restating every
    attribute of the original: `CREATE OR REPLACE` keeps the owner and grants
    but resets the attributes it doesn't name. The body returns the sum of two
    `drop_chunks` counts, one for `app.telemetry_samples` and one for
    `app.robot_state_changes`, each `older_than => INTERVAL '90 days'`. `COMMENT
    ON FUNCTION` says it prunes both tables.
*   **Unchanged:** `app.robot_link_reset_presence()`.

#### 9. `packages/db/src/robot-link.ts`, `robot-link.test.ts`, `index.ts`; `services/robot-link/src/presence.test.ts` (Modify)

*   **`writePresence`:**
    *   the upsert gains `RETURNING site_id, connected, activity,
        maintenance_reason, paused, error_id, error_reason, error_message,
        error_reset_required, run_id, mission_name, manual_run, mission_result,
        progress_reached, progress_total`;
    *   in the transaction callback: the upsert; then, if it returned no row,
        throw `new DbError("presence upsert returned no row")`; then publish;
    *   it returns `Promise<RecordedState>`: the returned row mapped to camel
        case. Renewals ignore the result.
*   **`RecordedState`:** `siteId: string | null`, `connected: boolean`,
    `activity: string | null`, `maintenanceReason: string | null`, `paused:
    boolean`, `errorId: string | null`, `errorReason: string | null`,
    `errorMessage: string | null`, `errorResetRequired: boolean | null`,
    `runId: string | null`, `missionName: string | null`, `manualRun:
    boolean`, `missionResult: string | null`, `progressReached: number | null`,
    `progressTotal: number | null`.
*   **`changedNames(base, state): RecordedName[]`** (new, pure): the names of
    `RECORDED_FIELDS` whose columns differ, in §2 order.
*   **`recordStateChange(core, tenantId, robotId, state, options)`** (new):
    *   `options`: `{ base?: RecordedState; requestId: string }`; `requestId`
        is `robot-link:<connection id>`, as for `writePresence`;
    *   one `core.tx` in robot-link's tenant role with the same audit-exemption
        reason as `writePresence`; its first statement is `SET LOCAL
        statement_timeout = '2s'`;
    *   `gapBefore = (options.base === undefined)`;
    *   `changed` = every name in §2 order when `gapBefore`, else
        `changedNames(options.base, state)`;
    *   if `changed` is empty: no INSERT, outcome `unchanged`;
    *   otherwise `INSERT INTO app.robot_state_changes (tenant_id, robot_id,
        <the 15 columns>, changed, gap_before) VALUES (…, $n::text[], …)`,
        outcome `written`;
    *   it resolves `StateChangeResult` = `{ outcome: "written" | "unchanged";
        gapBefore: boolean }`, and rejects with errors wrapped by `wrap()` into
        `DbError`, as `writePresence` does.
*   **Exports from `index.ts`:** `recordStateChange`, `changedNames`; the types
    `RecordedState`, `RecordedName` (the nine names) and `StateChangeResult`;
    and `RECORDED_FIELDS: Readonly<Record<RecordedName, readonly (keyof
    RecordedState)[]>>`, in §2 order.
*   **`pruneTelemetry`'s doc comment:** "Drops telemetry and state-change
    chunks older than 90 days".
*   **`robot-link.test.ts`:** `recordingCore` keeps its existing fields (`sql:
    string[]` and the first statement's `params`), so the existing assertions
    stand. It adds `statements: { sql: string; params: unknown[] }[]` with
    every statement, and a `respond(sql, params)` callback whose default
    returns a presence row for `INSERT INTO app.robot_presence` and `[]` for
    everything else; a test can make it throw. Cases (setup → expected):
    *   the existing case "names only the columns given" asserts on the INSERT
        column list (the SQL before ` ON CONFLICT`), not the whole statement;
    *   `writePresence` → `RETURNING` in the SQL; the mapped row returned;
    *   the upsert answers no row → it rejects with `DbError`, and nothing is
        published;
    *   `changedNames`: equal states → `[]`; activity and error differ →
        `["activity", "error"]`;
    *   `recordStateChange` with no `base` → `SET LOCAL statement_timeout =
        '2s'`, then one INSERT with all nine names and `gap_before = true`;
        `written`, `gapBefore: true`;
    *   with a `base` differing in activity → one INSERT, `changed =
        {activity}`, `gap_before = false`;
    *   with a `base` equal to `state` → no INSERT; `unchanged`;
    *   the INSERT throws → it rejects with `DbError`.
*   **`services/robot-link/src/presence.test.ts`:** so that P2's gate passes
    with the new `writePresence`, the `presence()` helper's `core.tx` returns
    `fn`'s result, and its `query` answers through a stateful `respond`: it
    keeps each robot's merged presence row, starting from the table's defaults
    (`connected`, `paused` and `manual_run` false; all else null), merges each
    upsert's columns, and returns the merged row. The two custom cores (the
    ordering test and "writes the next snapshot in full after a failed write")
    get the same. The helper also returns its `Stats`. Existing assertions are
    unchanged in P2: robot-link doesn't record history yet.

#### 10. Database tests (Modify)

*   **`services/api/test/db/robot-link-db.int.test.ts`**, through robot-link's
    login (`humanagi_robot_link_rw`) unless stated. Each step calls
    `writePresence` with the change the matching `DbPresence` method would
    write, then `recordStateChange` with the `base` robot-link would hold.
    *   **One row per change:** a first write with no base → a gap row listing
        every name; then a snapshot change with that state as base → one more
        row, `changed = {activity}`, not a gap row.
    *   **A close and a reconnect:** first write, close, connect, each with the
        previous state as base → three rows: the gap row; `{connected}` false;
        `{connected}` true.
    *   **A replaced stream:** first write (connected), then a connect with that
        state as base → no row (`unchanged`).
    *   **The site at write time:** first write on site 1, then a move to site 2
        → the second row has `site_id` = site 2 and `changed = {site}`.
    *   **A history failure:** as superuser, `CREATE SCHEMA f45_test`, a function
        `f45_test.fail()` `RETURNS trigger LANGUAGE plpgsql` that raises, and a
        `BEFORE INSERT` trigger on the table calling it. `writePresence` commits
        (presence updated) and `recordStateChange` rejects; no row. Drop the
        trigger and `DROP SCHEMA f45_test CASCADE` in `finally`. The schema is
        outside `app`, so the catalog checks are unaffected.
    *   **The statement timeout:** the same, with a trigger function that runs
        `pg_sleep(3)` → `recordStateChange` rejects with SQLSTATE 57014; no row.
    *   **The CHECKs:** as superuser, direct INSERTs with `changed =
        '{battery}'`, with `changed = '{}'`, with `progress_reached` above
        `progress_total`, and with `error_message` over 512 bytes → each 23514.
    *   **Append-only:** as robot-link's role, UPDATE and DELETE → 42501. As
        superuser, after one row is seeded, `UPDATE app.robot_state_changes SET
        paused = paused` and `DELETE FROM app.robot_state_changes` → P0001 with
        hint `humanagi:immutable`, as `maps.int.test.ts` does for maps.
    *   **Cross-tenant:** under tenant A, `recordStateChange` for tenant B's
        robot id → 23503 (the composite foreign key); a direct INSERT with
        tenant B's `tenant_id` → 42501 (row-level security), as
        `telemetry.int.test.ts` does for samples.
    *   **Unchanged:** the existing assertion
        `expect(await resetPresence(dedicated)).toBe(2)` stays as it is:
        `app.robot_link_reset_presence()` is not modified.
*   **`services/api/test/db/telemetry.int.test.ts`:** as superuser, rows 100
    days and 1 day old in each table (the state-change INSERTs give
    `connected`, `paused`, `manual_run` and `changed`); after the prune, the
    100-day rows are gone, the 1-day rows remain, and the return value is at
    least 2.
*   **`services/api/test/db/fixtures/synthetic/tenants.ts`:**
    *   `rowBuilders.robot_state_changes`: an INSERT of `tenant_id, robot_id,
        time, connected, paused, manual_run, changed, gap_before` with `now(),
        true, false, false, '{connected}', false`, following the
        `telemetry_samples` builder;
    *   `seedStateChanges(superuser, seed)`: one such row per seeded robot,
        following `seedTelemetry`.
*   **`services/api/test/db/cross-tenant.int.test.ts`:**
    *   `KEY.robot_state_changes = "robot_id"`;
    *   the table in `NO_UPDATE` and `NO_DELETE`;
    *   `seedStateChanges` called in `beforeEach`.
*   **`services/api/test/db/catalog.int.test.ts`:**
    *   `ROBOT_LINK_TABLES` gains `robot_state_changes`;
    *   a test that its grants are exactly `SELECT, INSERT` to
        `humanagi_robot_link_rw` and `SELECT` to `humanagi_tenant_rw`, and that
        it is a hypertable with 1-day chunks and no TimescaleDB jobs.
*   **`services/api/test/db/fail-closed.int.test.ts`:**
    *   `HYPERTABLES` gains the table;
    *   the test that seeds `telemetry_samples` and expects the error "tenant
        context not set" covers both hypertables: it calls `seedStateChanges`
        beside `seedTelemetry`, both its raise loop and its "empty returns
        nothing" check iterate `["telemetry_samples", "robot_state_changes"]`,
        and it is titled "raises tenant context not set on the hypertables once
        they have rows".

### Phase P3: robot-link

Gate: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:link`. At the end
of P3, `docs/backlog.md` sets F-45 to `done` and this design gains a `##
Build notes` section with the measurements and anything that differed from the
plan.

#### 11. `services/robot-link/src/presence.ts`, `presence.test.ts` (Modify)

*   **What:**
    *   **`connected` on every open-stream write (F45-D8):** `snapshot`,
        `moved` and `renew` writes include `connected: true`; `disconnected`
        writes false; `connected` writes it with `connectedAt`, as before F-45.
    *   **`write()` gains a `record` argument:** true from `connected`,
        `snapshot`, `disconnected` and `moved`; false from `renew`.
    *   **The comparison base:** a map of robot id to `RecordedState`, next to
        `last` and `pending`, changed only inside the chain step.
    *   **The chain step,** for one write:
        1.  run `writePresence`;
        2.  if it throws: `presence_dropped`, the existing
            `robot_link.presence.dropped` log, `last` deleted; for a
            recordable write, the base deleted. Stop;
        3.  otherwise `presence_written`. For a renewal, stop;
        4.  if the robot has a base and `changedNames(base, state)` is empty:
            the base is kept; stop (no counter);
        5.  run `recordStateChange` with `base` (the robot's base, or none);
        6.  if it rejects: `history_dropped`, the base and `last` deleted, and a
            `robot_link.history.dropped` warning with `robot_id`, `tenant_id`
            and `code` (the SQLSTATE from `DbError.code`);
        7.  otherwise: the base set to `state`; on `written`,
            `history_written`, and `history_gap` when `gapBefore`.
    *   **`drain(): Promise<void>`:** resolves when every robot's chain is
        empty.
*   **Tests** (setup → expected), with the P2 fakes and the helper's `Stats`:
    *   a connect → the presence upsert, then `SET LOCAL statement_timeout` and
        an INSERT with every name and `gap_before = true`; `history_written` 1,
        `history_gap` 1;
    *   a connect, `snapshot()`, then a `snapshot()` differing only in battery →
        the third write runs no history statements;
    *   a connect, then a snapshot changing the activity → an INSERT with
        `changed = {activity}`, `gap_before = false`;
    *   a failed history INSERT, then the next snapshot → its INSERT has every
        name and `gap_before = true`; `history_dropped` 1, then
        `history_written` 1 and `history_gap` 1;
    *   a failed presence write for a snapshot → no history statements,
        `presence_dropped` 1, `history_dropped` 0; the next snapshot's INSERT has
        `gap_before = true`;
    *   a failed renewal, then an identical snapshot → the snapshot's presence
        upsert runs (`last` was cleared) and no history statements (the base is
        kept);
    *   a snapshot and a renewal → both presence upserts set `connected =
        true`;
    *   two connects with no close between (a replaced stream) → the second
        runs no history statements;
    *   `moved` → an INSERT with `changed = {site}`;
    *   `drain()` → resolves only after a slow pending write finishes.
    *   **Existing assertions:** every assertion that reads `sql` or `params` by
        length or index reads them from the presence upserts only, through a
        helper `upserts()` that returns the pairs whose SQL starts with `INSERT
        INTO app.robot_presence`. This includes `const [snap, renewal] = sql`,
        every `sql[0]` and `params[0]`, the ordering test's `order` and `calls`,
        and the failed-write test's `toHaveLength(1)`; their expected values
        stay.

#### 12. `services/robot-link/src/server.ts`, `server.test.ts` (Modify)

*   **What:** in `onEnd`, the close is written when the ending stream is the
    robot's current one, ready or not: `if (current)
    this.deps.presence.disconnected(c.target)` (the `c.ready &&` condition is
    removed; the comment says a replaced stream still writes none).
*   **Test:** in `server.test.ts`, a current stream that ends before it is ready
    → `RecordingPresence` records a `disconnected`; the existing "newest wins
    (R10)" test still records none for the replaced stream.
*   **Why:** F45-D11.

#### 13. `services/robot-link/src/main.ts` (Modify)

*   **What:**
    *   the `DbPresence` built for the link server becomes a named `const
        presence`, passed where it is today;
    *   `stop()` runs `link.close()`, then `commands.drain()`, then
        `presence.drain()`, then the existing shutdown and `core.close()`,
        inside the existing 8 s deadline;
    *   the daily prune's log message becomes "old telemetry and state changes
        dropped".
*   **Why:** CUJ 4: close writes commit before the pool closes, after the
    audited command answers.

#### 14. Link tests (Create / Modify)

*   **`services/api/test/link/support.ts` (Modify):** `docker()` accepts
    `"kill"` (`docker kill`, a crash: no graceful stop); a helper
    `stateChanges(superuser, robotId)` returns the robot's rows in time order.
*   **`services/api/test/link/state-changes.link.test.ts` (Create),** with
    synthetic robots (CLAUDE.md §5.2), `seedFleet` and `simRobot`:
    *   **The sequence**, for one robot, waiting with `until(...)` for each
        expected row before the next step:
        1.  `start()` → the first row is a gap row listing every name, with
            `connected = true`. The first snapshot's row follows, because the
            connect write carries no activity: its `changed` contains
            `activity`. The test records the robot's row count, then:
        2.  `setActivity(Activity.ACTIVITY_CHARGING)` → one row, `changed =
            {activity}`;
        3.  `latchError(ErrorReason.ERROR_REASON_STOP_REQUEST, "test fault")`
            (no run, so the simulator aborts nothing; it also sets its activity
            to ERROR) → one row, `changed = {activity, error}`;
        4.  `clearError()` (the simulator sets its activity back to IDLE) → one
            row, `changed = {activity, error}`;
        5.  `offlineFor(5_000)` → one row, `changed = {connected}`,
            `connected = false`, not a gap row;
        6.  the reconnect after the hold → one row, `changed = {connected}`,
            `connected = true`, not a gap row; the first snapshot after it
            writes no row (the count is checked again 6 s later: one snapshot
            interval plus 1 s).
    *   **A crash (CUJ 5):** a fleet of its own (`seedFleet(c, 3, "crash")`) and
        three robots; `docker("kill", "robot-link")`, then `docker("start",
        "robot-link")`; for each robot, wait with `until(..., 20_000)` until its
        newest row has `connected = true` and `gap_before = true`.
*   **`services/api/test/link/outage.link.test.ts` (Modify, CUJ 3):** take
    `const downAt = new Date()` after `docker("stop", "postgres")` returns. For
    each robot, wait with `until(...)` for its first row with `time > downAt`,
    and assert `gap_before = true`. For the dispatched robot this always holds
    (its run snapshots fail during the outage). For the two idle robots it is
    asserted only when `OUTAGE_MS > 40_000`: their 30 s lease renewal fails and
    clears `DbPresence.last`, so their next snapshot is written rather than
    skipped, fails, and deletes the base.
*   **`services/api/test/link/restart.link.test.ts` (Modify, CUJ 4):** take
    `const beforeStop = new Date()` immediately before `docker("stop",
    "robot-link")`; the existing `stoppedAt` stays for the `robotLinkLogs`
    check. The test runs `LINK_STORM_ROBOTS` robots (200 by default). For every
    robot, its rows with `time > beforeStop` start with either:
    1.  a close (`connected = false`, not a gap row, `changed = {connected}`),
        then a gap row with `connected = true`; or
    2.  a gap row with `connected = true` (its close was cut off by the stop
        deadline).

    The three robots in `fleet.robots.slice(0, 3)`, sent `stop_request` while
    robot-link was down, each also have a row whose `changed` contains `error`.
    The build notes record how many robots had form 1, and the drain time from
    the `robot_link.stopping` log line to the last close row's `time`.

### Verification Plan

*   `pnpm lint`, `pnpm typecheck`, `pnpm check:docs`, `pnpm check:migrations`.
*   `pnpm test`, `pnpm test:db`, `pnpm test:link`.
*   CI: every job green, the `robot-link-stack` job (the link tests in CI)
    included.
*   **One-off measurements,** with results in this design's build notes:
    1.  **The write time:** an uncommitted local patch to `presence.ts` logs
        `chain_ms` (each chain step's duration) at debug level. The baseline is
        robot-link built from the commit before F-45's P3, with the same patch.
        Each is built with `docker compose build robot-link` at its commit and
        run with the dev fleet (F-43, the scripted simulated fleet) for 30
        minutes. **Limit:** the p95 of a recordable write's chain step rises by
        at most 5 ms; above it, stop and return the design to review.
    2.  **The row rate:** rows per robot per hour over the F-45 run. Above 100,
        the build notes give the new size estimate for this design's Goal 7 and
        Technical Plan §6.
*   **Manual:** the claude.ai edits of plan item 5.
