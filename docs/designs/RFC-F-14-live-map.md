# F-14 Live map

* **Author:** Dragan Stankovski
* **Date:** 2026-12-23
* **Status:** RFC (brainstorm brief). The design that followed is [`F-14a-live-map.md`](F-14a-live-map.md)
* **Note (2026-12-23):** the open choices 1–4 under Key Decisions were decided in drafting as F14a-D1–D4 (deck.gl now; a site column; separate position messages with an optional robot list; a break on a gap or a jump); see the design's Decisions section

## Overview

F-14 gives operators a live map per site: F-13's display grid and route graph,
each robot drawn where it is now, and a "Robots on this map" list that is both
the map's table equivalent and the robot filter. An operator uses it to see at a
glance which robot is out of place, stopped, offline or unsure of its position,
and opens that robot's page to act. The map itself sends no commands.

The same page has a history view. An operator picks a period and sees each
robot's path, with a time slider that places every selected robot where it was
at that moment. This answers "why was it late", "where did it get stuck" and
"did it really pass that asset". It can be started from the site map (all robots,
with the filter) or from a robot page (that robot only).

The robot page's empty map panel is replaced by that robot, live, with its
last-hour line and an "Open in live map" link.

Load is small: usually 2–3 robots per map, at most 10–20. Desktop first; tablets
possible, so touch pan and pinch zoom and 44 px targets are required.

## Analysis

Seven reviewers read the hypothesis against the code. Their findings, merged.

### What the code makes harder than the hypothesis assumed

1. **Positions would reach every page watching the site.** The api's live hub
   sends every event for a site to every socket subscribed to that site
   (`services/api/src/live/hub.ts:155-159`), and its protocol only knows site
   subscribe and unsubscribe. Turning the position channel back on as it is
   would push positions to the fleet overview and every other page, which
   ADR-0011's F-10 amendment forbids. F-14 needs a new client message: "send me
   positions for this site" (optionally for listed robots), with its own limit,
   the same `fleet.view` check and 30 s re-check as site subscriptions, and an
   end when access is revoked. This is a third amendment to ADR-0011.
2. **Rollout can stop all live updates.** An older api closes the socket on an
   unknown message (code 4400), and the console treats that close as final
   (`apps/console/src/shell/live.ts:239-242`). A console newer than its api would
   lose every live update, not only positions. Either the api advertises what it
   supports in its `ready` message, or unknown messages get a refusal instead of
   a close.
3. **Telemetry rows don't say which site they were taken at.** Robots can move
   between sites (`robots.robot.moved`), and `robots.site_id` holds only the
   current one. Row-level security separates tenants, not sites. So a trail read
   by robot could show a site-S-only user a path recorded at site T, and "all
   robots on this site last Tuesday" would miss robots that have since moved and
   draw others on the wrong map. Proposed fix: robot-link writes the site with
   each sample (it knows it from the connection), plus a same-tenant
   cross-site access test. Older rows have no site and are shown only through the
   robot's current site, or not at all.
4. **"The map current at that time" needs a precise rule and one owner.** Today
   every version becomes current the moment it is created, so "the site's highest
   version created at or before T" works. F-15's drafts and publishing could
   break that. One server-side resolver — (site, time) → Map and version — should
   serve the live map, the trail read and the robot panel, and F-15 must keep its
   rule true. The page should say plainly that the map shown is the platform's
   map at that time, not one the robot confirmed.
5. **A period can cross a re-map.** A re-map is a new Map and a new coordinate
   frame (ADR-0047). One line must never be drawn across two frames. Versions that
   only change the graph share a frame and can stay on one canvas.
6. **24 hours is too much to send as raw points.** Twenty robots for 24 h is about
   1.7 million samples. The trail read must thin the path on the server (for
   example the last sample per time bucket, or dropping samples where the robot
   didn't move), cap points per robot, mark gaps, and set a time limit and rate
   limit. That is an exception to the 1,000-row page rule and must be written as
   one. A second, small read can fetch full 1-per-second detail for a few minutes
   around the slider.
7. **deck.gl is not an open choice by default.** ADR-0007 already says "deck.gl
   for 2D maps and the map editor". Plain canvas means a new ADR that supersedes
   that line. The reviewers agree on substance: draw with plain canvas now behind
   a small map-view contract (metres ↔ screen transform with the y-flip, pan,
   zoom, pinch, hit testing, layers, theme colours), and bring deck.gl in when
   F-15 needs editing. Reasons: D-24 binds F-15 and F-16, not F-14; 20 markers are
   easy on canvas; deck.gl likely breaks the 100 KiB budget; the budget script
   doesn't measure chunks a page imports; the production content security policy
   may block deck.gl's helper workers.
8. **The plan departs from the backlog and screen 03.** Backlog lines for F-14
   (seed fixtures, routes, POIs, zones, alarm table), F-15 and F-17 ("instead of
   seed fixtures"), F-38 (the handover) and F-10's stub list change. Screen 03's
   Pause, Next POI, layer toggles, 2D/3D toggle and "Follow selected robot" are
   not built. These go in a "Departure from the backlog" section, as F-10 did.

### Corrections to the hypothesis

- **The map version already has a meaning.** F-13 defined `map_version` on
  positions as the site's version number, with 0 meaning unknown, and rejected a
  separate map ID on the wire. So the F-38 handover needs no new column: once a
  robot reports a non-zero version, use it. One hazard: the simulator sends
  `mapVersion: 1`, which is a real version number, and stored rows already hold
  it. The dev fleet should send the real version of the map it drives on, or 0.
- **Default position rate is 1 per second, not 2.** `ROBOT_POSE_EVENT_HZ` is set
  per install (1–5, default 1). A per-robot gate in the api (newest position wins,
  at most one per 500 ms per socket) enforces the cap in one place; the install
  setting stays as it is.

### Other points the design must cover

- **Slow browsers.** A burst of positions must never close the socket that also
  carries alarms. For positions, drop instead of close: one pending position per
  robot per socket, newest wins.
- **Console data path.** Positions go into a small store outside TanStack Query,
  read by the canvas each frame, seeded and re-seeded after reconnect from the
  robot state read. A position subscription must not trigger the site reload that
  site subscriptions trigger today.
- **One timeline.** Live is "the last hour up to now, with new points appended";
  History is the same read with a fixed end. After a reconnect, fetch the trail
  since the last point. No second data path.
- **Gaps.** Samples are skipped when no new pose arrived, while the database is
  down, and while the robot is offline. Break the line at gaps longer than N
  seconds and never join across one. At a slider time with no recent sample,
  hide the marker and say "no data since hh:mm:ss".
- **Which robots are listed.** Robots that are never seen, report a geographic or
  unknown frame, or were last seen on a replaced Map go into a visible "Not on
  this map" group with the reason. No robot silently disappears. "Shown"
  (checkbox) and "selected" (popover) are separate states.
- **Colours.** Markers use status colours, which in TypeScript live only in
  `tones.ts`, as Tailwind classes that canvas can't use. A reserved export of
  resolved colours, sanctioned by a guideline line, is needed. Paths have no
  identity colour: status and accent are reserved and only four chart tokens
  exist. Proposal: one neutral path colour, the selected robot's path in accent,
  name labels. MapMarkers.md needs lines for paths, the slider position and low
  confidence.
- **Popover map version.** Until robots report it, show "Not reported", not the
  meaningless number. Define the confidence scale and a low-confidence threshold.
- **Grid image.** The signed link expires; keep the decoded image instead of
  reloading it on every theme change. Large grids (up to 8192²) need
  downsampling on tablets. Empty states for: no Map, grid pending or failed, no
  object storage, no samples in the last hour, robot with no site.
- **Accessibility.** The slider is a real slider (arrows 1 s, page keys 1 min),
  play is a real button, a table gives each robot's position at the slider time,
  and pan and zoom have buttons as well as gestures.
- **URL state.** Mode, period, slider time and robots in the URL, so "why was Q-07
  late" can be shared as a link. Times in the site's timezone, 24-hour.
- **Dev fleet.** The simulator reads a fixture pose graph (real data) and moves
  along it (synthetic motion, marked as such); `pnpm dev` imports that fixture
  as the dev site's map. Synthetic motion is allowed where synthetic POIs are
  not, because motion is protocol messages and POIs are map geometry.
- **Observability.** The api has no metrics. Add a periodic stats line (positions
  received, forwarded, dropped; position subscribers) and log each trail read's
  rows scanned, rows returned and duration.

### The ideal result and how to get close to it

The page should send data in proportion to screen pixels, not seconds; show the
map the robot was really on; and never hide a robot. Moves that get there:
thinned paths plus full detail only near the slider; one timeline for live and
history; dropping superseded positions instead of closing sockets; a single map
resolver that switches from "the platform's map at that time" to "the robot's
own report" when F-38 lands; and site recorded per sample.

A further idea, not yet in scope: mark where a robot stood still longer than N
seconds (with how long), and label the named route nodes F-13 already stores.
That answers "where did it get stuck" without reading the path point by point.

## Goals vs. Non-Goals

F-14 is split in two (author's decision, 2026-12-23). F-14a is designed and built
first; F-14b is designed after F-14a ships and builds on its canvas, list and
trail read.

* **In-Scope Goals — F-14a Live map:**
  - Live map page per site: display grid, route graph, robot markers
    (MapMarkers), "Robots on this map" list with filter and a "Not on this map"
    group, popover with details and "Open robot".
  - Positions to subscribing pages only, at most 2 per second per robot,
    dropped rather than queued for slow browsers; rollout guard for older apis;
    ADR-0011 amendment.
  - Last-hour line per robot, from a trail read limited to the last hour (one
    timeline: the read, then live points appended; re-read after reconnect).
  - The site stored with each telemetry sample, starting now, so F-14b has the
    data when it is built; site-scoped access test on the trail read.
  - One map resolver for (site, time); in live mode "time" is now, and a last-hour
    line is cut at a re-map.
  - Robot page map panel; fleet overview's "Live map" action.
  - MapMarkers in `packages/design-system`, with the reserved colour export.
  - Dev fleet driving along a fixture pose graph, with a matching dev map and the
    right map version.
  - Backlog and screen-03 departures recorded; backlog split into F-14a and
    F-14b; F-38 handover written into its backlog entry.
  - The drawing choice (canvas or deck.gl) and its ADR, since F-14a draws first.
* **In-Scope Goals — F-14b Position history:**
  - History mode on the live map page and from the robot page: pick a period,
    see thinned paths, a time slider placing every selected robot at that moment.
  - Trail read extended to past periods: limits, server-side thinning, gaps,
    full detail near the slider.
  - Periods crossing a re-map; the "map current at that time" rule for the past.
  - Accessible slider and position table; URL state for sharable links.
  - Optional: play, stop markers.
* **Out-of-Scope Non-Goals:**
  - POI, zone, route and alarm layers (F-15, F-17).
  - Any command from the map, including Pause (stays on the robot page).
  - 3D point cloud (phase 2).
  - Follow selected robot; "closest approach to a point" query; stop markers
    (unless pulled in).
  - Per-tenant position rate for 4G.
  - Storing a map ID with positions (F-13's version number is enough).

## Alternatives Weighed

- **Seed fixtures for POI, zone, route and alarm layers.** Rejected by author:
  inventing physical map data breaks CLAUDE.md's fixture policy, and no demo
  needs these layers before F-15 and F-17 bring real tables.
- **Pause/Resume in the robot popover (as screen 03 shows).** Rejected by author:
  a second place to send commands is a second place to get role checks and
  confirmations wrong, and a click on a crowded map can hit the wrong robot.
- **A separate history page.** Rejected by author: it would repeat the canvas,
  list, filter and map controls; a Live/History switch on one page does the same.
- **Last-hour line only, with no way to look further back.** Rejected by author:
  operators need to find out why a robot was late or got stuck yesterday, and the
  backlog gives trail replay to F-14 with no other owner.
- **Animated playback as the core of history.** Deferred: a slider that places
  robots at a chosen moment answers the questions; a play button is an add-on.
- **Showing a robot on a re-mapped (different) Map on the current map.**
  Rejected: different coordinate frame, so it would be drawn in the wrong place;
  it goes in the "Not on this map" group instead.
- **Sending positions to every page on the site.** Rejected: ADR-0011's F-10
  amendment forbids it, and it wastes bandwidth on pages without a map.

## Key Decisions & Staging for Next Steps

Decided:
- Split into F-14a (live map and robot panel) and F-14b (position history).
- Scope as in Goals above; layers wait for F-15 and F-17.
- Popover: details and "Open robot" only.
- Robot page panel: that robot live, last-hour line, "Open in live map".
- History on the same page, from the robot page (one robot) or the site map (all
  robots, filterable).
- Map shown for a moment: the platform's map at that time, until robots report
  their map version (F-38), then the robot's report.

Open, for the F-14a draft:
1. Plain canvas now (new ADR superseding ADR-0007's deck.gl line) or deck.gl now
   (measure size, budget override, check the content security policy).
2. Site per telemetry sample: new column written by robot-link, or rebuilt from
   move audit records, or accept the gap and document it.
3. Position subscription shape: a flag on the site subscription, or a list of
   robots; and the rollout guard (feature list in `ready`, or refusal instead of
   close).
4. The gap threshold N for breaking the last-hour line.

Open, for the F-14b draft:
5. A period crossing a re-map: cut it at the change, or split the timeline so the
   map follows the slider.
6. History size: server thinning plus full detail near the slider, or a lower
   period limit (2–4 h) with simpler reads.
7. The rule for stale markers on the slider; play and stop markers in or out.

For the owner of retention:
8. Telemetry kept 90 days against the 12-month licence default (NFR-06).
