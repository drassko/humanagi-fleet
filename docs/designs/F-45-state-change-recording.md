# F-45 State-change recording

*   **Author:** Dragan Stankovski
*   **Status:** Proposed, revised after the first review (2026-12-24)
*   **Date:** 2026-12-24
*   **Backlog item:** F-45 (new), split from F-14b Position history
    ([`docs/backlog.md`](../backlog.md)) by the F-14b brainstorm (2026-12-23)
    so that recording starts before F-14b is designed and built.
*   **Depends on:** F-08 (robot-link and presence,
    [design](F-08-robot-link.md)), F-10 (presence v2,
    [design](F-10-fleet-dashboard.md)), F-14a (the site on stored positions,
    [design](F-14a-live-map.md)).
*   **Used by:** F-14b Position history (its status timeline).
*   **Related records:** [CLAUDE.md](../../CLAUDE.md) §15 (data model and
    retention), [ADR-0044](../adr/0044-shared-database-package.md) (the
    shared database package, amended here), ADR-0052 (new, written in P1).
*   **Review history:** first review (2026-12-24), Stages 5–9; the design was
    revised along the intermediate zoom-out's changes R1–R6 and S1, with the
    author's decisions F45-R1–R3 under [Decisions](#decisions).

--------------------------------------------------------------------------------

## Terms

| Term | Meaning |
| --- | --- |
| robot-link | The service that holds every robot's gRPC stream, writes the robot's current state and publishes live events (F-08). |
| Presence | One row per robot in `app.robot_presence`: its connection and current state, overwritten on every change. |
| Lease renewal | robot-link's write every 30 s that extends `online_until` while a stream is open; it changes no state. |
| Snapshot | A robot's `StateSnapshot` message: its full state, sent after every reconnect and whenever it changes. |
| Move | A robot reassigned to another site while connected (`DbPresence.moved`, F-08 §5). |
| Recordable write | A presence write from a connect, a snapshot, a close or a move; never a lease renewal. |
| State-change row | One row of `app.robot_state_changes`: the robot's full recorded state after a change. |
| Gap mark | `gap_before = true` on a row: the state between the robot's previous row and this one was not recorded. Not to be confused with F-09's `resync` message. |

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

Rows are written in the same transaction as the robot's presence, but a failure
of the record never stops presence. Where robot-link knows the record has a
hole, the next row carries a gap mark. Rows are kept 90 days and isolated by
tenant.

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
*   **Some history exists, but not this.** `app.telemetry_samples` keeps
    position, activity, battery and link about once a second for 90 days;
    `app.commands` keeps every command with its time and outcome. Neither
    says:
    *   which error was latched, why, and when it was cleared;
    *   when a run started and ended, and how it ended;
    *   how many waypoints were reached, and when;
    *   when a robot connected and disconnected. A gap in the samples doesn't
        prove the robot was offline: robot-link stores a sample only when a new
        position arrived, and drops samples when it is busy.
*   **`app.mission_runs` is not a run log.** It has a row only for runs that
    uploaded data (F-12).
*   **No backfill is possible.** Once presence is overwritten, the values are
    gone. Each day before recording starts is a day F-14b can never show.

Recording through today's presence writes unchanged would produce wrong
history:
*   **Failed writes are dropped on purpose,** so a history row written the same
    way could be lost without trace.
*   **robot-link's copy of the last state is reset on every reconnect and
    restart,** so each one would look like a change.
*   **The change test compares battery and signal too,** so a 1 % battery step
    would become a row.

## Goals

1.  **Record what F-14b's timeline needs, from release on.** For every robot, a
    row for each change of: connected; site (a move); activity; maintenance;
    paused; the error (id, reason, message, reset required); the run (id,
    mission name, manual or not); how the last run ended; waypoints reached of
    total.
    *   This is wider than the brainstorm's narrow list (connect, error, run,
        progress). A full-state row costs almost nothing per extra column, and
        what isn't recorded now can never be added later.
2.  **Never invent a change.** A row is written only when a recorded field
    differs from the robot's last row in the database, not from robot-link's
    memory, so reconnects and restarts can't create false changes.
3.  **Mark the holes robot-link can detect,** with a gap mark on the next row:
    *   a failed history or presence write;
    *   a connect over a last row that still says connected (a restart, a
        crash, a failed reset, a replaced stream).

    Holes robot-link can't detect, such as a database outage it never saw, are
    not marked.
4.  **Never history without presence, and never stop presence for history.** A
    row commits only with the presence write it belongs to; a failure of the
    record rolls back the record alone, and presence and the `robot.state`
    event still commit.
5.  **Same rules as every tenant table:** `tenant_id`, forced row-level
    security, robot-link inserts and never updates or deletes, cross-tenant and
    same-tenant cross-site tests.
6.  **Kept 90–91 days,** pruned with the stored positions.
7.  **Small:** an estimated 10–100 rows per robot per hour. Not yet measured:
    the Verification Plan measures it.
8.  **ADR-0052** records the new table, and the retention exception: stored
    positions have been kept 90 days since F-08, against CLAUDE.md §15's "per
    licence tier (default 12 months)" and NFR-06. The ADR writes that down and
    extends it to state changes. It is an exception to D-18, with no new
    D-numbered decision.

## Non-Goals

*   **Reading or showing the record:** no API route and no console screen.
    F-14b designs the read with its timeline.
*   **Rebuilding the past:** samples carry activity and positions from before
    release, which F-14b reads; errors, runs and progress can't be rebuilt.
*   **Battery and link history:** `app.telemetry_samples` keeps them already.
*   **Positions, stops and gaps in samples:** F-14b's read.
*   **Operator commands:** `app.commands` keeps them already.
*   **Robot events** (POI reached, capture done, arrived): not in the snapshot;
    F-18 and F-23 own runs and reports.
*   **What a run or a waypoint means:** F-18 will define runs for dispatched
    missions. This item records what robots report today, as reported.
*   **Changing the robot protocol:** no new message or field.
*   **Retention per licence tier:** 90 days, as decided; ADR-0052 records the
    exception.
*   **More than one robot-link process:** phase 1 runs one (Risks).

## Decisions

Taken by the author while drafting (2026-12-23):

*   **F45-D1, row shape: the full recorded state per change.** Each row holds
    every recorded field after the change and lists which fields changed. The
    state at a moment is the last row at or before it.
*   **F45-D2, the comparison lives in robot-link's TypeScript**
    (`writePresence` in `packages/db`). It reuses the normalisation
    `snapshotFields` already applies to presence, and is unit-tested with
    `writePresence`; a database function would repeat that normalisation in
    SQL.
*   **F45-D3, a TimescaleDB hypertable,** pruned with the stored positions.

Taken by the author in the first review (2026-12-24):

*   **F45-R1, a history failure never stops presence.** The history step runs
    inside a savepoint; if it fails, presence and its event still commit and
    the robot's gap flag is set (Technical Plan §5).
*   **F45-R2, the savepoint through a helper in `packages/db`:**
    `q.savepoint(fn)`. The shared transaction wrapper refuses `SAVEPOINT` from
    handler code (ADR-0044); the helper is the one sanctioned way, and
    ADR-0044 is amended.
*   **F45-R3, 1-day chunks,** as CLAUDE.md §15 and `telemetry_samples`. Rows
    are kept 90–91 days, like positions.

Also changed in the revision, following the review's required changes (no
choice between defensible answers):
*   **The gap rule (R1):** a connect over a last row that still says connected
    is marked as a gap. It replaces the drafted startup path, which could leave
    holes unmarked.
*   **When the flag clears (R2):** the in-memory gap flag clears only when a row
    is written.
*   **The coverage rules (R3)** are written as precedence rules.
*   **The rename (R6):** `resync` becomes `gap_before`, because F-09 already
    has a `resync` message.
*   **One clock per record (S1):** every row's time is set by the database at
    insert. The ordering rule, `changeAt` and `recorded_at` are gone.

From the F-14b brainstorm: record from release on, with no backfill; 90 days
for positions and state changes.

## Open Questions

None for this item. The F-14b questions (the read, the timeline, re-maps) stay
with F-14b.

## Critical User Journeys (CUJs)

F-45 has no screen. Its journeys are those of the record itself; F-14b's
timeline is the first reader.

### CUJ 1: An error and its reset are kept

*   **Given:** robot Q-07 is connected and recording is live.
*   **When:** Q-07 latches error `e-9` (reason `stop_request`) at 10:42, and an
    operator resets it at 10:51.
*   **Then:** two rows exist:
    *   at 10:42: `error_id = e-9`, its reason and message, `changed =
        {error}`;
    *   at 10:51: the error fields empty, `changed = {error}`.

    Presence shows only the current state, as today.

### CUJ 2: A reconnect is not a change

*   **Given:** Q-07 is idle; its last row says connected, idle, not paused, no
    error, no run.
*   **When:** its link drops, robot-link closes the stream, and Q-07 reconnects
    20 s later, still idle.
*   **Then:** two rows, each with `changed = {connected}`: false at the close,
    true at the reconnect, neither with a gap mark. The first snapshot after
    the reconnect writes no row: nothing differs.

### CUJ 3: A lost write is marked, not hidden

*   **Given:** robot-link's writes fail for two minutes (the database is
    unavailable), during which Q-07 pauses and resumes.
*   **When:** writes succeed again, and Q-07's next snapshot arrives.
*   **Then:** that snapshot's row carries a gap mark, even if its state equals
    the last row. A reader knows the state between the previous row and this
    one was not recorded. The pause and resume are not invented afterwards.

### CUJ 4: robot-link restarts

*   **Given:** robot-link crashes with 12 robots connected; their last rows say
    connected.
*   **When:** it starts again, and the robots reconnect.
*   **Then:** each robot's `connected` row carries a gap mark, because its last
    row still said connected: the record doesn't know when it went. Until a
    robot reconnects, its last row still says connected; readers bound that
    span by presence (coverage rule 4). robot-link's startup is unchanged.

### CUJ 5: Positions and changes are pruned together

*   **Given:** rows older than 90 days.
*   **When:** robot-link's daily prune runs.
*   **Then:** 1-day chunks of `telemetry_samples` and of `robot_state_changes`
    older than 90 days are dropped.

## Technical Plan (Architecture)

### 1. Where recording sits

```text
 robot ──StateSnapshot──▶ robot-link ── DbPresence: connected / snapshot /
                                          disconnected / moved (recordable)
                                          renew (not recordable)
                                                     │
                      writePresence(core, tenant, change, { record, gap })
                      one transaction:
                        1. upsert app.robot_presence … RETURNING the
                           recorded columns                      (today, + RETURNING)
                        2. if record: q.savepoint(…)              (new)
                             a. read the robot's last row of
                                app.robot_state_changes
                             b. compare; work out `changed` and `gap_before`
                             c. insert a row if anything changed or gap_before
                           a failure rolls back 2 only
                        3. publish robot.state                    (today)
                      returns { history: written | unchanged | dropped | skipped }

 daily prune ── app.robot_link_prune_telemetry() also drops
                robot_state_changes chunks older than 90 days     (changed)
```

robot-link's startup reset is unchanged. Nothing else writes the table.

### 2. The table

`app.robot_state_changes`, a hypertable on `time` with 1-day chunks.

| Column | Type | Meaning | `changed` name |
| --- | --- | --- | --- |
| `tenant_id` | uuid not null | Tenant (row-level security) | |
| `robot_id` | uuid not null | The robot; `(tenant_id, robot_id)` references `app.robots` | |
| `time` | timestamptz not null default `clock_timestamp()` | When the row was written (§3) | |
| `connected` | boolean not null | The robot's stream to robot-link is open | `connected` |
| `site_id` | uuid null | The robot's site; no foreign key, as for samples (F-14a §3) | `site` |
| `activity` | text null | As in presence (`idle`, `navigating`, …); null when not reported | `activity` |
| `maintenance_reason` | text null | Set while maintenance is active | `maintenance` |
| `paused` | boolean not null | The run is paused on the robot | `paused` |
| `error_id` | text null | The latched error | `error` |
| `error_reason` | text null | Its reason code | `error` |
| `error_message` | text null | The robot's message | `error` |
| `error_reset_required` | boolean null | Whether an operator must reset it | `error` |
| `run_id` | uuid null | The robot's run | `run` |
| `mission_name` | text null | The run's mission file | `run` |
| `manual_run` | boolean not null | Started on the robot, not dispatched | `run` |
| `mission_result` | text null | How the last run ended | `mission_result` |
| `progress_reached` | integer null | Waypoints reached, as the robot counts them | `progress` |
| `progress_total` | integer null | Waypoints in the run | `progress` |
| `changed` | text[] not null | The names, in the order above, whose columns differ from the last row | |
| `gap_before` | boolean not null default false | The gap mark (Terms) | |

*   **Recorded names:** nine, `connected`, `site`, `activity`, `maintenance`,
    `paused`, `error`, `run`, `mission_result` and `progress`. A name counts as
    changed when any of its columns differs. The table above is the contract
    F-14b reads; `packages/db` exports it as `RECORDED_FIELDS`.
*   **Values** are those presence holds, so the same CHECKs as presence apply,
    and one normalisation (`snapshotFields`) serves both tables.
*   **Key and index:** unique `(tenant_id, robot_id, time)`. TimescaleDB
    requires the time column in a unique key. It serves the last-row read and,
    later, F-14b's reads per robot.
*   **Not recorded:** battery, link, signal, charging, and allowed and
    supported commands. Telemetry keeps battery and link; F-14b's timeline
    doesn't use the rest.

### 3. Time

*   **One clock:** every row's `time` is the database's `clock_timestamp()` at
    insert. A robot's writes already run one after another in robot-link, so
    its rows are in order by construction.
*   **The offset against stored positions:** samples are dated by receive time
    minus the robot's `age_ms`, usually milliseconds. On F-14b's timeline,
    which shows about 29 s per pixel over a shift, that difference can't be
    seen.
*   **A clash on the unique key** (two rows of one robot in the same
    microsecond) fails the history step alone (§5); the next recordable write
    carries a gap mark.

### 4. Changes, gaps and coverage

*   **Recordable writes:** `DbPresence` passes `record: true` from `connected`,
    `snapshot`, `disconnected` and `moved`, and never from `renew`. A lease
    renewal therefore neither reads nor writes the record.
*   **The new state:** the presence upsert returns the robot's recorded columns
    (`RETURNING`), so every row holds the full state, whatever part of it the
    write carried. A robot's first row is built the same way.
*   **What counts as a change:** a recorded name whose columns differ between
    the new state and the robot's last row, read inside the transaction, never
    robot-link's memory. A robot's first row lists every name in `changed`.
*   **The gap mark (`gap_before`) is set when either holds:**
    *   **the write is a connect,** and the last row says `connected = true`:
        no close was recorded, after a crash, a failed startup reset, a
        replaced stream or a rollback to an older robot-link;
    *   **robot-link's gap flag for the robot is set** (below).
*   **robot-link's gap flag**, per robot, in memory:
    *   **set** when a recordable write fails, or when `writePresence` reports
        `history: dropped`;
    *   **read** when the write runs, not when it is queued;
    *   **cleared** only when `writePresence` reports `history: written`;
    *   **untouched** by lease renewals, which neither set nor clear it.
*   **A row is inserted** when `changed` isn't empty or `gap_before` is true. A
    gap row may have an empty `changed`.
*   **Coverage rules, for readers, in order of precedence:**
    1.  A robot's state is recorded from a row up to its next row, unless that
        next row has a gap mark. Before a gap-marked row, back to the previous
        row, the state is unknown.
    2.  After a `connected = false` row without a gap mark, the robot had no
        stream to robot-link until its next row.
    3.  Before a robot's first row, nothing is known.
    4.  After a robot's last row, its state is known only while
        `app.robot_presence` agrees with that row. If presence says
        disconnected and the last row says connected, the time since the last
        row is unknown.

    F-14b reads these rules; F-45 only writes the rows that make them true.

### 5. Transactions and failure

*   **Presence first, the record inside a savepoint.** `writePresence` upserts
    presence, then runs the history step in `q.savepoint(fn)`, then publishes
    `robot.state`, in one transaction.
    *   If the history step fails, the savepoint is rolled back, presence and
        the event commit, and `writePresence` returns `history: dropped`.
    *   If presence or the event fails, everything rolls back as today, the
        robot's gap flag is set, and the failure path is today's (counted as
        `presence_dropped`, logged).
*   **`q.savepoint(fn)`** is a new method of the shared transaction wrapper in
    `packages/db`:
    *   it issues `SAVEPOINT`, runs `fn`, and `RELEASE`s or rolls back to the
        savepoint;
    *   it returns `{ ok: true, value } | { ok: false, error }` and never
        throws `fn`'s error;
    *   audit rows can't be queued inside it (`q.audit` throws there), so no
        audit row can describe a rolled-back change;
    *   `afterCommit` callbacks registered inside it are dropped if it rolls
        back.

    Handler code still can't issue transaction control directly (ADR-0044,
    amended).
*   **Cost:** each recordable write adds one last-row read and, on a change,
    one insert. Recordable writes include every snapshot write, and robots send
    a snapshot for battery and signal changes too. So the read runs at the rate
    of snapshot presence writes, not only of recorded changes.
    *   **The read:** `ORDER BY time DESC LIMIT 1`, limited to the last 91
        days. It probes the newest chunks first, so a robot quiet for days
        costs one index probe per empty chunk, at most about 91.
    *   **Measured:** the Verification Plan measures the added time.

### 6. Roles, security and retention

*   **Row-level security forced,** policy `tenant_isolation` for
    `humanagi_robot_link_rw`, `humanagi_tenant_rw` and `humanagi_owner`, as on
    `telemetry_samples`.
*   **Grants:** `SELECT, INSERT` to `humanagi_robot_link_rw` (it reads the last
    row); `SELECT` to `humanagi_tenant_rw` (for F-14b). No `UPDATE` or `DELETE`
    for anyone. The trigger `robot_state_changes_append_only` uses
    `app.maps_append_only()`, the generic "rows never change" function that
    also serves `site_map_periods`; it now serves a robot-link table too.
    `drop_chunks` fires no row triggers, so pruning is unaffected.
*   **Audit:** not audited, like presence and samples. These are records of
    what robots report, not changes made through the platform (CLAUDE.md rule
    16).
*   **Pruning:** `app.robot_link_prune_telemetry()` also drops this table's
    chunks older than 90 days, from robot-link's existing daily job. With
    1-day chunks, rows are kept 90–91 days, like positions.
*   **ADR-0052** records the table and the retention exception (Goal 8).

### 7. Observability

robot-link's `robot_link.stats` line gains three counters:
*   `history.written`: rows inserted;
*   `history.gap`: rows inserted with a gap mark;
*   `history.dropped`: history steps rolled back while presence committed.

A rising `history.dropped` is a fault in the record that presence no longer
reveals; Risks names it.

### 8. Rollout and version skew

*   **Order:** the migration (table, grants, the changed prune function), then
    robot-link. `humanagi upgrade` runs migrations before it restarts
    services.
*   **An older robot-link on the new schema** writes no rows, and its prune
    call works: the function keeps its signature.
*   **The new robot-link needs the new schema.**
*   **No reader yet:** nothing reads the table before F-14b, so there is no
    reader to keep compatible.

### 9. Documents changed by this design

*   **Backlog:**
    *   F-45 State-change recording (M5, before F-14b);
    *   F-14b's entry depends on F-45, and its timeline reads
        `app.robot_state_changes`.
*   **ADR-0052** (new): the state-change record and the 90-day retention
    exception.
*   **ADR-0044:** amended with `q.savepoint(fn)`.
*   **CLAUDE.md and the architecture document:**
    *   the data model gains a `RobotStateChange` entity;
    *   the hypertable line and NFR-06 say positions and state changes are kept
        90 days (ADR-0052);
    *   CLAUDE.md's reference list names ADR-0052 and the ADR-0044 amendment.

    The claude.ai original of the architecture document gets the same edits.

## Risks and Mitigations

| Risk | Mitigation or limit |
| --- | --- |
| A recurring fault in the history step (a CHECK, a grant, a bug) records nothing, while presence works, so nobody notices | `history.dropped` counts it; the gap mark shows it in the data. Someone has to watch the counter |
| A robot whose stream ended without a close (a crash) keeps a last row saying connected | Coverage rule 4 bounds the span by presence; the robot's next connect carries a gap mark |
| A replaced stream (a reconnect before the old stream closed) records no close, so the new connect carries a gap mark | Conservative: the span is marked unknown, never invented |
| A robot whose state didn't change for over 90 days loses its last row to pruning | Coverage rule 3: nothing is known before its first row in the window |
| Holes robot-link never saw (a database outage during which no write was attempted) | Not marked (Goal 3); a write attempted during the outage fails and sets the flag |
| The gap flag is in memory: a robot-link crash loses a pending flag | The robot's next connect carries a gap mark (rule 1 of the gap mark) |
| More than one robot-link process (two running during an upgrade) could interleave a robot's rows | Phase 1 runs one robot-link; a second process is out of scope |
| The row rate is an estimate | Measured in the Verification Plan |

## Alternatives Considered

### Scope

#### Record nothing new: derive history from what is stored

*   **Mechanism:** build F-14b's timeline from `telemetry_samples` (activity,
    and gaps as offline) and `app.commands`.
*   **Why not:** the error's details, run boundaries, waypoint progress and
    real connects and disconnects are in neither, and a gap in samples doesn't
    prove the robot was offline. Rejected by author: presence is overwritten on
    every change, so this history has to be recorded.

#### Record inside F-14b, as its first phase

*   **Mechanism:** one design and one review for the record, the reads and the
    screens.
*   **Why not:** the record would wait for all of F-14b. Rejected by author:
    the record ships first.

#### Record battery, link and allowed commands too

*   **Mechanism:** more columns, and their names in `changed`.
*   **Why not:** `telemetry_samples` keeps battery and link every second, and
    F-14b's timeline doesn't use the rest. A 1 % battery step would become a
    row.

### Row shape (F45-D1)

#### One row per changed field ("event" rows)

*   **Mechanism:** a row is a kind with its values in JSON; a snapshot that
    changes three fields writes three rows.
*   **Pros:** compact; new kinds need no migration.
*   **Cons:** the state at a moment needs the last row of every kind; a gap
    needs a full set of rows at once.
*   **Why not:** Rejected by author: F-14b's slider asks for the state at a
    moment, which a full-state row answers with one lookup, and the recorded
    fields change only with the robot protocol.

#### Event rows with full-state checkpoints

*   **Mechanism:** event rows, plus a full-state row now and then.
*   **Pros:** fast state lookups and compact events.
*   **Cons:** two kinds of row, and rules to keep them consistent.
*   **Why not:** Rejected by author: at an estimated 10–100 rows per robot per
    hour, checkpoints save no lookups.

### Where the comparison reads from (F45-D2)

#### A database function, `app.robot_state_record(...)`

*   **Mechanism:** robot-link calls a function that reads the last row,
    compares and inserts.
*   **Pros:** the rule is in one place, whatever calls it; the startup reset
    could write rows atomically.
*   **Cons:** the normalisation `snapshotFields` applies would be repeated in
    SQL.
*   **Why not:** Rejected by author: the comparison stays in TypeScript with
    the normalisation. The gap rule replaces the need for an atomic startup
    reset.

#### Compare against the presence row instead of the last state-change row

*   **Mechanism:** read presence (a primary-key lookup) as the old state.
*   **Pros:** cheaper than the hypertable's last row; robot-link needs no
    SELECT on the new table.
*   **Cons:** the startup reset sets presence to disconnected before any robot
    reconnects. A connect would then never find "the last state says
    connected", so the gap rule couldn't detect a restart.
*   **Why not:** the gap rule needs the last recorded row.

#### A trigger on `app.robot_presence`

*   **Mechanism:** every presence update inserts a history row by trigger.
*   **Why not:** it hides the coupling; it can't tell a lease renewal from a
    change without filtering in SQL; and it can't know robot-link's gap flag.

### Restarts and holes

#### Write `disconnected` rows at robot-link's startup

*   **Mechanism:** the startup reset returns the robots it marks disconnected,
    and robot-link writes a gap-marked `disconnected` row for each (the first
    draft).
*   **Why not:** the reset and the rows commit separately, so a crash between
    them, a failed reset or a failed row leaves the record saying connected
    with no mark. The gap rule covers every one of those cases, and needs no
    change to startup.

#### A lease renewal writes the pending gap row

*   **Mechanism:** while the flag is set, the next renewal inserts the gap row.
*   **Why not:** a renewal carries no state, so the row would repeat the last
    recorded state, which may be wrong. A later gap row only lengthens the
    unknown span, which is conservative.

#### Checkpoint rows for robots whose state doesn't change

*   **Mechanism:** a daily or pre-prune row repeating each robot's state.
*   **Why not:** it revives the checkpoint alternative; coverage rule 3 already
    covers a robot with no row in the 90-day window.

### History failures (F45-R1, F45-R2)

#### Full atomicity (history and presence commit together)

*   **Why not:** Rejected by author: a recurring history fault would stop the
    robot's presence and the live map, for a table with no reader yet.

#### An insert-only database function with an exception block

*   **Mechanism:** TypeScript compares; `app.robot_state_insert(...)` inserts
    inside a PL/pgSQL exception block, which gives savepoint behaviour without
    touching the wrapper.
*   **Why not:** Rejected by author in favour of the `q.savepoint` helper. The
    function would spell the columns in SQL too, and a failing last-row read
    would still roll back presence.

#### History in its own transaction after presence

*   **Why not:** Rejected by author: a crash between the two commits loses that
    change's gap mark.

### Time (S1)

#### Date snapshot rows by receive time minus `age_ms`, as samples are

*   **Mechanism:** the first draft's two clocks. Snapshot rows back-dated by
    `age_ms`, others at robot-link's time, with a 1 µs push to keep rows in
    order.
*   **Why not:** the push can't be computed in JavaScript, whose dates hold
    milliseconds, and the two clocks need `changeAt` and `recorded_at`. The
    offset one clock leaves against samples can't be seen on the timeline.

### Storage (F45-D3, F45-R3)

#### 7-day chunks, or a plain table with a daily `DELETE`

*   **Why not:**
    *   **7-day chunks:** Rejected by author: rows would be kept 90–97 days
        against positions' 90–91, and would differ from CLAUDE.md §15.
    *   **A plain table:** Rejected by author: deletes leave dead rows, while
        positions are already pruned by dropping chunks.

### Retention

#### State changes follow the licence tier (12 months by default)

*   **Mechanism:** CLAUDE.md §15's rule; only positions keep the exception.
*   **Why not:** Rejected by author (brainstorm decision 7): 90 days for both,
    so the timeline and the stored positions cover the same span. A source for
    the tier's retention doesn't exist yet either.

## Detailed Implementation Plan

Three phases, each ending with its gate. No production code before the design
is approved.

### Phase P1: documents

Gate: `pnpm check:docs`.

#### 1. `docs/adr/0052-robot-state-changes.md` (Create)

*   **What:** the ADR, from `docs/adr/template.md`.
    *   **Context:** presence is overwritten; F-14b needs history; positions
        are already kept 90 days (since F-08), against CLAUDE.md §15 and
        NFR-06.
    *   **Decision:** an append-only hypertable `app.robot_state_changes` with
        1-day chunks, one full-state row per change, written by robot-link
        inside a savepoint of the presence transaction, compared against the
        last recorded row, with the gap and coverage rules of this design's
        Technical Plan §4; 90-day retention for `telemetry_samples` and
        `robot_state_changes`, pruned together.
    *   **Status line:** "Decision log: none of its own; an exception to D-18
        (retention per licence tier) and NFR-06".
    *   **Consequences:** the record starts at release; robot-link versions
        released before F-45 write no rows.
*   **Why:** new storage and a retention exception need a record (CLAUDE.md
    §5.3).

#### 2. `docs/adr/0044-shared-database-package.md` (Modify)

*   **What:**
    *   an "Amended by F-45 (2026-12-24)" section: `q.savepoint(fn)` is the one
        sanctioned savepoint; handler code still can't issue transaction
        control; audit rows can't be queued inside it;
    *   the "Amended by" line at the top.

#### 3. `docs/adr/README.md` (Modify)

*   **What:** a row for ADR-0052 after ADR-0051's, with "—" in the decision-log
    column, as for ADR-0044 and ADR-0051, and "an exception to D-18" in its
    description.

#### 4. `CLAUDE.md`, `docs/architecture/architecture-design.md` (Modify)

*   **What:**
    *   **The data-model table gains `RobotStateChange` (hypertable):** time,
        connected, site, activity, maintenance, paused, error, run, mission
        result, waypoint progress, changed fields, gap mark; it belongs to
        Robot.
    *   **The hypertable line:** "… retention from the license tier (default
        12 months); stored positions and state changes are kept 90 days
        (ADR-0052)".
    *   **NFR-06:** the same exception, in CLAUDE.md §19 and the architecture
        document's NFR table.
    *   **CLAUDE.md's reference list:** ADR-0001 … ADR-0052, with "ADR-0052,
        an exception to D-18 with no decision of its own, in F-45, which also
        amended ADR-0044".
    *   **The claude.ai original:** apply the same edits to the claude.ai
        original of the architecture document (its link is at the top of
        CLAUDE.md), so the next re-export keeps them.
*   **Why:** the two documents must stay identical where they overlap; the
    drift check compares them.

#### 5. `docs/backlog.md` (Modify)

*   **What:**
    *   a new entry, **F-45 State-change recording — Full — approved**, in M5
        before F-14b, with this design's goals as its bullets and a `Design:`
        link;
    *   F-14b's entry: `Depends on: F-14a, F-45`, and a bullet "the timeline
        reads `app.robot_state_changes` (F-45)".

#### 6. `docs/designs/F-45-state-change-recording.md`, `docs/designs/README.md` (Modify)

*   **What:** the status line on approval; the index row's status.

### Phase P2: database and `packages/db`

Gate: `pnpm check:migrations`, `pnpm test`, `pnpm test:db`.

#### 7. `db/migrations/20261231100000_robot_state_changes.sql` (Create)

The timestamp sorts after `20261230100100_telemetry_site_index.sql`.

*   **The table:** `app.robot_state_changes` with the columns of Technical Plan
    §2.
    *   **CHECKs copied from presence:**
        *   `activity`, `mission_result` and `error_reason` `~
            '^[a-z_]{1,32}$'`;
        *   `error_id` length 1–128;
        *   `error_message` at most 512 bytes, `maintenance_reason` 256,
            `mission_name` 128;
        *   presence's progress constraint: both progress columns null, or
            `progress_total >= 0 AND progress_reached BETWEEN 0 AND
            progress_total`.
    *   **`changed`:** `changed <@ ARRAY['connected','site','activity',
        'maintenance','paused','error','run','mission_result',
        'progress']::text[]`, empty allowed. Code writes the names once each,
        in that order.
    *   **Foreign key:** `(tenant_id, robot_id)` references `app.robots`.
*   **Hypertable:** `public.create_hypertable('app.robot_state_changes',
    by_range('time', INTERVAL '1 day'))`; unique `(tenant_id, robot_id,
    time)`.
*   **Security:**
    *   row-level security enabled and forced, policy `tenant_isolation` for
        `humanagi_robot_link_rw`, `humanagi_tenant_rw` and `humanagi_owner`;
    *   grants `SELECT, INSERT` to `humanagi_robot_link_rw` and `SELECT` to
        `humanagi_tenant_rw`;
    *   trigger `robot_state_changes_append_only` with
        `app.maps_append_only()`.
*   **The prune function:** `app.robot_link_prune_telemetry()` is replaced, with
    the same signature, grants and `SECURITY DEFINER`. It also drops
    `app.robot_state_changes` chunks older than 90 days, and returns the total
    number of chunks dropped from both tables.
*   **Unchanged:** `app.robot_link_reset_presence()`.

#### 8. `packages/db/src/audited-tx.ts`, `core.ts`, `core.test.ts` (Modify)

*   **What:**
    *   the `Query` interface gains `savepoint<T>(fn: (q: Query) =>
        Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error:
        unknown }>`;
    *   the transaction wrapper implements it: `SAVEPOINT hf_sp_<n>`, run `fn`
        with a `q` whose `audit` throws, then `RELEASE` or `ROLLBACK TO`;
        `afterCommit` callbacks registered inside are dropped on rollback;
    *   the transaction-control guard stays for handler code; the wrapper's own
        statements bypass it.
*   **Tests** (setup → expected):
    *   `fn` succeeds → its writes commit with the transaction;
    *   `fn` throws → its writes are gone, the outer writes commit, and the
        result is `ok: false`;
    *   `q.audit` inside `fn` → throws;
    *   an `afterCommit` inside a rolled-back `fn` → doesn't run;
    *   handler code issuing `SAVEPOINT` → still refused.

#### 9. `packages/db/src/robot-link.ts`, `robot-link.test.ts`, `index.ts` (Modify)

*   **What:**
    *   `PresenceOptions` gains `record?: boolean` and `gap?: boolean`;
    *   `writePresence` returns `Promise<{ history: "written" | "unchanged" |
        "dropped" | "skipped"; gapBefore: boolean }>`, where `skipped` means
        `record` was not set;
    *   in its transaction, `writePresence`:
        1.  upserts presence with `RETURNING` the recorded columns;
        2.  if `record`, runs in `q.savepoint`: read the robot's last row
            (`… WHERE tenant_id = $1 AND robot_id = $2 AND time > now() -
            interval '91 days' ORDER BY time DESC LIMIT 1`), compute `changed`
            from `RECORDED_FIELDS`, set `gapBefore = gap || (change.connected
            === true && last?.connected === true)`, and insert when `changed`
            isn't empty or `gapBefore`;
        3.  publishes as today;
    *   `RECORDED_FIELDS` (name → columns) and the result type are exported
        from `index.ts`.
*   **Tests** (setup → expected; the `recordingCore` fake answers per
    statement):
    *   renewal (`record` not set) → no read, no insert, `skipped`;
    *   a snapshot changing the activity → one row, `changed = {activity}`,
        `written`;
    *   a snapshot changing only the battery → no row, `unchanged`;
    *   a robot's first recordable write → one row, every name in `changed`;
    *   a connect over a last row with `connected = true` → `gapBefore`, row
        written;
    *   `gap` set and nothing changed → one row with an empty `changed` and
        `gap_before`;
    *   a failing insert → `dropped`, and presence still upserted.

#### 10. Database tests (Modify)

*   **`services/api/test/db/robot-link-db.int.test.ts`**, through robot-link's
    login (`humanagi_robot_link_rw`):
    *   a snapshot change → one presence update and one row, in one
        transaction;
    *   a history failure → presence committed, no row, `dropped`. The test, as
        superuser, adds a `BEFORE INSERT` trigger on the table that raises,
        and drops it afterwards;
    *   a close and a reconnect with the same state → two rows with `changed =
        {connected}`, the test awaiting the close before the reconnect;
    *   a reconnect without a close → the row carries `gap_before`;
    *   UPDATE and DELETE as robot-link's role → 42501; as the owner → P0001
        with hint `humanagi:immutable`;
    *   another tenant's robot can't be written;
    *   the existing assertion `expect(await resetPresence(dedicated)).toBe(2)`
        is unchanged, since the reset is unchanged.
*   **`services/api/test/db/telemetry.int.test.ts`:** the prune drops chunks of
    both tables older than 90 days, keeps newer ones, and returns the total.
*   **`services/api/test/db/fixtures/synthetic/tenants.ts`:**
    *   a `rowBuilders.robot_state_changes` entry;
    *   `seedStateChanges(superuser, seed)` next to `seedTelemetry`.
*   **`services/api/test/db/cross-tenant.int.test.ts`:**
    *   `KEY.robot_state_changes = "robot_id"`;
    *   the table in `NO_UPDATE` and `NO_DELETE`;
    *   `seedStateChanges` called in `beforeEach`.
*   **`services/api/test/db/catalog.int.test.ts`:**
    *   `ROBOT_LINK_TABLES` gains `robot_state_changes`;
    *   a test that its grants are exactly `SELECT, INSERT` to
        `humanagi_robot_link_rw` and `SELECT` to `humanagi_tenant_rw`, and that
        it is a hypertable with 1-day chunks and no jobs.
*   **`services/api/test/db/fail-closed.int.test.ts`:** `HYPERTABLES` gains the
    table.

### Phase P3: robot-link

Gate: `pnpm test`, `pnpm test:link`.

#### 11. `services/robot-link/src/presence.ts`, `presence.test.ts` (Modify)

*   **What:**
    *   `connected`, `snapshot`, `disconnected` and `moved` pass `record:
        true`; `renew` doesn't;
    *   a per-robot gap flag (a `Set` of robot ids): set where a recordable
        write throws or returns `history: "dropped"`; read when the write runs,
        inside the per-robot chain; cleared when the result is `history:
        "written"`;
    *   counters `history.written`, `history.gap` (written with `gapBefore`)
        and `history.dropped`.
*   **Tests** (setup → expected); the fake `core.tx` returns `fn`'s result:
    *   a failed snapshot write, then a successful one → the second passes
        `gap: true`, and the flag clears when it is `written`;
    *   a failed renewal → the flag isn't set; a successful renewal → the flag
        isn't cleared;
    *   `moved` → `record: true`;
    *   the counters, one per outcome;
    *   the existing `toHaveLength(1)` expectations are updated for the new
        statements.

#### 12. Link tests (Create / Modify)

*   **`services/api/test/link/state-changes.link.test.ts` (Create):**
    *   with robot-sim against robot-link: a robot connects, pauses, latches an
        error (`latchError`), is reset (`clearError`), and closes;
    *   each step → one row with the expected `changed`;
    *   a reconnect after the close → two rows with `changed = {connected}`,
        neither with a gap mark;
    *   helpers `simRobot`, `seedFleet` and `until` from `test/link/support.ts`;
        `latchError` and `clearError` from `packages/robot-sim/src/robot.ts`;
        synthetic robots (CLAUDE.md §5.2).
*   **`services/api/test/link/outage.link.test.ts` (Modify):** after the
    outage, the robot's next row carries `gap_before` (CUJ 3).
*   **`services/api/test/link/restart.link.test.ts` (Modify):** after
    robot-link restarts, each robot's `connected` row carries `gap_before`
    (CUJ 4).

### Verification Plan

*   `pnpm lint`, `pnpm typecheck`, `pnpm check:docs`, `pnpm check:migrations`.
*   `pnpm test`, `pnpm test:db`, `pnpm test:link`.
*   CI: every job green, `robot-link-stack` included.
*   One-off, recorded in the build notes: on the dev stack with the dev fleet,
    the median and p95 time of a presence write before and after, and rows per
    robot per hour. If p95 rises by more than 5 ms, revisit the last-row read
    before release.
