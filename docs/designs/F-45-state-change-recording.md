# F-45 State-change recording

*   **Author:** Dragan Stankovski
*   **Status:** Proposed; revised after the second review
*   **Date:** 2026-12-24
*   **Backlog item:** F-45 (new; its entry is added to
    [`docs/backlog.md`](../backlog.md) in phase P1), split from F-14b Position
    history by the F-14b brainstorm (2026-12-23) so that recording starts before
    F-14b is designed and built.
*   **Depends on:** F-08 (robot-link and presence,
    [design](F-08-robot-link.md)), F-10 (presence v2,
    [design](F-10-fleet-dashboard.md)), F-14a (the site on stored positions,
    [design](F-14a-live-map.md)).
*   **Used by:** F-14b Position history (its status timeline).
*   **Related records:** [CLAUDE.md](../../CLAUDE.md) §15 (data model and
    retention); ADR-0052 (new, written in phase P1).
*   **Review history:** two EGM reviews on 2026-12-24. The author's decisions
    are F45-D1 to F45-D6; the other changes the reviews required are listed
    under [Decisions](#decisions), "Required by the reviews". The review reports
    are working files and are not kept in the repository.

--------------------------------------------------------------------------------

## Terms

| Term | Meaning |
| --- | --- |
| robot-link | The service that holds every robot's gRPC stream, writes the robot's current state and publishes live events (F-08). |
| Presence | One row per robot in `app.robot_presence`: its connection and current state, overwritten on every change. `connected` is a stored column, set by robot-link. |
| Startup reset | `app.robot_link_reset_presence()`, run once when robot-link starts: it sets `connected = false` and clears `online_until` on every presence row, because no stream survives a restart. It changes no other column. |
| Lease renewal | robot-link's write every 30 s that extends `online_until` while a stream is open; it changes no state. |
| Snapshot | A robot's `StateSnapshot` message: its full state, sent after every reconnect and whenever it changes. |
| Close | robot-link's presence write when a stream ends: it sets only `connected = false`, `online_until` and `last_seen_at`. |
| Move | A robot reassigned to another site while connected (`DbPresence.moved`, F-08 §5). |
| Per-robot chain | robot-link's queue of one robot's presence writes (`DbPresence.pending`): each write waits for the robot's previous one. |
| Recordable write | A presence write from a connect, a snapshot, a close or a move; never a lease renewal. |
| State-change row | One row of `app.robot_state_changes`: the robot's full recorded state after a change. |
| Gap mark | `gap_before = true` on a row: the state between the robot's previous row and this one was not recorded. Not to be confused with F-09's `resync` message. |
| Gap flag | robot-link's in-memory, per-robot note that the robot's next row must carry a gap mark. |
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
short transaction, so a failure of the record never stops presence. Where
robot-link knows the record has a gap, the next row carries a gap mark. Rows are
kept 90 days and isolated by tenant.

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
    *   This is wider than the brainstorm's list (connect, error, run,
        progress), because a field not recorded now can never be added for the
        past.
2.  **Never invent a change.** A row is written only when a recorded field
    differs from the robot's last row in the database, not from robot-link's
    memory, so reconnects and restarts can't create false changes.
3.  **Mark the gaps robot-link can detect,** with a gap mark on the next row:
    *   a failed recordable write, whether the presence write or the history
        write failed;
    *   a connect when the robot's last row still says connected (a robot-link
        crash, a failed startup reset, a replaced stream).

    Gaps robot-link can't detect are not marked: a database outage during which
    it attempted no recordable write, and the downgrade case under Risks.
4.  **No history row without its presence write, and a history failure never
    blocks presence.** The history write runs only after its presence write has
    committed; if it fails, presence and the `robot.state` event stand.
5.  **Same rules as every tenant table:** `tenant_id`, forced row-level
    security, robot-link inserts and never updates or deletes, a cross-tenant
    test, and a test that each row carries the robot's site at write time. The
    same-tenant cross-site read test comes with F-14b's read.
6.  **Kept 90–91 days,** pruned with the stored positions.
7.  **Row rate and size:** an estimated 10–100 rows per robot per hour, about
    0.9–9 GB at 200 robots over 91 days (§6). The Verification Plan measures the
    rate.
8.  **ADR-0052** records the new table, and the retention exception. Stored
    positions have been kept 90 days since F-08, against CLAUDE.md §15's
    "retention from the license tier (default 12 months)" and NFR-06 (retention
    per license tier). The ADR writes that down and extends it to state changes.
    It is an exception to D-18 (retention per license tier), with no decision of
    its own.
9.  **A planned restart records cleanly.** robot-link's graceful stop finishes
    its close writes before it exits, so an upgrade writes ordinary close rows,
    not gap marks.

## Non-Goals

*   **Reading or showing the record:** no API route and no console screen.
    F-14b designs the read with its timeline.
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
*   **Retention per license tier:** 90 days, as decided; ADR-0052 records the
    exception.
*   **Alerting on history faults:** the counter and the warning log are the
    signal, as for presence today; alerting belongs with the monitoring items.
*   **More than one robot-link process:** phase 1 runs one (Risks).

## Decisions

The author's decisions:

*   **F45-D1, row shape: the full recorded state per change** (draft,
    2026-12-23). Each row holds every recorded field after the change and lists
    which fields changed. The state at a moment is the last row at or before it.
*   **F45-D2, the comparison lives in robot-link's TypeScript** (draft). It
    sits in `packages/db` next to `writePresence`, works on the values
    `snapshotFields` has already normalised for presence, and is unit-tested
    there; a database function would repeat that normalisation in SQL.
*   **F45-D3, a TimescaleDB hypertable,** pruned with the stored positions
    (draft).
*   **F45-D4, a history failure never stops presence** (first review).
*   **F45-D5, history in a second transaction after presence commits** (second
    review). The shared transaction wrapper is not changed; §5 has the
    mechanism and the one crash path it leaves unmarked.
*   **F45-D6, 1-day chunks,** matching CLAUDE.md §15 and `telemetry_samples`
    (first review). Rows are kept 90–91 days, like stored positions.

Required by the reviews (each had one defensible answer):

*   **The connect gap rule:** a connect when the last row still says connected
    is marked as a gap (first review).
*   **When the flag clears:** only when a row is written (first review).
*   **Coverage rules** written as precedence rules, including what the state
    columns mean while disconnected (both reviews; §4).
*   **One clock:** every row's time is set by the database at insert (first
    review; §3).
*   **The gap column name** `gap_before`, because F-09 already has a `resync`
    message (first review).
*   **A failed connect write is re-sent** with the robot's next write, so the
    record never says "disconnected" for a streaming robot (second review; §4).
*   **robot-link drains its presence writes on a graceful stop** (second
    review; §5).
*   **The worst case of the last-row read is measured** before release (second
    review; Verification Plan).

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
    *   at 10:42: `error_id = e-9`, its reason and message, `changed` contains
        `error`;
    *   at 10:51: the error fields empty, `changed` contains `error`.

    Presence shows only the current state, as today.

### CUJ 2: A reconnect is not a change

*   **Given:** Q-07 is idle; its last row says connected, idle, not paused, no
    error, no run.
*   **When:** its link drops, robot-link closes the stream, and Q-07 reconnects
    20 s later, still idle.
*   **Then:** two rows, each with `changed = {connected}`: false at the close,
    true at the reconnect, neither with a gap mark. A close changes only
    `connected` (Terms), so nothing else differs. The first snapshot after the
    reconnect writes no row: nothing differs.

### CUJ 3: A lost write is marked, not hidden

*   **Given:** robot-link's writes fail for two minutes (the database is
    unavailable), during which Q-07 pauses and resumes.
*   **When:** writes succeed again, and Q-07's next snapshot arrives.
*   **Then:** that snapshot's row carries a gap mark, even if its state equals
    the last row. A reader knows the state between the previous row and this
    one was not recorded. No rows are reconstructed for the pause and resume.

### CUJ 4a: robot-link is upgraded

*   **Given:** 12 robots are connected.
*   **When:** `humanagi upgrade` stops robot-link (SIGTERM) and starts the new
    version, and the robots reconnect.
*   **Then:** each robot has an unmarked close row from the stop and an unmarked
    connect row from the reconnect. The time between is "no stream" (coverage
    rule 2), which is what happened.

### CUJ 4b: robot-link crashes

*   **Given:** 12 robots are connected; their last rows say connected.
*   **When:** robot-link is killed, starts again, and the robots reconnect.
*   **Then:** each robot's connect row carries a gap mark, because its last row
    still said connected: the record has no time for when the stream ended. The
    whole span back to the robot's previous row is unknown (coverage rule 1).
    Until a robot reconnects, readers bound its span by presence (coverage rule
    4).

### CUJ 5: Positions and changes are pruned together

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
                  → the robot's recorded state, or null
                                                │  only for a recordable write
                                                ▼
   transaction 2  recordStateChange(...)                      (new)
                    read the robot's last row of app.robot_state_changes
                    compare; work out `changed` and `gap_before`
                    insert a row if anything changed or gap_before
                  → { outcome: written | unchanged, gapBefore }, or throws

 graceful stop ── DbPresence.drain() before the database pool closes   (new)
 daily prune ──── app.robot_link_prune_telemetry() also drops
                  robot_state_changes chunks older than 90 days       (changed)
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
| `run_id` | uuid null | The robot's run, kept after the run ends, as presence keeps it | `run` |
| `mission_name` | text null | The run's mission file | `run` |
| `manual_run` | boolean not null | Started on the robot, not dispatched; false with no run | `run` |
| `mission_result` | text null | How the last run ended; kept until a new result | `mission_result` |
| `progress_reached` | integer null | Waypoints reached, as the robot counts them | `progress` |
| `progress_total` | integer null | Waypoints in the run | `progress` |
| `changed` | text[] not null | The names whose columns differ from the last row | |
| `gap_before` | boolean not null default false | The gap mark (Terms) | |

*   **Recorded names:** nine: `connected`, `site`, `activity`, `maintenance`,
    `paused`, `error`, `run`, `mission_result` and `progress`. A name counts as
    changed when any of its columns differs. The table above is the contract
    F-14b reads; `packages/db` exports it as `RECORDED_FIELDS`.
*   **Why `changed` is stored:** comparing a row with its predecessor would give
    the same answer, but F-14b's filters ("rows where the error changed") then
    need a window function over every row. The writer compares anyway, so it
    stores the result.
*   **Values** are those presence holds, so the same CHECKs as presence apply,
    and one normalisation (`snapshotFields`) serves both tables.
*   **Key and index:** unique `(tenant_id, robot_id, time)`. TimescaleDB
    requires the time column in a unique key. It serves the last-row read and,
    later, F-14b's reads per robot.
*   **Not recorded:** battery, link, signal, charging, and allowed and
    supported commands. Stored positions keep battery and link; F-14b's
    timeline doesn't use the rest.

### 3. Time and order

*   **One clock:** every row's `time` is the database's `clock_timestamp()` at
    insert. It is the time the row was written, not the time the robot changed:
    it includes the wait in the per-robot chain (normally milliseconds) and, for
    a close, the time robot-link took to notice the stream ended (up to its
    keepalive timeout, F-08 §6).
*   **The offset against stored positions:** samples are dated by receive time
    minus the robot's `age_ms`, usually milliseconds. On a timeline that shows
    an 8-hour shift across about 1,000 pixels (28,800 s / 1,000 ≈ 29 s per
    pixel), that difference can't be seen.
*   **Order:** a robot's rows are in order because the per-robot chain runs one
    robot's writes one at a time, in one robot-link process (Non-Goals). The
    database doesn't enforce it: the history write runs in its own transaction.
*   **A clash on the unique key** (two rows of one robot in the same
    microsecond) fails the history write (§5); the next recordable write
    carries a gap mark.

### 4. Changes, gaps and coverage

*   **Recordable writes:** `DbPresence` runs the history write after
    `connected`, `snapshot`, `disconnected` and `moved`, never after `renew`. A
    lease renewal therefore neither reads nor writes the record.
*   **The new state:** the presence upsert returns the robot's recorded columns
    (`RETURNING`), so every row holds the full state, whatever part of it the
    write carried. If the upsert returns no row, the history write is skipped
    and treated as failed.
*   **What counts as a change:** a recorded name whose columns differ between
    the new state and the robot's last row in the database, never robot-link's
    memory. The read looks back 91 days: one more than retention, so it covers
    the oldest chunk still kept.
*   **A robot's first row** (no row in the last 91 days) lists every name in
    `changed`. It is a baseline, not a burst of changes: nothing is known before
    it (coverage rule 3).
*   **The gap mark (`gap_before`) is set when either holds:**
    1.  the write is a connect, and the last row says `connected = true`: no
        close was recorded. Causes: a robot-link crash, a failed startup reset,
        a replaced stream (§5);
    2.  robot-link's gap flag for the robot is set.
*   **The history write's outcomes,** as `DbPresence` sees them:

    | Outcome | Meaning | Gap flag | Counter |
    | --- | --- | --- | --- |
    | written | a row was inserted | cleared | `history.written`, and `history.gap` when `gapBefore` |
    | unchanged | nothing differed and no gap mark was due: no row | kept as it was | none |
    | dropped | the presence write or the history write of a recordable write failed, or the upsert returned no row | set | `history.dropped` |
    | skipped | a lease renewal: no history write | untouched | none |

*   **A row is inserted** when `changed` isn't empty or `gap_before` is true. A
    gap row may have an empty `changed`.
*   **A failed connect write is re-sent.** Only the connect write sets
    `connected = true` in presence. If it fails, `DbPresence` keeps its fields
    and merges them into the robot's next write, which then counts as a connect;
    a close discards them. Without this, the next snapshot's `RETURNING` would
    report `connected = false` and the record would say "disconnected" for a
    streaming robot.
*   **After a dropped history write,** `DbPresence` also forgets its in-memory
    copy of the robot's last snapshot (as it does after a failed presence
    write), so the next snapshot is written in full and the gap row follows
    promptly.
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
    5.  While `connected = false`, and on a connect row until the robot's next
        row, the state columns are the last state the robot reported, not
        observed state.

    F-14b reads these rules; F-45 only writes the rows that make them true.

### 5. Transactions and failure

*   **Two transactions, one after the other, inside the per-robot chain:**
    1.  `writePresence` upserts presence and publishes `robot.state`, as today,
        and returns the recorded columns;
    2.  for a recordable write whose presence write committed,
        `recordStateChange` reads the last row, compares and inserts, in its
        own transaction.

    The second waits for the first, so no history row commits without its
    presence write. If the second fails, presence and the event stand.
*   **The crash path left unmarked:** if robot-link crashes between the two
    commits of a connect from a disconnected state, the robot's connected time
    up to the crash (milliseconds) is not recorded and not marked. Every other
    crash between the two commits leaves a last row saying connected, so the
    robot's next connect is gap-marked. This is the kind of gap Goal 3 accepts.
*   **A replaced stream** (the robot reconnects before its old stream has
    closed) records no close for the old stream (F-08, `server.ts`), so the new
    connect is gap-marked. That is conservative: a short span is marked unknown,
    not invented.
*   **The graceful stop drains presence.** On SIGTERM, robot-link closes every
    stream, and each close queues a close write. `DbPresence.drain()` waits for
    every robot's chain to empty before the database pool closes, within the
    existing 8 s stop deadline (`STOP_DEADLINE_MS`). Writes cut off by the
    deadline leave last rows saying connected, so those robots' reconnects are
    gap-marked: conservative.
*   **The shared transaction wrapper is unchanged.** `recordStateChange` runs
    in robot-link's tenant role with the fixed unaudited reason, like
    `writePresence` (ADR-0044); the Python twin (`humanagi_db`, ADR-0051) is not
    affected.
*   **Cost:** each recordable write adds one transaction, one last-row read and,
    on a change, one insert. Recordable writes include every snapshot write,
    and robots send a snapshot for battery and signal changes too, so the read
    runs at the rate of snapshot presence writes, not only of recorded changes.
    *   **The read:** `ORDER BY time DESC LIMIT 1` on the unique index, limited
        to the last 91 days. For a robot whose last row is many days old, the
        read probes each newer chunk's index first: at most 92 probes (91 days
        plus the open chunk).
    *   **Measured:** the Verification Plan measures the read's worst case on
        about 91 one-day chunks, and the presence write time.

### 6. Roles, security, size and retention

*   **Row-level security forced,** policy `tenant_isolation` for
    `humanagi_robot_link_rw`, `humanagi_tenant_rw` and `humanagi_owner`, as on
    `telemetry_samples`.
*   **Grants:** `SELECT, INSERT` to `humanagi_robot_link_rw` (it reads the last
    row); `SELECT` to `humanagi_tenant_rw` (for F-14b). No `UPDATE` or `DELETE`
    for anyone. The trigger `robot_state_changes_append_only` uses
    `app.maps_append_only()`, the generic "rows never change" function that
    also guards `site_map_periods`. `drop_chunks` fires no row triggers, so
    pruning is unaffected.
*   **Audit:** not audited, like presence and samples. These are records of
    what robots report, not changes made through the platform (CLAUDE.md §2
    rule 16).
*   **Size:** about 200 bytes a row with its index entry. At 200 robots (F-08
    §13's capacity basis), 10–100 rows per robot per hour and 91 days: about
    4–44 million rows, 0.9–9 GB. The table is not compressed: TimescaleDB
    refuses compression on tables with row-level security (spike A,
    `20261220300000_telemetry_samples.sql`).
*   **Pruning:** `app.robot_link_prune_telemetry()` also drops this table's
    chunks older than 90 days, from robot-link's existing daily job. The name is
    kept, so an older robot-link can still call it; its comments say it prunes
    both tables.
*   **ADR-0052** records the table and the retention exception (Goal 8).

### 7. Observability

*   **Counters:** robot-link's `robot_link.stats` line gains
    `history.written`, `history.gap` and `history.dropped` (§4).
*   **Log:** each dropped history write is logged at warning level as
    `robot_link.history.dropped`, with the robot, the tenant and the error's
    SQLSTATE, as dropped presence writes are logged today. Any increase in
    `history.dropped` means rows were lost while presence succeeded.

### 8. Rollout and version skew

*   **Order:** the migration (table, grants, the changed prune function), then
    robot-link. `humanagi upgrade` runs migrations before it restarts
    services.
*   **An older robot-link on the new schema** writes no rows, and its prune
    call works: the function keeps its signature.
*   **The new robot-link needs the new schema.**
*   **No reader yet:** nothing reads the table before F-14b, so there is no
    reader to keep compatible.
*   **A downgrade is not covered** (Risks).

### 9. Documents changed by this design

*   **Backlog:**
    *   F-45 State-change recording (M5, before F-14b);
    *   F-14b's entry depends on F-45, and its timeline reads
        `app.robot_state_changes`.
*   **ADR-0052** (new): the state-change record and the 90-day retention
    exception.
*   **CLAUDE.md and the architecture document:**
    *   the data model gains a `RobotStateChange` entity;
    *   the hypertable text and NFR-06 say stored positions and state changes
        are kept 90 days (ADR-0052);
    *   CLAUDE.md's reference list names ADR-0052.
*   **The claude.ai original of the Architecture Design Document** (linked at
    the top of CLAUDE.md) gets the same edits, so the next re-export keeps
    them. This step is outside the repository: the author applies it, or
    approves Claude applying it.

## Risks and Mitigations

| Risk | Mitigation or limit |
| --- | --- |
| A recurring fault in the history write (a CHECK, a grant, a bug) records nothing while presence works | `history.dropped` and the `robot_link.history.dropped` log line show it; the gap mark shows it in the data. No alert: alerting belongs with the monitoring items |
| A robot-link crash leaves last rows saying connected | Coverage rule 4 bounds the span by presence; the robot's next connect carries a gap mark (CUJ 4b) |
| A crash between the two commits of a connect from a disconnected state leaves milliseconds unrecorded and unmarked (§5) | Accepted: the same kind of gap as Goal 3's undetectable ones |
| The graceful stop's drain is cut off by the 8 s deadline | Those robots' reconnects are gap-marked: conservative |
| A replaced stream records no close, so the new connect carries a gap mark | Conservative: the span is marked unknown, never invented |
| A downgrade to a robot-link released before F-45, then an upgrade again: the older version writes no rows, and if the robot's last row says disconnected, the next connect is not gap-marked, so coverage rule 2 claims "no stream" for that time | Not covered: the record is not trustworthy across a downgrade. Downgrades are rare and operator-driven; the build notes say so |
| A robot whose state didn't change for over 90 days loses its last row to pruning | Coverage rule 3: nothing is known before its first row in the window, and that row is a baseline (§4) |
| A database outage during which robot-link attempted no recordable write is not marked | Goal 3: a write attempted during the outage fails and sets the flag |
| The gap flag is in memory: a robot-link crash loses a pending flag | The robot's next connect carries a gap mark (gap mark condition 1) |
| More than one robot-link process (two running during an upgrade) could interleave a robot's rows | Phase 1 runs one robot-link at a time; order rests on the per-robot chain (§3) |
| Tenant isolation fails, so one tenant's rows reach another | Forced row-level security with the `tenant_isolation` policy; cross-tenant and fail-closed tests (plan item 9) |
| The last-row read runs at snapshot rate and probes up to 92 chunks for a quiet robot | Measured on about 91 chunks before release, with a 5 ms p95 limit; above it, the design returns to review (Verification Plan) |
| The row rate is an estimate | Measured on the dev fleet (Verification Plan) |

## Alternatives Considered

Each entry gives the mechanism and why it wasn't taken. "Rejected by author"
names the decision under [Decisions](#decisions) or the F-14b brainstorm
(2026-12-23) where it was made; the brainstorm's notes are a working file, not
kept in the repository.

### Scope

#### Record nothing new: derive history from what is stored

*   **Mechanism:** build F-14b's timeline from stored positions (activity, and
    gaps as offline) and `app.commands`.
*   **Why not:** the error's details, run boundaries, waypoint progress and real
    connects and disconnects are in neither, and a gap in samples doesn't prove
    the robot was offline. Rejected by author (brainstorm).

#### Record inside F-14b, as its first phase

*   **Mechanism:** one design and one review for the record, the reads and the
    screens.
*   **Why not:** the record would wait for all of F-14b, and every day of delay
    is a day F-14b can never show. Rejected by author (brainstorm).

#### Record battery, link and allowed commands too

*   **Mechanism:** more columns, and their names in `changed`.
*   **Why not:** stored positions keep battery and link every second, and
    F-14b's timeline doesn't use the rest. A 1 % battery step would become a
    row.

### Row shape

#### One row per changed field ("event" rows)

*   **Mechanism:** a row is a kind with its values in JSON; a snapshot that
    changes three fields writes three rows.
*   **Why not:** the state at a moment would need the last row of every kind,
    and a gap would need a full set of rows at once. F-14b's slider asks for the
    state at a moment, which a full-state row answers with one lookup. Rejected
    by author (F45-D1).

#### Event rows with full-state checkpoints

*   **Mechanism:** event rows, plus a full-state row now and then.
*   **Why not:** two kinds of row and rules to keep them consistent; at an
    estimated 10–100 rows per robot per hour, checkpoints save no lookups.
    Rejected by author (F45-D1).

### Where the comparison reads from

#### A database function, `app.robot_state_record(...)`

*   **Mechanism:** robot-link calls a function that reads the last row,
    compares and inserts.
*   **Why not:** the normalisation `snapshotFields` applies would be repeated in
    SQL. Rejected by author (F45-D2).

#### Compare against the presence row instead of the last state-change row

*   **Mechanism:** read presence (a primary-key lookup) as the old state.
*   **Why not:** the startup reset sets presence to disconnected before any
    robot reconnects, so a connect could never find "the last state says
    connected", and the connect gap rule couldn't detect a crash.

#### Read the last state-change row only on connect; compare other writes against presence

*   **Mechanism:** a hybrid: the connect gap rule reads the record; snapshot,
    close and move writes compare against presence's previous values, read in
    the same statement as the upsert.
*   **Why not, for now:** it is cheaper at snapshot rate, but it adds a second
    comparison path and depends on presence and the record agreeing, which a
    dropped history write breaks until the gap flag repairs it. It is the named
    fallback if the worst-case read fails its limit (Verification Plan).

#### A one-row-per-robot "record head" table

*   **Mechanism:** a mutable row per robot holding the last recorded state,
    updated with every history row; the comparison reads it by primary key, and
    pruning never touches it.
*   **Why not:** a mutable table next to the append-only record, with its own
    grants, row-level security, tests and backfill, and two sources of truth
    that must stay in step. The pruned-baseline case it fixes is already
    harmless (coverage rule 3, the baseline row in §4), and its cost argument is
    tested by the worst-case measurement.

#### An in-process cache of the last recorded row

*   **Why not:** it contradicts Goal 2: the comparison must not rest on
    robot-link's memory, which a restart or a failed write makes wrong.

#### A trigger on `app.robot_presence`

*   **Mechanism:** every presence update inserts a history row by trigger.
*   **Why not:** it hides the coupling, can't tell a lease renewal from a change
    without filtering in SQL, and can't know robot-link's gap flag.

### Restarts and gaps

#### Write `disconnected` rows at robot-link's startup

*   **Mechanism:** the startup reset returns the robots it marks disconnected,
    and robot-link writes a gap-marked close row for each.
*   **Why not:** the reset and the rows commit separately, so a crash between
    them, a failed reset or a failed row leaves the record saying connected with
    no mark. The connect gap rule covers every one of those cases without
    changing startup.

#### Store "known until" (`last_seen_at`) on gap rows

*   **Mechanism:** the startup reset keeps `last_seen_at`, the last lease
    renewal; a crash-recovery connect could store it, narrowing the unknown span
    to about 30 s plus the downtime.
*   **Why not:** with the graceful stop drained, it helps only after a crash,
    and the column would mean different things on different rows. The
    conservative unknown span is correct; F-14b can ask for it if crash gaps
    turn out to matter.

#### A lease renewal writes the pending gap row

*   **Why not:** a renewal carries no state, so the row would repeat the last
    recorded state, which may be wrong. A later gap row only lengthens the
    unknown span, which is conservative.

#### Checkpoint rows for robots whose state doesn't change

*   **Mechanism:** a daily or pre-prune row repeating each robot's state.
*   **Why not:** coverage rule 3 and the baseline row already cover a robot with
    no row in the window; a checkpoint would add a second kind of row.

#### Detect a downgrade (a version marker)

*   **Why not:** downgrades are rare and operator-driven; Risks records the
    limit instead.

### History failures

#### Full atomicity (history and presence commit together)

*   **Why not:** a recurring history fault would stop the robot's presence and
    the live map, for a table with no reader yet. Rejected by author (F45-D4).

#### A savepoint inside the presence transaction

*   **Mechanism:** one transaction; the history step runs in a savepoint that
    rolls back alone. As a public method of the shared transaction wrapper, or
    private to `packages/db`.
*   **Why not:** it changes the transaction wrapper every service uses, for one
    caller, and needs rules for audit rows, callbacks, nesting and failed
    rollbacks. The second transaction leaves only a millisecond crash path
    unmarked (§5). Rejected by author (F45-D5).

#### An insert-only database function with an exception block

*   **Mechanism:** TypeScript compares; a PL/pgSQL function inserts inside an
    exception block, giving savepoint behaviour without touching the wrapper.
*   **Why not:** the columns would be spelled in SQL too, and a failing
    last-row read would still roll back presence.

#### Alert on a run of dropped history writes

*   **Mechanism:** after N drops in a row, log at error level and report history
    as degraded on a health surface.
*   **Why not:** a new state machine and health dimension for a table nobody
    reads yet; the counter and the warning log match how presence faults are
    surfaced. Alerting belongs with the monitoring items.

### Time

#### Date snapshot rows by receive time minus `age_ms`, as samples are

*   **Mechanism:** snapshot rows back-dated by `age_ms`, others at robot-link's
    time, with a 1 µs push to keep rows in order.
*   **Why not:** the push can't be computed in JavaScript, whose dates hold
    milliseconds, and two clocks need two time columns. The offset one clock
    leaves against samples can't be seen on the timeline (§3).

### Storage

#### 7-day chunks

*   **Why not:** rows would be kept 90–97 days against positions' 90–91, and
    would differ from CLAUDE.md §15. Rejected by author (F45-D6).

#### A plain table with a daily `DELETE`

*   **Why not:** deletes leave dead rows, while stored positions are already
    pruned by dropping chunks. Rejected by author (F45-D3).

### Retention

#### State changes follow the license tier (12 months by default)

*   **Mechanism:** CLAUDE.md §15's rule; only positions keep the exception.
*   **Why not:** 90 days for both, so the timeline and the stored positions
    cover the same span; and no service yet exposes a tenant's license-tier
    retention period. Rejected by author (brainstorm decision 7).

## Detailed Implementation Plan

Three phases, each ending with its gate. No production code before the design
is approved.

### Phase P1: documents

Gate: `pnpm check:docs`.

#### 1. `docs/adr/0052-robot-state-changes.md` (Create)

*   **What:** the ADR, from `docs/adr/template.md`, with this header:
    *   **Status:** Accepted
    *   **Date:** the merge date
    *   **Decision log:** none of its own; an exception to D-18 and NFR-06
        (Architecture Design Document)
    *   **Phase:** 1
    *   **Deciders:** Dragan Stankovski
    *   **Written in:** F-45 (link to this design)
*   **Context:** presence is overwritten; F-14b needs history; stored positions
    are already kept 90 days (since F-08), contrary to CLAUDE.md §15 and NFR-06.
*   **Decision,** as bullets:
    *   storage: an append-only hypertable `app.robot_state_changes`, 1-day
        chunks, uncompressed (row-level security);
    *   rows: one full-state row per change;
    *   writer: robot-link, in a second transaction after each recordable
        presence write, compared against the robot's last recorded row, with
        the gap and coverage rules of this design's Technical Plan §4;
    *   retention: chunks dropped after 90 days (rows kept 90–91 days), for
        `telemetry_samples` and `robot_state_changes`, pruned together.
*   **Consequences:** the record starts at release; robot-link versions released
    before F-45 write no rows; the record is not trustworthy across a downgrade.
*   **Why:** new storage and a retention exception need a record (CLAUDE.md
    §5.3).

#### 2. `docs/adr/README.md` (Modify)

*   **What:** a row after ADR-0051's: `| [0052](0052-robot-state-changes.md) |
    — | Robot state changes: an append-only record of each robot's state
    changes, kept 90 days with the stored positions; an exception to D-18 and
    NFR-06 | 1 | Accepted |`.
*   **Why:** the index lists every ADR.

#### 3. `CLAUDE.md` (Modify)

*   **What,** with this exact text:
    *   **§15 data-model table:** after the `TelemetrySample` row, add `|
        RobotStateChange *(hypertable)* | time, connected, site, activity,
        maintenance, paused, error, run, mission result, waypoint progress,
        changed fields, gap mark | Robot |`.
    *   **§15 hypertable line:** replace "retention from the license tier
        (default 12 months);" with "retention from the license tier (default 12
        months), except telemetry samples and state changes, kept 90 days and
        not compressed (ADR-0052);".
    *   **§19 NFR-06 row:** `| NFR-06 | Retention per license tier (default 12
        months, 10 TB); telemetry samples and state changes 90 days (ADR-0052)
        |`.
    *   **Reference list:** "ADR-0001 … ADR-0051" becomes "ADR-0001 …
        ADR-0052", and the list of ADRs written per item gains "; ADR-0052, an
        exception to D-18 and NFR-06 with no decision of its own, in F-45".
*   **Why:** CLAUDE.md and the architecture document must stay identical where
    they overlap; `pnpm check:docs` compares them.

#### 4. `docs/architecture/architecture-design.md` (Modify)

*   **What,** with this exact text:
    *   **Data-model table:** after the `TelemetrySample` row, the same
        `RobotStateChange` row as in CLAUDE.md.
    *   **Hypertables paragraph:** after "retention from the tenant's license
        tier (default 12 months).", add "Telemetry samples and robot state
        changes are the exception: kept 90 days and not compressed, because
        TimescaleDB refuses compression on tables with row-level security
        (ADR-0052)."
    *   **NFR-06 row:** `| NFR-06 | Retention and storage | Per license tier;
        default 12 months and 10 TB; telemetry samples and robot state changes
        90 days (ADR-0052) | Timescale compression and retention policies;
        object lifecycle rules |`.
*   **Manual step, outside the repository:** the same three edits in the
    claude.ai original of the Architecture Design Document. The author applies
    them, or approves Claude applying them.
*   **Why:** the design document is the source of truth (CLAUDE.md, "Source of
    truth").

#### 5. `docs/backlog.md` (Modify)

*   **What:**
    *   a new entry before F-14b in M5:

        ```text
        ### F-45 State-change recording — Full — approved
        Implements: Data model (robot state history for the status timeline); NFR-06 exception (ADR-0052).
        Depends on: F-08, F-10, F-14a.
        - robot-link records each robot's state changes (connect, site, activity, maintenance, pause, error, run, waypoint progress) in an append-only `app.robot_state_changes`, one full-state row per change, with gap marks where it knows the record is incomplete.
        - A history failure never stops presence; a graceful stop records clean close rows.
        - Kept 90 days with the stored positions; row-level security; cross-tenant and fail-closed tests.
        - Design: docs/designs/F-45-state-change-recording.md.
        ```

        "approved" is the status CLAUDE.md §5.1 step 4 sets on approval;
        `building` and `done` follow;
    *   F-14b's entry: `Depends on: F-14a, F-45. Inputs: 5.`, and a bullet "The
        status timeline reads `app.robot_state_changes` (F-45)."
*   **Why:** the backlog is the build order (CLAUDE.md §5.1).

#### 6. `docs/designs/F-45-state-change-recording.md`, `docs/designs/README.md` (Modify)

*   **What:** set Status to "Approved (date)" in this design and in its row of
    `docs/designs/README.md`.
*   **Why:** CLAUDE.md §5.1 step 4.

### Phase P2: database and `packages/db`

Gate: `pnpm check:migrations`, `pnpm lint`, `pnpm typecheck`, `pnpm test`,
`pnpm test:db`.

#### 7. `db/migrations/20261231100000_robot_state_changes.sql` (Create)

The timestamp sorts after `20261230100100_telemetry_site_index.sql`. The file
follows `20261220300000_telemetry_samples.sql`: a `-- migrate:up` section that
runs under `SET LOCAL ROLE humanagi_owner;` and ends with `RESET ROLE;`, so
every object is owned by `humanagi_owner` (the catalog test checks this), and
the repository's forward-only `-- migrate:down` marker.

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
    *   **`changed`:** `changed <@ ARRAY['connected','site','activity',
        'maintenance','paused','error','run','mission_result',
        'progress']::text[]`, empty allowed. `recordStateChange` writes each
        name at most once, in that order.
    *   **Foreign key:** `(tenant_id, robot_id)` references `app.robots`.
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
    app.robot_link_prune_telemetry()`, run as its owner, so the signature,
    `SECURITY DEFINER` and grants stay. It also drops `app.robot_state_changes`
    chunks older than 90 days, and returns the total number of chunks dropped
    from both tables. Its comment says it prunes both tables.
*   **Unchanged:** `app.robot_link_reset_presence()`.

#### 8. `packages/db/src/robot-link.ts`, `robot-link.test.ts`, `index.ts` (Modify)

*   **`writePresence`:**
    *   the upsert gains `RETURNING` with the recorded columns: `site_id,
        connected, activity, maintenance_reason, paused, error_id,
        error_reason, error_message, error_reset_required, run_id,
        mission_name, manual_run, mission_result, progress_reached,
        progress_total`, for every write, renewals included;
    *   it returns `Promise<RecordedState | null>`: the returned row mapped to
        camel case, or null when the upsert returned no row.
*   **`recordStateChange(core, tenantId, robotId, state, options)`** (new):
    *   `options`: `{ connect: boolean; gap: boolean; requestId: string }`;
    *   one `core.tx` in robot-link's tenant role with the same unaudited reason
        as `writePresence`;
    *   it reads the last row: `SELECT <recorded columns> FROM
        app.robot_state_changes WHERE tenant_id = $1 AND robot_id = $2 AND time
        > now() - interval '91 days' ORDER BY time DESC LIMIT 1`;
    *   `changed` = the names of `RECORDED_FIELDS` whose columns differ between
        `state` and the last row; every name when there is no last row;
    *   `gapBefore` = `options.gap`, or `options.connect` and the last row's
        `connected` is true;
    *   it inserts when `changed` isn't empty or `gapBefore` is true;
    *   it resolves `{ outcome: "written" | "unchanged"; gapBefore: boolean }`,
        and throws on any database error.
*   **Exports from `index.ts`:** `recordStateChange`; the types
    `RecordedState`, `RecordedName` (the nine names) and `StateChangeResult`;
    and `RECORDED_FIELDS: Readonly<Record<RecordedName, readonly (keyof
    RecordedState)[]>>`, in the order of Technical Plan §2.
*   **`pruneTelemetry`'s doc comment:** "Drops telemetry and state-change
    chunks older than 90 days".
*   **Tests** in `robot-link.test.ts`. The `recordingCore` fake records every
    statement with its parameters, and answers per statement: a presence row for
    `INSERT INTO app.robot_presence`, a scripted last row or `[]` for the
    `SELECT` from `app.robot_state_changes`, and `[]` for its `INSERT`, or
    throws when the test asks. Cases (setup → expected):
    *   `writePresence` with a renewal → `RETURNING` in the SQL, the mapped row
        returned;
    *   `writePresence` when the upsert returns no row → null;
    *   last row idle, new state navigating → one INSERT, `changed =
        {activity}`, `written`;
    *   last row equal except battery (not recorded) → no INSERT, `unchanged`;
    *   no last row → one INSERT with all nine names, `written`;
    *   `connect: true`, last row `connected = true` → INSERT with `gap_before =
        true`, `gapBefore: true`;
    *   `gap: true`, nothing differs → one INSERT with an empty `changed` and
        `gap_before = true`;
    *   the INSERT throws → `recordStateChange` rejects.

#### 9. Database tests (Modify)

*   **`services/api/test/db/robot-link-db.int.test.ts`**, through robot-link's
    login (`humanagi_robot_link_rw`) unless stated:
    *   **One row per change:** after a first write (its row lists every name),
        a snapshot change → one more row with `changed = {activity}`.
    *   **A close and a reconnect:** first write, close, connect, with each
        awaited before the next → three rows: all names; `{connected}` false;
        `{connected}` true; no gap marks.
    *   **A reconnect without a close:** first write (connected), then a connect
        → the second row has `gap_before = true`.
    *   **The site at write time:** first write on site 1, then a move to site 2
        → the second row has `site_id` = site 2 and `changed = {site}`.
    *   **A history failure:** as superuser, create `CREATE SCHEMA f45_test`, a
        function `f45_test.fail()` that raises, `GRANT USAGE ON SCHEMA f45_test
        TO humanagi_robot_link_rw`, and a `BEFORE INSERT` trigger on the table
        calling it. Then `writePresence` commits (presence updated) and
        `recordStateChange` rejects; no row. Drop the trigger and `DROP SCHEMA
        f45_test CASCADE` in `finally`. The schema is outside `app`, so the
        catalog checks are unaffected.
    *   **Append-only:** as robot-link's role, UPDATE and DELETE → 42501. As
        superuser, after one row is seeded, `UPDATE app.robot_state_changes SET
        paused = paused` and `DELETE FROM app.robot_state_changes` → P0001 with
        hint `humanagi:immutable`, as `maps.int.test.ts:526–541` does.
    *   **Cross-tenant:** under tenant A, `recordStateChange` for tenant B's
        robot id → 23503 (the composite foreign key); a direct INSERT with
        tenant B's `tenant_id` → 42501 (row-level security), as
        `telemetry.int.test.ts:134–150` does for samples.
    *   **Unchanged:** `expect(await resetPresence(dedicated)).toBe(2)`, since
        the reset is unchanged.
*   **`services/api/test/db/telemetry.int.test.ts`:** the prune drops chunks of
    both tables older than 90 days, keeps newer ones, and returns the total.
*   **`services/api/test/db/fixtures/synthetic/tenants.ts`:**
    *   `rowBuilders.robot_state_changes`: an INSERT of `tenant_id, robot_id,
        time, connected, paused, manual_run, changed` with `now(), true, false,
        false, '{connected}'`, following the `telemetry_samples` builder;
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
    *   the test that seeds `telemetry_samples` and expects P0001 with hint
        `humanagi:tenant-context` once it has rows (lines 228–244) covers
        `robot_state_changes` too, seeded with `seedStateChanges`.

### Phase P3: robot-link

Gate: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:link`.

#### 10. `services/robot-link/src/presence.ts`, `presence.test.ts` (Modify)

*   **What:**
    *   `write()` gains a `record` argument: true from `connected`, `snapshot`,
        `disconnected` and `moved`, false from `renew`. In the per-robot chain,
        a recordable write runs `writePresence`, then, if it returned a state,
        `recordStateChange` with `connect` (true from `connected`, or when
        failed connect fields were merged in) and `gap` (the robot's gap flag,
        read when the write runs);
    *   the gap flag: a `Set` of robot ids. Set when a recordable write is
        dropped (§4 outcomes); cleared when the outcome is `written`; renewals
        never touch it;
    *   a dropped history write also deletes the robot's `last` entry, as a
        failed presence write does;
    *   failed connect fields: a `Map` of robot id to the connect write's
        fields. Set when a connect's presence write fails; merged into the
        robot's next write other than a close, which then counts as a connect;
        deleted when that write's presence write succeeds, or by a close;
    *   counters `history.written`, `history.gap` (written with `gapBefore`) and
        `history.dropped`, and the `robot_link.history.dropped` warning with the
        error's SQLSTATE;
    *   `drain(): Promise<void>`: resolves when every robot's chain is empty
        (loops `Promise.allSettled` over `pending` until it is empty).
*   **Tests** (setup → expected). The fake `core.tx` returns `fn`'s result; its
    `query` answers a presence row (built from the written columns, with
    defaults) to the presence upsert, a scripted last row or `[]` to the
    `SELECT`, and `[]` to the history `INSERT`, or throws when a test sets it
    to.
    *   a snapshot write → presence upsert, then `SELECT`, then `INSERT`;
        `history.written` 1;
    *   a failed history `INSERT`, then the next snapshot → the second `INSERT`
        has `gap_before = true`, and the flag clears; `history.dropped` 1, then
        `history.written` 1 and `history.gap` 1;
    *   a failed presence write for a snapshot → no history statements; the next
        snapshot's `INSERT` has `gap_before = true`;
    *   a failed renewal → the flag isn't set; a successful renewal → the flag
        isn't cleared; neither runs history statements;
    *   a failed connect, then a snapshot → the snapshot's presence upsert sets
        `connected = true` and `connected_at`;
    *   a failed connect, then a close → the close doesn't carry the connect
        fields;
    *   `moved` → history statements run;
    *   `drain()` → resolves only after a slow pending write finishes.
    *   **Existing assertions:** the `sql` length checks for recordable writes
        (lines 276, 285, 306, 320, 347, 372, 389) assert on the presence upsert
        statements only (`sql` filtered to `INSERT INTO app.robot_presence`),
        so their numbers stay; line 378 (a renewal) is unchanged.

#### 11. `services/robot-link/src/main.ts` (Modify)

*   **What:** the `DbPresence` built at line 96 becomes a named `const presence`,
    passed where it is today; `stop()` awaits `presence.drain()` after
    `link.close()` and before `commands.drain()` and `core.close()`, inside the
    existing 8 s deadline.
*   **Why:** CUJ 4a: close writes commit before the pool closes.

#### 12. Link tests (Create / Modify)

*   **`services/api/test/link/support.ts` (Modify):** `docker()` accepts
    `"kill"` (`docker kill`, a crash: no graceful stop).
*   **`services/api/test/link/state-changes.link.test.ts` (Create),** with
    synthetic robots (CLAUDE.md §5.2), `seedFleet` and `simRobot`:
    *   **The sequence**, for one robot, waiting with `until(...)` for each
        expected row before the next step:
        1.  `start()` → the first row lists every name, `connected = true`, no
            gap mark; the first snapshot's row follows (its `changed` contains
            `activity`). The test records the count, then:
        2.  `setActivity(Activity.ACTIVITY_CHARGING)` → one row, `changed =
            {activity}`;
        3.  `latchError(ErrorReason.ERROR_REASON_STOP_REQUEST, "test fault")`
            (no run, so no abort) → one row, `changed = {activity, error}`;
        4.  `clearError()` → one row, `changed = {activity, error}`;
        5.  `offlineFor(5_000)` → one row, `changed = {connected}`,
            `connected = false`, no gap mark;
        6.  the reconnect after the hold → one row, `changed = {connected}`,
            `connected = true`, no gap mark; the first snapshot after it writes
            no row (checked 6 s later).
    *   **A crash (CUJ 4b):** three robots connected; `docker("kill",
        "robot-link")`, then `docker("start", "robot-link")`; when all are
        online again, each robot's newest row has `connected = true` and
        `gap_before = true`.
*   **`services/api/test/link/outage.link.test.ts` (Modify, CUJ 3):** for the
    dispatched robot `r`, whose run snapshots fail during the outage, the first
    row with `time` after the outage ends has `gap_before = true`. The other two
    robots attempt no recordable write during the outage (identical snapshots
    are skipped in memory, `presence.ts:203–207`), so none of their rows in that
    window has a gap mark.
*   **`services/api/test/link/restart.link.test.ts` (Modify, CUJ 4a):** after
    `docker("stop", "robot-link")` and `docker("start", "robot-link")`, for
    every robot: the row before its newest is `connected = false` without a gap
    mark, and the newest is `connected = true` without a gap mark.

### Verification Plan

*   `pnpm lint`, `pnpm typecheck`, `pnpm check:docs`, `pnpm check:migrations`.
*   `pnpm test`, `pnpm test:db`, `pnpm test:link`.
*   CI: every job green, the `robot-link-stack` job (the link tests in CI)
    included.
*   **One-off measurements,** by a scratch script outside the repository, with
    results in the build notes:
    1.  **The worst-case read:** in a scratch database, seed
        `app.robot_state_changes` with one-day chunks covering 91 days for 200
        synthetic robots, one robot's last row 89 days old and the rest fresh.
        Run the last-row read 1,000 times for each kind of robot. **Limit:** p95
        at most 5 ms for both. Above it, stop and return the design to review,
        with the hybrid (Alternatives) as the candidate.
    2.  **The write time:** on the dev stack with the dev fleet (F-43), for 30
        minutes each, without and with F-45's robot-link: the median and p95 of
        a recordable write (both transactions), timed around the chain step.
        **Limit:** p95 rises by at most 5 ms; above it, the same action.
    3.  **The row rate:** rows per robot per hour over that run. Above 100, the
        build notes give the new size estimate for Goal 7 and §6.
*   **Manual:** the claude.ai edits of plan item 4.
