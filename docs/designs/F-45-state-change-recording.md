# F-45 State-change recording

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-24; built in three phases, measurements and departures from the plan in [Build notes](#build-notes)). Approved (2026-12-24), after five design reviews
*   **Date:** 2026-12-24
*   **Backlog item:** F-45 (new; its entry is added to
    [`docs/backlog.md`](../backlog.md) in phase P1), split from F-14b Position
    history by the F-14b brainstorm (2026-12-23) so that recording starts before
    F-14b is designed and built.
*   **Implements:** the robot history in the data model (a `RobotStateChange`
    entity; [Architecture Design Document](../architecture/architecture-design.md),
    "Data model" and "Hypertables") for F-14b's status timeline (screen 03,
    history); an exception to D-18 and NFR-06 (retention per license tier),
    recorded in ADR-0052. Until the backlog entry exists, Goals 1–9 are the
    acceptance criteria.
*   **Depends on:** F-08 (robot-link and presence,
    [design](F-08-robot-link.md)), F-10 (presence v2,
    [design](F-10-fleet-dashboard.md)), F-14a (the site on stored positions,
    [design](F-14a-live-map.md)).
*   **Used by:** F-14b Position history (its status timeline).
*   **Related records:** [CLAUDE.md](../../CLAUDE.md) §15 (data model and
    retention); ADR-0052 (new, written in phase P1).
*   **Review history:** five design reviews on 2026-12-24 (the EGM workflow,
    CLAUDE.md §5.1). The author's decisions are F45-D1 to F45-D11, each tagged
    with the stage at which it was made; the other changes the reviews required
    are listed under [Decisions](#decisions), "Required by the reviews". The
    review reports and the F-14b brainstorm notes are working files and are not
    kept in the repository.

--------------------------------------------------------------------------------

## Terms

| Term | Meaning |
| --- | --- |
| robot-link | The service that holds every robot's gRPC stream, writes the robot's current state and publishes live events (`robot.state`) (F-08). |
| `DbPresence` | robot-link's presence writer (`services/robot-link/src/presence.ts`): one method per kind of write, and the per-robot chain. |
| Presence | One row per robot in `app.robot_presence`: its connection and current state, overwritten on every change. `connected` is a stored column, set by robot-link. |
| Startup reset | `app.robot_link_reset_presence()`, run once when robot-link starts: it sets `connected = false` and clears `online_until` on every presence row, because no stream survives a restart. It changes no other column. |
| Ready stream | A stream whose robot has sent its Hello and its first ClockProbe; only then does robot-link write the connect (F-08, `connection.ts`). The robot protocol sends the first snapshot after the ClockProbe, but a snapshot that arrives earlier is still processed. |
| Lease renewal | robot-link's write every 30 s that extends `online_until` while a ready stream is open. |
| Snapshot | A robot's `StateSnapshot` message: its full state, sent after every reconnect and whenever it changes. The simulator (robot-sim) also sends one every 5 s; the tests rely on that. |
| Close | robot-link's presence write when a stream ends: `connected = false`, `online_until = null`, `last_seen_at` (the time of the close), and the robot's current `site_id`, as every presence write names it. Of the recorded fields, only `connected` changes. |
| Move | A robot reassigned to another site while connected (`DbPresence.moved`, F-08 §5). |
| Replaced stream | A robot reconnects while robot-link still holds its old stream; the new stream takes over and the old one is closed without a close write (F-08's rule R10, "newest wins"; `server.ts`). |
| Per-robot chain | `DbPresence`'s queue of one robot's writes (`DbPresence.pending`): each write waits for the robot's previous one. |
| Recordable write | A presence write from a connect, a snapshot, a close or a move; never a lease renewal. These are exactly the writes that publish `robot.state`. |
| State-change row | One row of `app.robot_state_changes`: the robot's full recorded state after a change. |
| Comparison base | Per robot, in robot-link's memory: the recorded state of the last row this robot-link process committed for the robot, or of the last state it found unchanged. Empty when the process starts; deleted when a recordable write fails. |
| Gap row | A row with `gap_before = true`, written when robot-link has no comparison base: the state between the robot's previous row and this one was not recorded. It lists every name in `changed`. Not to be confused with [F-09](F-09-live-events.md)'s `resync` message. |
| Change row | A row with `gap_before = false`: it lists only the names that differ from the comparison base. |
| Unknown span | A period whose state the record doesn't hold; the coverage rules (Technical Plan §4) say where they are. |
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
robot-link compares each new state with its comparison base; whenever it has
none (after a start or a failed write), the next row is a gap row. Rows are kept
90 days (up to 92, because chunks are dropped daily) and isolated by tenant.

Nothing reads the table yet; F-14b's status timeline will.

## The Problem

F-14b's status timeline is meant to let operators find out why a robot was late,
where it got stuck, and whether it did what its run asked. Most of what that
timeline needs isn't kept today:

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
        position arrived, and drops samples when its telemetry buffer is full.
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
    total. Site, activity, maintenance and paused are added to the narrower list
    of connect, error, run and progress: they cost one column each, a field not
    recorded now can never be added for the past, and activity on the same row
    explains error and run changes. One limit is in Technical Plan §2
    (maintenance without a reason).
2.  **Never invent a change.** A change row is written only when a recorded field
    differs from the robot's comparison base (Terms), so a reconnect can't
    create a false change; a restart or a failed write produces a gap row,
    never a false change. A gap row lists every name in `changed`: it records
    the state, not a change, so readers filtering on `changed` skip gap rows.
3.  **Mark every gap robot-link can detect, on the robot's next recordable
    write.** That next row is a gap row after a robot-link start (a crash, a
    planned restart, a downgrade) and after a failed presence or history write.
    A robot whose last write failed and which never writes again has no gap row,
    and its last row stands. The one case not detected is a second robot-link
    process (Non-Goals).
4.  **No history row without its presence write, and a bounded history
    statement.** The history write runs only after its presence write has
    committed; if it fails, presence and the `robot.state` event stand. Each
    history statement has a 2 s timeout; a timeout is a failed history write,
    so the robot's next row is a gap row. The wait for a pool connection stays
    unbounded, as for every robot-link write today. Before release, the p95 of
    a recordable write's whole chain step may rise by at most 5 ms over the
    baseline (Verification Plan).
5.  **Same rules as every tenant table:** `tenant_id`, forced row-level
    security, robot-link inserts and never updates or deletes, a cross-tenant
    test, and a test that each row carries the robot's site at write time. The
    same-tenant cross-site read test comes with F-14b's read.
6.  **Kept 90 days (up to 92),** pruned with the stored positions (Technical Plan
    §6).
7.  **Row rate and size:** an estimated 10–100 rows per robot per hour, based on
    how often recorded fields change in the dev fleet, to be measured; about
    1.1–13 GB at 200 robots over 92 days (Technical Plan §6). If the measured
    rate exceeds 100 rows per robot per hour, the build notes re-estimate the
    size.
8.  **ADR-0052** records the new table and extends the existing 90-day
    exception to D-18 (retention per license tier) from stored positions to
    state changes. Stored positions have been kept 90 days since F-08, an
    exception to CLAUDE.md §15 and NFR-06. No new decision-log entry.
9.  **A planned restart writes close rows.** For each robot connected at the
    stop whose close write finishes within the stop deadline, the close row
    stands and its next connect is a gap row, so only the restart window is
    unknown. For a robot whose close was cut off, and for a robot already
    offline at the restart, the unknown span reaches back to its previous row
    (CUJ 4, CUJ 5).

## Non-Goals

*   **Reading or showing the record:** no API route and no console screen.
    F-14b designs the read with its timeline, and decides how to show the time
    after a robot's last row.
*   **Rebuilding the past:** samples carry activity and positions from before
    release, which F-14b reads; errors, runs and progress can't be rebuilt.
*   **Recovering offline spans across a restart:** a robot offline at a restart
    has its offline span shown as unknown (Alternatives, "Persistent markers").
*   **Battery and link history:** stored positions keep them already.
*   **Positions, stops and gaps in samples:** F-14b's read.
*   **Operator commands:** `app.commands` keeps them already.
*   **Robot events** (POI reached, capture done, arrived): not in the snapshot;
    F-18 and F-23 own runs and reports.
*   **What a run or a waypoint means:** F-18 will define runs for dispatched
    missions. This item records what robots report today, as reported.
*   **Changing the robot protocol:** no new message or field.
*   **Adding a maintenance flag to presence:** F-10's scope (Alternatives,
    "Record a maintenance flag beside the reason").
*   **Retention per license tier:** 90 days (the author's decision; ADR-0052).
*   **Alerting on history faults:** the counter and the warning log are the
    signal, as for presence today; alerting belongs with the monitoring items.
*   **More than one robot-link process:** product phase 1 runs one: it listens
    on one port on one host, and `humanagi upgrade` stops the old container
    before starting the new one. Row order and the in-memory comparison base
    both rest on it (Risks).

## Decisions

The author's decisions, each tagged with the stage at which it was made:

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
    compares in memory and opens the history transaction only when a row is
    due.
*   **F45-D8, every write from an open stream sets `connected = true`** (third
    review). Snapshot, move and renewal writes set it as well as the connect;
    only a close sets it false.
*   **F45-D9, `history_dropped` counts history-write failures only** (third
    review). Presence failures keep their own counter, `presence_dropped`.
*   **F45-D10, a row is a gap row exactly when robot-link holds no comparison
    base for the robot** (fourth review; Terms).
*   **F45-D11, robot-link writes the close whenever the ending stream is the
    robot's current one,** whether or not it is ready (fourth review). A
    replaced stream still writes none.

Required by the reviews:

*   **One clock:** every row's time is set by the database at insert (Technical
    Plan §3).
*   **The gap column name** `gap_before`, because F-09 already has a `resync`
    message.
*   **Coverage rules** for readers, three of them (Technical Plan §4); the time
    after a robot's last row is left to F-14b.
*   **robot-link drains its presence writes on a graceful stop,** after the
    command answers (Technical Plan §5).
*   **A 2 s statement timeout on the history transaction** (Technical Plan §5).
*   **The restart limits stated as they are** (fifth review): a restart makes a
    robot's offline span unknown; this is accepted, not fixed (Goal 9, CUJ 5).

From the F-14b brainstorm: record from release on, with no backfill; 90 days
for positions and state changes.

## Open Questions

None for this item. The F-14b questions (the read, the timeline, re-maps) stay
with F-14b.

## Critical User Journeys (CUJs)

F-45 has no screen. Its journeys are those of the record itself; F-14b's
timeline is the first reader. Times in the journeys are write times (Technical
Plan §3).

### CUJ 1: An error and its reset are kept

*   **Given:** robot Q-07 is connected and recording is live.
*   **When:** Q-07 latches error `e-9` (reason `stop_request`) at 10:42, and an
    operator resets it at 10:51.
*   **Then:** two change rows exist:
    *   written just after 10:42: `error_id = e-9`, its reason and message,
        `changed` contains `error` (and `activity`, if the robot reports a
        different activity while in error);
    *   written just after 10:51: the error fields empty, `changed` contains
        `error`.

    Presence shows only the current state, as today.

### CUJ 2: A reconnect is not a change

*   **Given:** Q-07 is idle and recorded; robot-link has not restarted since
    Q-07's last row.
*   **When:** its link drops, robot-link closes the stream, and Q-07 reconnects
    20 s later, still idle.
*   **Then:** two change rows, each with `changed = {connected}`: false at the
    close, true at the reconnect. A close changes only `connected` among the
    recorded fields (Terms). The first snapshot after the reconnect writes no
    row: nothing differs.

### CUJ 3: A lost write is marked, not hidden

*   **Given:** robot-link's writes fail for two minutes (the database is
    unavailable), during which Q-07 pauses and resumes.
*   **When:** writes succeed again, and Q-07's next snapshot arrives.
*   **Then:** that snapshot's row is a gap row. A reader knows the state between
    the previous row and this one was not recorded. No rows are reconstructed
    for the pause and resume.

### CUJ 4: robot-link is upgraded while robots are connected

*   **Given:** 12 robots are connected.
*   **When:** `humanagi upgrade` stops robot-link (SIGTERM) and starts the new
    version, and the robots reconnect.
*   **Then:** each robot whose close write finished within the stop deadline has
    a close change row; after the restart, each robot's connect is a gap row.
    The span between them (the restart window) is unknown. A robot whose close
    was cut off has only the gap row, so its unknown span reaches back to its
    previous row.

### CUJ 5: A robot is offline across a restart

*   **Given:** Q-07 disconnected yesterday; its close change row is recorded.
*   **When:** robot-link is upgraded overnight, and Q-07 reconnects this morning.
*   **Then:** Q-07's close row stands; its connect is a gap row, because the new
    process holds no base. The span between them is unknown, although Q-07 was
    offline at its last record. Stored positions have no samples in that span,
    which is consistent with it.

### CUJ 6: robot-link crashes

*   **Given:** 12 robots are connected.
*   **When:** robot-link is killed, starts again, and the robots reconnect.
*   **Then:** each robot's connect is a gap row: the new process holds no base,
    and no close was written. The span back to each robot's previous row is
    unknown (coverage rule 1).

### CUJ 7: A robot roams

*   **Given:** Q-07 is connected and recorded.
*   **When:** it roams to another access point and opens a new stream before
    robot-link has noticed the old one is dead, so the new stream replaces the
    old.
*   **Then:** no close row and, if nothing else changed, no row at all: the
    connect compares equal to the base. The record keeps Q-07 connected
    throughout.

### CUJ 8: Positions and changes are pruned together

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
   in memory      DbPresence compares with the robot's comparison base   (new)
                    a base, and nothing changed → no row, no transaction
                    a base, some names changed  → a change row is due
                    no base                     → a gap row is due
                                                │  when a row is due
                                                ▼
   transaction 2  recordStateChange(...)                      (new)
                    SET LOCAL statement_timeout = '2s'
                    insert the row; resolves, or rejects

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
| `time` | timestamptz not null default `clock_timestamp()` | When the row was written (Technical Plan §3) | |
| `connected` | boolean not null | The robot's stream to robot-link is open | `connected` |
| `site_id` | uuid null | The robot's site; no foreign key, as for samples (F-14a §3) | `site` |
| `activity` | text null | As in presence (`idle`, `navigating`, …); null when not reported | `activity` |
| `maintenance_reason` | text null | Set while maintenance is active with a reason; null otherwise | `maintenance` |
| `paused` | boolean not null | The run is paused on the robot | `paused` |
| `error_id` | text null | The latched error | `error` |
| `error_reason` | text null | Its reason code | `error` |
| `error_message` | text null | The robot's message | `error` |
| `error_reset_required` | boolean null | Whether an operator must reset it | `error` |
| `run_id` | uuid null | The robot's run, as the robot reports it (robots keep it after the run ends) | `run` |
| `mission_name` | text null | The run's mission file | `run` |
| `manual_run` | boolean not null | Started on the robot, not dispatched; false with no run | `run` |
| `mission_result` | text null | How the last run ended, as the robot reports it (kept until a new result) | `mission_result` |
| `progress_reached` | integer null | Waypoints reached, as the robot counts them | `progress` |
| `progress_total` | integer null | Waypoints in the run | `progress` |
| `changed` | text[] not null | The names whose columns differ from the comparison base; every name on a gap row | |
| `gap_before` | boolean not null default false | The gap mark (Terms, "Gap row") | |

*   **Recorded names:** nine, in this order ("Technical Plan §2 order"):
    `connected`, `site`, `activity`, `maintenance`, `paused`, `error`, `run`,
    `mission_result` and `progress`. A name counts as changed when any of its
    columns differs. The table above is the contract F-14b reads;
    `packages/db` exports it as `RECORDED_FIELDS`.
*   **Why `changed` is stored:** a convenience for F-14b's filters ("rows where
    the error changed"); it could be recomputed from consecutive rows, but the
    writer compares anyway. Filters skip gap rows.
*   **Why `activity` is recorded though samples keep it:** it explains error and
    run changes on the same row. Samples stay the source for activity over time
    (they are dated by when the robot observed it, Technical Plan §3).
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
    minus the robot's `age_ms`. Assuming F-14b shows an 8-hour shift across
    about 1,000 pixels (about 29 s per pixel), an offset of a few seconds moves
    a row by at most one pixel.
*   **Order:** a robot's rows are in order because the per-robot chain runs one
    robot's writes one at a time, in one robot-link process (Non-Goals). The
    database doesn't enforce it: the history write runs in its own transaction.
*   **A clash on the unique key** (two rows of one robot in the same
    microsecond) fails the history write (Technical Plan §5); the next row is a
    gap row.

### 4. Changes, gaps and coverage

*   **Recordable writes:** `DbPresence` runs the history step after
    `connected`, `snapshot`, `disconnected` and `moved`, never after `renew`.
*   **The new state:** the presence upsert returns the robot's recorded columns
    (`RETURNING`), so every row holds the full state, whatever part of it the
    write carried. Every presence write names `site_id`, so the upsert always
    updates and returns a row; a missing row is a defensive error.
*   **`connected` in presence (F45-D8):** connect, snapshot, move and renewal
    writes set `connected = true`; only a close sets it false.
*   **The close (F45-D11):** robot-link writes the close whenever the ending
    stream is the robot's current one, whether or not it became ready. Today
    (F-08) it writes one only for a ready stream; a stream that sent a snapshot
    and ended before its ClockProbe would otherwise leave presence, and the
    record, saying connected. A stream ended by the Hello timeout for a robot
    with no presence row now creates that row with `connected = false`, and the
    history step writes a gap row saying disconnected, which is true. A replaced
    stream still writes none.
*   **The comparison base (F45-D7, F45-D10):** as in Terms. It is set after each
    recordable write that wrote a row or found nothing changed, and deleted after
    each failed one. A connect doesn't touch it, so a reconnect or a replaced
    stream compares against the state robot-link last recorded.
*   **The history step,** in `DbPresence`:
    *   **with a base:** it compares in memory. If no recorded name differs,
        nothing more happens; otherwise it calls `recordStateChange` for a
        change row with the changed names;
    *   **with no base:** it calls `recordStateChange` for a gap row with every
        name.

    `recordStateChange` only inserts the row it is given.
*   **The first connect and the first snapshot:** normally the connect is
    written first (Terms, "Ready stream"), so the robot's first row is a gap row
    from the connect and the first snapshot's row follows. If a snapshot is
    processed first, it writes the gap row and the connect usually compares
    equal. Either way the robot's first row is a gap row with `connected =
    true`.
*   **The outcomes,** as `DbPresence` sees them:

    | Outcome | Meaning | Base | Counted |
    | --- | --- | --- | --- |
    | written | a row was inserted | set to the new state | `history_written`, and `history_gap` for a gap row |
    | unchanged | a base, and nothing differed: no row, no transaction | kept (equal to the new state) | none |
    | dropped | the history write failed (including a timeout) | deleted | `history_dropped` |
    | not attempted | the presence write of a recordable write failed | deleted | `presence_dropped` (as today) |
    | skipped | a lease renewal: no history step | untouched | none |

*   **After a failed recordable write,** `DbPresence` also forgets its
    in-memory copy of the robot's last snapshot (`last`, as it does after any
    failed presence write), so the next snapshot is written rather than skipped
    as identical, and the gap row comes with it.

#### Coverage rules

For readers, in order of precedence:

1.  A robot's state is recorded from a row up to its next row, unless that next
    row is a gap row. Before a gap row, back to the previous row, the state is
    unknown. A robot's first row is a gap row, so nothing is known before it.
2.  After a `connected = false` row that is followed by a change row, the robot
    had no stream to robot-link until that change row. The close row's time can
    lag the stream's real end by up to about 15 s (Technical Plan §3).
3.  While `connected = false`, and on a connect row until the robot's first
    snapshot after the connect, the state columns are the last state the robot
    reported, not observed state. If that snapshot differs, it writes a row; if
    it doesn't, the state is confirmed.

After a robot's last row, the record says nothing; F-14b decides how to show the
present, using presence. F-45 only writes the rows that make these rules true.

### 5. Transactions and failure

*   **Two transactions, one after the other, inside the per-robot chain:**
    1.  `writePresence` upserts presence and publishes `robot.state`, as today,
        and returns the recorded columns;
    2.  when a row is due, `recordStateChange` inserts it in its own
        transaction.

    The second waits for the first, so no history row commits without its
    presence write. If the second fails, presence and the event stand.
*   **Latency:** transaction 2 sets `SET LOCAL statement_timeout = '2s'` after
    the wrapper's own opening statements, below robot-link's 30 s login default
    (`20261220100000_robot_link_core.sql`). A timeout is a failed history write:
    the base is deleted and the next row is a gap row. The timeout bounds each
    history statement, not the delay to the chain: the transaction still waits
    for a connection from robot-link's pool (6 connections, shared with
    presence, telemetry and commands; no limit on the wait), as every
    robot-link write does today.
*   **Crashes:** a crash loses every robot's base, so each robot's next row is a
    gap row (CUJ 6). This includes a crash between the two transactions of any
    write.
*   **The graceful stop:** on SIGTERM, robot-link closes every stream
    (`link.close()`, up to 2 s), and each close queues a close write, which
    starts at once. It then drains the command answers (`commands.drain()`,
    which records audited answers) and then `DbPresence.drain()`, which waits
    for every robot's chain to empty, before the database pool closes. All of
    this shares the 8 s stop deadline (`STOP_DEADLINE_MS`). A close write cut off
    by the deadline is missing: the robot's next row is a gap row anyway.
*   **The shared transaction wrapper is unchanged.** `recordStateChange` runs
    in robot-link's tenant role with the same audit-exemption reason as
    `writePresence` ("robot telemetry and presence", ADR-0044), which covers
    state changes as presence history; the Python twin (`humanagi_db`,
    ADR-0051) is not affected.
*   **Cost:** no database reads. Transaction 2 runs only when a change row or a
    gap row is due; battery and signal snapshots add no history work.

### 6. Roles, security, size and retention

*   **Row-level security forced,** policy `tenant_isolation` for
    `humanagi_robot_link_rw`, `humanagi_tenant_rw` and `humanagi_owner`, as on
    `telemetry_samples`.
*   **Grants:** `INSERT` only to `humanagi_robot_link_rw`, as on
    `telemetry_samples` (robot-link never reads the table); `SELECT` to
    `humanagi_tenant_rw` (for F-14b). No `UPDATE` or `DELETE` for anyone. The
    trigger `robot_state_changes_append_only` uses `app.maps_append_only()`, the
    generic "rows never change" function that also guards `site_map_periods`.
    `drop_chunks` fires no row triggers, so pruning is unaffected.
*   **Audit:** not audited, like presence and samples. These are records of
    what robots report, not changes made through the platform (CLAUDE.md §2
    rule 16).
*   **Size:** about 250–300 bytes a row with its index entry (more for long
    error messages), to be checked against the measured table. At 200 robots
    (F-08 §13's capacity basis), 10–100 rows per robot per hour and 92 days:
    about 4–44 million rows, 1.1–13 GB. The table is not compressed: TimescaleDB,
    in the version F-08 pinned, refuses compression on tables with row-level
    security (F-08 spike A; `20261220300000_telemetry_samples.sql`).
*   **Retention:** `app.robot_link_prune_telemetry()` also drops this table's
    chunks that ended more than 90 days ago, from robot-link's existing daily
    job. A chunk holds one day and the job runs daily, so rows are kept 90–92
    days. The name is kept, so an older robot-link can still call it. F-20's
    planned takeover of the prune (F-08) covers both tables.
*   **ADR-0052** records the table and the retention exception (Goal 8).

### 7. Observability

*   **Counters:** robot-link's `robot_link.stats` line gains `history_written`,
    `history_gap` and `history_dropped`, named like today's `presence_written`
    and `presence_dropped`.
*   **Log:** each failed history write is logged at warning level as
    `robot_link.history.dropped`, with the robot, the tenant and the error's
    SQLSTATE, as failed presence writes are logged as
    `robot_link.presence.dropped` today. A history drop right after a committed
    presence write is, by construction, a fault in the history write alone.

### 8. Rollout and version skew

*   **Order:** the migration (table, grants, the changed prune function), then
    robot-link. `humanagi upgrade` runs migrations before it restarts
    services.
*   **An older robot-link on the new schema** writes no rows, and its prune
    call works: the function keeps its signature.
*   **The new robot-link needs the new schema.**
*   **A downgrade and an upgrade again:** the older version writes no rows; when
    the new one starts, each robot's next row is a gap row, so that time shows
    as unknown.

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
| Every robot-link start, planned or not, makes each robot's next row a gap row | Accepted. For robots connected at a clean stop, the drained close rows bound the unknown span to the restart window; for robots offline at the restart, the span from their close to their next connect becomes unknown (CUJ 5) |
| The graceful stop's drain is cut off by the 8 s deadline | Those robots have no close row; their next row is a gap row, so the unknown span reaches back to their previous row |
| A slow history write holds a pool connection shared with presence, telemetry and commands | The 2 s statement timeout; a timeout becomes a gap row (Technical Plan §5) |
| More than one robot-link process (two running during an upgrade) would interleave a robot's rows and make the in-memory base stale | Product phase 1 runs one robot-link at a time (Non-Goals) |
| A robot that flaps (a field changing back and forth, or a link that keeps dropping) writes a row per flap | As presence does today; the row rate is measured before release (Goal 7) |
| Tenant isolation fails, so one tenant's rows reach another | Forced row-level security with the `tenant_isolation` policy; cross-tenant and fail-closed tests (plan item 10) |
| The added transaction slows presence writes | No reads; the transaction runs only when a row is due; the chain step is measured before release, with a 5 ms p95 limit (Goal 4) |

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
    the robot was offline.

#### Record inside F-14b, as its first phase

*   **Mechanism:** one design and one review for the record, the reads and the
    screens.
*   **Why not:** the record would wait for all of F-14b, and every day before it
    starts is a day with no history.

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

*   **Mechanism:** robot-link reads the robot's last row on each connect and
    after a failure; a connect over a last row saying connected is gap-marked,
    an in-memory flag marks rows after a failure, and a replaced stream is
    exempted.
*   **Why not:** it needs three special-case rules and a fourth check for a
    restart after a failed connect, all resting on the inference "the last row
    says connected, so no close was recorded", which a restart invalidates; and
    each read probes up to 93 chunks. Rejected by author (F45-D10).

#### Trust a close row across a restart

*   **Mechanism:** at the first write after start, read the robot's last row; if
    it says `connected = false`, write a change row instead of a gap row.
*   **Why not:** only the old process knew about writes that failed after that
    row. It would record "no stream" for a connected robot after a recurring
    history-only fault and a restart, after a crash between a reconnect's two
    transactions, after a downgrade, and after a database outage followed by a
    restart. Guarding it with presence's `last_seen_at` fixes the first three
    but not the outage, and compares robot-link's clock with the database's. It
    also brings back the read. Rejected by author (fifth review).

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

#### Persistent markers (persist the bases at a clean stop)

*   **Mechanism:** at the end of a fully drained stop, robot-link persists its
    intact bases; the next start reads and deletes them with the reset, and the
    reset function also deletes them so a downgrade invalidates them.
*   **Why not:** it is the only correct way to keep "no stream" for robots
    offline across a restart (CUJ 5), but it adds persistent state, changes the
    reset function, and still needs a per-robot guard on `last_seen_at` for a
    reset that failed at start, which reopens an outage-only hole. The gain is a
    "no stream" span instead of an unknown one. Rejected by author (fifth
    review); F-14b can ask for it.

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

*   **Mechanism:** a gap row stores presence's `last_seen_at`, the last time the
    robot was heard from, narrowing the unknown span.
*   **Why not:** during a database outage, failed writes don't advance
    `last_seen_at`, so the column would claim "unheard from" for a robot that was
    connected; and `RETURNING` gives the value after the write, not before.

#### A lease renewal writes the pending gap row

*   **Mechanism:** after a failure, the next renewal inserts the gap row from
    the state its upsert returns.
*   **Why not:** after a failed history write, presence holds the latest state,
    so this would work there; after a failed presence write, presence may be
    stale. The gap row comes with the robot's next snapshot in either case, at
    the cost of a longer unknown span for a robot that reports rarely.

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
    table nobody reads yet; a separate chain would also compare against bases
    whose rows haven't committed. The 2 s statement timeout keeps a slow history
    write from holding the shared pool for long.

#### An insert-only database function with an exception block

*   **Mechanism:** TypeScript compares; a PL/pgSQL function inserts inside an
    exception block.
*   **Why not:** the columns would be spelled in SQL too, for no gain once the
    second transaction isolates failures.

#### Alert on a run of dropped history writes, or reconcile daily

*   **Mechanism:** after N drops in a row, log at error level and report history
    as degraded; or have the daily prune job compare presence and history
    writes.
*   **Why not:** new state and thresholds for a signal that already exists: a
    history drop after a committed presence write is a history-only fault
    (Technical Plan §7). Alerting belongs with the monitoring items.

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

*   **Mechanism:** CLAUDE.md §15's rule, a fixed 12 months for this table; only
    positions keep the exception.
*   **Why not:** 90 days for both, so the timeline and the stored positions
    cover the same span. 12 months would need no exception and stays small
    (about 4–52 GB at 200 robots), so the choice is about matching positions,
    not about volume. Kept at 90 days by the author (F-14b brainstorm; confirmed
    in the fifth review).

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
    are already kept 90 days (since F-08), an exception to CLAUDE.md §15 and
    NFR-06.
*   **Decision,** as bullets:
    *   storage: an append-only hypertable `app.robot_state_changes` with 1-day
        chunks and row-level security; uncompressed, because TimescaleDB, in the
        version F-08 pinned, refuses compression on tables with row-level
        security (F-08 spike A);
    *   rows: one full-state row per change;
    *   writer: robot-link, in a second transaction after each recordable
        presence write that changed a recorded field. It compares with the last
        state it recorded for the robot, kept in memory; when it has none (after
        a start or a failed write) it writes a gap row (this design, Technical
        Plan §4);
    *   retention: chunks dropped once they ended more than 90 days ago, for
        `telemetry_samples` and `robot_state_changes`, pruned together (rows are
        kept up to 92 days, because chunks are dropped daily).
*   **Options considered:** the chosen option; derive history from stored data;
    event rows; comparing against the last row in the database; a savepoint in
    the presence transaction; persisting the bases at a clean stop; license-tier
    retention. Each with its reason from this design's Alternatives.
*   **Consequences:** the record starts at release; robot-link versions released
    before F-45 write no rows; every robot-link start makes each robot's next
    row a gap row, so a robot offline across a restart has its offline span
    shown as unknown.
*   **Revisit when:** a second robot-link process is planned; a service exposes
    license-tier retention; F-14b needs offline spans recovered across restarts
    or finds the coverage rules insufficient.
*   **References:** this design; F-08; F-14a; CLAUDE.md §15; NFR-06.
*   **Why:** new storage and a retention exception need a record (CLAUDE.md
    §5.3).

#### 2. `docs/adr/README.md` (Modify)

*   **What:** a row after ADR-0051's, with "—" in the decision-log column (see
    item 1): `| [0052](0052-robot-state-changes.md) | — | Robot state changes:
    an append-only record of each robot's state changes, kept 90 days with the
    stored positions; an exception to D-18 and NFR-06; notes on ADR-0037 and
    ADR-0044 | 1 | Accepted |`.
*   **Why:** the index lists every ADR.

#### 3. `docs/adr/0037-database-roles-and-tenant-context.md`, `docs/adr/0044-shared-database-package.md` (Modify)

*   **What:** a "Note from F-45 (merge date)" section in each, after the
    existing notes and before `## References`, and F-45 added to each ADR's
    header line that lists later notes ("Amended by" or equivalent):
    *   ADR-0037: "`humanagi_robot_link_rw` also inserts into
        `app.robot_state_changes` (insert only), whose `tenant_isolation` policy
        names it (ADR-0052)."
    *   ADR-0044: "`recordStateChange` is a third named unaudited write for
        robot-link, after `writeTelemetry` and `writePresence`, with the same
        fixed reason, 'robot telemetry and presence', which covers state changes
        as presence history (ADR-0052)."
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
        ADR-0052". The list of ADRs written per item ends today with "…,
        ADR-0024, ADR-0037, ADR-0044 and ADR-0046) and the template."; after the
        edit it ends with "…, ADR-0024, ADR-0037, ADR-0044 and ADR-0046;
        ADR-0052, an exception to D-18 and NFR-06 with no decision of its own,
        in F-45, which also noted ADR-0037 and ADR-0044) and the template."
*   **Why:** CLAUDE.md and the Architecture Design Document must agree where
    they overlap. `pnpm check:docs` compares entity names and NFR IDs; the
    `RobotStateChange` row, the retention exception and the NFR-06 values are
    compared by reading both.

#### 5. `docs/architecture/architecture-design.md` (Modify)

*   **What,** with this exact text:
    *   **Data-model table:** after the `TelemetrySample` row, the same
        `RobotStateChange` row as in CLAUDE.md.
    *   **Hypertables paragraph:** after "retention from the tenant's license
        tier (default 12 months).", add "Telemetry samples and robot state
        changes are exceptions: kept 90 days and not compressed, because
        TimescaleDB, in the version pinned, refuses compression on tables with
        row-level security (ADR-0052)."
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
        Implements: data model (robot state history for F-14b's timeline); NFR-06 exception (ADR-0052). Design: [F-45-state-change-recording.md](designs/F-45-state-change-recording.md).
        Depends on: F-08, F-10, F-14a. Inputs: none.
        - robot-link records each robot's state changes (connected, site, activity, maintenance, paused, error, run, mission result, waypoint progress) in an append-only `app.robot_state_changes`, one full-state row per change, with a gap row whenever robot-link has no record of the robot's last state (after a start or a failed write).
        - A failed history write never rolls back presence; a graceful stop writes a close row for each robot whose write finishes within the stop deadline.
        - Kept 90 days with the stored positions; row-level security; cross-tenant and fail-closed tests.
        ```

        Status `approved` (CLAUDE.md §5.1 step 4); it becomes `building` at the
        start of P2 and `done` when P3's gate passes and the backlog's
        definition of done is met;
    *   F-14b's entry: `Depends on: F-14a, F-45. Inputs: 5.`, and a bullet "The
        status timeline reads `app.robot_state_changes` (F-45).";
    *   the out-of-order note near the top of the backlog gains the pair "F-45
        before F-14b", in the note's existing form.
*   **Why:** the backlog is the build order (CLAUDE.md §5.1).

#### 7. `docs/designs/F-45-state-change-recording.md`, `docs/designs/README.md` (Modify)

*   **What:** set Status to "Approved (date)" in this design and in its row of
    `docs/designs/README.md`.
*   **Why:** CLAUDE.md §5.1 step 4.

### Phase P2: database and `packages/db`

Gate: `pnpm check:migrations`, `pnpm lint`, `pnpm typecheck`, `pnpm test`,
`pnpm test:db`. At the start of P2, set F-45 to `building` in `docs/backlog.md`.

#### 8. `db/migrations/20261231100000_robot_state_changes.sql` (Create)

The timestamp sorts after `20261230100100_telemetry_site_index.sql`. The file is
modelled on `20261220300000_telemetry_samples.sql`:

*   **Header comment:** what the table records; that it is pruned with
    `telemetry_samples` at 90 days; that it isn't compressed (row-level
    security; F-08 spike A); that the prune function now covers both tables
    (ADR-0052).
*   **Shape:** a `-- migrate:up` section that runs under `SET LOCAL ROLE
    humanagi_owner;` and ends with `RESET ROLE;`, so every object is owned by
    `humanagi_owner` (the catalog test checks this), and the repository's
    forward-only `-- migrate:down` marker (as in the model file).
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
    *   `GRANT INSERT` to `humanagi_robot_link_rw`; `GRANT SELECT` to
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

*   **Names first:**
    *   `RecordedName`: the nine names, in Technical Plan §2 order.
    *   `RecordedState`: `siteId: string | null`, `connected: boolean`,
        `activity: string | null`, `maintenanceReason: string | null`, `paused:
        boolean`, `errorId: string | null`, `errorReason: string | null`,
        `errorMessage: string | null`, `errorResetRequired: boolean | null`,
        `runId: string | null`, `missionName: string | null`, `manualRun:
        boolean`, `missionResult: string | null`, `progressReached: number |
        null`, `progressTotal: number | null`.
    *   `RECORDED_FIELDS: Readonly<Record<RecordedName, readonly (keyof
        RecordedState)[]>>`, in Technical Plan §2 order: `connected` →
        `[connected]`; `site` → `[siteId]`; `activity` → `[activity]`;
        `maintenance` → `[maintenanceReason]`; `paused` → `[paused]`; `error` →
        `[errorId, errorReason, errorMessage, errorResetRequired]`; `run` →
        `[runId, missionName, manualRun]`; `mission_result` →
        `[missionResult]`; `progress` → `[progressReached, progressTotal]`.
*   **`writePresence`:**
    *   the upsert gains `RETURNING site_id, connected, activity,
        maintenance_reason, paused, error_id, error_reason, error_message,
        error_reset_required, run_id, mission_name, manual_run, mission_result,
        progress_reached, progress_total`;
    *   in the transaction callback: the upsert; then, if it returned no row
        (a defensive check), throw `new DbError("presence upsert returned no
        row", { cause: undefined })`, whose `code` is undefined; then publish
        `robot.state` as today;
    *   it returns `Promise<RecordedState>`: the returned row mapped to camel
        case. Renewals ignore the result.
*   **`changedNames(base, state): RecordedName[]`** (new, pure): the names of
    `RECORDED_FIELDS` whose columns differ, in Technical Plan §2 order.
*   **`recordStateChange(core, tenantId, robotId, state, options)`** (new,
    insert-only):
    *   `options`: `{ changed: readonly RecordedName[]; gapBefore: boolean;
        requestId: string }`; `requestId` is `robot-link:<connection id>`, as
        for `writePresence`; the caller passes a non-empty `changed`;
    *   one `core.tx` in robot-link's tenant role with the same audit-exemption
        reason as `writePresence`; its first statement is `SET LOCAL
        statement_timeout = '2s'`;
    *   then `INSERT INTO app.robot_state_changes (tenant_id, robot_id,
        connected, site_id, activity, maintenance_reason, paused, error_id,
        error_reason, error_message, error_reset_required, run_id,
        mission_name, manual_run, mission_result, progress_reached,
        progress_total, changed, gap_before) VALUES ($1, …, $17, $18::text[],
        $19)`;
    *   it resolves `void`, and rejects with errors wrapped by `wrap()` into
        `DbError`, as `writePresence` does.
*   **Exports from `index.ts`:** `recordStateChange`, `changedNames`,
    `RECORDED_FIELDS`, and the types `RecordedState` and `RecordedName`.
*   **`pruneTelemetry`'s doc comment:** "Drops telemetry and state-change
    chunks older than 90 days".
*   **`robot-link.test.ts`:** each `calls[i]` of `recordingCore` keeps its
    existing fields (its `sql: string[]` and its first statement's `params`), so
    the existing assertions stand. Each also gains `statements: { sql: string;
    params: unknown[] }[]`, every statement of that transaction. The fake
    answers through a `respond(sql, params)` callback, whose default returns a
    snake-case presence row (the INSERT's columns plus the table's defaults) for
    `INSERT INTO app.robot_presence` and `[]` for everything else; a test can
    make it throw. Cases (setup → expected):
    *   the existing case "names only the columns given" asserts on the INSERT
        column list (the SQL before ` ON CONFLICT`), not the whole statement;
    *   `writePresence` → `RETURNING` in the SQL; the mapped row returned;
    *   the upsert answers no row → it rejects with `DbError`, and nothing is
        published;
    *   `changedNames`: equal states → `[]`; activity and error differ →
        `["activity", "error"]`;
    *   `recordStateChange` with every name and `gapBefore: true` → `SET LOCAL
        statement_timeout = '2s'`, then one INSERT whose `$18` is all nine
        names and `$19` is `true`;
    *   with `changed = ["activity"]` and `gapBefore: false` → one INSERT,
        `$18` `["activity"]`, `$19` `false`;
    *   the INSERT throws → it rejects with `DbError`.
*   **`services/robot-link/src/presence.test.ts`,** so that P2's gate passes
    with the new `writePresence`:
    1.  the `presence()` helper's `core.tx` returns `fn`'s result;
    2.  its `query` answers through a stateful `respond`: it keeps each robot's
        merged presence row, starting from the table's defaults (`connected`,
        `paused` and `manual_run` false; all else null), merges each upsert's
        columns, and returns the merged row;
    3.  the two custom cores (the ordering test and "writes the next snapshot
        in full after a failed write") use the same `respond`;
    4.  the helper also returns its `Stats`;
    5.  existing assertions are unchanged in P2: robot-link doesn't record
        history yet.

#### 10. Database tests (Modify)

*   **`services/api/test/db/robot-link-db.int.test.ts`**, through robot-link's
    login (`humanagi_robot_link`, which switches to `humanagi_robot_link_rw`)
    unless stated otherwise. Each step calls `writePresence` with the change
    the matching `DbPresence` method would write, then `recordStateChange` with
    the `changed` and `gapBefore` robot-link would compute.
    *   **One row per change:** a first write as a gap row (every name) → a gap
        row; then a snapshot change with `changed = ["activity"]` → one change
        row.
    *   **A close and a reconnect:** a first gap row, then a close and a connect,
        each as a change row with `changed = ["connected"]` → three rows.
    *   **The site at write time:** a first gap row on site 1, then a move to site
        2 with `changed = ["site"]` → the second row has `site_id` = site 2.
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
    *   **Insert-only:** as robot-link's role, SELECT, UPDATE and DELETE → 42501.
        As superuser, after one row is seeded, `UPDATE app.robot_state_changes
        SET paused = paused` and `DELETE FROM app.robot_state_changes` → P0001
        with hint `humanagi:immutable`, as `maps.int.test.ts` does for maps.
    *   **Cross-tenant:** under tenant A, `recordStateChange` for tenant B's
        robot id → 23503 (the composite foreign key); a direct INSERT with
        tenant B's `tenant_id` → 42501 (row-level security), as
        `telemetry.int.test.ts` does for samples. Both are checked with
        `expectSqlState` on the rejected `DbError`, whose `code` carries the
        SQLSTATE.
    *   **Unchanged:** `expect(await resetPresence(dedicated)).toBe(2)` (see
        item 8).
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
    *   a test that its grants are exactly `INSERT` to `humanagi_robot_link_rw`
        and `SELECT` to `humanagi_tenant_rw`, like the existing insert-only
        check for `telemetry_samples`, and that it is a hypertable with 1-day
        chunks and no TimescaleDB jobs.
*   **`services/api/test/db/fail-closed.int.test.ts`:**
    *   `HYPERTABLES` gains the table;
    *   the test that seeds `telemetry_samples` and expects the error "tenant
        context not set" covers both hypertables: it calls `seedStateChanges`
        beside `seedTelemetry`, both its raise loop and its "empty returns
        nothing" check iterate `["telemetry_samples", "robot_state_changes"]`,
        and it is titled "raises tenant context not set on the hypertables once
        they have rows".

### Phase P3: robot-link

Gate: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:link`. When P3's
gate passes and the backlog's definition of done is met, set F-45 to `done` in
`docs/backlog.md`, and add a `## Build notes` section to this design with the
measurements and anything that differed from the plan.

#### 11. `services/robot-link/src/presence.ts`, `presence.test.ts` (Modify)

*   **What:**
    *   **`connected` on every open-stream write (F45-D8):** `snapshot`,
        `moved` and `renew` writes include `connected: true`; `disconnected`
        writes false; `connected` writes it with `connectedAt`, as before F-45.
    *   **The history step runs for writes that publish:** `publish` is true
        exactly for the recordable writes, so `write()` gains no new argument.
    *   **The comparison base:** a map of robot id to `RecordedState`, next to
        `last` and `pending`, changed only inside the chain step.
    *   **The chain step,** for one write:
        1.  run `writePresence`;
        2.  if it throws: `presence_dropped`, the existing
            `robot_link.presence.dropped` log, `last` deleted; for a
            recordable write, the base deleted. Stop;
        3.  otherwise `presence_written`. For a renewal, stop;
        4.  if the robot has a base: `changed = changedNames(base, state)`; if
            it is empty, the base is kept; stop (no counter). Otherwise a change
            row is due (`gapBefore = false`);
        5.  if the robot has no base: a gap row is due, with every name
            (`gapBefore = true`);
        6.  run `recordStateChange` with `changed` and `gapBefore`;
        7.  if it rejects: `history_dropped`, the base and `last` deleted, and a
            `robot_link.history.dropped` warning with `robot_id`, `tenant_id`
            and `code` (the SQLSTATE from `DbError.code`); otherwise the base set
            to `state`, `history_written`, and `history_gap` for a gap row.
    *   **`drain(): Promise<void>`:** `while (this.pending.size > 0) await
        Promise.allSettled([...this.pending.values()]);`.
*   **Tests** (setup → expected), with the P2 fakes and the helper's `Stats`:
    *   a connect → the presence upsert, then `SET LOCAL statement_timeout` and
        an INSERT with every name and `gap_before = true`; `history_written` 1,
        `history_gap` 1;
    *   a connect, `snapshot()`, then a `snapshot()` differing only in battery →
        the third write runs no history statements;
    *   a connect, then a snapshot changing the activity → an INSERT with
        `changed = {activity}`, `gap_before = false`;
    *   a connect, a failed history INSERT, then the next snapshot → its INSERT
        has every name and `gap_before = true`; `history_dropped` 1, then
        `history_written` 1 and `history_gap` 1;
    *   a connect, then a failed presence write for a snapshot → no history
        statements for it, `presence_dropped` 1, `history_dropped` 0; the next
        snapshot's INSERT has `gap_before = true`;
    *   a connect, a failed renewal, then an identical snapshot → the snapshot's
        presence upsert runs (`last` was cleared) and no history statements (the
        base is kept);
    *   a snapshot and a renewal → both presence upserts set `connected =
        true`;
    *   two connects with no close between (a replaced stream) → the second
        runs no history statements;
    *   a connect, then `moved` → an INSERT with `changed = {site}`;
    *   `drain()` → resolves only after a slow pending write finishes.
    *   **Existing assertions:**
        *   every assertion that reads `sql` or `params` by length or index
            reads them from the presence upserts only, through a helper
            `upserts()` that returns the pairs whose SQL starts with `INSERT
            INTO app.robot_presence`. This includes `const [snap, renewal] =
            sql`, every `sql[0]` and `params[0]`, and the failed-write test's
            `toHaveLength(1)`; their expected values stay;
        *   the ordering test counts presence upserts in its fake `query`
            instead of `core.tx` calls, and holds the first presence upsert
            until released. It asserts 1 presence upsert before release and 2
            after, in order; history statements are ignored.

#### 12. `services/robot-link/src/server.ts`, `server.test.ts` (Modify)

*   **What:** in `onEnd`, the close is written when the ending stream is the
    robot's current one, whether or not it is ready: `if (current)
    this.deps.presence.disconnected(c.target)` (the `c.ready &&` condition is
    removed; the comment says a replaced stream still writes none).
*   **Tests:**
    *   `start()` gains an optional `helloTimeoutMs`. A new test passes 1 ms,
        starts a `SimRobot`, waits until `stats.get("disconnects.no_hello") >
        0`, and expects `presence.kinds(robot)` to equal `["disconnected"]`;
    *   the "newest wins (R10)" test gains `expect(presence.kinds(ROBOT_IDS[0])).
        not.toContain("disconnected")` before cleanup.
*   **Why:** F45-D11.

#### 13. `services/robot-link/src/main.ts` (Modify)

*   **What:**
    *   the `DbPresence` built for the link server becomes a named `const
        presence`, passed where it is today;
    *   `stop()` runs `await link.close(); await commands.drain(); await
        presence.drain();`, then `commands.stop()`, `cache.stop()` and the
        rest as today, then `core.close()`, inside the existing 8 s deadline;
    *   the daily prune's log message becomes "old telemetry and state changes
        dropped".
*   **Why:** CUJ 4: the audited command answers are written first, then the
    close rows, both before the pool closes.

#### 14. Link tests (Create / Modify)

*   **`services/api/test/link/support.ts` (Modify):**
    *   `docker()` accepts `"kill"` (`docker kill`, a crash: no graceful stop);
    *   a helper `stateChanges(superuser, robotId)` returns the robot's rows as
        `{ time: Date; connected: boolean; gapBefore: boolean; changed: string[];
        siteId: string | null; errorId: string | null }[]`, `ORDER BY time`.
*   **`services/api/test/link/state-changes.link.test.ts` (Create),** with
    synthetic robots (CLAUDE.md §5.2), `seedFleet` and `simRobot`:
    *   **The sequence**, for one robot, waiting with `until(...)` for each
        expected row before the next step:
        1.  `start()` → the robot's first row is a gap row with `connected =
            true`, and by the time the first snapshot is processed some row has
            the activity set (Technical Plan §4, "The first connect and the
            first snapshot"). The test records the robot's row count, then:
        2.  `setActivity(Activity.ACTIVITY_CHARGING)` → one change row,
            `changed = {activity}`;
        3.  `latchError(ErrorReason.ERROR_REASON_STOP_REQUEST, "test fault")`
            (no run, so the simulator aborts nothing; it also sets its activity
            to ERROR) → one change row, `changed = {activity, error}`;
        4.  `clearError()` (the simulator sets its activity back to IDLE) → one
            change row, `changed = {activity, error}`;
        5.  `offlineFor(5_000)` → one change row, `changed = {connected}`,
            `connected = false`;
        6.  the reconnect after the hold → one change row, `changed =
            {connected}`, `connected = true`; the first snapshot after it writes
            no row (the count is checked again 6 s later: one snapshot interval
            plus 1 s).
    *   **A crash (CUJ 6):** a fleet of its own (`seedFleet(c, 3, "crash")`) and
        three robots. Wait with `until(...)` for each robot's first gap row;
        take `const killedAt = new Date()` immediately before `docker("kill",
        "robot-link")`; then `docker("start", "robot-link")`. Wait with
        `until(..., 20_000)` until each robot has a row with `time > killedAt`,
        `gapBefore = true` and `connected = true`, and assert no close row
        (`connected = false`) between `killedAt` and that row.
*   **`services/api/test/link/outage.link.test.ts` (Modify, CUJ 3):** take
    `const downAt = new Date()` after `docker("stop", "postgres")` returns.
    *   **The dispatched robot:** wait with `until(...)` for its first row with
        `time > downAt`, and assert `gapBefore = true`; its run snapshots fail
        during the outage.
    *   **The two idle robots:** wait and assert the same only when `OUTAGE_MS >
        40_000` (the 30 s lease renewal, then the next 5 s snapshot, plus 5 s of
        margin). In that case their renewal fails and clears `DbPresence.last`,
        so their next snapshot is written instead of skipped; that write fails
        and deletes the base, so their next row is a gap row.
*   **`services/api/test/link/restart.link.test.ts` (Modify, CUJ 4):** take
    `const beforeStop = new Date()` immediately before `docker("stop",
    "robot-link")`; the existing `stoppedAt` stays for its own check. The test
    runs `LINK_STORM_ROBOTS` robots (200 by default). After the robots are
    online, wait with `until(..., 30_000)` until every robot has a gap row with
    `time > beforeStop`. Then, for every robot, its rows with `time >
    beforeStop` start with either:
    1.  a close change row (`connected = false`, `changed = {connected}`), then
        a gap row with `connected = true`; or
    2.  a gap row with `connected = true` (its close was cut off by the stop
        deadline).

    Each of the three robots in `fleet.robots.slice(0, 3)` (whose `stop_request`
    the test queues while robot-link is down, through the API, and which
    robot-link delivers after the restart) also has a row with `time >
    beforeStop` whose `errorId` is set. The test prints, with `console.info`,
    how many robots had form 1 and the drain time, from the `robot_link.stopping`
    line in `robotLinkLogs(beforeStop)` to the last close row's `time`; the build
    notes copy them (for information; no limit).

### Verification Plan

*   `pnpm lint`, `pnpm typecheck`, `pnpm check:docs`, `pnpm check:migrations`.
*   `pnpm test`, `pnpm test:db`, `pnpm test:link`.
*   CI: every job green, the `robot-link-stack` job (the link tests in CI)
    included.
*   **One-off measurements,** with results in this design's build notes:
    1.  **The chain step's time:** an uncommitted local patch to `presence.ts`
        logs `chain_ms` (each chain step's duration) at debug level. The
        baseline is robot-link built from the commit before F-45's P2, with the
        same patch. Each is built with `docker compose build robot-link` at its
        commit and run with the dev fleet (F-43, the scripted simulated fleet)
        for 30 minutes. **Limit:** the p95 of a recordable write's chain step
        rises by at most 5 ms; above it, stop and return the design to review.
    2.  **The row rate:** rows per robot per hour over the F-45 run. Above 100,
        the build notes give the new size estimate for this design's Goal 7 and
        Technical Plan §6.
*   **Manual:** the claude.ai edits of plan item 5.

## Build notes

Built in three phases on `develop`: P1 `0ddd743` (documents), P2 `2e6f462`
(migration, `packages/db`, database tests), P3 `ba7c5f1` (robot-link, link
tests).

### Checks

*   `pnpm lint`, `pnpm typecheck`, `pnpm check:docs` and
    `pnpm check:migrations` are clean.
*   `pnpm test` passes (`packages/db` 69, robot-link 103, api 508, and the
    other workspaces), `pnpm test:db` 730 of 730, and `pnpm test:link` 22 of
    22. The restart link test reported "200/200 robots had a close row;
    drain 130 ms".
*   CI for `ba7c5f1` (run 51583366964): all 16 jobs green, `robot-link-stack`
    included. P1 and P2 were green as well.

### Measurements (2026-12-24)

How they were run, and where this differs from the Verification Plan:

*   The plan asked for each version to be built with
    `docker compose build robot-link`. Both versions ran instead in the dev
    stack's robot-link container, which mounts `services/robot-link/src` and
    `packages/db/src` and reloads them with `tsx watch`. For the baseline, the
    five robot-link and `packages/db` source files P2 and P3 change were
    checked out from `0ddd743` into the working tree. Afterwards all of them
    were restored from `HEAD`.
*   The timing patch logged an `f45.chain` line with `ms` at info level, not
    `chain_ms` at debug level, so no log level had to change. It timed each
    chain step that publishes an event: connect, snapshot changes and close.
    Lease renewals were not timed, because they record nothing.
*   Run A (F-45) ran for 3 h 51 min with the dev fleet's 15 connected robots.
    It was meant to run for 30 minutes, but closing the fleet's standard input
    did not stop it. Run B (baseline) ran for 30 minutes. The like-for-like
    comparison is run A's first 30 minutes against run B. Both windows start
    with the fleet connecting.

| Chain step time | Writes | p50 | p95 | p99 |
| --- | --- | --- | --- | --- |
| Baseline (`0ddd743`), 30 min | 1,701 | 4.32 ms | 10.85 ms | 38.78 ms |
| F-45, first 30 min | 1,702 | 6.57 ms | 14.49 ms | 32.46 ms |
| F-45, whole run (3 h 51 min) | 12,770 | 5.42 ms | 11.03 ms | 16.86 ms |

*   **Measurement 1, the chain step: within the limit.** Over the matching
    windows the p95 rose by 3.6 ms, under the 5 ms limit. The median rose by
    about 1–2 ms, which is the second transaction. Run B logged no warnings
    and no errors.
*   **Measurement 2, the row rate: above the estimate.** Run A wrote 12,750
    rows for its 15 robots: about 3,300 an hour once all robots were
    connected. That is about 220 rows per robot per hour averaged over the
    fleet. The 8 robots running scene scripts wrote about 412 an hour each;
    the rest wrote almost none. The design estimated 10–100. Outside gap
    rows, the names most often in `changed` were `activity` (11,412 rows),
    `progress` (9,353), `run` (4,028) and `mission_result` (4,020). Then came
    `paused` (260), `connected` (169), `error` (154) and `maintenance` (1).
    The dev fleet's scripts repeat short missions back to back, so these
    rates are an upper bound rather than a forecast for real patrols.
*   **New size estimate (Goal 7, Technical Plan §6).** Measured on 18,128
    rows: 193 bytes per row on average, and 369 bytes per row with indexes
    and chunk overhead (`hypertable_size`). At 200 robots for 92 days:
    *   about 97 million rows and about 36 GB, at the fleet-wide 220 rows per
        robot per hour;
    *   about 182 million rows and about 67 GB, at 412, if every robot were as
        busy as the scripted ones.

    The design's estimate was 1.1–13 GB. Waypoint `progress` is the field a
    real patrol is most likely to change often, one row per waypoint. If the
    size matters, recording fewer `progress` steps is a design change for
    review; it is not made here.

### Departures from the plan

*   **Test schema grant.** The database test that makes the history insert
    fail uses a trigger function in a test schema, `f45_test`. That schema
    needs `GRANT USAGE … TO PUBLIC`: TimescaleDB checks the chunk trigger's
    privilege under a role other than `humanagi_robot_link_rw`, and a grant to
    that role alone failed with 42501. The grant is commented in the test.
*   **`recordStateChange` returns `void`.** The gap row's `changed` (every
    recorded name) is computed in `presence.ts`, as `ALL_RECORDED` from
    `RECORDED_FIELDS`, and passed in like any other `changed`. A helper for it
    in `packages/db`, which the plan did not list, was dropped.
*   **Restart link test.** The plan said each robot's rows after
    `beforeStop` start with a close row and then a gap row, or with the gap
    row alone. The first run failed: one robot wrote a change row between
    `beforeStop` and the stop. The test now finds each robot's first gap row
    after `beforeStop` and allows change rows before it, ending in at most one
    close row.
*   **Hello-timeout server test.** It uses `withholdHello` with a 300 ms Hello
    timeout and a test robot that reconnects after 50 ms. With the default
    60 s reconnect delay the test timed out.
*   **Dev fleet.** On a freshly reset dev database, `pnpm dev:fleet` needs
    `pnpm catalogue:import` first ("the sensor catalogue is empty"). This
    comes from F-43, not F-45, and needed no code change.

## Note from F-14b (2026-12-25)

State rows are the source of activity over time. F-14b's history read takes activity, paused, error, run and connected from this table's rows under the rules above, and takes only the path, stops and position gaps from telemetry samples (F14b-D6, [F-14b design](F-14b-position-history.md)). This replaces the statement in Technical Plan §2 (The table) that samples stay the source for activity over time.

## Note (2027-01-02, F-18b)

- **`progress_unit`.** `app.robot_state_changes` gains `progress_unit` (`waypoint` or `step`) with `CHECK (progress_unit IS NULL OR progress_total IS NOT NULL)`; rows recorded before it keep NULL, read as `waypoint`. `progress_reached` / `progress_total` count waypoints or mission steps, as the unit says.
- **The recorder.** `RecordedState` gains `progressUnit`; `RECORDED_FIELDS.progress` is `[progressReached, progressTotal, progressUnit]`, so a change of unit alone is a `progress` change; the INSERT gains a parameter, so `changed` is `$19::text[]` and `gap_before` is `$20` (`packages/db/src/robot-link.ts`).
