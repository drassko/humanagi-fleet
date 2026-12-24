# F-45 State-change recording

*   **Author:** Dragan Stankovski
*   **Status:** Proposed; revised after the third review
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
*   **Review history:** three design reviews on 2026-12-24 (the EGM workflow,
    CLAUDE.md §5.1). The author's decisions are F45-D1 to F45-D8; the other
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
| Lease renewal | robot-link's write every 30 s that extends `online_until` while a stream is open. |
| Snapshot | A robot's `StateSnapshot` message: its full state, sent after every reconnect and whenever it changes. |
| Close | robot-link's presence write when a stream ends: it sets only `connected = false`, `online_until` and `last_seen_at`. |
| Move | A robot reassigned to another site while connected (`DbPresence.moved`, F-08 §5). |
| Replaced stream | A robot reconnects while robot-link still holds its old stream; the new stream takes over and the old one is closed without a close write (F-08, `server.ts`). |
| Per-robot chain | `DbPresence`'s queue of one robot's writes (`DbPresence.pending`): each write waits for the robot's previous one. |
| Recordable write | A presence write from a connect, a snapshot, a close or a move; never a lease renewal. |
| State-change row | One row of `app.robot_state_changes`: the robot's full recorded state after a change. |
| Baseline row | A robot's first row with no earlier row in the lookback window: it lists every name in `changed`, because there is nothing to compare with. |
| Comparison base | The robot's last recorded state, which robot-link compares each new state with: read from the database, then kept in memory and advanced only by committed rows (§4). |
| Gap mark | `gap_before = true` on a row: the state between the robot's previous row and this one was not recorded. Not to be confused with [F-09](F-09-live-events.md)'s `resync` message. |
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
short transaction, so a failed history write never rolls back presence. Where
robot-link knows the record has a gap, the next row carries a gap mark. Rows are
kept 90–92 days and isolated by tenant.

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
*   **robot-link's copy of the last state is reset on every reconnect and
    restart,** so each one would look like a change.
*   **The change test compares battery and signal too,** so a 1 % battery step
    would become a row.

## Goals

1.  **Record what F-14b's timeline needs, from release on.** For every robot, a
    row for each change of: connected; site (a move); activity; maintenance;
    paused; the error (id, reason, message, reset required); the run (id,
    mission name, manual or not); how the last run ended; waypoints reached of
    total. This is wider than the brainstorm's list (connect, error, run,
    progress); see The Problem.
    *   **Limit:** maintenance entered with an empty reason is stored as no
        maintenance, as presence stores it today (§2).
2.  **Never invent a change.** A row is written only when a recorded field
    differs from the robot's comparison base. The base always comes from the
    database: it is read on each connect and after any failure, and advanced
    only by rows robot-link has committed. So reconnects and restarts can't
    create false changes. A baseline row lists every name in `changed`; it
    records the state, not a change (§4).
3.  **Mark the gaps robot-link can detect,** with a gap mark on the next row:
    *   a failed recordable write, whether the presence write or the history
        write failed;
    *   a connect when the robot's last row still says connected and robot-link
        did not hand the stream over itself (a robot-link crash, a failed
        startup reset).

    Gaps robot-link can't detect are not marked (Risks): a database outage
    during which it attempted no recordable write; a downgrade; and a robot that
    reconnects during a database outage when robot-link then stops or crashes
    before the database recovers.
4.  **No history row without its presence write, and a failed history write
    never rolls back presence.** The history write runs only after its presence
    write has committed; if it fails, presence and the `robot.state` event
    stand. Because it runs in the per-robot chain, a slow history write delays
    that robot's next presence write, by at most robot-link's 30 s statement
    timeout.
5.  **Same rules as every tenant table:** `tenant_id`, forced row-level
    security, robot-link inserts and never updates or deletes, a cross-tenant
    test, and a test that each row carries the robot's site at write time. The
    same-tenant cross-site read test comes with F-14b's read.
6.  **Kept 90–92 days,** pruned with the stored positions (§6).
7.  **Row rate and size:** an estimated 10–100 rows per robot per hour, about
    0.9–9 GB at 200 robots over 92 days (§6). The Verification Plan measures the
    rate.
8.  **ADR-0052** records the new table and the retention exception. Stored
    positions have been kept 90 days since F-08, against CLAUDE.md §15's
    "retention from the license tier (default 12 months)" and NFR-06 (retention
    per license tier). The ADR writes that down and extends it to state changes.
    It records this as an exception to D-18 (retention per license tier); it
    makes no new decision in the decision log.
9.  **A planned restart writes close rows.** robot-link's graceful stop waits
    for its close writes, within the 8 s stop deadline it shares with closing
    the streams and draining commands. Robots whose close write finishes in time
    get an unmarked close row; the rest get a gap-marked reconnect (§5).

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
*   **A maintenance flag in presence:** maintenance with an empty reason stays as
    presence stores it; a flag column belongs with presence (F-10).
*   **Retention per license tier:** 90 days, as decided; ADR-0052 records the
    exception.
*   **Alerting on history faults:** the counter and the warning log are the
    signal, as for presence today; alerting belongs with the monitoring items.
*   **More than one robot-link process:** phase 1 runs one. Row order and the
    in-memory comparison base both rest on it (Risks).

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
*   **F45-D4, a history failure never rolls back presence** (first review).
*   **F45-D5, history in a second transaction after presence commits** (second
    review). The shared transaction wrapper is not changed; §5 has the
    mechanism and the one crash path it leaves unmarked.
*   **F45-D6, 1-day chunks,** matching CLAUDE.md §15 and `telemetry_samples`
    (first review).
*   **F45-D7, the comparison base is read through and kept in memory** (third
    review). The last row is read from the database on each connect and after
    any failure; between those, robot-link compares with the row it last
    committed, and opens the history transaction only when something changed or
    a gap mark is due (§4).
*   **F45-D8, every write from an open stream sets `connected = true`** (third
    review). Snapshot, move and renewal writes set it as well as the connect;
    only a close sets it false. A failed connect write therefore can't leave
    presence, or the record, saying disconnected for a streaming robot.
*   **`history.dropped` counts history-write failures only** (third review).
    Presence failures keep their own counter, `presence_dropped`.

Required by the reviews:

*   **The connect gap rule:** a connect when the last row still says connected
    is marked as a gap (first review), except when robot-link handed the stream
    over itself (third review).
*   **When the flag clears:** only when a row is written (first review).
*   **Coverage rules** written as precedence rules, including what the state
    columns mean while disconnected (§4).
*   **One clock:** every row's time is set by the database at insert (first
    review; §3).
*   **The gap column name** `gap_before`, because F-09 already has a `resync`
    message (first review).
*   **robot-link drains its presence writes on a graceful stop** (second
    review; §5).
*   **The lookback is 92 days,** covering the oldest chunk the daily prune can
    leave (third review; §4).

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
        `error` (and `activity`, if the robot reports a different activity while
        in error);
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

### CUJ 4: robot-link is upgraded

*   **Given:** 12 robots are connected.
*   **When:** `humanagi upgrade` stops robot-link (SIGTERM) and starts the new
    version, and the robots reconnect.
*   **Then:** each robot whose close write finished within the stop deadline has
    an unmarked close row and an unmarked connect row; the time between is "no
    stream" (coverage rule 2). A robot whose close write was cut off gets a
    gap-marked connect row instead.

### CUJ 5: robot-link crashes

*   **Given:** 12 robots are connected; their last rows say connected.
*   **When:** robot-link is killed, starts again, and the robots reconnect.
*   **Then:** each robot's connect row carries a gap mark, because its last row
    still said connected: the record has no time for when the stream ended. The
    whole span back to the robot's previous row is unknown (coverage rule 1).
    Until a robot reconnects, the time since its last row is unknown (coverage
    rule 4).

### CUJ 6: A robot roams

*   **Given:** Q-07 is connected; its last row says connected.
*   **When:** it roams to another access point and opens a new stream before
    robot-link has noticed the old one is dead, so the new stream replaces the
    old.
*   **Then:** no close row and no gap mark; if nothing else changed, no row at
    all. The record keeps Q-07 connected throughout.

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
                  nothing changed, no gap flag, not a connect → no transaction
                                                │  otherwise
                                                ▼
   transaction 2  recordStateChange(...)                      (new)
                    read the robot's last row if there is no base
                    work out `changed` and `gap_before`
                    insert a row if anything changed or gap_before
                  → { outcome: written | unchanged, gapBefore }, or rejects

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
| `robot_id` | uuid not null | The robot; `(tenant_id, robot_id)` references `app.robots (tenant_id, id)` | |
| `time` | timestamptz not null default `clock_timestamp()` | When the row was written (§3) | |
| `connected` | boolean not null | The robot's stream to robot-link is open | `connected` |
| `site_id` | uuid null | The robot's site; no foreign key, as for samples (F-14a §3) | `site` |
| `activity` | text null | As in presence (`idle`, `navigating`, …); null when not reported | `activity` |
| `maintenance_reason` | text null | Set while maintenance is active with a reason; null otherwise, including maintenance with an empty reason (as in presence) | `maintenance` |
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
| `changed` | text[] not null | The names whose columns differ from the comparison base | |
| `gap_before` | boolean not null default false | The gap mark (Terms) | |

*   **Recorded names:** nine: `connected`, `site`, `activity`, `maintenance`,
    `paused`, `error`, `run`, `mission_result` and `progress`. A name counts as
    changed when any of its columns differs. The table above is the contract
    F-14b reads; `packages/db` exports it as `RECORDED_FIELDS`.
*   **Why `changed` is stored:** a deliberate choice for F-14b's likely filters
    ("rows where the error changed"), which would otherwise need a window
    function over every row. The writer compares anyway, and the column can't
    be backfilled later.
*   **Values** are those presence holds, so the same CHECKs as presence apply,
    and one normalisation (`snapshotFields`) serves both tables. A row has a
    non-empty `changed` or a gap mark (a CHECK).
*   **Key and index:** unique `(tenant_id, robot_id, time)`. TimescaleDB
    requires the time column in a unique key. It serves the last-row read and,
    later, F-14b's reads per robot.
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
    minus the robot's `age_ms`, usually milliseconds. On a timeline that shows
    an 8-hour shift across about 1,000 pixels (28,800 s / 1,000 ≈ 29 s per
    pixel), an offset under about 29 s falls within one pixel.
*   **Order:** a robot's rows are in order because the per-robot chain runs one
    robot's writes one at a time, in one robot-link process (Non-Goals). The
    database doesn't enforce it: the history write runs in its own transaction.
*   **A clash on the unique key** (two rows of one robot in the same
    microsecond) fails the history write (§5); the next recordable write
    carries a gap mark.

### 4. Changes, gaps and coverage

*   **Recordable writes:** `DbPresence` runs the history step after
    `connected`, `snapshot`, `disconnected` and `moved`, never after `renew`. A
    lease renewal neither reads nor writes the record.
*   **The new state:** the presence upsert returns the robot's recorded columns
    (`RETURNING`), so every row holds the full state, whatever part of it the
    write carried. Every presence write names `site_id`, so the upsert always
    updates and always returns a row.
*   **`connected` in presence:** connect, snapshot, move and renewal writes set
    `connected = true`; only a close sets it false. A failed connect write
    therefore can't leave a streaming robot recorded as disconnected; after one,
    `connected_at` keeps its older value.
*   **The comparison base:** robot-link keeps, per robot, the recorded state of
    the row it last committed or found unchanged.
    *   It is dropped on a connect and on every failed recordable write; with no
        base, transaction 2 reads the robot's last row from the database:
        `ORDER BY time DESC LIMIT 1` within the last 92 days.
    *   92 days is two more than retention: the daily prune drops a chunk once
        it ended more than 90 days ago, so rows up to about 92 days old can
        still exist.
    *   With a base, no gap flag and a write that isn't a connect, robot-link
        compares in memory, and opens transaction 2 only if a recorded name
        differs.
    *   This keeps Goal 2: the base is never carried across a restart, a
        reconnect or a failed write, and between those, the robot's last row in
        the database is the row robot-link just committed, because robot-link
        is the only writer and runs one process (Non-Goals).
*   **What counts as a change:** a recorded name whose columns differ between
    the new state and the comparison base.
*   **A baseline row** (no row in the lookback window) lists every name in
    `changed`. It records the state, not a change: nothing is known before it
    (coverage rule 3). A robot connected and unchanged for over 90 days keeps its
    base in memory after its last row is pruned, so its next row lists only the
    changed names; rows hold the full state, so the state at any moment is
    still right.
*   **The gap mark (`gap_before`) is set when either holds:**
    1.  the write is a connect, the last row says `connected = true`, and the
        new stream did not replace one robot-link held: no close was recorded.
        Causes: a robot-link crash, a failed startup reset;
    2.  robot-link's gap flag for the robot is set.
*   **A replaced stream** (CUJ 6): robot-link itself handed the robot's stream
    to the new one, so the robot was connected throughout. The connect doesn't
    apply condition 1, and writes a row only if something else changed. Memory
    is used here only to withhold a mark, never to invent a change. After a
    restart, robot-link holds no old stream, so a crash still gap-marks.
*   **The outcomes,** as `DbPresence` sees them:

    | Outcome | Meaning | Gap flag | Counted |
    | --- | --- | --- | --- |
    | written | a row was inserted | cleared | `history.written`, and `history.gap` when `gapBefore` |
    | unchanged | nothing differed and no gap mark was due (compared in memory or in transaction 2): no row | still clear (a set flag forces a row) | none |
    | dropped | the history write failed | set | `history.dropped` |
    | not attempted | the presence write of a recordable write failed | set | `presence_dropped` (as today) |
    | skipped | a lease renewal: no history step | untouched | none |

    `recordStateChange` itself resolves `written` or `unchanged`, or rejects;
    `DbPresence` maps a rejection to `dropped`.
*   **A row is inserted** when `changed` isn't empty or `gap_before` is true. A
    gap row may have an empty `changed`.
*   **After a failed recordable write,** `DbPresence` also forgets its
    in-memory copy of the robot's last snapshot (as it does after any failed
    presence write), so the next snapshot is written rather than skipped as
    identical, and the gap row comes with the next recordable write.
*   **Coverage rules, for readers, in order of precedence:**
    1.  A robot's state is recorded from a row up to its next row, unless that
        next row has a gap mark. Before a gap-marked row, back to the previous
        row, the state is unknown.
    2.  After a `connected = false` row without a gap mark, the robot had no
        stream to robot-link until its next row.
    3.  Before a robot's first row, nothing is known.
    4.  After a robot's last row: if the row says connected, its state is known
        while presence says `connected = true` with `online_until` in the
        future; if the row says disconnected, while presence says
        `connected = false`. Otherwise the time since the last row is unknown.
    5.  While `connected = false`, and on a connect row until the robot's next
        row, the state columns are the last state the robot reported, not
        observed state.

    F-14b reads these rules; F-45 only writes the rows that make them true.

### 5. Transactions and failure

*   **Two transactions, one after the other, inside the per-robot chain:**
    1.  `writePresence` upserts presence and publishes `robot.state`, as today,
        and returns the recorded columns;
    2.  for a recordable write whose presence write committed, and unless the
        in-memory comparison found nothing to record, `recordStateChange` reads
        the last row if needed, compares and inserts, in its own transaction.

    The second waits for the first, so no history row commits without its
    presence write. If the second fails, presence and the event stand.
*   **Latency:** the history transaction runs in the per-robot chain, so a slow
    one delays that robot's next presence write. robot-link's database login
    has `statement_timeout = 30s`
    (`20261220100000_robot_link_core.sql`), which bounds each statement.
*   **The crash path left unmarked:** if robot-link crashes between the two
    commits of a connect from a disconnected state, the robot's connected time
    up to the crash (milliseconds) is not recorded and not marked. Every other
    crash between the two commits leaves a last row saying connected, so the
    robot's next connect is gap-marked. This is the kind of gap Goal 3 accepts.
*   **The graceful stop drains presence.** On SIGTERM, robot-link closes every
    stream (`link.close()`, up to 2 s), and each close queues a close write.
    `DbPresence.drain()` then waits for every robot's chain to empty, before
    `commands.drain()` and the database pool closes. All three share the 8 s
    stop deadline (`STOP_DEADLINE_MS`). Writes cut off by the deadline leave
    last rows saying connected, so those robots' reconnects are gap-marked: the
    span is shown as unknown rather than invented.
*   **The shared transaction wrapper is unchanged.** `recordStateChange` runs
    in robot-link's tenant role with the same audit-exemption reason as
    `writePresence` (ADR-0044); the Python twin (`humanagi_db`, ADR-0051) is not
    affected.
*   **Cost:** the database read runs on each connect and after a failure; other
    recordable writes are compared in memory, and open transaction 2 only when a
    recorded name changed or a gap mark is due. Battery and signal snapshots
    therefore add no database work. The Verification Plan measures the presence
    write time before and after.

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
*   **Size:** about 200 bytes a row with its index entries (rows with long error
    messages are larger). At 200 robots (F-08 §13's capacity basis), 10–100
    rows per robot per hour and 92 days: about 4–44 million rows, 0.9–9 GB. The
    table is not compressed: TimescaleDB refuses compression on tables with
    row-level security (spike A, a measurement in F-08's build;
    `20261220300000_telemetry_samples.sql`).
*   **Retention:** `app.robot_link_prune_telemetry()` also drops this table's
    chunks that ended more than 90 days ago, from robot-link's existing daily
    job, so rows are kept 90–92 days. The name is kept, so an older robot-link
    can still call it; its comment says it prunes both tables.
*   **ADR-0052** records the table and the retention exception (Goal 8).

### 7. Observability

*   **Counters:** robot-link's `robot_link.stats` line gains
    `history.written`, `history.gap` and `history.dropped` (§4).
*   **Log:** each failed history write is logged at warning level as
    `robot_link.history.dropped`, with the robot, the tenant and the error's
    SQLSTATE, as failed presence writes are logged as
    `robot_link.presence.dropped` today. Any increase in `history.dropped`
    means rows were lost while presence succeeded; failed presence writes show
    in `presence_dropped`.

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
*   **ADR-0037 and ADR-0044:** a "Note from F-45" each (robot-link's new table,
    and its third named unaudited write).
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
| A robot-link crash leaves last rows saying connected | The robot's next connect carries a gap mark (CUJ 5); until then, coverage rule 4 makes the time since the last row unknown |
| A crash between the two commits of a connect from a disconnected state leaves milliseconds unrecorded and unmarked (§5) | Accepted: the same kind of gap as Goal 3's undetectable ones |
| A robot reconnects during a database outage, so its connect and snapshots fail and its gap flag is set; robot-link then crashes or stops before the database recovers, losing the flag. If the robot's last row says disconnected, the next connect is not gap-marked, and coverage rule 2 claims "no stream" for a time the robot was streaming | Not covered: it needs a database outage and a robot-link stop together. A marker that survives the process was considered and not taken |
| The graceful stop's drain is cut off by the 8 s deadline | Those robots' reconnects are gap-marked: the span is shown as unknown |
| A downgrade to a robot-link released before F-45, then an upgrade again: the older version writes no rows, and if the robot's last row says disconnected, the next connect is not gap-marked, so coverage rule 2 claims "no stream" for that time | Not covered. A downgrade is an operator action; the build notes record the limit for the upgrade documentation |
| A robot whose state didn't change for over 92 days and that reconnects loses its last row to pruning | Its next row is a baseline; coverage rule 3: nothing is known before it |
| A database outage during which robot-link attempted no recordable write is not marked | Goal 3: a write attempted during the outage fails and sets the flag |
| More than one robot-link process (two running during an upgrade) could interleave a robot's rows, and would make the in-memory comparison base stale | Phase 1 runs one robot-link at a time; a second process needs the base read on every write again |
| Maintenance entered with an empty reason is recorded as no maintenance | Stated in Goal 1 and §2; it shows in `activity` if the robot reports the maintenance activity. A flag column belongs with presence (F-10) |
| Tenant isolation fails, so one tenant's rows reach another | Forced row-level security with the `tenant_isolation` policy; cross-tenant and fail-closed tests (plan item 9) |
| The added transaction slows presence writes | Battery and signal snapshots add no database work (§5); the write time is measured before release, with a 5 ms p95 limit (Verification Plan) |
| The row rate is an estimate | Measured on the dev fleet (Verification Plan) |

## Alternatives Considered

Each entry gives the mechanism and why it wasn't taken. "Rejected by author"
names the author's decision under [Decisions](#decisions), or the F-14b
brainstorm; entries without that label were turned down while drafting or by a
review, for the reason given.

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
*   **Why not:** the record would wait for all of F-14b (see The Problem).
    Rejected by author (brainstorm).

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
    and a gap would need a full set of rows at once. F-14b's slider asks for the
    state at a moment, which a full-state row answers with one lookup. Rejected
    by author (F45-D1).

#### Event rows with full-state checkpoints

*   **Mechanism:** event rows, plus a full-state row now and then.
*   **Why not:** two kinds of row and rules to keep them consistent; at an
    estimated 10–100 rows per robot per hour, checkpoints save no lookups.
    Rejected by author (F45-D1).

### The comparison

#### A database function, `app.robot_state_record(...)`

*   **Mechanism:** robot-link calls a function that reads the last row,
    compares and inserts.
*   **Why not:** the normalisation `snapshotFields` applies would be repeated in
    SQL. Rejected by author (F45-D2).

#### Read the last row on every recordable write

*   **Mechanism:** transaction 2 runs for every recordable write and reads the
    robot's last row each time.
*   **Why not:** the read would run at snapshot rate, battery and signal
    snapshots included (up to about 40 a second at 200 robots), each probing up
    to 93 chunks for a quiet robot, on robot-link's 6-connection pool. The
    read-through base gives the same answers with one process. Rejected by
    author (F45-D7).

#### Compare against the presence row instead of the last state-change row

*   **Mechanism:** read presence (a primary-key lookup) as the old state.
*   **Why not:** the startup reset sets presence to disconnected before any
    robot reconnects, so a connect could never find "the last state says
    connected", and the connect gap rule couldn't detect a crash.

#### A one-row-per-robot "record head" table

*   **Mechanism:** a mutable row per robot holding the last recorded state,
    updated with every history row; the comparison reads it by primary key, and
    pruning never touches it.
*   **Why not:** a mutable table next to the append-only record, with its own
    grants, row-level security, tests and backfill, and two sources of truth.
    The in-memory base removes the read cost without a second table.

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

#### A "stopped cleanly" marker that survives the process

*   **Mechanism:** robot-link writes a marker after a successful drain; a
    process that starts without one gap-marks every robot's first row.
*   **Why not:** new persistent state and startup logic for a double fault (a
    database outage while a robot reconnects, plus a robot-link stop or crash);
    Risks records the limit instead.

#### Write a close row for a replaced stream

*   **Mechanism:** when a new stream replaces an old one, record a close for the
    old stream before the new connect.
*   **Why not:** no presence write stands behind that close, which breaks Goal
    4; and the robot was connected throughout, so the close would be invented.

#### Store "known until" (`last_seen_at`) on gap rows

*   **Mechanism:** the startup reset keeps `last_seen_at`, the last lease
    renewal; a crash-recovery connect could store it, narrowing the unknown span
    to about 30 s plus the downtime.
*   **Why not:** with the graceful stop drained, it helps only after a crash,
    and the column would mean different things on different rows. F-14b can ask
    for it if crash gaps turn out to matter.

#### A lease renewal writes the pending gap row

*   **Mechanism:** while the gap flag is set, the next renewal inserts the gap
    row from the state its upsert returns.
*   **Why not:** a renewal carries no new state from the robot, so the row would
    repeat presence's last values, which may be stale after the failures that
    set the flag. A later gap row only lengthens the unknown span.

#### Checkpoint rows for robots whose state doesn't change

*   **Mechanism:** a daily or pre-prune row repeating each robot's state.
*   **Why not:** coverage rule 3 and the baseline row already cover a robot with
    no row in the window; a checkpoint would add a second kind of row.

#### Detect a downgrade (a version marker)

*   **Mechanism:** robot-link records its version; a newer version that finds
    an older one ran in between gap-marks every robot's first row.
*   **Why not:** a downgrade is an operator action, and the marker would add
    persistent state for it; Risks records the limit instead.

#### Re-send a failed connect write with the next write

*   **Mechanism:** keep a failed connect's fields and merge them into the
    robot's next write.
*   **Why not:** it needs rules for renewals, timing and precedence; setting
    `connected = true` on every write from an open stream fixes presence for
    every reader. Rejected by author (F45-D8).

### History failures

#### Full atomicity (history and presence commit together)

*   **Mechanism:** the presence upsert and the history row in one transaction,
    without a savepoint.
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
*   **Why not:** a JavaScript `Date` holds only milliseconds, so the 1 µs push
    would need a separate microsecond representation, and two clocks need two
    time columns. The offset one clock leaves falls within a timeline pixel
    (§3).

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
    retention period. Rejected by author (brainstorm).

## Detailed Implementation Plan

Three phases, each ending with its gate. No production code before the design
is approved. Line numbers cited below are those at the time of writing.

### Phase P1: documents

Gate: `pnpm check:docs`.

#### 1. `docs/adr/0052-robot-state-changes.md` (Create)

*   **What:** the ADR, from `docs/adr/template.md`, titled "ADR-0052: Robot
    state changes", with this header:
    *   **Status:** Accepted
    *   **Date:** the merge date
    *   **Decision log:** none of its own; an exception to D-18 and NFR-06
        (Architecture Design Document)
    *   **Phase:** 1 (the product phase, as the template means it)
    *   **Deciders:** Dragan Stankovski
    *   **Written in:** F-45 (link to this design)
*   **Context:** presence is overwritten; F-14b needs history; stored positions
    are already kept 90 days (since F-08), contrary to CLAUDE.md §15 and NFR-06.
*   **Decision,** as bullets:
    *   storage: an append-only hypertable `app.robot_state_changes` with 1-day
        chunks and row-level security; uncompressed, because TimescaleDB
        refuses compression on tables with row-level security;
    *   rows: one full-state row per change;
    *   writer: robot-link, in a second transaction after each recordable
        presence write that changed a recorded field or owes a gap mark,
        compared with a base read from the database and advanced by committed
        rows, with the gap and coverage rules of this design's Technical Plan
        §4;
    *   retention: chunks dropped once they ended more than 90 days ago (rows
        kept 90–92 days), for `telemetry_samples` and `robot_state_changes`,
        pruned together.
*   **Options considered:** the chosen option; derive history from stored data;
    event rows; a savepoint in the presence transaction; reading the last row
    on every write; license-tier retention. Each with its reason from this
    design's Alternatives.
*   **Consequences:** the record starts at release; robot-link versions released
    before F-45 write no rows; after a downgrade to one of them and an upgrade
    again, no gap mark records the missing time, and if a robot's last row says
    disconnected, the record claims "no stream" for it.
*   **Revisit when:** a second robot-link process is planned; a service exposes
    license-tier retention; F-14b finds the coverage rules insufficient; the
    measured presence write time exceeds its limit.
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

*   **What:** a "Note from F-45 (merge date)" section at the end of each, after
    the existing notes:
    *   ADR-0037: "`humanagi_robot_link_rw` also reads and inserts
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
        months), except telemetry samples and state changes, kept 90 days and
        not compressed (ADR-0052);".
    *   **§19 NFR-06 row:** `| NFR-06 | Retention per license tier (default 12
        months, 10 TB); telemetry samples and state changes 90 days (ADR-0052)
        |`.
    *   **Reference list:** "ADR-0001 … ADR-0051" becomes "ADR-0001 …
        ADR-0052"; and "; ADR-0052, an exception to D-18 and NFR-06 with no
        decision of its own, in F-45, which also noted ADR-0037 and ADR-0044" is
        added immediately before the text ") and the template." that closes the
        list of ADRs written per item.
*   **Why:** CLAUDE.md and the Architecture Design Document must stay identical
    where they overlap. `pnpm check:docs` checks the entity and NFR rows; the
    hypertable sentences are checked by reading both.

#### 5. `docs/architecture/architecture-design.md` (Modify)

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
*   **Why:** the Architecture Design Document is the source of truth (CLAUDE.md,
    "Source of truth").

#### 6. `docs/backlog.md` (Modify)

*   **What:**
    *   a new entry before F-14b in M5:

        ```text
        ### F-45 State-change recording — Full — approved
        Implements: Data model (robot state history for the status timeline); NFR-06 exception (ADR-0052).
        Depends on: F-08, F-10, F-14a.
        - robot-link records each robot's state changes (connect, site, activity, maintenance, pause, error, run, waypoint progress) in an append-only `app.robot_state_changes`, one full-state row per change, with a gap mark on the first row after a failed write or a reconnect without a recorded close.
        - A failed history write never rolls back presence; a graceful stop writes a close row for each robot whose write finishes within the stop deadline.
        - Kept 90 days with the stored positions; row-level security; cross-tenant and fail-closed tests.
        - Design: docs/designs/F-45-state-change-recording.md.
        ```

        "approved" is the status CLAUDE.md §5.1 step 4 sets on approval; it
        moves to `building` at the start of P2 and to `done` when the backlog's
        definition of done is met;
    *   F-14b's entry: `Depends on: F-14a, F-45. Inputs: 5.`, and a bullet "The
        status timeline reads `app.robot_state_changes` (F-45)."
*   **Why:** the backlog is the build order (CLAUDE.md §5.1).

#### 7. `docs/designs/F-45-state-change-recording.md`, `docs/designs/README.md` (Modify)

*   **What:** set Status to "Approved (date)" in this design and in its row of
    `docs/designs/README.md`; after P3, a `## Build notes` section with the
    measurements and anything that differed from the plan.
*   **Why:** CLAUDE.md §5.1 steps 4 and 5.

### Phase P2: database and `packages/db`

Gate: `pnpm check:migrations`, `pnpm lint`, `pnpm typecheck`, `pnpm test`,
`pnpm test:db`.

#### 8. `db/migrations/20261231100000_robot_state_changes.sql` (Create)

The timestamp sorts after `20261230100100_telemetry_site_index.sql`. The file is
modelled on `20261220300000_telemetry_samples.sql`: a `-- migrate:up` section
that runs under `SET LOCAL ROLE humanagi_owner;` and ends with `RESET ROLE;`, so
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
    *   **`changed`:** `CHECK (changed <@ ARRAY['connected','site','activity',
        'maintenance','paused','error','run','mission_result',
        'progress']::text[])` and `CHECK (cardinality(changed) > 0 OR
        gap_before)`. `recordStateChange` writes each name at most once, in
        that order.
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

#### 9. `packages/db/src/robot-link.ts`, `robot-link.test.ts`, `index.ts` (Modify)

*   **`writePresence`:**
    *   the upsert gains `RETURNING site_id, connected, activity,
        maintenance_reason, paused, error_id, error_reason, error_message,
        error_reset_required, run_id, mission_name, manual_run, mission_result,
        progress_reached, progress_total`, for every write, renewals included;
    *   it returns `Promise<RecordedState>`: the returned row mapped to camel
        case. If no row comes back, it throws.
*   **`RecordedState`:** `siteId: string | null`, `connected: boolean`,
    `activity: string | null`, `maintenanceReason: string | null`, `paused:
    boolean`, `errorId: string | null`, `errorReason: string | null`,
    `errorMessage: string | null`, `errorResetRequired: boolean | null`,
    `runId: string | null`, `missionName: string | null`, `manualRun:
    boolean`, `missionResult: string | null`, `progressReached: number | null`,
    `progressTotal: number | null`.
*   **`changedNames(base, state): RecordedName[]`** (new, pure): the names of
    `RECORDED_FIELDS` whose columns differ, in table order.
*   **`recordStateChange(core, tenantId, robotId, state, options)`** (new):
    *   `options`: `{ connect: boolean; gap: boolean; base?: RecordedState;
        requestId: string }`; `requestId` is `robot-link:<connection id>`, as
        for `writePresence`;
    *   one `core.tx` in robot-link's tenant role with the same audit-exemption
        reason as `writePresence`;
    *   with no `base`, it reads the last row: `SELECT <the 15 columns> FROM
        app.robot_state_changes WHERE tenant_id = $1 AND robot_id = $2 AND time
        > now() - interval '92 days' ORDER BY time DESC LIMIT 1`, mapped to
        `RecordedState`;
    *   `changed` = `changedNames(base or last row, state)`; every name when
        there is neither;
    *   `gapBefore` = `options.gap`, or `options.connect` and the last row's
        `connected` is true;
    *   it inserts `INSERT INTO app.robot_state_changes (tenant_id, robot_id,
        <the 15 columns>, changed, gap_before) VALUES (…, $n::text[], …)` when
        `changed` isn't empty or `gapBefore` is true;
    *   it resolves `{ outcome: "written" | "unchanged"; gapBefore: boolean }`,
        and rejects on any database error.
*   **Exports from `index.ts`:** `recordStateChange`, `changedNames`; the types
    `RecordedState`, `RecordedName` (the nine names) and `StateChangeResult`;
    and `RECORDED_FIELDS: Readonly<Record<RecordedName, readonly (keyof
    RecordedState)[]>>`, in the order of Technical Plan §2.
*   **`pruneTelemetry`'s doc comment:** "Drops telemetry and state-change
    chunks older than 90 days".
*   **Tests** in `robot-link.test.ts`. `recordingCore` is rewritten: it records
    `{ sql, params }` for every statement of every transaction, and answers
    through a `respond(sql, params)` callback the test can supply. By default
    it answers a presence row built from the INSERT's columns, with defaults,
    to `INSERT INTO app.robot_presence`, and `[]` to everything else; a test
    can make `respond` throw for a statement. Cases (setup → expected):
    *   the existing case "names only the columns given" asserts on the INSERT
        column list (the SQL before ` ON CONFLICT`), not the whole statement;
    *   `writePresence` with a renewal → `RETURNING` in the SQL, the mapped row
        returned;
    *   `writePresence` when the upsert answers no row → it throws;
    *   `changedNames`: equal states → `[]`; activity and error differ →
        `["activity", "error"]`;
    *   no `base`, last row idle, new state navigating → the SELECT runs with
        `interval '92 days'`, one INSERT, `changed = {activity}`, `written`;
    *   `base` given → no SELECT;
    *   no `base`, last row equal in every recorded column → no INSERT,
        `unchanged`;
    *   no last row → one INSERT with all nine names, `written`;
    *   `connect: true`, last row `connected = true` → INSERT with `gap_before =
        true`, `gapBefore: true`;
    *   `connect: true`, last row `connected = false` → no gap mark;
    *   `gap: true`, nothing differs → one INSERT with an empty `changed` and
        `gap_before = true`;
    *   the INSERT throws → `recordStateChange` rejects.

#### 10. Database tests (Modify)

*   **`services/api/test/db/robot-link-db.int.test.ts`**, through robot-link's
    login (`humanagi_robot_link_rw`) unless stated. Each step passes the
    `writePresence` change of the matching `DbPresence` method and calls
    `recordStateChange` with no `base`; only the connect steps pass `connect:
    true`.
    *   **One row per change:** after a first write (a baseline row listing
        every name), a snapshot change → one more row with `changed =
        {activity}`.
    *   **A close and a reconnect:** first write, close, connect, each awaited
        before the next → three rows: all names; `{connected}` false;
        `{connected}` true; no gap marks.
    *   **A reconnect without a close:** first write (connected), then a connect
        → the second row has `gap_before = true`.
    *   **A replaced stream:** first write (connected), then a connect with
        `connect: false` → no row (`unchanged`).
    *   **The site at write time:** first write on site 1, then a move to site 2
        → the second row has `site_id` = site 2 and `changed = {site}`.
    *   **The lookback:** as superuser, seed one row 93 days old for a robot;
        the next write's row is a baseline listing every name.
    *   **A history failure:** as superuser, run `CREATE SCHEMA f45_test`,
        create `f45_test.fail()` `RETURNS trigger LANGUAGE plpgsql` that raises,
        `GRANT USAGE ON SCHEMA f45_test TO humanagi_robot_link_rw`, and a
        `BEFORE INSERT` trigger on the table calling it. Then `writePresence`
        commits (presence updated) and `recordStateChange` rejects; no row. Drop
        the trigger and `DROP SCHEMA f45_test CASCADE` in `finally`. The schema
        is outside `app`, so the catalog checks are unaffected.
    *   **The CHECKs:** as superuser, direct INSERTs with `changed =
        '{battery}'`, with `changed = '{}'` and `gap_before = false`, with
        `progress_reached` above `progress_total`, and with `error_message` over
        512 bytes → each 23514.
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
*   **`services/api/test/db/telemetry.int.test.ts`:** as superuser, seed one
    chunk older than 90 days and one newer row in each table (the INSERTs give
    `connected`, `paused`, `manual_run` and `changed` for state changes); the
    prune returns at least 2 (other test files leave chunks behind), and the
    newer rows remain.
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
    *   the test that seeds `telemetry_samples` and expects the error "tenant
        context not set" covers both hypertables: it calls `seedStateChanges`
        beside `seedTelemetry`, and is titled "raises tenant context not set on
        the hypertables once they have rows".

### Phase P3: robot-link

Gate: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:link`.

#### 11. `services/robot-link/src/presence.ts`, `presence.test.ts` (Modify)

*   **What:**
    *   **`connected` on every open-stream write:** `snapshot`, `moved` and
        `renew` writes include `connected: true`; `disconnected` writes false;
        `connected` writes it with `connectedAt` as today.
    *   **`connected(c, supported, { replaced })`:** `replaced` is true when the
        new stream replaced a ready stream robot-link still held (item 12).
    *   **`write()` gains a `record` argument:** true from `connected`,
        `snapshot`, `disconnected` and `moved`; false from `renew`.
    *   **Per-robot state,** next to `last` and `pending`: the gap flag (a set
        of robot ids) and the comparison base (a map of robot id to
        `RecordedState`). A connect deletes the robot's base.
    *   **The chain step,** for one write:
        1.  run `writePresence`;
        2.  if it throws: `presence_dropped`, the existing
            `robot_link.presence.dropped` log, `last` deleted; for a
            recordable write, the gap flag set and the base deleted. Stop;
        3.  otherwise `presence_written`. For a renewal, stop;
        4.  if the robot has a base, the gap flag is clear, the write is not a
            connect, and `changedNames(base, state)` is empty: outcome
            `unchanged`; stop;
        5.  run `recordStateChange` with `connect` (true from `connected`
            unless `replaced`), `gap` (the flag, read now) and `base` (the
            robot's base, absent after a connect);
        6.  if it rejects: `history.dropped`, the gap flag set, the base and
            `last` deleted, and a `robot_link.history.dropped` warning with
            `robot_id`, `tenant_id` and `code` (the SQLSTATE from
            `DbError.code`);
        7.  otherwise: the base set to `state`; on `written`,
            `history.written`, `history.gap` when `gapBefore`, and the gap flag
            cleared.
    *   **`drain(): Promise<void>`:** resolves when every robot's chain is empty
        (it awaits the pending chains until none is left).
*   **Tests** (setup → expected). The `presence()` helper's `core.tx` returns
    `fn`'s result, and its `query` uses the same `respond` default as
    `recordingCore` (a presence row for the presence upsert, `[]` otherwise,
    throws when a test sets it to). The two custom cores in the ordering and
    drain tests get the same default, so `writePresence` returns a row.
    *   a connect → presence upsert, the history SELECT and INSERT;
        `history.written` 1;
    *   a connect, then a snapshot changing the activity → the snapshot's
        history INSERT runs with no SELECT (base in memory);
    *   a connect, then a snapshot changing only the battery → no history
        statements;
    *   a failed history INSERT, then the next snapshot → the second run reads
        the last row again (SELECT), its INSERT has `gap_before = true`, and the
        flag clears; `history.dropped` 1, then `history.written` 1 and
        `history.gap` 1;
    *   a failed presence write for a snapshot → no history statements,
        `presence_dropped` 1, `history.dropped` 0; the next snapshot's INSERT
        has `gap_before = true`;
    *   a failed renewal → the flag isn't set; a successful renewal → the flag
        isn't cleared; neither runs history statements;
    *   a snapshot and a renewal → both presence upserts set `connected =
        true`;
    *   `connected(c, supported, { replaced: true })` over a last row saying
        connected → no gap mark;
    *   `moved` → history statements run;
    *   `drain()` → resolves only after a slow pending write finishes.
    *   **Existing assertions:** every assertion that reads `sql` or `params` by
        length or index reads them from the presence upserts only, through a
        helper `upserts()` that returns the pairs whose SQL starts with `INSERT
        INTO app.robot_presence`. This includes `const [snap, renewal] = sql`
        and every `sql[0]` and `params[0]`; their expected values stay. The
        ordering test (`order`) and the drain test keep their own checks.

#### 12. `services/robot-link/src/server.ts`, `connection.ts` (Modify)

*   **What:** in `onStream`, before the old stream is closed, the new
    `Connection` records `replacedReady = previous?.ready === true`; when the
    connection is ready, `connection.ts` passes `{ replaced: replacedReady }` to
    `presence.connected`.
*   **Why:** a replaced stream is not gap-marked (Technical Plan §4, CUJ 6).

#### 13. `services/robot-link/src/main.ts` (Modify)

*   **What:** the `DbPresence` built for the link server becomes a named `const
    presence`, passed where it is today; `stop()` awaits `presence.drain()`
    after `link.close()` and before `commands.drain()` and `core.close()`,
    inside the existing 8 s deadline.
*   **Why:** CUJ 4: close writes commit before the pool closes.

#### 14. Link tests (Create / Modify)

*   **`services/api/test/link/support.ts` (Modify):** `docker()` accepts
    `"kill"` (`docker kill`, a crash: no graceful stop).
*   **`services/api/test/link/state-changes.link.test.ts` (Create),** with
    synthetic robots (CLAUDE.md §5.2), `seedFleet` and `simRobot`:
    *   **The sequence**, for one robot, waiting with `until(...)` for each
        expected row before the next step:
        1.  `start()` → the baseline row lists every name, `connected = true`,
            no gap mark; the first snapshot's row follows (its `changed`
            contains `activity`). The test records the robot's row count, then:
        2.  `setActivity(Activity.ACTIVITY_CHARGING)` → one row, `changed =
            {activity}`;
        3.  `latchError(ErrorReason.ERROR_REASON_STOP_REQUEST, "test fault")`
            (no run, so no abort; the simulator also sets its activity to
            ERROR) → one row, `changed = {activity, error}`;
        4.  `clearError()` (the simulator sets its activity back to IDLE) → one
            row, `changed = {activity, error}`;
        5.  `offlineFor(5_000)` → one row, `changed = {connected}`,
            `connected = false`, no gap mark;
        6.  the reconnect after the hold → one row, `changed = {connected}`,
            `connected = true`, no gap mark; the first snapshot after it writes
            no row (the count is checked again 6 s later).
    *   **A crash (CUJ 5):** three robots connected; `docker("kill",
        "robot-link")`, then `docker("start", "robot-link")`; when all are
        online again, each robot's newest row has `connected = true` and
        `gap_before = true`.
*   **`services/api/test/link/outage.link.test.ts` (Modify, CUJ 3):** for each
    of the three robots, the first row with `time > stoppedAt` has `gap_before
    = true`. During the 120 s outage, each robot's 30 s lease renewal fails,
    which clears its in-memory snapshot (`DbPresence.last`); its next snapshot
    is then written as a recordable write, fails, and sets the gap flag.
*   **`services/api/test/link/restart.link.test.ts` (Modify, CUJ 4):** for every
    robot, its rows with `time > stoppedAt`, in time order, start with:
    1.  a close: `connected = false`, `gap_before = false`, `changed =
        {connected}`;
    2.  a connect: `connected = true`, `gap_before = false`, `changed =
        {connected}`.

    The three robots sent `stop_request` then have a row whose `changed`
    contains `error`. With 200 robots, the close writes must finish within the 8
    s stop deadline after `link.close()`'s 2 s shutdown wait; if this proves
    flaky, the build notes record the margin measured.

### Verification Plan

*   `pnpm lint`, `pnpm typecheck`, `pnpm check:docs`, `pnpm check:migrations`.
*   `pnpm test`, `pnpm test:db`, `pnpm test:link`.
*   CI: every job green, the `robot-link-stack` job (the link tests in CI)
    included.
*   **One-off measurements,** with results in this design's build notes:
    1.  **The write time:** an uncommitted local patch to `presence.ts` logs
        `chain_ms` (each chain step's duration) at debug level. The baseline is
        robot-link built from the commit before F-45's P3, with the same patch.
        Each build is built with `docker compose build robot-link` at its
        commit and run with the dev fleet (F-43, the scripted simulated fleet)
        for 30 minutes. **Limit:** the p95 of a recordable write's chain step
        rises by at most 5 ms; above it, stop and return the design to review.
    2.  **The row rate:** rows per robot per hour over the F-45 run. Above 100,
        the build notes give the new size estimate for Goal 7 and §6.
*   **Manual:** the claude.ai edits of plan item 5.
