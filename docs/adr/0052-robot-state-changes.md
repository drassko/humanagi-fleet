# ADR-0052: Robot state changes

- **Status:** Accepted
- **Date:** 2026-12-24
- **Decision log:** none of its own; an exception to D-18 and NFR-06 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-45 ([`docs/designs/F-45-state-change-recording.md`](../designs/F-45-state-change-recording.md))
- **Amended by:** F-46 (`app.robot_events`, 2026-12-25; see the note below)

## Context

`robot-link` keeps one presence row per robot (`app.robot_presence`) and overwrites it on every change. When an error is reset, a run ends or a robot disconnects, nothing records that it happened. F-14b's status timeline needs that history: which error was latched and when it was cleared, when runs started and ended, how many waypoints were reached, and when the robot connected and disconnected. Overwritten values can't be backfilled, so every day before recording starts is a day the timeline can never show.

Stored positions (`app.telemetry_samples`) already keep position, activity, battery and link, but none of the above. They have been kept 90 days since F-08, an exception to CLAUDE.md §15 ("retention from the license tier (default 12 months)") and NFR-06 that no record names.

## Decision

`robot-link` records each robot's state changes in an append-only table, kept 90 days with the stored positions.

- **Storage:** an append-only hypertable, `app.robot_state_changes`, with 1-day chunks and row-level security. It is not compressed, because TimescaleDB, in the version F-08 pinned, refuses compression on tables with row-level security (F-08 spike A).
- **Rows:** one full-state row per change: connected, site, activity, maintenance, paused, the error, the run, how the last run ended and waypoint progress, plus the names that changed and a gap mark.
- **Writer:** `robot-link`, in a second transaction after each recordable presence write that changed a recorded field. It compares with the last state it recorded for the robot, kept in memory. When it has none, after a start or a failed write, it writes a gap row. The F-45 design, Technical Plan §4, gives the gap and coverage rules.
- **Retention:** chunks are dropped once they ended more than 90 days ago, for `telemetry_samples` and `robot_state_changes`, pruned together by `app.robot_link_prune_telemetry()`. Rows are kept up to 92 days, because chunks are dropped daily.

## Options considered

### Option A — Full-state rows from `robot-link`, compared in memory, 90 days (chosen)

- Pros: one lookup gives the state at any moment; no database reads on the hot path; a failed history write never rolls back presence; the same retention as stored positions.
- Cons: every `robot-link` start makes each robot's next row a gap row, so a robot offline across a restart has its offline span shown as unknown; it rests on one `robot-link` process.

### Option B — Derive history from stored data

- Pros: no new table.
- Cons: samples and commands hold neither error details, run boundaries, waypoint progress nor real connects; a gap in samples doesn't prove the robot was offline.
- Why rejected: the history doesn't exist in those tables.

### Option C — One row per changed field ("event" rows)

- Pros: compact; new kinds need no migration.
- Cons: the state at a moment needs the last row of every kind.
- Why rejected: the timeline's slider asks for the state at a moment.

### Option D — Compare against the robot's last row in the database

- Pros: survives a restart.
- Cons: a read on every comparison; special-case rules that a restart still breaks.
- Why rejected: "no comparison base in memory means a gap row" covers every restart with one rule and no reads.

### Option E — A savepoint in the presence transaction

- Pros: one transaction.
- Cons: changes the transaction wrapper every service uses, for one caller.
- Why rejected: a second transaction isolates failures without that change.

### Option F — Persist the comparison bases at a clean stop

- Pros: keeps "no stream" for robots offline across a planned restart.
- Cons: new persistent state, a changed reset function, and an outage-only hole after a failed reset.
- Why rejected: the gain is a known span instead of an unknown one; F-14b can ask for it.

### Option G — Retention per license tier (12 months by default)

- Pros: no exception; CLAUDE.md §15's rule.
- Cons: the record would cover a different span from the stored positions.
- Why rejected: the timeline and the positions should cover the same span.

## Consequences

**Positive**

- F-14b has history from the day F-45 ships.
- Presence and the live map never wait on a failed history write.
- The 90-day exception for stored positions is now recorded.

**Negative / costs we accept**

- The record starts at release; `robot-link` versions released before F-45 write no rows.
- Every `robot-link` start makes each robot's next row a gap row, so a robot offline across a restart has its offline span shown as unknown.
- A second `robot-link` process would make the in-memory comparison base stale.

**Follow-up work**

- F-14b reads the table and its coverage rules.
- F-20's planned takeover of the prune covers both tables.

## Revisit when

- A second `robot-link` process is planned.
- A service exposes license-tier retention.
- F-14b needs offline spans recovered across restarts, or finds the coverage rules insufficient.

## Note from F-46 (2026-12-25)

F-46 ([`docs/designs/F-46-robot-event-recording.md`](../designs/F-46-robot-event-recording.md)) adds `app.robot_events`, one row per robot event, written by `robot-link`. The 90-day exception, the reason it is not compressed (row-level security) and the daily prune apply to it unchanged; `app.robot_link_prune_telemetry()` now drops old chunks of three tables. Unlike state rows, events are dated by when they happened (receive time minus age; receive time for previous-boot events), so the prune drops them by that time.

## References

- F-45 design: [`docs/designs/F-45-state-change-recording.md`](../designs/F-45-state-change-recording.md)
- F-08 design (robot-link, presence, stored positions, spike A)
- F-14a design (the site on stored positions)
- CLAUDE.md §15; Architecture Design Document, "Data model", "Hypertables" and NFR-06
