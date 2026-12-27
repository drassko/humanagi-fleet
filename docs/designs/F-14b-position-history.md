# F-14b Position history

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-25). Approved 2026-12-25 on the author's delegation, after two review rounds; F14b-R4's fallback applied after the page measurement; the server's cold first read accepted by the author (Build notes)
*   **Date:** 2026-12-25
*   **Backlog item:** F-14b Position history (Full),
    [`docs/backlog.md`](../backlog.md). Split from F-14 by F-14a's design; its
    recording parts were built first as F-45 (state changes) and F-46 (robot
    events).
*   **Implements:** the 1 Hz trail stored for replay (Architecture Design
    Document, "Maps, localization and live position"); screen 03, history.
*   **Depends on:** F-14a (live map, the positions read, `app.site_map_periods`,
    [design](F-14a-live-map.md)), F-45 (`app.robot_state_changes`,
    [design](F-45-state-change-recording.md)), F-46 (`app.robot_events`,
    [design](F-46-robot-event-recording.md)).
*   **Related records:** the F-14 brief ([`RFC-F-14-live-map.md`](RFC-F-14-live-map.md))
    and its measurement, restated in The Problem;
    [ADR-0052](../adr/0052-robot-state-changes.md) (90-day retention);
    [ADR-0038](../adr/0038-console-components-shadcn-tailwind.md) (components
    and reserved colours).
*   **Decisions made on the author's behalf:** on 2026-12-25 the author
    delegated finishing F-14b without approval gates. Decisions the author had
    not made are marked "decided by Claude on the author's delegation", with
    the options considered in Alternatives Considered, so the author can
    reverse them.
*   **Review history:** two review rounds on 2026-12-25 (the EGM workflow; all
    nine reviewers, then a round-2 check of the revision). Their findings are
    resolved in this version; decisions from them are F14b-R1 to R6.

--------------------------------------------------------------------------------

## Terms

| Term | Meaning |
| --- | --- |
| History mode | The live map page showing a past period instead of the last hour, switched with a Live/History control |
| Period | A start and an end: more than 0 and at most 12 hours long, ending at or before now, starting at most 90 days back |
| Moment | The one time inside the period that the slider points at |
| Stored sample | A row of `app.telemetry_samples`: about one a second per robot, with a site since F-14a |
| Kept point | A stored sample the history read returns: the last one in each bucket |
| Bucket | The time slice the read keeps one point from, aligned to the period's start: 2 s for a period of up to 2 hours, otherwise `ceil(period seconds ÷ 4,320)` s (10 s at 12 hours) |
| Frame | How a stored sample gives its position: `map` (x, y in a Map's frame), `geo` (latitude and longitude), `unknown` (no position) |
| Gap | More than 30 s between two consecutive kept points of a robot (F-14a's `MAX_JOIN_GAP_MS`; exactly 30 s is not a gap). Because points are kept per bucket, a gap's edges are exact to one bucket |
| Stop | A run of consecutive map-frame kept points on one Map, with no gap between them, each within 0.5 m of the run's first point, lasting 30 s or more |
| No position recorded | A gap: the robot was offline, sent nothing, or the platform dropped rows; the data does not say which |
| Not localized | A span of kept points with frame `unknown` |
| Off the map frame | A span of kept points with frame `geo` |
| State span | A span of the robot's recorded state from F-45's rows, coalesced so that a new span starts only when a drawn field changes (activity, paused, error, run, connected, site) |
| State unknown | A span before one of F-45's gap rows, back to the previous row (F-45's first rule), or before the robot's first row |
| At another site | A span in which the robot's state rows name another site, or no site; no detail is shown |
| Event | A row of `app.robot_events` (F-46) |
| Events may be missing | F-46's gap: the span before a `gap_before` row, back to the previous row in arrival order, clipped at the period's start |
| Previous-boot event | An event the robot recorded before its last reboot (F-46): its real time is unknown and earlier than its arrival |
| Re-map mark | The moment a site's current Map changed inside the period (`app.site_map_periods`) |
| Map, version, basis | F-14a's: a Map is one coordinate frame of a site, with numbered versions; a position's basis is `reported` (the robot's map version) or `assumed` (placed by time); a position on no Map has F-14a's reason (`unknown_version`, `before_first_map`) |
| Placement run | Consecutive kept points sharing a frame, a Map, a basis and a reason, sent once with their first and last index |

## Overview

The live map gains a History mode. An operator picks a site, a period of up to
12 hours and up to 20 robots, and applies them. The map draws each robot's
simplified path for the period and marks every stop of 30 s or more. A slider
places every selected robot where it was at one moment, and the map shows the
Map that was current then. Under the map, one status timeline per robot shows
its recorded state, its stops and the spans without a position, its events and
the operator commands sent to it. Selecting an entry moves the slider there.
An events table lists the same entries and is the map's table equivalent.
Named route-graph nodes are labelled on hover and selection and listed in a
table.

The robot page links to the same view for that robot. A history view's address
can be shared; it holds identifiers and UTC times only, and opening it checks
access again.

Nothing new is stored. F-14b reads what F-14a (positions with a site), F-45
(state changes) and F-46 (events) record, and operator commands from
`app.commands`. The target for opening a 12-hour period for 20 robots is
under 3 seconds (Goal 10).

## The Problem

An operator looking back at a shift needs to see how a robot passed through
its route: where it stopped and for how long, what state it reported, which
waypoints it reported, where it captured data, and when someone commanded it.
Today the platform shows only the live hour (F-14a), and the robot page only
the current state.

The data is in four tables, with different gaps:

*   **Positions** (`app.telemetry_samples`): about one a second, dated by the
    robot's age measured on robot-link's clock, tagged with a site since
    F-14a (2026-12-23).
*   **State changes** (`app.robot_state_changes`, since 2026-12-24): one row
    per change, dated by the database at insert, with gap rows where
    robot-link holds no record.
*   **Events** (`app.robot_events`, since 2026-12-25): dated like positions,
    with gap marks in arrival order.
*   **Commands** (`app.commands`): `created_at` set by the database when the
    api queues them.

Read without rules, the data misleads: calling every position gap "Offline",
joining a waypoint count to node names, drawing a robot between two thinned
points, placing a position on a Map it was not on, or showing what a robot did
at a site the reader may not see.

The brief's measurement (2026-12-23; synthetic walks of 20 robots over site
A's graph, 8.4 million rows over 90 daily chunks, on the dev host) settled the
positions part of the read: the last sample per 10 s bucket over 12 hours
returns about 85,000 points in 0.45–0.53 s warm and 0.90–1.04 s cold at the
server, while reading every row and building segments in the api would exceed
the server's 1.5 s share. Stops found on grid cells were split by jitter, so
the stop rule measures distance from where a stop began. The state and event
rows have not been measured as a read. At the busiest rates measured (412
state rows per robot per hour, F-45's build notes; about 470 events, derived
as 412 plus F-46's measured 14 % excess of events over state rows) they are
about 99,000 and 113,000 rows for 20 robots over 12 hours.

## Goals

1.  **A History mode on the live map,** switched with a Live/History control,
    and opened from the robot page with that robot only.
2.  **A capped period:** at most 12 hours, ending at or before now, starting at
    most 90 days back; at most 20 robots.
3.  **Simplified paths that keep every stop:** the last stored sample per
    bucket, and every stop of 30 s or more found from those points, exact to
    one bucket.
4.  **A slider that never invents a position:** while dragging, each robot
    snaps to its nearest kept point at or before the moment; on release, its
    last stored sample at or before the moment is read and its age shown. In a
    gap, nothing is drawn and the reason is shown.
5.  **A status timeline per robot:** state spans ("State unknown", "At another
    site", "Offline" where recorded), stops, "No position recorded", "Not
    localized", "Off the map frame", events, "Events may be missing", operator
    commands and re-map marks, on a time axis in site time; selecting an entry
    moves the slider.
6.  **Gap labels from the data:** a span is "Offline" only where state rows
    record it; a waypoint is named by node only as "node reported", under
    F-46's rules.
7.  **Site scope:** what is shown about a robot is limited to the time its
    state rows place it at the site being viewed (F14b-R1, R5).
8.  **Re-maps:** the map follows the slider and shows the Map version current
    at the moment; each kept point carries its Map, basis or reason; robots on
    another Map at the moment go into F-14a's "Not on this map" list with the
    reason.
9.  **Named nodes** labelled on hover and selection, and listed in a table.
10. **Under 3 seconds** from Apply to paths and timelines drawn, for 20 robots
    over 12 hours, on a site LAN of at least 100 Mbit/s to the device: server
    1.5 s, transfer 0.5 s, drawing 1 s. The response is not compressed
    (F-14a's decision against BREACH), so it is kept under 6 MB.
11. **A shareable address** (Technical Plan §5): no token; opening it checks
    `fleet.view` again.
12. **The usual rules for a read:** tenant and site scope, `fleet.view` at site
    level, cross-tenant and cross-site tests, one log line per read.

## Non-Goals

*   **Animated playback.**
*   **POIs and asset checks** (F-15).
*   **Run summaries, report links and a waypoint-progress lane** (F-18, F-23;
    waypoints show as F-46's events).
*   **Route deviations, the as-driven path, LiDAR snapshots** (F-19, F-36).
*   **Saved views and share tokens.**
*   **New storage:** no table, column or index; the reads use F-14a's, F-45's,
    F-46's and the commands' existing indexes.
*   **Filling in the site for positions from before F-14a** (F14a-D2).
*   **Coverage dates per kind of data:** in an install the three recorders
    start together; before a robot's first state row the timeline shows
    "State unknown".
*   **Compression of api responses** (F-14a keeps `/v1/` uncompressed).
*   **Changing retention** (90 days, ADR-0052).

## Decisions

Decided by the author in the F-14 brainstorm and after its review (2026-12-23):

*   **F14b-D1, limits:** a period is at most 12 hours; at most 20 robots per
    read; starts at most 90 days back.
*   **F14b-D2, thinning:** one read per period keeps the last stored sample per
    bucket; no second read of every row, no stored stops.
*   **F14b-D3, stops:** found from the kept points with a radius rule, 0.5 m,
    provisional and adjustable until real pose traces are measured (a
    requested input); a stop's start and end are exact to one bucket.
*   **F14b-D4, slider:** snaps to kept points while dragging; on release reads
    each robot's last stored sample at or before the moment and shows its age.
*   **F14b-D5, re-maps:** the map follows the slider; the server tags each kept
    point with its Map; "assumed" is shown on the re-map mark and on positions
    placed by time until robots report their map (F-38).

Decided by Claude on the author's delegation (2026-12-25):

*   **F14b-D6, activity from state rows only.** Activity, paused, error, run
    and connected come from F-45's rows under its rules; positions supply the
    path, stops and position gaps. This reverses F-45's statement that
    "samples stay the source for activity over time"; a note on F-45's design
    records it (plan item 15).
*   **F14b-D7, two reads in a new route file.** `GET
    /v1/sites/{siteId}/history` returns everything for a period; `GET
    /v1/sites/{siteId}/history/at` each robot's last stored sample at or
    before a moment. F-14a's bucketed positions query is parameterised
    (bucket, frames, origin), so live and history share one query.
*   **F14b-D8, the server derives every view.** Stops, gaps, frame spans,
    state spans, event order and the site-filtered commands are computed in
    the api with `packages/shared` functions and returned computed; the
    console only looks up the moment and draws.
*   **F14b-D9, two design-system components:** `StatusTimeline` (with its time
    axis) and `TimeSlider`, built in `packages/design-system` as its
    contribution contract requires (ADR-0038). State spans reuse `statusTone`.
*   **F14b-D10, the address:** search parameters, UTC times, no token
    (Technical Plan §5).

Decided by Claude on the author's delegation, from the reviews:

*   **F14b-R1, site scope.** State spans at another site or no site are "At
    another site", with no field; events and commands are kept only inside
    state spans of kind `state` or `offline` at this site; everything else is
    dropped. Events are also filtered by their `site_id`.
*   **F14b-R2, one robot rule for both reads:** F-14a's `positionRobots`,
    unchanged: a robot at the site now, or with a stored sample at the site
    at any time; others are omitted from the answer, not refused.
*   **F14b-R3, one transaction, sequential queries:** the read runs its queries
    one after another in one `tenantTx`, measured. One history read per
    browser tab is in flight; the console cancels a superseded one.
*   **F14b-R4, payload without compression:** whole-second times, positions
    rounded to 1 cm and headings to 0.01 rad (F-14a's rounding), frames, Maps,
    bases and reasons as placement runs, events as columns with string
    dictionaries, no waypoint-progress series. **Fallback, defined now:** if
    the measured read exceeds its limits, events and commands move to a
    second read, `GET /v1/sites/{siteId}/history/events`, called after paths
    and state spans are drawn, and Goal 10's 3 s covers the first read.
*   **F14b-R5, edges and precedence.** The read fetches each robot's last
    state row before `from` and first row after `to`; state-span kinds take
    precedence unknown, then at another site, then offline, then state;
    previous-boot events placed before `from` are clipped to `from`; a gap
    mark that arrives after `to` is not shown.
*   **F14b-R6, a paged events table:** 500 rows a page with the design
    system's Previous and Next, instead of virtualization.

## Open Questions

*   **Which node the shim reports on `waypoint_reached`** (F-46): until the
    team confirms it is the node reached, the timeline says "node reported".
*   **Real pose traces** (requested input): to replace the 0.5 m stop radius.
*   **Which hardware and network are the reference for the 3-second target?**
    The measurements run on the dev host with the network throttled to
    100 Mbit/s and say so.

## Critical User Journeys (CUJs)

### CUJ 1: Why was a robot late?

*   **Given:** an operator on the live map of a site; SIM-03 ran a mission this
    morning.
*   **When:** they switch to History, pick today 06:00, 8 hours (site time; the
    end is clamped to now), SIM-03, and apply.
*   **Then:** the path, stops and SIM-03's timeline appear. A 6-minute stop
    shows on the map and the timeline, with an "error raised: position lost"
    event and later "error cleared". They select the stop; the slider moves
    there and the robot's popover says "position 4 s before".

### CUJ 2: Two robots in one corridor

*   **Given:** History mode, two robots, a 2-hour period.
*   **When:** the operator drags the slider, then releases it.
*   **Then:** both markers snap to kept points while dragging; on release the
    platform reads their last stored samples and shows each one's age. One
    robot has no position then; nothing is drawn for it, and the robot list
    says "No position recorded 10:42–10:49".

### CUJ 3: A period crossing a re-map

*   **Given:** a period in which the site's current Map changed at 11:00.
*   **When:** the slider passes 11:00.
*   **Then:** the map loads and shows the new Map's version; a re-map mark
    shows on the timelines, marked "assumed" where positions are placed by
    time; a robot still reporting the old map goes into "Not on this map" with
    "reports another version".

### CUJ 4: A robot that moved between sites

*   **Given:** robot R worked at site B from 06:00 to 09:00 and at site A from
    09:00; an analyst may view site A only.
*   **When:** they open History on site A, 06:00–14:00, with R.
*   **Then:** R's timeline shows "At another site" from 06:00 to 09:00, with no
    state, event or command from site B, and R's path starts at 09:00.

### CUJ 5: Opening a shared address

*   **Given:** an address for site A naming two robots, one of which is no
    longer at site A and never had a stored sample there.
*   **When:** an operator opens it.
*   **Then:** the view opens with the other robot; a notice says "1 robot in
    the address is not shown", without naming it.

### CUJ 6: A shift across a clock change

*   **Given:** a site in a time zone that leaves daylight saving at 03:00.
*   **When:** an operator picks 00:00, 8 hours.
*   **Then:** the period is 8 real hours, ending at 07:00 site time; the
    timeline's time axis marks the offset change at 03:00.

## Technical Plan (Architecture)

### 1. Reads and where they sit

```text
console (History mode)
   │ GET /v1/sites/{siteId}/history?from&to&robots   (on Apply)
   │ GET /v1/sites/{siteId}/history/at?t&robots       (on slider release)
   ▼
api  routes/history.ts ── one tenantTx (fleet.view at site) ──▶ db/history.ts
       │                                                         robots (F-14a's positionRobots)
       │                                                         kept points (F-14a's query, parameterised)
       │                                                         state rows · events · commands · Map periods
       ▼
packages/shared/src/history  →  stops, gaps, frame and placement runs, state spans, event order, scope  →  response
```

*   The api runs the queries one after another in one tenant transaction
    (F14b-R3) and derives every view before answering (F14b-D8). Rows that
    arrive while the read runs (late events, a state row at `to` near now)
    can make two reads of the same period differ by a few rows; that is
    accepted.
*   History mode turns the live positions subscription off; Live keeps it.

### 2. The history read

`GET /v1/sites/{siteId}/history?from=<ISO>&to=<ISO>&robots=<comma-separated ids>`

*   **Checks, in order:** `fleet.view` at site level (another tenant's site:
    404 `not-found`); `0 < to − from ≤ 12 h` (`period-too-long`, 400); `to ≤
    now + 60 s` and `from ≥ now − 90 days` (`period-out-of-range`, 400); 1–20
    robots (`too-many-robots`, 400, detail "at most 20"); the site has at
    least one Map period (`unknown-map`, 404, here meaning the site has no
    Map). The query's `robots` pattern keeps F-14a's `maxLength` of 1,000 ids,
    so more than 20 is answered `too-many-robots`, not a validation error.
*   **List bound:** the response is one period of at most 20 robots, an
    exception to the 1,000-row page rule (CLAUDE.md §5.3), stated in the
    OpenAPI description as F-14a states its own.
*   **Queries** (one `tenantTx`, sequential):
    1.  robots: F-14a's `positionRobots` (F14b-R2), with `topSpeedMps`;
    2.  kept points: F-14a's bucketed query, bucket F14b-D2, all frames,
        buckets aligned to `from`, samples in `(from, to]`;
    3.  state rows: each robot's rows with `time` in `[from, to]`, its last row
        before `from` and its first row after `to` (`LEFT JOIN LATERAL …
        LIMIT 1` each, on the `(tenant_id, robot_id, time)` key);
    4.  events: rows with `robot_id` in the robots, `site_id` = the site and
        `time` in `[from, to]` (previous-boot rows have `time` = their arrival,
        so they are included);
    5.  commands: rows with `robot_id` in the robots and `created_at` in `[from,
        to]` (`commands_robot`);
    6.  the site's Map periods (F-14a's `sitePeriods`), including the one
        current at `from`.
*   **Derived** (Technical Plan §4): placement runs (F-14a's `mapOfPosition`
    per point), gaps, frame spans, stops, state spans, event order and
    "events may be missing" spans, and the scope rule (F14b-R1) on events and
    commands.
*   **Response** (times as whole seconds after `from`, except where ISO):

    ```text
    History {
      from: ISO; to: ISO; bucketSeconds: int
      maps:    [{ mapId; name }]                                   // Maps referred to
      periods: [{ mapId; versionNumber: int; currentFrom: ISO }]   // Map periods in or before the period
      eventTypes: string[]; strings: string[]                      // dictionaries
      robots: [{
        robotId; topSpeedMps: num|null
        points: { t: int[]; x: (num|null)[]; y: (num|null)[]; h: (num|null)[] }
        placement: [{ first: int; last: int          // indexes into points
                      frame: "map"|"geo"|"unknown"
                      map: int|null                  // index into maps
                      basis: "reported"|"assumed"|null
                      reason: "unknown_version"|"before_first_map"|null }]
        stops:  [{ from: int; to: int; x: num; y: num; map: int; openStart: bool; openEnd: bool }]
        gaps:   [{ from: int; to: int; kind: "no_position"|"not_localized"|"off_frame" }]
        states: [{ from: int; to: int; kind: "state"|"unknown"|"offline"|"other_site"
                   activity?: string; paused?: bool; error?: { reason: string|null; message: string|null }
                   runId?: string; missionName?: string|null }]
        events: { t: int[]; type: int[]                       // index into eventTypes
                  node: (int|null)[]; nodeName: (int|null)[]  // nodeName, reason, runId: index into strings
                  reason: (int|null)[]; runId: (int|null)[]; previousBoot: bool[] }
        eventGaps: [{ from: int; to: int }]
        commands: [{ at: int                                 // created_at
                     verb: string; state: string; answeredAt: int|null; rejectReason: string|null }]
      }]
    }
    ```

*   **Size, uncompressed:** points at about 24 bytes each (F-14a's measured
    rate) are about 2.1 MB for 86,400 points; placement runs, stops, gaps and
    state spans are small; events at about 20 bytes each are about 2.3 MB at
    the busiest rate. About 4.5 MB, under Goal 10's 6 MB; 0.36 s at
    100 Mbit/s. Measured (Verification Plan).
*   **Log line:** `history.read` with site, span, robots, points, stops, state
    rows, events, bytes and duration; a warning above 1.5 s.

### 3. The moment read

`GET /v1/sites/{siteId}/history/at?t=<ISO>&robots=<ids>`

*   **Checks:** `fleet.view`; `t ≤ now + 60 s` and `t ≥ now − 90 days`
    (`period-out-of-range`); 1–20 robots; robots by F14b-R2.
*   **Query:** per robot, the last stored sample at the site with `time ≤ t`
    (`LEFT JOIN LATERAL … LIMIT 1` on `telemetry_samples_site_latest`).
*   **Response:** `{ t: ISO; robots: [{ robotId; at: ISO|null; ageSeconds:
    num|null; frame; x; y; h; mapId: string|null; basis; reason }] }`;
    `ageSeconds` is `t − at`; a sample older than 30 s is returned and the
    console shows the gap.
*   **Log line:** `history.at` with site, robots and duration.

### 4. Derivations (`packages/shared/src/history`)

*   **Gaps:** two consecutive kept points more than `MAX_JOIN_GAP_MS` (30 s)
    apart make a `no_position` gap, as do the stretches from `from` to the
    first point and from the last point to `to` when longer than 30 s. Speed
    breaks (`pathBreaks`) stay a drawing rule and make no timeline span.
*   **Frame spans:** consecutive kept points with frame `unknown` (not
    localized) or `geo` (off the map frame).
*   **Stops:** over consecutive map-frame kept points on one Map. A run starts
    at a point and takes each next point while it is at most
    `MAX_JOIN_GAP_MS` after the previous one and within 0.5 m of the run's
    first point; a frame change, a Map change, a gap or a point beyond the
    radius ends the run, and that point starts the next run. A run of 30 s or
    more is a stop at its first point's position; one touching the period's
    start or end is open there.
*   **State spans:** F-45's rows in time order, from the last row before `from`
    to the first row after `to`:
    *   a span runs from a row to the next row;
    *   precedence: a span before a gap row is **unknown**; else one whose row
        names another site or no site is **other_site** (no fields); else one
        whose row is disconnected is **offline** (the last state reported);
        else **state**;
    *   before the first row: **unknown**; after the last row up to `to`: the
        last row's kind;
    *   consecutive spans with equal kind and drawn fields are merged;
        progress-only rows therefore never start a span.
*   **Scope** (F14b-R1): events and commands are kept only when their time
    falls in a `state` or `offline` span; events must also carry this site.
*   **Event order** (F-46's inputs): by display time, then `received_at`, then
    `received_seq`. A current-boot event's display time is its `time`. A
    replay is one robot's events received within 2 s of each other with rising
    `received_seq`; its previous-boot events take display times just before
    the replay's earliest current-boot `time`, in arrival order, or their
    arrival when the replay has none; any display time before `from` is
    clipped to `from`. A `gap_before` row makes an "events may be missing"
    span back to the previous row in arrival order, clipped at `from`. The
    node of events other than `waypoint_reached` and `waypoint_skipped` is
    dropped (F-46's input).
*   **Clocks:** positions and events are dated on robot-link's clock (receive
    time minus the robot's age), state rows and commands by the database, all
    on platform hosts. A state row can lag its change by up to about 15 s (a
    stream's close, F-45 Technical Plan §3); marks within that are shown as
    recorded, not reordered.

### 5. The console

*   **Live/History switch:** the design system's `Tabs`, kept in the address.
*   **Period and robots:** a `PeriodPicker` (date and start time in the site's
    time zone, a length of 1, 2, 4, 8 or 12 hours; the end clamped to now; the
    earliest date 90 days back) and the robot list's history selection
    checkboxes (up to 20; the others are disabled with "At most 20 robots").
    The **Apply** button sends the read; one read is in flight, and a newer
    Apply cancels the older one.
*   **Map at the moment:** the Map period current at the moment gives a Map
    and version number; its version detail, grid and route graph load with
    F-14a's keys for that number, and the previous version stays drawn, with
    "Loading map", until they arrive. Paths are the kept points placed on that
    Map; robots placed elsewhere go into "Not on this map" with F-14a's
    reason words.
*   **Map layers:** paths from the kept points (broken at gaps and F-14a's
    speed breaks); stop markers (a square outline in `--text-secondary`,
    `SolidPolygonLayer` with a hole); each robot's marker at the moment with
    the status colour of its state span (`state` and `offline` as F-14a;
    `unknown` and `other_site` as a neutral hollow marker with "State
    unknown" or "At another site"); named nodes as a pickable small hollow
    circle layer whose label shows on hover and selection.
*   **Moment read:** on release, each robot's popover and list row say
    "position N s before" from `ageSeconds`, and the marker moves to the
    returned sample.
*   **Slider:** `TimeSlider` over the period: arrow keys step one bucket, Page
    Up/Down one minute, Home/End the edges; "Previous entry" and "Next entry"
    jump between timeline entries; a typed time ("10:42") jumps there.
*   **Timelines:** one `StatusTimeline` per robot: a state lane, a position
    lane (stops and gaps) and marks (events, commands, re-maps), on a time
    axis in site time with the offset change marked.
*   **Events table:** time (site time), robot, kind (icon and word), duration
    (stops and gaps), node ("node reported"), detail and "Go to"; a robot and
    a kind `Select` above it; 500 rows a page (F14b-R6).
*   **Address:** `site`, `mode=history`, `from` and `to` (UTC ISO), `at` (UTC
    ISO; default the period's end), `robots` (comma-separated ids), `event`
    (`<robotId>.<kind>.<ISO>`, kind `stop`, `gap`, `state`, `event`, `command`
    or `remap`), `v=1`. A missing period opens the default period (the 8 hours
    ending at the start of the current hour, site time) with no notice; an
    invalid value opens the default with a notice. Robots the read omits are
    counted in a notice that names none.
*   **Robot page:** "Open history" beside "Open in live map", opening the
    default period for that robot.
*   **Older api:** a `not-found` problem from the history route itself (the
    route is missing) shows "History needs a newer platform version".

### 6. Bundle and performance

*   History code is a lazy chunk of the live map page; its map layers are
    deck.gl layers the map chunk already has (`ScatterplotLayer`,
    `SolidPolygonLayer`). The 280 KiB map-chunk override stays; the budget
    check runs.
*   Goal 10's budget; the fallback is F14b-R4's.

### 7. Security and isolation

*   `fleet.view` at site level on both reads; another tenant's site is
    `not-found` (404), as F-14a.
*   Row-level security on every query (tenant role).
*   Site scope inside a robot's period (F14b-R1). **Accepted gap:** a robot that
    reboots while offline at site B and is reassigned to site A before it
    reconnects replays its previous-boot events at site A, inside an A span;
    they show at their arrival time on site A. This needs a reboot and a
    reassignment while offline, and carries only event types and reasons.
*   The address carries no token.

### 8. Observability

*   The `history.read` and `history.at` log lines (§2, §3).

### 9. Rollout and version skew

*   No migration. The api first, then the console. An older console never
    calls the new routes; a newer console against an older api shows the
    notice (§5).

### 10. Documents changed by this design

*   The design-system guidelines gain `StatusTimeline.md` and `TimeSlider.md`;
    CONTRIBUTING's reserved-colours table names `StatusTimeline` as a user of
    `statusTone`; the same edits go into the claude.ai design-system original.
*   F-45's design gains a note: F14b-D6 makes state rows the source of
    activity over time.
*   `docs/backlog.md`: F-14b's site-map bullet reads "up to 20 robots"; its
    status as it moves.
*   The OpenAPI file gains the two routes, with the list-bound exception.

## Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| The response for 20 busy robots is too large or too slow, uncompressed | Sized at about 4.5 MB; measured with the network throttled (Verification Plan); F14b-R4's second read for events if over |
| A robot's history at a site the reader may not see leaks | F14b-R1 and R5, with a same-tenant cross-site test; one accepted gap (Technical Plan §7) |
| State rows lag their changes by up to about 15 s | Stated (Technical Plan §4); marks are not reordered |
| The 0.5 m radius is wrong for real robots | One constant; real traces requested; tests do not depend on the value |
| Localization drift above 0.5 m splits a long stop | Stated; a drift test fixes the behaviour |
| The node on `waypoint_reached` may be the target | "node reported", no "reached" claim by node |
| Positions placed by time land on the wrong Map after a re-map | "assumed" on the mark and the marker until F-38 |
| About 100,000 timeline marks overload a tablet | Marks closer than one pixel are drawn as one with a count; the events table is paged |
| Several operators opening history hold the api's pool | One connection per read, sequential, one read per tab; measured |
| A tablet cannot hit a 30 s stop on an 8-hour slider | Entry jumps, step keys and the events table |
| Daylight saving makes a shift 7 or 9 hours | Real hours; the offset change marked (CUJ 6) |

## Alternatives Considered

### Where history is shown

*   **A separate history page.** Rejected by author (F-14 brainstorm): a second
    page duplicates the map canvas, the robot list and the site picker, and an
    operator switching between live and past loses their place.

### What the map shows at a re-map (F14b-D5)

*   **Split the period at a re-map, or show the current Map only.** Rejected by
    author: a split loses one view of the whole shift; the current Map only
    draws earlier positions on a frame they were not in.

### How paths are thinned and stops found (F14b-D2, D3)

*   **Segments built in the api from every row.** Rejected by author after the
    brief's measurement: reading and parsing about 850,000 rows exceeds the
    server's 1.5 s.
*   **Stops on grid cells in SQL.** Rejected by author after the measurement:
    jitter across a cell edge split stops (418 on every row, 519 on 2 s
    buckets for the same walks).

### How the slider places robots (F14b-D4)

*   **Drawing between kept points.** Rejected by author: it places a robot where
    it may never have been.

### Where activity comes from (F14b-D6)

*   **Positions' activity column.** Decided by Claude: rejected; about 43,000
    values per robot per 12 hours, no error reason, no gap marks.
*   **Both, merged.** Decided by Claude: rejected; two clocks for one fact.

### How the reads are shaped (F14b-D7, D8, R3, R4)

*   **Extending F-14a's positions route with a period.** Decided by Claude:
    rejected; a live hour and a capped history period in one schema, with
    different limits.
*   **Raw rows to the console, derived there.** Decided by Claude: rejected; up
    to about 99,000 state rows of 18 columns each, most of them progress-only.
*   **Parallel queries over two connections.** Decided by Claude after the
    review: rejected; two transactions, two tenant contexts, twice the pool
    use, for an unmeasured gain.
*   **Compressing this route.** Decided by Claude after the review: rejected;
    F-14a keeps `/v1/` uncompressed against BREACH, and reversing that needs
    its own decision record.
*   **Events always in a second read.** Decided by Claude: kept as the
    fallback only; one read is simpler while the measured size fits.

### What events and commands show (F14b-D8, R1)

*   **Joining waypoint counts to node names.** Rejected by author: it invents
    which node was reached.
*   **Commands and events for the whole period, unfiltered.** Decided by Claude
    after the review: rejected; a robot's activity at another site would show.

### Where the components live (F14b-D9)

*   **Page-local components.** Decided by Claude: rejected; ADR-0038's contract
    puts new components in the design system with stories and axe checks.

### How the events table copes with size (F14b-R6)

*   **Virtualization.** Decided by Claude after the review: rejected; it needs a
    new dependency or a `DataTable` change, while paging uses what exists.

### What the address holds (F14b-D10)

*   **A share token.** Rejected in the F-14 brief's review: a token would bypass
    site-limited roles.
*   **Saved views.** Rejected by author: storage and management for a need the
    address meets.

### What the picker states

*   **Coverage dates per kind of data.** Decided by Claude after the review:
    rejected; the staggered dates exist only in the dev database, and F-45's
    first gap row already shows "State unknown".

## Detailed Implementation Plan

Four phases, each ending with its gate; one commit per phase. Every test
fixture is synthetic (CLAUDE.md §5.2): walks over the site A fixture graph's
node coordinates (`packages/shared/fixtures/maps/site-a/graph.json`), with
stops, jitter and gaps generated from a seed.

### Phase P1: shared derivations and the two reads

Gate: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:db`. At the
start, set F-14b to `building` in `docs/backlog.md` and change its site-map
bullet to "up to 20 robots".

#### 1. `packages/shared/src/history/` (Create); `packages/shared/package.json`, `eslint.config.js` (Modify)

*   **Files:** `limits.ts`, `types.ts`, `gaps.ts` (with `placementRuns`),
    `stops.ts`, `states.ts` (with `inScope`), `events.ts`, `index.ts`, one
    `history.test.ts` for all of them, and `fixtures/synthetic/walk.ts` (its
    header says it is synthetic). (Corrected after the drift report,
    2026-12-25.)
*   **`limits.ts`:** `HISTORY_MAX_SPAN_MS = 12 * 3_600_000`,
    `HISTORY_MAX_ROBOTS = 20`, `HISTORY_MAX_AGE_MS = 90 * 86_400_000`,
    `HISTORY_MAX_BUCKETS = 4_320`, `STOP_RADIUS_M = 0.5`, `STOP_MIN_MS =
    30_000`, `REPLAY_WINDOW_MS = 2_000`; `bucketSeconds(spanMs)` = 2 when
    `spanMs ≤ 2 h`, else `Math.ceil(spanMs / 1000 / HISTORY_MAX_BUCKETS)`.
*   **Types** (`index.ts`; times in ms since the epoch):
    *   `KeptPoint { t: number; frame: "map"|"geo"|"unknown"; x: number|null;
        y: number|null; h: number|null; mapId: string|null; basis:
        "reported"|"assumed"|null; reason: "unknown_version"|"before_first_map"|null }`;
    *   `PlacementRun { first; last; frame; mapId; basis; reason }`;
    *   `Stop { from; to; x; y; mapId: string; openStart: boolean; openEnd: boolean }`;
    *   `Gap { from; to; kind: "no_position"|"not_localized"|"off_frame" }`;
    *   `StateRow { time; siteId: string|null; gapBefore: boolean; connected:
        boolean; activity: string|null; paused: boolean; errorReason:
        string|null; errorMessage: string|null; runId: string|null;
        missionName: string|null }`;
    *   `StateSpan { from; to; kind: "state"|"unknown"|"offline"|"other_site";
        activity?; paused?; error?: { reason: string|null; message:
        string|null }; runId?; missionName? }`;
    *   `EventRow { time; receivedAt; receivedSeq: string; fromPreviousBoot;
        gapBefore; siteId; type; runId; nodeId; nodeName; reason }`;
        `OrderedEvent = EventRow & { displayTime: number }`;
    *   `CommandRow { at; verb; state; answeredAt: number|null; rejectReason:
        string|null }`.
*   **Functions:**
    *   `placementRuns(points: KeptPoint[]): PlacementRun[]`;
    *   `gaps(points, fromMs, toMs): Gap[]`: Technical Plan §4, with
        `MAX_JOIN_GAP_MS` imported from `../maps/path.js` (the constant only;
        `joins` also breaks on speed and needs x, y);
    *   `findStops(points, fromMs, toMs): Stop[]`: Technical Plan §4;
    *   `stateSpans(rows: StateRow[], siteId: string, fromMs, toMs): StateSpan[]`:
        rows from the last before `from` to the first after `to`, Technical
        Plan §4;
    *   `orderEvents(rows: EventRow[], fromMs): { events: OrderedEvent[]; gaps: { from; to }[] }`;
    *   `inScope(spans: StateSpan[], t: number): boolean` (`state` or
        `offline` at `t`), used for events and commands.
*   **`fixtures/synthetic/walk.ts`:** `syntheticWalk(seed: number, opts: {
    robotIds: string[]; fromMs: number; toMs: number; stopsMs: number[];
    gapsMs: number[]; jitterM: number; rateHz: number }): Map<string,
    KeptPoint[]>`: a walk between the graph's node coordinates (read with
    `JSON.parse(readFileSync(graph.json))`) at 0.8 m/s, with the given stops
    and gaps placed by the seed, at `rateHz` (1 for raw samples). It does not
    import robot-sim, which depends on `@humanagi/shared`.
*   **Tests** (setup → expected):
    *   `bucketSeconds` at 1, 2, 3, 8, 12 h → 2, 2, 3, 7, 10;
    *   stops of 31 s, 29 s and 6 min → found, not found, found; 3 cm jitter →
        one stop; a 0.3 m wander over 6 min → one stop; a 0.8 m wander → two; a
        40 s gap inside a stop → two stops; exactly 30 s between points → one
        stop, no gap; a frame change and a Map change inside a run → split; a
        stop at each edge → open;
    *   gaps at both edges and inside; `unknown` and `geo` spans; a speed
        break → no gap;
    *   state spans: a gap row (unknown back to the previous row), a
        disconnect and reconnect (offline), another site and a null site
        (other_site, no fields), a disconnected row at another site
        (other_site wins), progress-only rows (no new span), a gap row after
        `to` (the tail unknown), no rows (unknown over the period);
    *   events: a replay of two previous-boot rows and three current-boot rows
        (previous-boot just before the earliest current-boot time), a
        previous-boot row with no replay (at its arrival), a replay whose
        current-boot rows are before `from` (clipped to `from`), a
        `gap_before` row (span back to the previous row in arrival order,
        clipped at `from`), a node on `mission_started` (dropped);
    *   scope: an event and a command inside `other_site` and `unknown` →
        dropped; inside `offline` → kept.
*   **`packages/shared/package.json`:** exports `"./history":
    "./src/history/index.ts"` and `"./history/fixtures":
    "./src/history/fixtures/synthetic/walk.ts"`.
*   **`eslint.config.js`:** `packages/shared/src/history/*.ts` added to the
    browser-safe list beside F-14a's `maps/path.ts` (not the fixtures, which
    read files).
*   **Why:** F14b-D8; the subpath keeps the logger and ajv out of the console.

#### 2. `services/api/src/db/live-map.ts`, `src/routes/live-map.ts`, `src/routes/live-map.test.ts` (Modify)

*   `positionPoints(q, siteId, robots, from, to, options?: { bucketSeconds?:
    number; frames?: readonly string[]; origin?: Date })`: the bucket becomes a
    bound parameter (`public.time_bucket(make_interval(secs => $5), time,
    origin => $7)`; `origin` defaults to the Unix epoch, F-14a's alignment),
    the frame filter `frame = ANY($6)` (default `{map}`), and the SELECT adds
    `frame`. `PositionPointRow` gains `frame`; `x_m`, `y_m`, `heading_rad`
    become `number | null`. F-14a's call passes no options.
*   `routes/live-map.ts` `pointsOf`: skips rows whose `x_m` or `y_m` is null
    (never the case for its `map` rows; a type guard).
*   `live-map.test.ts`: its `PositionPointRow` helpers gain `frame: "map"`.
*   **Why:** F14b-D7, one bucketed query for live and history.

#### 3. `services/api/src/db/history.ts` (Create)

*   `historyStates(q, robotIds, from, to): (StateRow & { robotId })[]`: rows
    with `time` in `[from, to]`, plus per robot `LEFT JOIN LATERAL (… WHERE
    time < $from ORDER BY time DESC LIMIT 1)` and `LEFT JOIN LATERAL (… WHERE
    time > $to ORDER BY time LIMIT 1)`, on the `(tenant_id, robot_id, time)`
    key.
*   `historyEvents(q, siteId, robotIds, from, to): (EventRow & { robotId })[]`:
    `robot_id = ANY($robots) AND site_id = $siteId AND time >= $from AND time
    <= $to`, ordered by robot, `received_at`, `received_seq`
    (`robot_events_robot_time`).
*   `historyCommands(q, robotIds, from, to): (CommandRow & { robotId })[]`:
    `robot_id = ANY($robots) AND created_at >= $from AND created_at <= $to`
    (`commands_robot`); the scope filter runs on the derived spans.
*   `sampleAt(q, siteId, robotIds, t)`: per robot `LEFT JOIN LATERAL (… WHERE
    site_id = $siteId AND time <= $t ORDER BY time DESC LIMIT 1)` on
    `telemetry_samples_site_latest`.
*   Robots come from F-14a's `positionRobots` (F14b-R2); Map periods from
    `sitePeriods` (`services/api/src/db/maps.ts`), whose rows carry the version
    number.
*   **Why:** Technical Plan §2, §3; F14b-R1, R2, R5.

#### 4. `services/api/src/routes/history.ts`, `history-schemas.ts` (Create); `server.ts`, `plugins/problem.ts` (Modify)

*   **Routes:** Technical Plan §2 and §3, `config: { auth: { authority:
    "tenant", capability: { name: "fleet.view", level: "site", siteParam:
    "siteId" } }, audit: "none" }`; checks in §2's order; one `tenantTx`,
    sequential queries; each point's Map by `mapOfPosition`; the derivations;
    the log lines.
*   **Schemas:** the History and moment responses of Technical Plan §2 and §3,
    field for field; `robots` with F-14a's pattern and `maxLength` of 1,000
    ids; the list-bound exception in the description.
*   **Problems:** `period-too-long` and `period-out-of-range` (400) in
    `plugins/problem.ts`.
*   **Registered** in `server.ts` beside `liveMapRoutes()`.
*   **`services/api/openapi/v1.json`:** regenerated
    (`pnpm --filter @humanagi/api openapi:update`).

#### 5. API tests (Create / Modify)

*   **`services/api/src/routes/history.test.ts`** (unit, `FakeDb`): 13 h →
    `period-too-long` 400; `to` 2 min ahead → `period-out-of-range` 400; 91
    days back → 400; 21 robots → `too-many-robots` 400; no Map period →
    `unknown-map` 404; the response shape; the `history.read` log line.
*   **`services/api/test/db/history.int.test.ts`** (`pnpm test:db`, with
    `usersHarness` as `live-map.int.test.ts`): seeded samples, state rows,
    events and commands (`fixtures/synthetic/history.ts`) for two tenants; the
    seeded stops, gaps, spans and event order come back; the moment read
    returns the last sample and its age; tenant B's site → 404; a robot never
    at the site → omitted; **cross-site:** a robot that moved from site B to
    site A in the period → on site A, `other_site` for the site-B time, no
    site-B event or command; a period crossing a re-map → placement runs on
    each Map.
*   **`services/api/test/db/fixtures/synthetic/history.ts`** (Create): seeding
    helpers, as superuser: a Map, one sample, one state row, one event, one
    command; the tests place samples in loops. (Corrected after the drift
    report, 2026-12-25.)
*   **`services/api/test/auth/sessions.int.test.ts`** (Modify): the routes in
    the matrix with signed-in roles 403; for tenant admin, site manager and
    viewer, `/history` and `/history/events` 404, since the matrix site has no
    Map, and `/history/at` 200, since the moment read needs no Map (Technical
    Plan §3); with `from`, `to` (or `t`) and `robots` in `urlOf`. (Corrected
    after the drift report, 2026-12-25.)

### Phase P2: design-system components

Gate: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:e2e`,
`pnpm check:docs`.

#### 6. `packages/design-system/src/components/StatusTimeline.tsx`, `.stories.tsx` (Create)

*   **Props:** `from: number`, `to: number` (ms), `lanes: TimelineLane[]`,
    `marks: TimelineMark[]`, `moment?: number`, `onSelect(entry:
    TimelineEntry): void`, `formatTime(ms): string`, `ticks: { at: number;
    label: string; offsetChange?: boolean }[]`, `ready?: boolean` (sets
    `data-ready`). `TimelineLane { id; label; spans: TimelineSpan[] }`;
    `TimelineSpan { id; from; to; label; status?: RobotStatus; pattern?:
    "dashed" }`; `TimelineMark { id; at; label; icon: LucideIcon }`;
    `TimelineEntry = { kind: "span"; span: TimelineSpan } | { kind: "mark";
    mark: TimelineMark }`.
*   **Rules:** a span with `status` uses `statusTone[status]` with its word
    (Offline hollow, as the chip); others are neutral (`bg-hf-raised`), dashed
    for gaps; marks closer than one pixel draw as one with a count; every
    span and mark is a button with its label; arrow keys move between entries;
    the moment is a 2 px line in `--accent`; ticks on a time axis, an offset
    change marked with its label.
*   **Stories:** empty, one lane, gaps, many marks (collapsed), an offset change,
    narrow width; a `play` function for keyboard use.

#### 7. `packages/design-system/src/components/ui/slider.tsx` (Create); `src/components/TimeSlider.tsx`, `.stories.tsx` (Create)

*   **The part:** CONTRIBUTING's steps for a shadcn part: `shadcn:prepare`,
    `shadcn:add slider`, `shadcn:codemod`, `pnpm format`, `shadcn:patch`.
*   **Props:** `from`, `to`, `value`, `onValueChange(ms)` (while dragging),
    `onValueCommit(ms)` (pointer up or key up), `step` (ms), `formatTime(ms)`,
    `parseTime(text): number | null`.
*   **Keys:** arrows one `step`, Page Up/Down one minute, Home/End the edges; a
    text field takes a typed time.
*   **Stories:** start, middle, end, a typed time; a `play` function.

#### 8. `packages/design-system/src/index.ts`, `test/contrast-pairs.ts` (Modify)

*   Exports; contrast pairs for the new classes: the moment line
    (`bg-hf-accent` on `bg-hf-surface`), the slider track (`bg-hf-raised` with
    `border-hf-control`), range (`bg-hf-accent`) and thumb
    (`border-hf-control`, `bg-hf-surface`), the neutral span, both themes.
    State spans reuse the chip's registered pairs.

#### 9. `docs/design-system/components/StatusTimeline.md`, `TimeSlider.md` (Create); `docs/design-system/CONTRIBUTING.md` (Modify)

*   Guidelines (purpose, rules, props, keyboard). The reserved-colours table's
    `statusTone` row names `StatusTimeline` as a user.
*   **Manual:** the same pages go into the claude.ai design-system original;
    Claude applies them under the author's delegation.

### Phase P3: the console

Gate: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:e2e`,
`pnpm --filter @humanagi/console check:budget`.

#### 10. `apps/console/src/pages/maps/maps-api.ts` (Modify)

*   `RouteGraph.nodes` gains `name?: string | null`; the `History` and
    `HistoryAt` types of Technical Plan §2 and §3; calls `history(siteId,
    from, to, robots, signal, part)` (`part` "events" for the second read,
    F14b-R4's fallback) and `historyAt(siteId, t, robots)`. (Corrected after
    the drift report, 2026-12-25.)

#### 11. `apps/console/src/map/use-live-map.ts` (Modify); `use-history.ts`, `history-model.ts` (Create)

*   `useLiveMap(siteId, robots, ids, { positions = true, versionNumber? })`:
    `positions: false` skips the positions read and the live subscription;
    `versionNumber` loads that version's detail, graph and grid with the
    existing keys (`mapVersionKey`, `["map-graph", siteId, n]`, `["map-grid",
    siteId, n]`) instead of the current one; the previous version's data is
    kept while the next loads (`placeholderData`).
*   `useHistory(siteId, applied, part, enabled)` (`applied` holds `from`,
    `to` and the robot ids): key `["history" or "history-events", siteId,
    from, to, ids]`, no refetch on focus, aborted when superseded; the events
    read enabled once the first has answered; `useHistoryAt` for the moment
    read. (Corrected after the drift report, 2026-12-25.)
*   `history-model.ts`: from a `History` and a moment: the Map period and
    version at the moment; `TrackSnapshot`s for `MapView` (each robot's kept
    points on that Map as `points`, the nearest kept point at or before the
    moment as `latest`, the others in "Not on this map" with their reason);
    stop polygons; timeline lanes, marks and ticks; events table rows. Unit
    tested.

#### 12. `apps/console/src/map/MapView.tsx`, `MapView.test.tsx`, `apps/console/src/test/fake-deck.ts` (Modify)

*   New optional props: `stops?: { id: string; x: number; y: number }[]`
    (squares with a square hole, `SolidPolygonLayer`, `--text-secondary`);
    `nodes?: { id: number; x: number; y: number; name: string }[]` (a pickable
    `ScatterplotLayer` of small hollow circles); `selectedNode?: number |
    null` and `onNodeSelect?(id: number | null)`, with hover kept inside
    MapView (the label is HTML over the map, as the popover; corrected after
    the drift report, 2026-12-25); `onPathsReady?()` (called from deck.gl's
    `onAfterRender` after new tracks draw; the page sets
    `data-paths-ready`). The `onClick` handler routes a node pick to
    `onNodeSelect` and a robot pick to `onSelect` by the layer's id. History
    paths travel in `tracks` (no new path prop).
*   `fake-deck.ts`: the stand-in records the new layers' props.
*   Tests: the stop layer, the node layer and label, the click routing.

#### 13. `apps/console/src/pages/live-map/LiveMapPage.tsx`, `RobotList.tsx`, `RobotList.test.tsx`, `RobotPopover.tsx`, `words.ts` (Modify); `apps/console/src/pages/live-map/history/HistoryView.tsx`, `PeriodPicker.tsx`, `HistoryTimelines.tsx`, `EventsTable.tsx`, `NamedNodes.tsx`, `history-address.ts` (Create)

*   `LiveMapPage`: the Live/History `Tabs`; History renders `HistoryView`
    (lazy) and calls `useLiveMap` with `positions: false` and the moment's
    `versionNumber`.
*   `RobotList`: props `selection?: { selected: Set<string>; onToggle(id);
    max: number }`; in History each row has a "Show in history" checkbox,
    disabled with "At most 20 robots" at the cap; rows show "position N s
    before" or the gap text.
*   `RobotPopover`: the age line from the moment read.
*   `history-address.ts`: parse and write the address of Technical Plan §5,
    the default period, the fallbacks and the omitted-robots count.
*   `PeriodPicker`: date, start time, length, the clamp to now, the 90-day
    bound, the Apply button.
*   `HistoryTimelines`: one `StatusTimeline` per robot, the `TimeSlider`, entry
    jumps, `ready` once the lanes have drawn.
*   `EventsTable`: `DataTable` with a robot and a kind `Select`, 500 rows a page
    with `pagination` (F14b-R6).
*   `NamedNodes`: the named nodes table.
*   The history words (Terms) live in `apps/console/src/map/history-model.ts`
    beside the entries they name, not in `words.ts`. (Corrected after the
    drift report, 2026-12-25.)

#### 14. `apps/console/src/pages/robot/RobotMapPanel.tsx` (Modify)

*   "Open history" → `/live-map?site=<id>&mode=history&robots=<id>&v=1`.

#### 15. Console tests and fixtures; `docs/designs/F-45-state-change-recording.md` (Modify)

*   **Unit:** `apps/console/src/map/history-model.test.ts`,
    `apps/console/src/pages/live-map/history/history-address.test.ts`.
*   **Components** (axe, both themes):
    `apps/console/src/pages/live-map/history/HistoryView.test.tsx`,
    `EventsTable.test.tsx`, `PeriodPicker.test.tsx`,
    `HistoryTimelines.test.tsx`; `apps/console/src/pages/live-map/LiveMapPage.test.tsx`
    (the switch, the older-api notice);
    `apps/console/src/pages/robot/RobotPage.test.tsx` (the link).
*   **Fixtures:** `apps/console/src/pages/live-map/fixtures/synthetic/history.ts`.
*   **End to end:** `apps/console/e2e/fleet/history.spec.ts` with
    `live-map.spec.ts`'s setup (site A imported, a sim robot walking): the
    test notes the time, pauses the run for 40 s (`pauseRun`, `resumeRun`),
    waits 10 s, then opens the address with `from` 15 minutes before and `to`
    now; the stop whose start lies in the pause is listed; selecting it moves
    the slider; reloading the address gives the same view; axe on the page.
*   **F-45's design:** a "Note from F-14b": state rows are the source of
    activity over time (F14b-D6).

### Phase P4: measurement and documents

Gate: both measurements within their limits; `pnpm check:docs`; then F-14b
`done` in `docs/backlog.md` and the build notes.

#### 16. `services/api/scripts/measure-history.ts` (Create); `services/api/package.json` (Modify: `measure:history`)

*   Run with `pnpm --filter @humanagi/api measure:history` on the dev stack. It
    registers 20 robots at the site "History measurement" of a tenant named by
    `--tenant`, with `dev-fleet.ts` (corrected after the drift report,
    2026-12-25), and loads for them: 1 Hz samples for one day
    (`syntheticWalk`), and 412 state rows, 470 events and 20 commands per robot
    per hour, with batched `INSERT … SELECT unnest(…)` as superuser; one row
    per robot per day for the 89 days before, so all chunks exist. It then
    runs the route's read function in process (the api's `CoreDb`, tenant
    role) for 12 hours × 20 robots: five warm runs, then five cold runs after
    `docker restart humanagi-postgres-1` and dropping the Docker VM's file
    cache (`docker run --rm --privileged --pid=host alpine nsenter -t 1 -m --
    sh -c 'sync; echo 3 > /proc/sys/vm/drop_caches'`), as the brief's
    measurement did; it prints server time and response bytes.
*   **Limit:** the slowest warm and the slowest cold run at most 1.5 s, and the
    response at most 6 MB. Above either, apply F14b-R4's fallback and measure
    again; if still above, stop and return the design to review.

#### 17. `apps/console/e2e/measure/history-load.spec.ts`, `apps/console/playwright.measure.config.ts` (Create); `apps/console/package.json` (Modify: `test:measure`)

*   Against the dev stack, signed in to the measurement tenant from item 16:
    the network throttled to 100 Mbit/s and 2 ms latency (Chromium's network
    conditions), from clicking Apply to the last timeline's `data-ready` and
    the map's `data-paths-ready`, five runs.
*   **Limit:** the slowest run at most 3 s. Above it, apply F14b-R4's fallback
    and measure again; if still above, stop and return the design to review.

#### 18. `docs/designs/F-14b-position-history.md`, `docs/designs/README.md`, `docs/backlog.md` (Modify)

*   Status Done and build notes; the index row; F-14b `done`.

### Verification Plan

*   `pnpm lint`, `pnpm typecheck`, `pnpm check:docs`, `pnpm test`,
    `pnpm test:db`, `pnpm test:e2e`,
    `pnpm --filter @humanagi/console check:budget`; every CI job green.
*   Items 16 and 17, results in the build notes.
*   **Manual:** the claude.ai design-system pages of item 9.

## Build notes

Built in four phases on `develop`: P1 shared derivations and the two reads (`f205f33`), P2 StatusTimeline and TimeSlider (`44ccb95`), P3 the console, then P4 the measurements, F14b-R4's fallback and these notes, committed together.

### Measurements (items 16 and 17)

Run on the dev stack: PostgreSQL 17 with TimescaleDB on an Apple-silicon Mac, SSD, Docker VM of 8 GB and 14 CPUs. This is **not reference hardware**, and other work ran on the same machine. The data is synthetic (CLAUDE.md §5.2): 20 robots walk fixture site A's real graph (input 5) at 0.8 m/s, one sample a second for a day. Each robot has:

*   3 stops an hour of 30 s to 15 min, and 1 gap an hour of 1 to 10 min;
*   412 state rows an hour, where a drawn field (activity, paused) changes on every 20th row and the rows between record waypoint progress only;
*   470 events and 20 commands an hour;
*   one sample a day for the 89 days before, so every daily chunk exists.

The period read is 12 hours × 20 robots.

**First measurement: one read, as designed.**

| | Measured | Limit |
| --- | --- | --- |
| Server, warm | 0.72–0.80 s | 1.5 s |
| Server, cold | 0.93–1.20 s | 1.5 s |
| Response | 6,167,332 bytes: 75,960 points, 640 stops, 98,940 state rows, 112,820 events | 6 MB |
| Page, Vite dev server | 7.3–8.8 s | 3 s |
| Page, production build | 4.5–5.0 s | 3 s |

The page was over its limit. Most of the browser's time went to drawing the event marks: grouped one per pixel, there were still about 1,000 per robot, about 20,000 buttons with icons. Deriving the entries took about 115 ms of it.

**F14b-R4's fallback was applied, as plan item 17 says.** Events, event gaps and commands moved to a second read, `GET /v1/sites/{siteId}/history/events`. It takes the same query and returns the same shape, holding only those parts. `/history` returns the rest, with its event parts empty. The console asks for the second read once the first has answered, and merges the two (`withEvents`). Until the second read answers, it shows "Loading events and commands…".

**Second measurement: the first read alone** (`--part main`; the events read is the second):

| | Measured | Limit |
| --- | --- | --- |
| Server, warm | 0.50–0.56 s | 1.5 s |
| Server, cold, five-run series | 1.69–1.93 s | 1.5 s: **over** |
| Server, cold, paired check | 1.35–1.46 s (all in one: 1.82–2.33 s) | 1.5 s |
| Response | 2,098,785 bytes: 73,440 points, 560 stops, 98,940 state rows | 6 MB |
| Page, production build | 1.32–1.83 s (1,832, 1,477, 1,453, 1,319, 1,406 ms) | 3 s |

*   **The page now meets Goal 10** with margin.
*   **The server's cold first read is over 1.5 s in one series and under it in another.** The paired check alternated the first read and the combined read under the same conditions; the first read was about 0.5 s faster each time.
*   **Cold runs vary by more than a factor of 1.5 between series on this machine.** The combined read measured 0.93–1.20 s in one series and 1.82–2.33 s in another.
*   **Under plan item 16's rule, the cold result returned the design to review** ("if still above, stop and return the design to review"). **Accepted by the author (2026-12-25)** on the strength of the page result, from three options: accept it, measure again on reference hardware, or look for a faster cold path (such as reading state rows and positions in one pass). F-14b is done.
*   **A first load had every state row change activity,** the worst case, which no real robot produces. It gave 16.1 MB, 1.02–1.16 s warm and 1.43–1.89 s cold. That load also had overlapping stops: its stop and gap counts added up to more than a day.

**Commands.**

*   Server: `pnpm --filter @humanagi/api measure:history -- --tenant <id> --prefix <p> --part main`.
*   Page: `STACK_TRUST_ANY_CERT=1 pnpm --filter @humanagi/console test:measure`, with the stack's nginx swapped for its production image for the run. The commands for the swap are `docker compose -f docker-compose.yml build nginx`, then `KEYCLOAK_LOGIN_RATE_PER_MIN=600 docker compose -f docker-compose.yml up -d --no-deps nginx`, and the dev override's `up -d --no-deps nginx` afterwards. With the dev override, the page measures development React through the Vite dev server.

### Departures from the plan

*   **TimeSlider is a native range input,** not a shadcn part, so pointer, touch, the Arrow keys, Home and End behave as they do everywhere (its guideline).
*   **`packages/shared/src/history/types.ts` was added,** and `placementRuns` lives in `gaps.ts` beside the gap rule that splits the runs.
*   **The robot list in History mode is a new `HistoryRobots`** ("Show in history", the place at the moment), not a mode of F-14a's `RobotList`. The live list's show and hide meaning differs.
*   **No markers for unknown or other-site states:** no neutral marker style exists for them, and the status words are reserved, so those robots have no marker at the moment. They stay in the robot list.
*   **The history sections' headings use `text-h2`,** and the timelines have a visible "Timelines" heading. The end-to-end axe run found the per-robot h3 headings under no h2.
*   **`v` in the address is written as the number 1.** TanStack Router quotes a string that looks like a number (`v=%221%22`).
*   **The measurement is one script with two modes,** not one in-process run:
    *   `load` runs on the host and writes as the superuser through `docker exec … psql`, because the tools container has no superuser password;
    *   `read` runs in the dev-fleet container as the api's login;
    *   a host wrapper, `deploy/compose/scripts/measure-history.sh`, restarts PostgreSQL for the cold runs and restarts Keycloak at the end, because Keycloak's connection pool keeps the closed connections and its sign-ins fail until it restarts.
*   **Measurement robots are new each load (`--prefix`).** State rows and Map periods are append-only, so a load cannot be replaced or backdated.
*   **The page measurement draws on a synthetic Map.** `load` gives a site without a Map one that has been current for 30 days, and a Map imported during the test would start only then. The synthetic Map has no grid or graph files, so the timing leaves out drawing the grid bitmap and the graph.
*   **Dev images need a rebuild after a package export is added.** The api and console-dev containers mount `src` but keep the `package.json` they were built with. After P1 added `@humanagi/shared/history`, the api crashed on the new import until both images were rebuilt.

### Drift report (2026-12-25)

`/egm:egm-drift-report` on this design found two medium and six low differences. Fixed in code:

*   **The popover and the moment sample** (CUJ 2, Technical Plan §5). History mode now shows the selected robot's popover. Its "At the moment" row replaces "Last seen" and says, for example, "position 4 s before". After the slider's release, each marker moves to the moment read's sample (`withSample` in `history-model.ts`).
*   **The missing tests:**
    *   MapView: the stop and node layers, the node label on hover and selection, and the click routing;
    *   `EventsTable.test.tsx`: the 500-row paging, the filters and Go to, in both themes with axe;
    *   `withSample` in `history-model.test.ts`, and the popover in `HistoryView.test.tsx`.

    `HistoryView.test.tsx` covers the Live/History switch and the older-api notice at page level, in place of `LiveMapPage.test.tsx`. There are no separate PeriodPicker or HistoryTimelines tests: the page tests drive both.
*   **"Loading map…"** while the Map version at the moment loads (`versionLoading` from `useLiveMap`).

Corrected in this design: the shared-module files (plan item 1), the database fixtures and the session matrix (item 5), the console's names and signatures (items 10–12), where the history words live (item 13), and the measurement's tenant (item 16). Each change is marked "corrected after the drift report".

### Still to verify

*   The author's review of History mode on desktop and tablet, in both themes.
*   The measurements on reference hardware.

### Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`.

- **Corrected: two reads, not one.** F14b-R4's fallback was applied (Build notes), so Technical Plan §1–§2 describe a single read that no longer exists. `GET /v1/sites/{siteId}/history` returns positions, state spans and stops, with `events`, `eventGaps` and `commands` empty; `GET /v1/sites/{siteId}/history/events` returns those three for the same period, and the console asks for it once the first read has answered.
