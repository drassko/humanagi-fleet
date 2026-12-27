# F-14a Live map

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-23; built in eight phases, deviations and what is still to verify in [Build notes](#build-notes)). Approved (2026-12-23), after `/egm:egm-review` Stages 5–9 (Stages 7 and 9 each re-audited); review decisions F14a-R1–R4 under [Decisions](#decisions)
*   **Review history:** Stage 5 (zoom-out, inventive catalyst; 6 major), Stage 6 (comprehension; 6 major), Stage 7 round 1 (design, structure, style; 1 blocker, 16 major) resolved together, with R1–R4; Stage 7 round 2 (3 major) resolved; Stage 8 (intermediate zoom-out; 1 major) and Stage 9 round 1 (implementation readiness, codebase details, style; 4 blockers, 18 major) resolved together (the periods table for R1, the older-api fallback dropped, one-off measurements); a Stage 9 re-audit (11 major) resolved, with the dev map imported by hand. Records: `goldfish_review_report_f14a_stage7_round1.md`, `goldfish_review_report_f14a_stage7_round2.md`, `goldfish_review_report_f14a_stage9_round1.md`, `goldfish_review_report.md`.
*   **Date:** 2026-12-23
*   **Backlog item:** F-14 (Full), [`docs/backlog.md`](../backlog.md), split by this design into **F-14a Live map** (this document) and **F-14b Position history** (designed after F-14a ships).
*   **Implements:**
    *   the "Maps, localization and live position" section of the [architecture document](../architecture/architecture-design.md) (display: robots on the 2D view, a silent robot at its last position, greyed and dashed, with its last-seen time; the 1-per-second trail, here its last hour);
    *   UC-07 (an operator watches robots on a site's map); screen 03 ([`docs/screens/03-live-map-dark.png`](../screens/03-live-map-dark.png)), with the departures listed under Non-Goals;
    *   decisions D-11 (live events by PostgreSQL LISTEN/NOTIFY) and D-19 (localization happens on the robot; the platform only draws what robots report).
*   **Depends on:** F-09 (live updates, [design](F-09-live-events.md)), F-10 (robot presence, robot page, fleet overview, [design](F-10-fleet-dashboard.md)), F-13 (maps, display grid, route graph, [design](F-13-map-upload.md)).
*   **Inputs:** input 5 (the team's sample maps): the committed fixtures of sites A and C in `packages/shared/fixtures/maps/`. Input 4 (robot specifications, not yet received) would give each model's top speed (Technical Plan §5).
*   **Predecessor:** the F-14 brainstorm brief, published as [`RFC-F-14-live-map.md`](RFC-F-14-live-map.md) (reviewed by seven reviewers with no prior context, the EGM "Goldfish" review; decisions by the author, 2026-12-23).
*   **Related records:** [ADR-0007](../adr/0007-console-react-vite.md) (console stack, deck.gl for 2D maps), [ADR-0011](../adr/0011-live-events-listen-notify.md) (live events), [CLAUDE.md](../../CLAUDE.md) (working rules).

--------------------------------------------------------------------------------

## Terms

| Term | Meaning |
| --- | --- |
| Map | One coordinate frame of a site, from one robot point cloud (F-13). A re-map of the site creates a new Map, which replaces the old one; positions on different Maps cannot be drawn on each other. |
| Version | A numbered state of a Map's route graph. Numbers are per site, across all its Maps, and only grow: Map 1 may own versions 1–4 and Map 2 versions 5–7. "Make-current" copies an older version under the next number. Shown as "Map 2 · v7". |
| Current Map, current version | The Map and version the site uses now (F-13 stores them as pointers). |
| Current period | A row of `app.site_map_periods`: from its `current_from` time, the given version is the site's current one (Technical Plan §6). |
| Frame | How a robot reports a position: `map` (x and y in metres on its Map), `geo` (latitude and longitude, GPS) or `unknown` (not localized). |
| Basis | Whether the Map of a position was reported by the robot (`reported`) or assumed by the platform (`assumed`), Technical Plan §6. |
| Display grid | F-13's image of the site's free, occupied and unknown cells, for display only. |
| Route graph | F-13's waypoints and edges. A "blind" edge is one the robot drives without its obstacle sensing (F-13), drawn dashed. |
| Positions read | The new `GET …/live-map/positions` (Technical Plan §5). |
| Re-check | The api checks every open live connection's permissions every 30 s and revokes sites the person may no longer see (F-09). |
| Resync | The api's message telling the console that live events may have been missed, so it must read state again (F-09). |
| Table equivalent | The list that gives, as text, everything the map shows (CLAUDE.md §20.7: "Every map has a list/table equivalent"; §20.9: "Every map action has a list equivalent"). |
| `graph_id` | The identity of a robot's pose graph file, as F-13 stores it. |

## Overview

F-14a adds a **live map** for each site. It draws the site's current map —
F-13's display grid and route graph — and every robot on it at its latest
position, with its status, heading and last-hour path. A list beside the map,
"Robots on this map", names each robot with its status, battery, localization
confidence and last-seen time; it is the map's table equivalent, and its
checkboxes choose which robots are drawn. Selecting a robot opens a small panel
with its position details and an "Open robot" link. The map sends no commands.

The robot page's map panel, empty since F-10, shows that one robot the same way,
with a link that opens the live map with that robot selected. The fleet overview
gains its "Live map" action.

The work underneath: robot positions reach the browser for the first time, but
only on pages that ask for them; each stored position records the site it was
taken at; and one shared function decides which Map a position is drawn on.

## The Problem

Operators can see each robot's status, battery and task on the fleet overview
and the robot page, but not **where** a robot is. They cannot tell at a glance
that a robot has stopped in a corridor, has wandered off its usual path, has lost
its localization, or went offline in a particular place. Coordinates are not
displayed anywhere today; to find out, an operator must ask someone on site.

The platform already has the pieces, but they don't reach a person:

*   Robots send positions; robot-link publishes them as live events and stores
    one per second per robot.
*   F-10 switched off the api's position channel, because the live connection
    could only send an event to every page watching a site, and positions would
    have flooded pages that have no map (ADR-0011, F-10 amendment).
*   The console's live client can only trigger reloads; it has no way to receive
    a position and move a marker.
*   The stored positions say which robot, but not which site, and robots can be
    moved between sites; reading them by robot alone shows one site's positions
    to a user who may only see another site. F-10's robot state read does this
    today.
*   F-13 made the site's map available, but nothing draws positions on it.

F-14a closes these gaps for the live view. Looking back at earlier periods
(F-14b) builds on the same pieces later.

## Goals

1.  **A live map page per site** at `/live-map` (nav order 2), showing the site's
    current Map: display grid, route graph, robot markers as
    [MapMarkers.md](../design-system/components/MapMarkers.md) describes
    (status colour with icon and word in the list, heading wedge, Offline hollow
    and dashed at the last position with "last seen", Error with an extra ring,
    selected with an accent ring).
2.  **Positions on screen within 5 s, and only where asked for.** A robot's
    position appears on an open map page within 5 s of the robot reporting it
    (NFR-02, the architecture's status-latency target). A page receives positions
    only after it asks for them; no other page receives any. Pages get positions
    at the install's rate (1 per second by default).
3.  **Slow browsers lose positions, not the connection.** When a browser falls
    behind, the api skips positions for it; the socket, which also carries
    alarms and status, stays open.
4.  **Mixed versions keep working.** A console newer than its api, or the other
    way round, keeps every existing live update; with an older api the live map
    draws the map without robot markers and says so.
5.  **A last-hour path per robot**, from stored positions plus live ones,
    broken at gaps and never drawn across two Maps.
6.  **Every robot is accounted for.** A robot that cannot be drawn on this map
    appears in a "Not on this map" group with one of the reasons listed in
    Technical Plan §8.
7.  **Stored positions record their site** from F-14a's release on, and every
    read of stored positions — the new positions read and F-10's robot state
    read — returns only positions recorded at the site asked for. A user limited
    to some sites never receives positions recorded at another site, verified by
    a same-tenant cross-site test as well as the cross-tenant one.
8.  **One function decides which Map a position belongs to** (Technical Plan
    §6), used by the api for stored positions and by the console for live ones:
    today, the Map current at the site at that moment; after F-38 (robots load
    signed map bundles and report the version), the version the robot reports.
    The page says which of the two it is using. Open pages learn of a re-map or
    make-current at once.
9.  **The robot page's map panel** shows that robot live with its last-hour path
    and an "Open in live map" link; the fleet overview shows its "Live map"
    action.
10. **MapMarkers in `packages/design-system`**, under F-01's contribution
    contract ([CONTRIBUTING.md](../design-system/CONTRIBUTING.md): stories, axe in
    both themes, contrast pairs, reserved colours only through `tones.ts`).
11. **Usable on desktop and tablet:** pan and zoom by mouse, touch and buttons;
    touch targets of at least 44 px; keyboard reachable; both themes.
12. **A dev fleet that moves on a real fixture map:** once fixture site A has
    been imported into the dev site on the Maps page, simulated robots drive
    along its pose graph, reporting the matching map version.
13. **Bundle:** the lazy map view chunk within its override (280 KiB gzip,
    1,000 KiB raw, F14a-D1); the console's first load unchanged.

## Non-Goals

*   **Position history** — picking a past period, the time slider, paths longer
    than an hour, periods crossing a re-map. That is F-14b.
*   **POI, zone, route and alarm layers**, and the POI and alarm tables the
    backlog lists. They come with the tables that F-15 (the map editor) and F-17
    (routes) create; no seed data is invented for them (CLAUDE.md §5.2: synthetic
    data is not allowed for anything physical, such as map geometry).
*   **Commands on the map.** Screen 03's Pause button is not built; Pause,
    Resume and Stop stay on the robot page, the one place with their role checks
    and confirmations.
*   **Other screen-03 items:** "Next POI" (needs routes), the Routes, POIs and
    Zones layer toggles, the 2D/3D toggle (3D is phase 2), and "Follow selected
    robot".
*   **GPS positions on the map.** A robot reporting a GPS position is listed,
    not drawn, until a map has a geo-reference.
*   **A per-tenant position rate for 4G**, from the architecture's position
    rates. The install-wide setting stays as F-10 left it.
*   **A map identity on the wire or in storage.** F-13 already defined a
    position's `map_version` as the site's version number, with 0 meaning
    unknown; F-14a uses it, and F-38 makes robots send it.
*   **Changing how long positions are kept** (90 days today); see Open Questions.

## Decisions

Decided by the author in drafting (2026-12-23):

| Id | Decision | Where |
| --- | --- | --- |
| F14a-D1 | Draw with deck.gl now, as ADR-0007 says, with a budget override | Technical Plan §7 |
| F14a-D2 | A site column on stored positions, written by robot-link | Technical Plan §3 |
| F14a-D3 | Separate position messages on the live connection, with an optional robot list | Technical Plan §2 |
| F14a-D4 | A path breaks on a gap over 30 s or a jump faster than the robot can move | Technical Plan §5 |

Decided by the author in review (Stages 5–9, 2026-12-23):

| Id | Decision | Where |
| --- | --- | --- |
| F14a-R1 | Store when a version became current, in an append-only `app.site_map_periods` table, instead of deriving it from `created_at` (mechanism changed in Stage 9) | Technical Plan §6 |
| F14a-R2 | No standing-still filter; the positions read keeps one point per 2 s, with rounded values | Technical Plan §5 |
| F14a-R3 | No per-page rate limit; slow sockets skip positions | Technical Plan §4 |
| F14a-R4 | An index for "latest position at this site", and at most 50 robots per read | Technical Plan §3, §5 |

## Open Questions

*   **Robot model speeds.** `app.robot_models.max_speed_mps` is empty for every
    model until input 4 arrives; F14a-D4 uses a stand-in of 2.0 m/s until then.
*   **WebGL2 on the tablets operators will use.** deck.gl needs it; checked on
    the pilot's tablet model before the console work starts (Detailed
    Implementation Plan, P1).
*   **Retention.** Positions are kept 90 days; NFR-06's default retention is 12
    months per licence tier. No backlog item owns retention yet; this is for the
    product owner.

## Critical User Journeys (CUJs)

### CUJ 1: An operator spots a stopped robot

*   **Given**: site A has a current Map with a display grid; robots Q-07 and Q-08
    are online and navigating; the operator has `fleet.view` on site A.
*   **When**: the operator opens Live map and picks site A.
*   **Then**: the grid and route graph are drawn; both robots appear at their
    latest positions, moving as new positions arrive, each with its last-hour
    path; the list shows both with status, battery, confidence and "last seen".
    Q-08 stops moving while its status stays Navigating; the operator sees it
    standing still on the map, selects it, reads its position and last-seen time
    in the panel, and follows "Open robot" to pause it from the robot page.

### CUJ 2: A robot goes offline in the field

*   **Given**: the live map of site A is open; Q-07 is online.
*   **When**: Q-07 stops sending and robot-link marks it offline.
*   **Then**: Q-07's marker stays at its last position, hollow and dashed, with
    "last seen 10:42 · 4 min ago"; its path ends there; the list shows Offline
    with the same time. When it reconnects, the marker returns to solid and the
    path continues, with a break over the gap.

### CUJ 3: From the robot page to the map

*   **Given**: the operator is on Q-07's robot page.
*   **When**: the page loads.
*   **Then**: the map panel shows site A's map, Q-07 live with its last-hour path,
    and "Open in live map"; following the link opens the live map with Q-07
    selected.

### CUJ 4: Robots that cannot be drawn

*   **Given**: site A was re-mapped yesterday (a new Map, Map 2); Q-09 reports
    its map version (it runs F-38's software, or it is a simulated robot) and is
    still on Map 1; H-02 reports a GPS position; Q-10 has never connected.
*   **When**: the operator opens site A's live map.
*   **Then**: none of the three is drawn; all three are in "Not on this map" with
    their reasons ("On Map 1, replaced", "Reports a GPS position", "No position
    recorded at this site"). No robot is missing from the page. A robot that
    does not report its map version is drawn on Map 2 as "assumed"
    ([Risks](#risks-and-mitigations)).

### CUJ 5: Positions stay with their site

*   **Given**: robot Q-07 worked at site S until this morning and was then moved
    to site T; user U has `fleet.view` on site T only.
*   **When**: U opens site T's live map, or Q-07's robot page.
*   **Then**: Q-07's last-hour path and latest position show only positions
    recorded at site T; the positions recorded at site S are not sent to U's
    browser.

### CUJ 6: Upgrading the console before the api

*   **Given**: a console with F-14a talks to an api without it.
*   **When**: the operator opens the live map.
*   **Then**: the map loads without robot markers or paths; the list shows each
    robot's status from F-10's fleet read; the page says "Live positions are not
    available on this server"; alarms and status updates on every page keep
    arriving.

### CUJ 7: A large map on a tablet

*   **Given**: a site whose display grid is wider than the tablet's largest WebGL
    texture.
*   **When**: an operator opens its live map on a tablet.
*   **Then**: the map draws (downsampled to fit), pans with one finger and zooms
    with two or with the on-screen buttons; tapping a marker selects it; every
    control is at least 44 px.

## Technical Plan (Architecture)

### 1. Components and data flow

```text
 robot ──Pose──▶ robot-link ──┬─ TelemetrySampler ──1/s──▶ app.telemetry_samples
                              │                            (+ site_id, §3)
                              └─ PosePublisher ── NOTIFY hf_live_pose ──────────┐
 map import commit, make-current ── NOTIFY hf_live_site (site.maps.changed) ────┤
                                                                                ▼
 robot move (api) ── NOTIFY hf_live_robot (robot.moved) ──▶ robot-link (reload) and api
 console                         api
 ┌─────────────────────┐        ┌─────────────────────────────────────────┐
 │ LiveClient          │◀──ws───│ PgLiveBus (listens on hf_live_pose and  │
 │  positions(site,…)  │──ws───▶│   hf_live_site too)                     │
 │ PoseStore           │        │ LiveHub: per socket sites and positions │
 │ MapView (deck.gl)   │        │   (§2); slow sockets skip positions (§4)│
 │ RobotList, popover  │        └─────────────────────────────────────────┘
 │                     │──GET──▶ /v1/sites/{s}/live-map/positions  (§5)
 │                     │──GET──▶ /v1/sites/{s}/maps, map-versions/{n}, …/graph (F-13)
 └─────────────────────┘
```

A page that shows a map (the live map page or the robot page's panel) does
four things: it reads the site's maps and the current version (F-13's
endpoints), reads the robots' last-hour positions and latest position from the
positions read (§5), asks the live connection for positions (§2), and draws
everything with deck.gl (§7). A live position's time is its `at` minus its
`ageMs`, as robot-link stores it; live positions not newer than the read's last
point for that robot are dropped, the rest are appended. After a reconnect, a
resync or a `site.maps.changed` event, the page replaces what it holds with a
full read.

### 2. Live connection: position messages (F14a-D3)

**Feature list.** The api's `ready` message gains `features: string[]`; F-14a
sends `["positions"]`. An api without F-14a sends a plain `ready`, so the console
never sends it a message it does not know (an unknown message closes the socket
with 4400, which the console treats as final), and never calls the positions
read: it draws the map without robot markers and says "Live positions are not
available on this server" (CUJ 6). An older console never sends the new
messages.

**Client messages** (added to the live protocol):

| Message | Meaning |
| --- | --- |
| `{op:"positions", site, robots?: uuid[]}` | Send me positions for this site: for the listed robots (1–50), or for every robot when `robots` is absent. Replaces any earlier request for the same site. Needs a subscription to the site that is already granted. |
| `{op:"positions-off", site}` | Stop sending positions for this site. The site subscription stays. |

**Server replies:**

| Message | When |
| --- | --- |
| `{type:"positions", site}` | The request is in force. |
| `{type:"positions-refused", site, reason:"not-subscribed"}` | The site has no granted subscription on this socket. A separate type, because the console reads every `refused` as the answer to its pending site subscription. |

**Console.** The live client sends `positions` for a site only after that
site's `subscribed`, and sends it again after every reconnect, after a
`revoked` followed by a new `subscribed`, and whenever the requested robots
change. Pages on one tab share the client: per site it sends the union of their
robot lists, or "all" if any page asks for all, and gives each page only its
own robots' positions. The page shows "Live" once the `positions` reply
arrives.

**Permission.** No new check: a position request rides on the site
subscription, which `fleet.view` guards. Unsubscribing a site, or the re-check
revoking it, deletes the site's position request at once.

**Hub routing.** A `robot.pose` event goes to a socket only if the tenant
matches, the socket's granted sites include the event's site, and the socket has
a position request for that site that is "all" or lists the robot. The hub keeps,
per site, the set of sockets with a position request, so routing a position
looks at that set only. Every other event is routed as today. A robot moved to
another site stops matching, because its events carry the new site.

**Channels.** The api listens on `hf_live_pose` again, and on the channel of a
new event family, `site`, on `hf_live_site` (below).

**Map changes.** A new event `site.maps.changed` (the standard fields: tenant,
site, time) is sent on `hf_live_site` in the same transaction as every change of
a site's current Map or version: F-13's import commit, a database function,
sends it with `pg_notify`; make-current, in the api, sends it through the live
bus. Pages watching the site re-read its maps and the positions read.

**Robot moves.** The api's move route publishes `robot.moved`, an ordinary
robot event with the standard fields (tenant, site, robot, time), on
`hf_live_robot` in its transaction, twice: once with the old site and once with
the new, so pages watching either site receive it. Such a page re-reads that
site's fleet read and positions read. robot-link reloads its robot cache on
either event, as it already does for certificate changes (§3).

**ADR-0011** gains an "Amendment from F-14a": position requests per page, the
feature list, the routing rule, the slow-socket rule (§4), the `site` family
with `site.maps.changed`, and `robot.moved`.

### 3. Stored positions record their site (F14a-D2, F14a-R4)

A migration adds `site_id uuid NULL` to `app.telemetry_samples` and an index on
`(tenant_id, robot_id, site_id, time DESC)`, so "a robot's newest position at
this site" is one index lookup. The table is a TimescaleDB hypertable, which
does not support `CONCURRENTLY`; the index is built in its own migration that
runs outside a single transaction, with `WITH (timescaledb.transaction_per_chunk)`,
so each chunk is indexed in its own short transaction and robot-link's inserts
wait only while the current chunk is indexed. It costs one more index write per
stored position (1 per second per robot). robot-link writes the
connection's site with each sample.

Every read of stored positions filters on `site_id`: the positions read (§5)
and F-10's robot state read, which today takes the robot's newest position
whatever site it was taken at. Rows written before the release have no site
and are never returned, so for a robot that has not reported since the release
the robot page shows no position.

After a move, robot-link learns the new site from `robot.moved` within about a
second; if the event is missed, its cache timer reloads within 30 s. Positions
in that window carry the old site and appear on the old site's map, where the
robot was until the move was recorded. No foreign key: a site can be deleted
after its robots move away while old samples still carry its id; those samples
are never returned, because no site with that id can be asked for.

### 4. Rate and slow browsers (F14a-R3)

**Rate.** robot-link publishes positions at `ROBOT_POSE_EVENT_HZ` (1 per second
by default, up to 5 per install, unchanged); a page receives them at that rate.
The architecture allows 2–5 per second on Wi-Fi; at 20 robots and 5 per second
a page receives 100 small events per second.

**Slow browsers.** While a socket's unsent data (`bufferedAmount`) is over
256 KiB, the hub skips `robot.pose` events for it; the next position after the
socket catches up replaces the skipped ones. Positions never close a socket.
Every other event keeps today's rule (close with 4008 over 1 MiB).

**Load.** robot-link caps position notifications at 400 per second per install
(`ROBOT_POSE_NOTIFY_BUDGET`, F-08), so that is the most the api's single
listener receives. ADR-0011's F-08 amendment warns that a stalled listener fills
PostgreSQL's notification queue and stops every live event; robot-link already
warns when the queue is over 10 % full (`notify_queue_high`). A one-off
measurement, recorded in the PR, checks the api: 400 positions per second into
100 sockets for 60 s, event-loop delay p99 under 50 ms and no bus gap.

### 5. Reading positions: the last hour and the latest (F14a-R2, F14a-R4)

`GET /v1/sites/{siteId}/live-map/positions?mapId=…&robots=…`

*   **Permission:** `fleet.view` at the site, as the map reads; not audited
    (reads are not).
*   **Parameters:** `mapId`, the Map being drawn (required); `robots`, 1–50
    robot ids (required; for a site with more than 50 robots the console asks in
    batches of 50, since there is no fixed robot limit per site, NFR-05).
*   **Rows read:** for each robot, its samples at this site in the last hour,
    keeping the last sample in each 2-second bucket (`time_bucket('2 s')`). The
    api then applies the Map function (§6) and keeps the points on `mapId`.
*   **Response:**

    ```text
    { serverTime, from,
      robots: [ { robotId, topSpeedMps,
                  latest: { at, frame, x, y, heading, confidence, mapVersion,
                            basis, onMap, reason?, reasonMapId? } | null,
                  points: { t: [s after from], x: [m], y: [m], h: [rad] } } ] }
    ```

    `from` is `serverTime` minus one hour. `topSpeedMps` is the robot model's
    `max_speed_mps`, null while unknown. `latest` is the robot's newest sample
    at this site at any age (so an offline robot can be drawn at its last
    position) with `onMap` and, when false, `reason`, one of the codes in §8
    (with `reasonMapId` for `replaced_map`). Points are columnar and rounded
    (time in whole seconds, x and y to 1 cm, heading to 0.01 rad): at most
    1,800 per robot, about 0.85 MiB for 20 moving robots. The response is not
    compressed: Nginx leaves `/v1/` uncompressed on purpose, against the BREACH
    attack (`deploy/compose/nginx/includes/console.conf`), and F-14a keeps
    that. This read returns one hour × at most 50 robots in one
    response, an exception to the rule that lists are pages of at most 1,000
    rows (CLAUDE.md §5.3), stated in the route's OpenAPI description.
*   **Errors** (`application/problem+json`): `too-many-robots` (400) for more
    than 50 robots, `unknown-map` (404) for a `mapId` the site does not have.

**Breaking the path (F14a-D4).** The console breaks a robot's line between two
points when they are more than 30 s apart, or when the distance between them is
more than the time between them × the robot model's top speed × 1.5. The top
speed is `topSpeedMps` from the positions read, or **2.0 m/s** while it is
null (all models today; input 4). The 2-second buckets keep read points far below the
30 s break, so read and live points are treated alike. The rule lives in one
function in `@humanagi/shared` (`pathBreaks`).

### 6. Which Map a position belongs to (F14a-R1)

A stored or live position carries `mapVersion`, the site's version number, 0
when the robot doesn't report one (F-13). The rule:

1.  **Reported:** `mapVersion > 0` → the Map that owns that version number at
    the site. `basis: "reported"`. A number the site does not have gives
    `unknown_version` (§8).
2.  **Assumed:** `mapVersion = 0` → the Map of the version that was current at
    the position's time: the current period with the latest `current_from` at
    or before that time. `basis: "assumed"`. If no period had started by then,
    the result is `before_first_map` (§8).

**Current periods.** `map_versions` rows never change (F-13 makes them
append-only), so the time a version became current is kept in a new
append-only table, `app.site_map_periods (tenant_id, site_id, map_id,
version_id, number, current_from)`, under row-level security. F-13's import
commit and make-current insert a row whenever they change the site's current
version, under the same lock as the current pointers. The migration fills it
from the existing versions with `current_from = created_at`, which is exact
today: it follows from F-13's invariant (every import and make-current makes
the new version current when it creates it). F-15's publishing inserts a row
too; its backlog entry says so.

**One function.** `mapOfPosition(periods, position)` in `@humanagi/shared`
takes the site's periods (number, Map, `current_from`) and a position, and
returns the Map, the version and the basis, or a reason code
(`unknown_version`, `before_first_map`). The api applies it to the rows the
positions read fetches; the console applies it to live positions, with the
periods F-13's maps read now returns. On `site.maps.changed` the console
re-reads them (§2), so it never applies an old list. One table of cases tests
the function.

The popover and the list show the basis: "Map 2 · v7 (reported)" or "Map 2 · v7
(assumed — the robot does not report its map)". After F-38 robots report their
version and rule 1 applies without a change here.

The simulator sends `mapVersion: 1` today: its positions are "reported" as
version 1, usually a version of another Map, so they would be listed as "On
Map 1, replaced" or drawn on the wrong Map. F-14a makes the dev fleet send the
version it was given (§10); a robot-sim started without one sends 0.

### 7. Drawing: deck.gl (F14a-D1)

**Library.** `@deck.gl/core` and `@deck.gl/layers` 9.x, with an
`OrthographicView` in map metres. Layers:

| Layer | deck.gl layer | Data |
| --- | --- | --- |
| Display grid | `BitmapLayer` | the grid recoloured in the browser (below), placed by its origin, size and resolution |
| Route graph | `LineLayer` | F-13's edges; blind edges dashed |
| Last-hour paths | `PathLayer` | one path per robot per unbroken run (§5) |
| Robot markers | `ScatterplotLayer` + `SolidPolygonLayer` | circle in status colour, heading wedge, rings (§9) |

Labels and the popover are HTML placed over the canvas with deck.gl's
`viewport.project`, not `TextLayer`: they stay accessible, and no font atlas is
built.

**Grid image.** The page fetches the PNG once through its signed link, decodes it
with `createImageBitmap`, and keeps the decoded codes (0 free, 100 occupied, 255
unknown). On a theme change it recolours the kept codes with the `--map-*`
tokens; it never fetches the link again, so a page open for hours doesn't hit an
expired link. If the grid is larger than the device's WebGL `MAX_TEXTURE_SIZE`,
it is downsampled by an integer factor to fit. deck.gl's loaders are never used
(no image URL is handed to deck.gl), so no worker is started.

**Bundle.** deck.gl is loaded only by a lazy `MapView` module, which both the
live map page and the robot page's panel import with `import()`. Measured for
this design in one build with the five layer classes in the table above
(deck.gl 9.4.3, esbuild, ESM, minified): 252 KiB gzip at level 6, the budget
script's level, and 903 KiB raw. The budget gets an override for `MapView`:
280 KiB gzip and 1,000 KiB raw, room for Vite's output differing from
esbuild's and for a patch release, with the reason "deck.gl, decided in F-14a
(F14a-D1)".
`check-bundle-budget.ts` is changed to measure a lazy chunk together with the
chunks it imports that are not in the first load; today it measures only the
chunk's own file, so if the build puts deck.gl in a chunk of its own, nothing
measures it.

**Content security policy.** The production policy (`script-src 'self'`, no
`worker-src`) stays. The production-headers spec runs the map under the
production headers and fails on any CSP violation.

**No WebGL2.** The map area shows "This device cannot draw the map (WebGL2 is
not available)"; the robot list, which is the map's table equivalent, still works.

**Interaction.** deck.gl's controller gives drag to pan, wheel and pinch to
zoom; HTML buttons zoom in, zoom out and fit the map (44 px on touch screens).
Clicking or tapping a marker selects it (deck.gl picking, 44 px pick radius on
touch); Escape clears the selection. The view starts fitted to the grid, or to
the selected robot when the page opened with `?robot=`.

### 8. The page

*   **Route** `/live-map?site=…&robot=…`, nav order 2, label "Live map",
    capability `fleet.view`; hidden without it. The site picker lists the
    person's sites; `robot` selects a robot on open.
*   **Header:** site picker; the Map and version drawn ("Map 2 · v7"); live
    status ("Live", "Reconnecting…", "Live positions are not available on this
    server"); for 24 h after a re-map, "Site re-mapped at hh:mm — robots that
    don't report their map are assumed to be on the new map", where hh:mm is
    the `current_from` of the current Map's first period.
*   **Map area:** Technical Plan §7; legend for the marker states; zoom buttons.
*   **"Robots on this map" list** (the table equivalent): name, StatusChip,
    battery, localization confidence (%, with the word "Low" below 50 %), last
    seen; a checkbox per robot ("Show on map", all on by default); selecting a
    row selects the marker and the reverse. Sorted as the fleet grid: Error,
    Offline, then by name. Status, battery and last seen come from F-10's fleet
    read, which `robot.state` events refresh; position and confidence from the
    positions read and live positions.
*   **"Not on this map" group.** These robots are never drawn. The api sends a
    code; the console shows the sentence. Goal 6 refers to this table; CUJ 4
    and the tests use the sentences word for word:

    | Code | Sentence | When |
    | --- | --- | --- |
    | `no_position_at_site` | No position recorded at this site | No stored position carries this site's id; rows from before F-14a have no site (§3) |
    | `before_first_map` | Position from before this site's first map | The latest position is older than the site's first current period (§6) |
    | `not_localized` | Not localized | The latest position's frame is `unknown` |
    | `gps` | Reports a GPS position | The latest position's frame is `geo` |
    | `replaced_map` | On Map 1, replaced | §6 gives a Map the site has replaced; the console numbers Maps with F-13's `mapLabels()` |
    | `unknown_version` | Reports an unknown map version | §6 rule 1 finds no version with that number |

*   **Popover** for the selected robot: name and StatusChip; x, y (m),
    heading (°); confidence; Map, version and basis (§6); last seen ("10:42 · 4
    min ago", site time zone, 24-hour); "Open robot". Nothing else.
*   **Empty states:** no Map at the site ("No map yet", with a link to Maps for
    people with `maps.manage`); grid pending or failed (the route graph and
    robots are still drawn, over a plain background, with a note); no robots.

**Robot page panel** (`RobotPage.tsx`, replacing the "No map yet" empty state):
the same `MapView` with that robot only, no list, its last-hour path, a
caption with its position and last seen, and "Open in live map"
(`/live-map?site=…&robot=…`). When the robot is not on the site's current Map,
the panel gives the reason from the table above.

**Fleet overview:** a "Live map" link to `/live-map?site=…` for the site shown,
or to `/live-map` when the overview shows all sites; the F-10 test that asserts
it is absent is inverted. `/live-map` without `site` opens the person's first
site by name.

### 9. MapMarkers in the design system

MapMarkers is a style specification, not a drawing component, because deck.gl
draws in WebGL and Tailwind classes don't reach it:

*   `packages/design-system/src/components/map-markers.ts` exports
    `robotMarker(status, { selected, offline, error })`, which returns the shape
    (radius 10 px, wedge, ring widths, dash) and **token names** for fill and
    rings, and `readMapColours(element)`, which turns them into RGBA
    through `getComputedStyle` and re-reads them on a theme change. The Maps
    page's `GridCanvas` uses the same resolver.
*   `tones.ts` gains a `mapMarkerTone` entry: per robot status, the Tailwind
    class of its marker fill (`fill-hf-status-*`), with a comment quoting the
    Robot line of MapMarkers.md, so lint checks it like every other tone; the
    map code derives the CSS variable from the class (`fill-hf-status-x` →
    `--status-x`). This is the only place the reserved colours enter map code.
*   `MapMarkerSwatch`, a small SVG of one marker, is the component the contract's
    stories, axe and contrast checks run on, in every state and both themes; the
    live map's legend uses it.
*   MapMarkers.md gains lines for: the last-hour path (2 px, `text-muted`; the
    selected robot's in `accent`), the "assumed" note, the "Low" confidence
    word, and the props table.
*   Contrast pairs: each `--status-*` marker fill, and the Offline outline,
    against `--map-free`, `--map-unknown` and `--map-obstacle` at 3:1.
    **Build note (P6, 2026-12-23):** no status colour reaches 3:1 against
    `--map-obstacle` in either theme (1.15–2.26:1). By the author's decision,
    every robot marker sits on a halo: a `--map-free` disk 2 px wider than its
    outermost ring, with a 2 px `--map-free` edge around the heading wedge. The
    pairs are the marker colours, the error ring and the accent ring against
    `--map-free` and `--map-unknown`, and the halo against `--map-obstacle`
    (4.39:1 dark, 9.06:1 light). The wedge reaches 6 px past the outermost
    ring, so the heading shows on a selected marker. MapMarkers.md gains the
    line; Maintenance is hollow with a solid outline (CLAUDE.md §20.4).

### 10. Dev fleet

*   The dev map is imported once by hand: a person imports fixture site A
    (`packages/shared/fixtures/maps/site-a/cloud.pcd` and `graph.json`, real
    data, input 5) into the "Dev fleet" site on the console's Maps page.
    `services/api/scripts/dev-fleet.ts`, in scene mode only (not with
    `--robots`, which the end-to-end tests use), reads from the database
    whether that site's current Map has fixture site A's point cloud (the same
    SHA-256). If it has, the script writes the current version to `map.json`
    beside the robot files it already writes
    (`deploy/compose/certs/dev-fleet-out/`), and `dev-fleet.sh` passes `--graph`
    (the fixture's path on the host) and `--map-version` to robot-sim. If not,
    it writes no `map.json`, logs "Import packages/shared/fixtures/maps/site-a
    on the Maps page to see robots move on a map", and the fleet starts without
    `--graph`. The dev fleet needs no sign-in.
*   robot-sim gains `--graph <file>` and `--map-version <n>`. A navigating
    robot walks the graph's edges from node to node (choosing the next
    neighbour at random with a fixed seed per robot; at a dead end it turns
    back along its edge), at a synthetic speed of 0.8 m/s, with heading along
    the edge; it reports the given map version and the graph header's
    `graph_id`, or `""` when the file has none (fixture site A has none).
    The motion is synthetic and labelled so in the scene file's header; the
    graph is real. POIs and zones would be invented map geometry and stay out
    (CLAUDE.md §5.2); a robot's motion is protocol data, which the fixture
    policy allows.
*   Without `--graph`, robot-sim keeps today's motion and sends version 0.

### 11. Observability

*   **api, every 60 s**, one `live.stats` line: positions received, sent,
    skipped for slow sockets; sockets with position requests. The notification
    queue's use stays robot-link's warning (`notify_queue_high`).
*   **positions read**, one line per request: site, robots asked, rows read,
    rows returned, duration; a warning above 1 s.
*   **robot-link:** unchanged (`poses.skipped`, `telemetry.dropped` exist).

### 12. Rollout

Order: migrations (§3, §6) → robot-link → api → console; each step works with
the previous ones. The new column is nullable; an older robot-link leaves it
empty and those rows are not shown. An older api sends a plain `ready`, and the
console shows the map without robot markers (CUJ 6). Rolling back the console
or api needs nothing; the columns and the index stay. Goal 7 holds only with
F-14a's api: after an api rollback, F-10's robot state read is back without the
site filter, as it was before F-14a.

### 13. Documents changed by this design

*   **Backlog:** F-14 becomes F-14a (this design) and F-14b (position history);
    F-14's seed-fixture stub, routes, POIs, zones, alarm table and trail replay
    move to F-14b, F-15 and F-17 as listed under Non-Goals; F-15 and F-17 say
    "add the layer to the live map" instead of "replace the seed fixtures"; F-15
    gains the duty to insert a current period when publishing (§6); F-38 gains "positions carry the loaded
    map version" as an acceptance criterion; F-10's stub list marks the map
    panel as delivered.
*   **ADR-0011:** amendment from F-14a (§2, §4).
*   **ADR-0007:** unchanged (deck.gl stands); the budget override is recorded in
    `bundle-budget.json` with its reason.
*   **MapMarkers.md:** the lines in §9.
*   **CONTRIBUTING.md:** a row for `mapMarkerTone` in the reserved-colour
    table.
*   **Unchanged:** the architecture document.

## Alternatives Considered

Each rejection names where it was decided: the brainstorm (the RFC's [Key
Decisions](RFC-F-14-live-map.md#key-decisions--staging-for-next-steps)), the
drafting decisions F14a-D1–D4, the review decisions F14a-R1–R4 (both under
[Decisions](#decisions)), or a review finding the author accepted ("Rejected in
review", Stages 5–7).

### Scope

#### Seed fixtures for the POI, zone, route and alarm layers

*   **Pros:** the page would look like screen 03 on day one; the backlog asked
    for it.
*   **Cons:** POIs, zones and routes on a real map are physical data; inventing
    them breaks CLAUDE.md's fixture policy (§5.2), and tests would come to
    depend on made-up geometry. F-15 and F-17 would replace them anyway.
*   **Reason for rejection:** Rejected by author (brainstorm): no demo or pilot
    needs these layers before F-15 and F-17 bring their real tables.

#### Pause and Resume in the robot popover (screen 03)

*   **Pros:** one click fewer for an operator who spots a problem on the map.
*   **Cons:** a second place that sends commands is a second place to get role
    checks, confirmations and the Stop hint wrong; a click on a crowded map can
    hit the wrong robot.
*   **Reason for rejection:** Rejected by author (brainstorm): commands stay on
    the robot page; the popover's "Open robot" is one click away from them.

#### One F-14 with history included

*   **Pros:** one design, one review, the whole of screen 03's time features at
    once.
*   **Cons:** history adds a past-period read with thinning, periods crossing a
    re-map, a time slider with its accessibility, and URL state: about as much
    again as the live map. Most of the brainstorm review's blocking findings
    were in that half (RFC, Analysis).
*   **Reason for rejection:** Rejected by author (brainstorm): split into F-14a
    (this design) and F-14b, designed after F-14a ships.

#### A separate history page

*   **Pros:** the live map page would not need a Live/History switch.
*   **Cons:** it would repeat the map, the robot list, the filter and the
    controls.
*   **Reason for rejection:** Rejected by author (brainstorm): F-14b adds a
    Live/History switch to this page instead.

### Drawing library (F14a-D1)

#### Plain canvas for viewing, deck.gl kept for the editor

*   **Pros:** no new dependency; within the 100 KiB budget; easy to test.
*   **Cons:** two ways to draw a map once F-15 arrives; anything the shared view
    gains is done twice, or the live map moves to deck.gl later.
*   **Reason for rejection:** Rejected by author (F14a-D1): F-15 and F-16 (the
    route planner) share this canvas (D-24); building on deck.gl now avoids a
    second renderer or a rewrite.

#### Plain canvas everywhere, deck.gl removed from ADR-0007

*   **Pros:** one renderer, smallest bundles, no WebGL.
*   **Cons:** F-15 would hand-build drawing, vertex editing and snapping that
    deck.gl's layers provide.
*   **Reason for rejection:** Rejected by author (F14a-D1): it moves that work
    into F-15 and needs a new ADR to replace an accepted one, to save about
    252 KiB on a page loaded only when a map is shown.

### Site of a stored position (F14a-D2)

#### Rebuild each robot's site periods from the move audit records

*   **Pros:** exact to the move; covers the 90 days already stored, so F-14b
    would have full history at once.
*   **Cons:** every positions read queries the audit chain, which is not a query
    source; a move without an audit row would put positions under the wrong
    site with no trace.
*   **Reason for rejection:** Rejected by author (F14a-D2): a site column written
    by robot-link is checked in the query; history starts at
    F-14a's release.

#### Accept the gap

*   **Pros:** no work.
*   **Cons:** a user limited to site T would see where a robot moved in from
    site S had been, against site-limited roles (CLAUDE.md §6).
*   **Reason for rejection:** Rejected by author (F14a-D2): roles can be limited
    to sites, and positions are the site's operational data.

### Position messages (F14a-D3)

#### A `positions: true` flag on the site subscription

*   **Pros:** the smallest api change; reuses the subscription's checks.
*   **Cons:** the robot page receives every robot's positions to draw one; the
    console must count flagged and unflagged subscriptions per site on one
    socket.
*   **Reason for rejection:** Rejected by author (F14a-D3): separate messages
    with an optional robot list let the robot page ask for one robot.

#### A subscription per robot

*   **Pros:** precise; matches "subscribed per site or robot" (CLAUDE.md §16).
*   **Cons:** up to 20 subscriptions for one map, re-checked against each
    robot's current site; a moved robot needs a path the hub doesn't have.
*   **Reason for rejection:** Rejected by author (F14a-D3): a site's position
    request with an optional list gives the robot page one robot without
    per-robot permission checks.

#### The api answers unknown messages with a refusal instead of closing

*   **Pros:** a later protocol change would not need a feature list.
*   **Cons:** it cannot help an api that is already deployed, which is the case
    that matters (CUJ 6).
*   **Reason for rejection:** Rejected by author (F14a-D3): the `features` list in
    `ready` protects both upgrade orders; a refusal adds nothing for F-14a.

### Path breaks (F14a-D4)

#### Break after any gap over 5 s

*   **Pros:** a straight segment never stands for more than 5 s of movement.
*   **Cons:** on 4G, or with a robot that reports only while moving, the line
    falls into pieces.
*   **Reason for rejection:** Rejected by author (F14a-D4): paths of robots on
    4G would be unreadable.

#### Break only after gaps over 30 s

*   **Pros:** the line stays whole through short link drops.
*   **Cons:** a robot that moved during a 10–30 s gap is drawn as a straight
    segment through corners or walls.
*   **Reason for rejection:** Rejected by author (F14a-D4): the jump test keeps
    short gaps joined only when the robot could have travelled that straight
    line.

### Review decisions (F14a-R1–R4)

#### Derive "current at a time" from `created_at`

*   **Pros:** no migration.
*   **Cons:** F-13 stores the current pointers instead of deriving them, because
    F-15's drafts will create versions that are not current at creation.
*   **Reason for rejection:** Rejected by author (F14a-R1): F-15's drafts would
    make the derived time wrong.

#### A standing-still filter on the positions read

*   **Pros:** fewer points for robots that stand still.
*   **Cons:** "compared with the last kept point" cannot be written with plain
    window functions, and the filter's keep-alive met the 30 s break, so
    thinned points looked like missing data.
*   **Reason for rejection:** Rejected by author (F14a-R2): 2-second buckets
    bound the size without either problem.

#### A per-socket 500 ms gate with a 250 ms timer

*   **Pros:** a page never receives more than 2 positions per robot per second.
*   **Cons:** per-socket state and a timer for a rate the default install (1 per
    second) never reaches; held positions could wait without limit on a slow
    socket.
*   **Reason for rejection:** Rejected by author (F14a-R3): pages take the
    install's rate, and slow sockets skip positions.

#### Search for the latest position without an index

*   **Pros:** no index cost on inserts.
*   **Cons:** for a robot with no position at this site, the search walks every
    stored position of that robot (up to 90 days at 1 per second) on every page
    load.
*   **Reason for rejection:** Rejected by author (F14a-R4): the search would walk
    up to 90 days of positions on every page load.

### Smaller choices

#### The map rule in SQL as well as in the console

*   **Pros:** the positions read could filter by Map in the database.
*   **Cons:** two implementations of one rule, kept in step only by tests.
*   **Reason for rejection:** Rejected in review (Stage 5 or 7 finding): one shared function (§6); the
    api reads the site's hour and filters in TypeScript, at most 1,800 points
    per robot.

#### The api stamps the Map on every live position

*   **Pros:** the console would hold no version list.
*   **Cons:** the api would cache every watched site's versions and keep them in
    step; the console already reads them for the header.
*   **Reason for rejection:** Rejected in review (Stage 5 or 7 finding): the console applies the shared
    function and re-reads the versions on `site.maps.changed`.

#### Extend F-10's robot state read instead of a new read

*   **Pros:** no new endpoint.
*   **Cons:** it reads one robot; the live map needs every robot's hour at once.
*   **Reason for rejection:** Rejected in review (Stage 5 or 7 finding): the state read gains only the
    site filter (§3).

#### MapMarkers as a drawing component

*   **Pros:** one component for the legend and the map.
*   **Cons:** deck.gl draws in WebGL; a React component cannot draw its markers.
*   **Reason for rejection:** Rejected in review (Stage 5 or 7 finding): a style specification shared
    by deck.gl and an SVG swatch (§9).

#### Show a robot from a replaced Map on the current one

*   **Pros:** no robot disappears from the drawing.
*   **Cons:** a different coordinate frame; it would be drawn in the wrong place.
*   **Reason for rejection:** Rejected by author (brainstorm): it is listed in
    "Not on this map" with the reason.

#### Send positions to every page watching the site

*   **Pros:** no protocol change.
*   **Cons:** ADR-0011's F-10 amendment says positions go only to the pages
    that show them; the fleet overview would get positions it never draws.
*   **Reason for rejection:** Rejected by author (brainstorm): contradicts an
    accepted decision.

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security and privacy.** Positions reach only sockets with a granted site
    subscription and an explicit position request (§2); every read of stored
    positions checks `fleet.view` at the site and returns only positions
    recorded at that site (§3, §5). Positions identify robots. During a guide
    run a guide robot's position implies where its guest is; positions are
    stored without the guest's identity, and the live map shows no guide
    request. Reads are not audited, as other reads.
*   **Performance.** Position on screen ≤ 5 s after the robot reports it
    (NFR-02), measured end to end with the dev fleet. The positions read: p95
    under 500 ms for 20 robots and one hour, measured once and recorded in the
    PR. The map view chunk within its
    override; first load unchanged.
*   **Rollout and rollback.** §12. Forward-only migrations; nullable columns; the
    `features` list guards mixed versions.

## Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| deck.gl cannot start under the production content security policy, or on a tablet without WebGL2 | No loaders or URLs handed to deck.gl (§7); the production-headers spec; the WebGL2 check on the pilot's tablet before the console work (P1); a no-WebGL2 message with the list still usable |
| Robots that send version 0 (all real robots before F-38) are assumed to be on the current Map; after a re-map an un-updated robot is drawn on the new Map in the wrong place | Each such robot is labelled "assumed"; the header notice for 24 h after a re-map; accepted until F-38 |
| F-15's publishing does not insert a current period | F-15's backlog entry gains the duty; the case table covers versions made current after creation |
| A wrong stand-in speed breaks or joins paths wrongly | `max_speed_mps` replaces the 2.0 m/s stand-in once input 4 fills it; the stand-in is one named constant, and a wrong value only changes where a line breaks, never where a robot is drawn |
| The pose channel stalls the api's listener | Routing looks only at a site's position sockets; the measurement in §4; robot-link's `notify_queue_high` warning |
| Positions taken between a move and robot-link's reload carry the old site | `robot.moved` makes the window about a second; 30 s at most if the event is missed (§3) |
| The extra index slows position inserts, or its build blocks them | Built one chunk at a time (§3); insert p99 at 200 robots × 1 Hz stays within 20 % of the time without the index, measured once and recorded in the PR |
| The dev site has no fixture map | The fleet starts without `--graph` and logs how to import it (§10) |

## Future Improvements

*   **F-14b Position history:** past periods, thinned paths, a time slider,
    periods crossing a re-map, sharable links.
*   **Stop markers:** mark where a robot stood still longer than N seconds, with
    how long.
*   **Smoothing** between positions in the browser, if 1 Hz movement reads as
    jumpy.
*   **"Not moving while navigating"** flag in the list.
*   **Labels of named route nodes** on the map.
*   **Listening on the position channel only while a page asks for positions.**

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Eight phases, each a commit. Every phase passes `pnpm lint`, `pnpm typecheck`,
`pnpm test` and `pnpm check:docs`; the gates below add what each phase needs.
Dependencies: P2 after P1; P3 after P2; P4 after P1; P5 after P2, P3 and P4
(its tests use P4's case table); P6 after P1; P7 after P3, P5, P6 and P1's
WebGL2 check; P8 after P7.

### Phase P1: documents, contracts and the WebGL2 check

Gate: `pnpm check:docs`.

#### 1. `docs/backlog.md` (Modify)

*   **Proposed Changes:** replace "F-14 Live map" with **F-14a Live map — Full —
    designing** (this design's goals as its bullets, `Design:` link) and **F-14b
    Position history — Full — todo** (past periods, time slider, periods
    crossing a re-map, sharable links; depends on F-14a). Remove the
    seed-fixture stub. F-15: "Live map (F-14a) gains the POI and zone layers from
    real map data", plus "publishing inserts a row into `app.site_map_periods`
    when it changes the current version (F-14a Technical Plan §6)". F-17: "Live
    map (F-14a) gains the route layer". F-38: "positions carry the loaded map
    version (`map_version`), so the live map uses the reported map (F-14a §6)".
    F-10's stub line: the map panel is delivered by F-14a. Stale references:
    line 183's "trail replay (F-14)" becomes F-14b, line 199's "until F-14"
    becomes F-14a, and F-19's "Depends on: F-14" (line 333) becomes F-14a.

#### 2. `docs/adr/0011-live-events-listen-notify.md` (Modify)

*   **Proposed Changes:** "## Amendment from F-14a (2026-12-23)": the api listens
    on `hf_live_pose` again and on `hf_live_site`, the channel of a new `site`
    event family; positions go only to sockets that sent `positions` for a site
    they are subscribed to (optional robot list), answered `positions` or
    `positions-refused`; `ready` carries `features`; while a socket has over
    256 KiB unsent, positions for it are skipped; positions never close a
    socket, other events keep the 1 MiB rule; `site.maps.changed` on
    `hf_live_site`; `robot.moved` on `hf_live_robot`, published once per site,
    which robot-link uses to reload its cache.

#### 3. `docs/design-system/components/MapMarkers.md` (Modify)

*   **Proposed Changes:** lines for the last-hour path (2 px `text-muted`, the
    selected robot's `accent`, broken at gaps), the "assumed" note and the "Low"
    confidence word; a props table for `robotMarker` and `MapMarkerSwatch`;
    keyboard: markers are reached through the list, Escape clears the selection.

#### 4. `docs/design-system/CONTRIBUTING.md` (Modify)

*   **Proposed Changes:** a row for `mapMarkerTone` in the reserved-colour
    table, citing MapMarkers.md's Robot line.

#### 5. `docs/designs/F-14a-live-map.md`, `docs/designs/RFC-F-14-live-map.md` (Modify)

*   **Proposed Changes:** the design is already "Approved" (2026-12-23);
    §13 already lists CONTRIBUTING.md as changed; the RFC keeps its note on
    F14a-D1–D4.

#### 6. WebGL2 check on the pilot's tablet (no file)

*   **Proposed Changes:** the author opens a probe page (deck.gl 9.4.3 with
    `BitmapLayer`, `LineLayer`, `PathLayer`, `ScatterplotLayer` and
    `SolidPolygonLayer`; not committed) on the pilot's tablet model and records
    model, browser and result in the P1 commit message. If it fails, P7 does not
    start and the author decides F14a-D1 again.

### Phase P2: database, robot-link and the live events

Gate: `pnpm test:db`, `pnpm test:link`, `pnpm check:migrations`,
`pnpm check:audit-migrations`, `pnpm check:live`.

#### 7. `db/migrations/20261230100000_live_map.sql` (Create)

*   **Proposed Changes:** in the usual `SET LOCAL ROLE humanagi_owner` …
    `RESET ROLE` block:
    *   `ALTER TABLE app.telemetry_samples ADD COLUMN site_id uuid NULL`, with the
        comment "the site the robot was at when the sample was taken (F-14a);
        null before F-14a".
    *   `CREATE TABLE app.site_map_periods (tenant_id uuid NOT NULL, site_id uuid
        NOT NULL, map_id uuid NOT NULL, version_id uuid NOT NULL, number integer
        NOT NULL, current_from timestamptz NOT NULL, PRIMARY KEY (tenant_id,
        site_id, current_from, number))`; foreign keys `(tenant_id, site_id)
        → app.sites`, `(tenant_id, map_id) → app.maps` and `(tenant_id,
        version_id) → app.map_versions`; row-level security with the
        `tenant_isolation` policy for `humanagi_tenant_rw`, `humanagi_owner` and
        `humanagi_worker_rw`;
        `SELECT, INSERT` grants to `humanagi_tenant_rw` and `humanagi_worker_rw`,
        and the trigger `site_map_periods_append_only` calling
        `app.maps_append_only()`.
    *   `CREATE OR REPLACE FUNCTION app.map_import_commit`: the body of
        `20261226100000_maps.sql` copied verbatim with its `-- audit-reviewed:`
        markers, plus, just before `RETURN v_number` (not on the failed-check or
        already-committed returns): an `INSERT INTO app.site_map_periods` for
        the new version with `current_from = now()`, and `PERFORM
        pg_notify('hf_live_site', jsonb_build_object('v', 1, 'type',
        'site.maps.changed', 'tenantId', <tenant>, 'siteId', <site>, 'at',
        to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))::text)`.
    *   Data step after `RESET ROLE`, run as the migration login, following the
        data steps in `20261213000100_tenancy.sql`: `INSERT INTO
        app.site_map_periods SELECT tenant_id, site_id, map_id, id, number,
        created_at FROM app.map_versions`.

#### 8. `db/migrations/20261230100100_telemetry_site_index.sql` (Create)

*   **Proposed Changes:** marked `-- migrate:up transaction:false`; the file is
    the single statement `CREATE INDEX telemetry_samples_site_latest ON
    app.telemetry_samples (tenant_id, robot_id, site_id, time DESC) WITH
    (timescaledb.transaction_per_chunk);`, because a file of several statements
    runs as one implicit transaction, which `transaction_per_chunk` refuses. A
    header comment says why there is no role switch: an index belongs to its
    table's owner, and the catalog check skips indexes. If dbmate or
    `check:migrations` still rejects it, P2 stops and the author chooses between
    a plain `CREATE INDEX` in a maintenance window and another approach.

#### 9. `services/api/src/db/maps.ts`, `services/api/src/routes/maps.ts`, `services/api/src/routes/map-schemas.ts` (Modify); `services/api/openapi/v1.json` (Regenerate)

*   **Proposed Changes:** `makeCurrent` inserts the period row for the version
    it creates, with `current_from = now()`; a new `sitePeriods(q, siteId)` in
    `db/maps.ts` (reused by P5) returns the site's periods ordered by
    `current_from` ascending; the maps read gains a top-level `periods:
    [{number, mapId, currentFrom}]` (ISO 8601 times) beside `currentMapId` and
    `maps`; the route options gain `bus: LiveBus`, and the make-current handler
    publishes `site.maps.changed` with `bus.publish(event, q)` in its
    transaction; `v1.json` regenerated with `pnpm --filter @humanagi/api
    openapi:update`, so P2's `pnpm test` passes.

#### 10. `services/api/src/server.ts` (Modify)

*   **Proposed Changes:** pass `bus` to `mapRoutes`.

#### 11. `packages/shared/src/live/events.ts`, `schema.ts`, `schema.test.ts`, `schema/live-event.schema.json` (Modify; the JSON regenerated with `UPDATE_SCHEMAS=1`)

*   **Proposed Changes:** event family `site` with channel `hf_live_site`;
    types `site.maps.changed` (standard fields: `tenantId`, `siteId`, `at`) and
    `robot.moved` (standard fields plus `robotId`), both in `LIVE_EVENT_TYPES`
    and the strict schema union; `encodeLiveEvent` rejects `robot.moved`
    without `robotId`, as `schema.ts` does for other robot events.

#### 12. `services/api/src/routes/robots.ts` (Modify)

*   **Proposed Changes:** the move route publishes `robot.moved` twice in its
    transaction, once with the old site and once with the new.

#### 13. `services/robot-link/src/live-events.ts`, `live-events.test.ts` (Create); `services/robot-link/src/main.ts` (Modify)

*   **Proposed Changes:** the handler `main.ts` passes to the bus moves into
    `live-events.ts` as `liveEventHandler({ cache, commands })`, returning the
    event handler and the gap callback: it calls `commands.wake` on
    `robot.command.queued` (as today), `cache.reloadSoon()` on
    `robot.certificate.changed` and on `robot.moved`, and `cache.reloadSoon()`
    on a gap (as today); the test covers all four and an unrelated event.

#### 14. `packages/db/src/robot-link.ts`, `packages/db/src/robot-link.test.ts` (Modify)

*   **Proposed Changes:** `TelemetryRow` gains `siteId: string`;
    `TELEMETRY_SQL` gains `site_id` and a `$17::uuid[]` unnest column;
    `writeTelemetry` builds the array; the test's rows carry `siteId`.

#### 15. `services/robot-link/src/telemetry.ts`, `telemetry.test.ts` (Modify)

*   **Proposed Changes:** `telemetryRow` takes the site; the sampler loop passes
    `c.siteId`; tests: the row carries the connection's site, and after `moveTo`
    the next row carries the new site.

#### 16. Tests and fixtures (Modify)

*   `services/api/test/db/telemetry.int.test.ts`: the insert stores `site_id`.
*   `services/api/test/db/maps.int.test.ts`: an import commit and a make-current
    each insert one period row; invariant: every `map_versions` row has exactly
    one period with `current_from = created_at`, or a later one for a version
    made current again; the periods table refuses UPDATE and DELETE.
*   `services/api/src/routes/maps.test.ts`: make-current publishes
    `site.maps.changed`; the maps read returns `periods`.
*   `services/api/test/robots/robots.int.test.ts`: the move route publishes
    `robot.moved` once per site.
*   `services/api/test/db/fixtures/synthetic/tenants.ts`: `seedTelemetry` writes
    `site_id`; `rowBuilders.site_map_periods`; `seedMaps` inserts one period row
    per seeded version.
*   `services/api/test/db/catalog.int.test.ts`: `site_map_periods` joins
    `WORKER_TABLES`.
*   `services/api/test/db/cross-tenant.int.test.ts`: `KEY.site_map_periods =
    "version_id"`; the table in `NO_UPDATE` and `NO_DELETE`.

### Phase P3: api live connection

Gate: as every phase.

#### 17. `services/api/src/live/protocol.ts` (Modify)

*   **Proposed Changes:** `ClientMessageSchema` gains `positions` (site,
    optional `robots`: 1–50 unique uuids) and `positions-off` (site);
    `ServerMessage` gains `{type:"ready", features}`, `{type:"positions",
    site}` and `{type:"positions-refused", site, reason:"not-subscribed"}`.

#### 18. `services/api/src/live/hub.ts` (Modify)

*   **Proposed Changes:** `LiveSocket.positions: Map<siteId, Set<robotId> |
    "all">`; a per-site index of sockets with a position request; `route()`
    sends `robot.pose` only to that index's sockets that match the tenant, have
    the site in `sites` and list the robot or "all"; other events as today;
    `route()` serialises each event once; a `robot.pose` is skipped for a socket
    whose `bufferedAmount` is over 256 KiB; `setPositions`, `clearPositions`;
    removing a site from `sites` and `remove(socket)` both delete the socket's
    position requests and index entries; counters for `live.stats` (positions
    received, sent, skipped for slow sockets; sockets with a request).

#### 19. `services/api/src/live/route.ts` (Modify)

*   **Proposed Changes:** `ready` sends `features: ["positions"]`. If the site
    is not among the socket's granted sites, `positions` is answered
    `positions-refused`; otherwise the route calls `hub.setPositions` and
    answers `positions`. `positions-off` calls `hub.clearPositions`;
    unsubscribe and revocation clear positions. The `liveRoutes` factory starts
    one 60 s timer that logs `live.stats` from the hub's counters and stops it
    when the server closes.

#### 20. `services/api/src/live/channels.ts`, `channels.test.ts` (Modify)

*   **Proposed Changes:** include every channel of `LIVE_CHANNELS`
    (`hf_live_pose` and `hf_live_site` included); header comment: "F-14a: the api
    listens on every channel; positions go only to sockets that asked for them
    (hub.ts)". The test asserts that every channel is listened to.

#### 21. `services/api/src/live/hub.test.ts`, `route.test.ts` (Modify)

*   **Proposed Changes:**
    *   `hub.test.ts`: a site subscription alone receives no `robot.pose`; a
        request for "all" receives every robot's, a list only those; another
        tenant's or another site's positions are never sent; after
        `clearPositions` or the site's removal no `robot.pose` reaches the
        socket; a removed socket leaves the index; a slow socket (fake
        `bufferedAmount` > 256 KiB) gets no positions and stays open, while a
        non-position event over 1 MiB still closes it.
    *   `route.test.ts`: `ready` carries `features`; `positions` before
        `subscribed` gets `positions-refused` and the pending subscribe is
        unaffected; after a revocation or unsubscribe is processed, no
        `robot.pose` is sent; a list of 51 robots fails the schema (4400), which
        the console never sends (item 38).

#### 22. `services/api/src/index.ts` (Modify)

*   **Proposed Changes:** the header comment no longer says positions are left
    out.

### Phase P4: shared rules

Gate: as every phase.

#### 23. `packages/shared/src/maps/path.ts`, `path.test.ts` (Create)

*   **Proposed Changes:** `pathBreaks(points, topSpeedMps)` returning the runs
    (Technical Plan §5, F14a-D4); `STAND_IN_TOP_SPEED_MPS = 2.0` with the comment
    "input 4 not received; the positions read's topSpeedMps replaces this when
    robot_models.max_speed_mps is filled"; tests: points exactly 30 s apart stay
    joined, 31 s apart break; a 10 s gap with a 10 m move stays joined; a 10 s
    gap with a 40 m move breaks.

#### 24. `packages/shared/src/maps/map-rule.ts`, `map-rule.test.ts` (Create); `packages/shared/fixtures/synthetic/maps/map-rule-cases.json` (Create)

*   **Proposed Changes:** `mapOfPosition(periods, position)` (Technical Plan §6): periods as
    `{number, mapId, currentFrom}`; returns `{mapId, version, basis}` or a
    reason code (`unknown_version`, `before_first_map`); the case table
    (synthetic period lists, with the `fixtures/synthetic/` header): reported
    version, assumed version, a re-map in the hour, a version made current
    again, a number the site does not have, a position before the first period
    (`before_first_map`).

#### 25. `packages/shared/package.json`, `eslint.config.js` (Modify)

*   **Proposed Changes:** exports `./maps/path` and `./maps/map-rule`, both
    browser-safe; neither imports `maps/index.ts` (server-only, ajv), and
    `index.ts` does not re-export them; `eslint.config.js` adds both files to
    its browser-safe list, as for `maps/pcd-header.ts`.

### Phase P5: positions read and the state read's site filter

Gate: `pnpm test:db`.

#### 26. `services/api/src/db/live-map.ts` (Create)

*   **Proposed Changes:** reuses `sitePeriods` (item 9); `positions(q, {siteId,
    robots})`: per robot, `topSpeedMps` from its model, `latest` (the newest
    sample with `site_id = siteId`, shaped to use `telemetry_samples_site_latest`)
    and the last hour's
    samples at the site with `frame = 'map'`, the last per `time_bucket('2 s')`,
    rounded as Technical Plan §5 says.

#### 27. `services/api/src/routes/live-map.ts`, `live-map-schemas.ts` (Create)

*   **Proposed Changes:** `GET /v1/sites/:siteId/live-map/positions`;
    `fleet.view` at site; `audit: "none"`; `robots` required, comma-separated
    (`?robots=a,b`), schema a string of 1–50 uuids; applies
    `mapOfPosition` to `latest` and the points, keeps the points on `mapId`,
    sets `onMap`, `reason` and `reasonMapId`; request and response JSON Schemas
    (Technical Plan §5), `reason` an enum of Technical Plan §8's codes; OpenAPI description states the
    one-response exception; one log line per request (Technical Plan §11).

#### 28. `services/api/src/plugins/problem.ts` (Modify)

*   **Proposed Changes:** `PROBLEM_TYPES` gains `too-many-robots` (400, "Too many
    robots") and `unknown-map` (404, "Unknown map").

#### 28a. `services/api/src/server.ts` (Modify)

*   **Proposed Changes:** register `liveMapRoutes`.

#### 29. `services/api/src/robots/store.ts` (Modify)

*   **Proposed Changes:** `robotState`'s latest-sample lookup adds
    `s.site_id = $2`.

#### 30. `services/api/openapi/v1.json` (Regenerate)

*   **Proposed Changes:** `pnpm --filter @humanagi/api openapi:update`, again,
    for the positions route.

#### 31. Tests: `services/api/src/routes/live-map.test.ts` (Create), `services/api/test/db/live-map.int.test.ts` (Create), `services/api/test/robots/robots.int.test.ts` (Modify), `services/api/test/db/cross-tenant.int.test.ts` (Modify)

*   **Proposed Changes:** schema and error cases (`too-many-robots`,
    `unknown-map`); 2-second buckets and rounding; rows with `site_id` null
    never returned; P4's case table run through the route against database
    rows; **cross-tenant**: another tenant's robot ids return nothing, on seeds
    that carry `site_id`; **same tenant, other site** (CUJ 5): for a robot moved
    S → T, neither the positions read nor the robot state read returns samples
    recorded at S to a person limited to T; the state-read test's inserts carry
    `site_id`.

### Phase P6: design system

Gate: `pnpm test:e2e` (stories, axe in both themes).

#### 32. `packages/design-system/src/styles/theme.css` (Modify)

*   **Proposed Changes:** theme colours `hf-map-free`, `hf-map-unknown`,
    `hf-map-obstacle` from the `--map-*` tokens, so the contrast checks can name
    them.

#### 33. `packages/design-system/src/reserved/tones.ts` (Modify)

*   **Proposed Changes:** `mapMarkerTone: Record<RobotStatus, { fillClass }>`,
    values Tailwind classes (`fill-hf-status-navigating` …) so lint checks them,
    with a comment quoting the Robot line of MapMarkers.md.

#### 34. `packages/design-system/src/components/map-markers.ts` (Create)

*   **Proposed Changes:** `robotMarker(status, state)` (shape and classes from
    `mapMarkerTone`); `readMapColours(element)` (the CSS variable derived from
    each class, `fill-hf-status-x` → `--status-x`, read as RGBA through
    `getComputedStyle`); the path styles of
    MapMarkers.md (2 px `text-muted`, selected `accent`).

#### 35. `packages/design-system/src/components/MapMarkerSwatch.tsx`, `.stories.tsx` (Create)

*   **Proposed Changes:** an SVG marker for every status × selected × offline ×
    error, used by the legend; stories with axe in both themes.

#### 36. `packages/design-system/test/contrast-pairs.ts`, `colour-coverage.test.ts`, `src/index.ts` (Modify)

*   **Proposed Changes:** marker fills and the Offline outline against
    `hf-map-free`, `hf-map-unknown` and `hf-map-obstacle` at 3:1 (as built: the
    halo against `hf-map-obstacle`, Technical Plan §9's build note); the coverage
    test asserts every `RobotStatus` has a `mapMarkerTone` entry whose class
    names an existing `--status-*` token; `src/index.ts` exports `robotMarker`,
    `readMapColours`, `MapMarkerSwatch` and `mapMarkerTone`.

### Phase P7: console

Gate: `pnpm test:e2e`, `pnpm --filter @humanagi/console build`,
`pnpm --filter @humanagi/console check:budget`.

#### 37. `apps/console/package.json`, `pnpm-workspace.yaml` (Modify); `pnpm-lock.yaml` (Regenerate)

*   **Proposed Changes:** `@deck.gl/core` and `@deck.gl/layers` 9.4.3 in the
    catalog.

#### 38. `apps/console/src/shell/live.ts`, `live.test.ts`, `LiveProvider.tsx`, `LiveProvider.test.tsx` (Modify); `apps/console/src/test/fake-live.ts` (Modify)

*   **`live.ts`** (tested in `live.test.ts`):
    *   `LiveClientLike` gains `positions(siteId, robots: string[] | "all",
        onPose): () => void` and `features(): string[]`.
    *   `positions()` also watches the site and releases the watch with it.
    *   Per site the client sends the union of the pages' robot lists, or
        "all" if any page asks for all or the union would pass 50 (test: 51
        robots → "all"); it sends it after that site's `subscribed`, after
        every reconnect, after `revoked` followed by `subscribed`, and whenever
        the union changes; `positions-off` on the last release.
    *   Each `onPose` receives only its page's robots.
    *   `features()` is `[]` before `ready` and after a close.
    *   `positions-refused` is logged once per site per connection and never
        treated as a subscribe answer.
    *   `robot.pose`, parsed by `parseLiveEventClient`, goes to the `onPose`
        handlers and never to query invalidation; `site.maps.changed` and
        `robot.moved` are kept by the parser.
*   **`LiveProvider.tsx`** (tested in `LiveProvider.test.tsx`):
    *   Hooks `useLivePositions(siteId, robots: string[] | "all", onPose)` and
        `useLiveFeatures(): string[]`.
    *   A positions request made before the client exists is held and replayed,
        as `watch` is with `counts` and `releases`.
    *   Exported keys: `mapsKey(siteId) = ["maps", siteId]`,
        `mapVersionKey(siteId, n) = ["map-version", siteId, n]`,
        `positionsKey(siteId, mapId) = ["live-map-positions", siteId, mapId]`;
        an equality test pins them.
    *   `SITE_RELOAD_KEYS` gains the prefix `["live-map-positions", siteId]`,
        which matches every `mapId`, so a reconnect re-reads positions.
    *   `site.maps.changed` invalidates `["maps", siteId]` and the positions
        prefix; `robot.moved` invalidates the site's fleet key and the positions
        prefix.
*   **`fake-live.ts`:** `positions`, pose delivery to the registered handlers,
    and a features setter.

#### 39. `apps/console/src/pages/maps/maps-api.ts`, `MapsPage.tsx` (Modify)

*   **Proposed Changes:** `maps-api.ts` gains the positions read (splitting the
    robots into requests of 50), the `periods` field, and a call for F-13's
    existing graph endpoint (`GET /v1/sites/{siteId}/map-versions/{n}/graph`); `mapLabels()` moves here from `MapsPage.tsx`, which
    imports it and adopts the shell's query keys.

#### 40. `apps/console/src/map/pose-store.ts`, `grid-image.ts`, `MapView.tsx`, `MapView.lazy.ts` and their tests (Create)

*   **`pose-store.ts`** (robot → latest pose and last-hour points; filled from
    the positions read, live positions appended by Technical Plan §1's rule,
    trimmed to one hour, replaced by a full read when its query reloads; read
    with `useSyncExternalStore`; empty with an older api). `pose-store.test.ts`:
    drops live points not newer than the read's last point; trims points older
    than an hour; a full read replaces what it holds.
*   **`grid-image.ts`** (fetch once, decode, keep codes, recolour per theme with
    `readMapColours`, downsample to `MAX_TEXTURE_SIZE`). `grid-image.test.ts`:
    recolours both themes from the same codes without a second fetch;
    downsamples to a fake `MAX_TEXTURE_SIZE` by an integer factor.
*   **`MapView.tsx`** (the deck.gl view, Technical Plan §7; HTML label, popover
    slot, zoom buttons, WebGL2 check) and **`MapView.lazy.ts`** (the
    `import()` wrapper). `MapView.test.tsx`, with deck.gl mocked: the
    no-WebGL2 message; zoom buttons reachable by keyboard; Escape clears the
    selection.

#### 41. `apps/console/src/pages/live-map/LiveMapPage.tsx`, `RobotList.tsx`, `RobotPopover.tsx` and their tests (Create)

*   **`LiveMapPage.tsx`** (Technical Plan §8: header with the Map label, live
    status and the re-map notice; site picker; `MapView` asking for "all";
    `RobotList`; popover; empty states; URL `site` and `robot`).
    `LiveMapPage.test.tsx`, both themes with axe: `?robot=` selects the robot;
    the re-map notice shows within 24 h of the current Map's first
    `currentFrom` and not after; "Live positions are not available on this
    server" when `features()` lacks "positions"; "No map yet" with no Map;
    without `site`, the person's first site by name.
*   **`RobotList.tsx`** (list, checkboxes, "Low" confidence, the "Not on this
    map" sentences). `RobotList.test.tsx`: every reason code shows its Technical Plan §8
    sentence; "Low" below 50 %; unchecking a robot hides its marker.
*   **`RobotPopover.tsx`**. `RobotPopover.test.tsx`: x, y, heading, confidence,
    Map label and basis, last seen in the site's time zone; "Open robot" is a
    link.

#### 42. `apps/console/src/features.ts`, `features.test.ts` (Modify)

*   **Proposed Changes:** the Live map feature at nav order 2, `/live-map`,
    `fleet.view`, Lucide `radar` icon (Maps already uses `map`); the test's
    feature list gains it.

#### 43. `apps/console/src/pages/robot/RobotPage.tsx`, `RobotPage.test.tsx` (Modify)

*   **Proposed Changes:** the map panel (Technical Plan §8), asking for its one
    robot. The test's assertion of the description "The live map arrives with
    the site's map." is replaced by four states: the robot drawn with its path;
    not on this map, with the sentence; no Map at the site; live positions not
    available.

#### 44. `apps/console/src/pages/fleet/FleetPage.tsx`, `FleetPage.test.tsx` (Modify)

*   **Proposed Changes:** the "Live map" link (`/live-map?site=…`, or `/live-map`
    with all sites shown); the absence test inverted.

#### 45. `apps/console/src/pages/maps/GridCanvas.tsx`, `GridCanvas.test.tsx` (Modify)

*   **Proposed Changes:** use `grid-image.ts`'s decode and recolour and the
    design system's `readMapColours`, replacing `mapColours` and `rgbOf`.

#### 46. `apps/console/scripts/check-bundle-budget.ts`, its test, `apps/console/bundle-budget.json` (Modify)

*   **Proposed Changes:** measure each lazy chunk with the chunks it imports that
    are not in the first load, each counted once; override for
    `src/map/MapView.tsx`: 280 KiB gzip and 1,000 KiB raw, reason "deck.gl,
    decided in F-14a (F14a-D1)". P7 re-measures every existing route with the
    changed script and records the figures in the commit; a route over budget
    stops P7 for the author.

### Phase P8: dev fleet and end-to-end

Gate: `pnpm test:link`, CI jobs `console-stack` (fleet part) and
`console-image`.

#### 47. `packages/robot-sim/src/graph-walk.ts`, `graph-walk.test.ts` (Create)

*   **Proposed Changes:** load an F-13 pose graph (`graph.json`); walk edges at a
    given speed with a seeded choice of neighbour, turning back at a dead end;
    position and heading at a time.

#### 48. `packages/robot-sim/src/robot.ts`, `cli.ts`, `fleet.ts`, `robot.test.ts` (Modify)

*   **Proposed Changes:** `--graph` and `--map-version`, given together (one
    without the other is a usage error); `pose()` takes positions from
    `graph-walk` while navigating; positions and mission progress report the
    given version and the graph header's `graph_id`, or `""` when the file has
    none; the matching `SimRobotOptions` fields are `graph` and `mapVersion`;
    without the flags, today's motion, version 0 and `graphId: "sim-graph"`;
    `readScene` in `fleet.ts` parses the scene's `walk` section.

#### 49. `services/api/test/link/telemetry.link.test.ts` (Modify)

*   **Proposed Changes:** expects `mapVersion: 0` from a robot-sim started
    without `--map-version`.

#### 50. `packages/robot-sim/fixtures/synthetic/dev-fleet/dev-fleet.json` (Modify)

*   **Proposed Changes:** a `walk` section (`speedMps: 0.8`, `seed: 1`) under
    the synthetic header; each robot's seed is the scene seed plus its index in
    the scene.

#### 51. `services/api/scripts/dev-fleet.ts`, `deploy/compose/scripts/dev-fleet.sh` (Modify)

*   **Proposed Changes:** in scene mode only (not with `--robots`),
    `dev-fleet.ts` reads whether the site's current Map's base has the SHA-256
    of `packages/shared/fixtures/maps/site-a/cloud.pcd`; if it has, it writes
    `map.json` (`{version}`, the current version) to
    `deploy/compose/certs/dev-fleet-out/`; if not, it removes any old
    `map.json` and logs "Import packages/shared/fixtures/maps/site-a on the
    Maps page to see robots move on a map". `dev-fleet.sh` passes `--graph
    packages/shared/fixtures/maps/site-a/graph.json` and `--map-version` when
    `map.json` exists, and starts the fleet without them otherwise.

#### 52. `apps/console/e2e/fleet/support.ts` (Modify); `apps/console/e2e/fleet/live-map.spec.ts` (Create)

*   **Proposed Changes:** `support.ts` gains a map-import helper (the flow of
    `maps.spec.ts`, with the stack's existing session) and graph options for
    `simRobot`, which the spec starts with `positionHz: 2`. The spec: a robot's x and
    y, read from the popover, lie on the fixture graph's edges within 0.5 m; a
    position reaches the popover within 5 s (NFR-02); the fleet overview's
    socket frames carry no `robot.pose`; an offline robot's list row shows
    Offline with its last-seen time; "Open in live map" on the robot page opens
    `/live-map?site=…&robot=…` with that robot selected; axe in both themes.

#### 53. `apps/console/e2e/image/live-map-csp.spec.ts` (Create)

*   **Proposed Changes:** with the api answered by `page.route` (site A's real
    graph from the fixture, grid `pending`), the deck.gl canvas starts (the
    test fails if the page shows the no-WebGL2 message) and no CSP violation is
    reported. P8 records whether CI's Chromium has WebGL2; if not, both
    Playwright configs (`playwright.image.config.ts`,
    `playwright.stack.config.ts`) add the launch arguments
    `--use-angle=swiftshader --enable-unsafe-swiftshader`.

### Verification Plan

*   **Build and budget:** `pnpm install`; `pnpm --filter @humanagi/console
    build`; `pnpm --filter @humanagi/console check:budget`.
*   **Unit tests:** `pnpm test`.
*   **Database:** `pnpm test:db`.
*   **Robot link:** `pnpm test:link`.
*   **Static checks:** `pnpm lint`, `pnpm typecheck`, `pnpm check:docs`,
    `pnpm check:migrations`, `pnpm check:audit-migrations`, `pnpm check:live`.
*   **Stories and components:** `pnpm test:e2e`.
*   **OpenAPI:** `pnpm --filter @humanagi/api openapi:update`, no diff left.
*   **Stack:** CI jobs `console-stack` (fleet part, `live-map.spec.ts`) and
    `console-image` (`pnpm --filter @humanagi/console test:image`,
    `live-map-csp.spec.ts`).
*   **One-off measurements, recorded in the PR:** the positions read's p95 (20
    robots, one hour of 1 Hz rows; target under 500 ms); the hub at 400
    positions per second into 100 sockets for 60 s (event-loop delay p99 under
    50 ms, no bus gap); insert p99 at 200 robots × 1 Hz with and without the new
    index (within 20 %).
*   **Manual:** the WebGL2 check (P1); the author reviews the live map in both
    themes against screen 03 (with the departures in Non-Goals) on a desktop and
    a tablet, and records it in the PR.

## Build notes

Built in eight phases, P1–P8, 2026-12-23 (commits `5b27c3b` to `a019ecb` on
`develop`). What the code does differently from the plan above, and what was
measured.

### P1

*   **WebGL2 check (plan item 6):** on the pilot's tablet WebGL2 was available
    and deck.gl 9.4.3 drew all five layer classes. The tablet's model and
    browser were not recorded.
*   **CI's Chromium has WebGL2** (through SwiftShader): `live-map-csp.spec.ts`
    passes in the `console-image` job, and it fails on the no-WebGL2 message.
    Neither Playwright config needed the SwiftShader launch arguments (item 53).

### P3

*   **The `live.stats` timer lives in the hub** (`hub.start(statsMs)`, cleared
    by `closeAll`), not in the route factory: the hub owns the counters and is
    closed with the server.

### P4

*   **`pathBreaks` and `mapOfPosition` take times in milliseconds** (`t`, `at`,
    `currentFrom`), not ISO strings, so up to 1,800 points per robot are not
    parsed again. The api and the console convert at their boundaries.

### P5

*   **A position on a Map other than the one drawn is `replaced_map`,** with
    `reasonMapId`. Only one Map of a site is not replaced (F-13), and the
    console draws it; a page still drawing a Map just replaced shows the wrong
    sentence until `site.maps.changed` re-reads its periods.
*   **The positions read answers only robots at the site now, or with a
    position recorded there;** other ids are left out, not refused. Repeated
    ids count once. The query string accepts up to 1,000 ids, so more than 50
    is answered `too-many-robots`, not a validation error.
*   **`latest: null` stands for `no_position_at_site`,** which the read never
    sends as a code. For `not_localized`, `gps` and the Map rule's own reasons,
    `basis` is null, and so are `x` and `y` off the map frame.

### P6

*   **The halo** (author's decision, recorded in Technical Plan §9): every
    marker sits on a `map-free` disk. Maintenance is drawn hollow with a solid
    outline, from CLAUDE.md §20.4.
*   **`mapMarkerTone` entries carry `hollow` and `dashed` booleans** beside the
    classes: lint reads every string in a variable named `…Tone` as a class
    list. The theme gains `fill` and `stroke` names, and the contrast and
    coverage tests read them.
*   **`MapMarkerSwatch` takes an optional `label`;** its default is the state
    in words ("Inspecting robot, selected").

### P7

*   **The page says "Live" once the server's `ready` lists "positions",** not
    when the `positions` reply arrives; until `ready` it says "Connecting…", a
    fourth status. `useLiveFeatures` is null until `ready` and after a close,
    so the older-server sentence never flashes on load.
*   **A click on an empty part of the map clears the selection,** as Escape
    does.
*   **Route-graph edges are drawn in `border-control` at about 63 % opacity,**
    1 px; blind edges as 0.4 m dashes every 0.8 m. The design names no colour.
*   **The error ring fades every 600 ms,** and stays still with reduced motion.
*   **Shared modules:** the reason sentences and status words are in
    `pages/live-map/words.ts`, the robot page's panel is `RobotMapPanel.tsx`,
    and both pages read through `map/use-live-map.ts`, so the robot page's
    chunk does not load the live map page's code.
*   **The bundle budget leaves out of a lazy chunk what the chunks that import
    it lazily have already loaded.** luma.gl loads its WebGL and WebGPU
    adapters with `import()`, and without this rule `MapView` was counted three
    more times. Measured (gzip): first load 217.8 KiB (216.4 before F-14a),
    `MapView` 234.5 (override 280), robot page 20.4 (11.5 before), live map
    page 14.3, Maps page 13.1.
*   **The grid is painted once per grid** (commit `a019ecb`). The first build
    repainted it and uploaded it to the GPU again on every render, which on
    CI's software WebGL delayed live positions by seconds; the stack test
    caught it. Reproduced locally with SwiftShader and a 6× slower CPU.
*   **Test support:** the API stub passes `data:` URLs to the real fetch (the
    grid is fetched, no longer loaded as an image); the component tests
    pre-bundle deck.gl; `test/fake-deck.ts` stands in for deck.gl.

### P8

*   **Only a navigating robot walks;** a guiding robot stays put, as the plan
    says. Without `--graph`, robot-sim now reports version 0 (it sent 1).
*   **The stack test registers its robots before importing site A,** because
    registration creates the site. When the 5 s check fails, the error says how
    many position frames the page received and when the last one came.
*   **`pnpm dev:fleet` in scene mode was not run end to end:** it registers 16
    robots in the developer's tenant. Its map check's query was run against the
    dev database, where it finds site A's version by the point cloud's SHA-256.

### Verification

*   **Passed:** `pnpm test`, `pnpm test:db` (715), `pnpm test:link` (20),
    `pnpm test:e2e`, the build and `check:budget`, lint, typecheck and
    `check:docs`; in CI (run 51442886378) every job, `console-stack (fleet)`
    with `live-map.spec.ts` and `console-image` with `live-map-csp.spec.ts`
    included.
*   **Not yet done** (the author marked F-14a done with these open,
    2026-12-23):
    *   the three one-off measurements: the positions read's p95, the hub at
        400 positions per second into 100 sockets, and the insert p99 with and
        without the new index;
    *   the author's review of the live map in both themes against screen 03,
        on a desktop and a tablet;
    *   a drift report (`/egm:egm-drift-report`) on this design.

--------------------------------------------------------------------------------

*Drafted with EGM*

### Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. The text above is kept as approved.

- **Accepted: zone limit labels on the canvas.** F-15a P6 draws the speed zones' limit labels ("0.5 m/s") with deck.gl's `TextLayer`, against §7's rule that labels are HTML. The Map layers table lists every zone with its limit, so the information has a table twin that assistive technology reads; other labels (robots, docks, notes, POIs on hover or selection) stay HTML. MapView's header comment now says so. The map editor also uses `TextLayer`, for zone labels and F-15b's aim-ray labels.
- **Corrected: make-current.** Since F-15a, make-current answers `409` and changes nothing. The current version changes through F-13's import commit, publishing a draft and rollback; each inserts the `site_map_periods` row and sends `site.maps.changed` from its SQL function. The mechanism this design relies on is unchanged.
