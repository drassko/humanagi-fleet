# F-17b Route editing: via-points, locked legs, undo, redo and compare

*   **Author:** Dragan Stankovski
*   **Status:** Approved by the author on 2026-12-30, after a seven-lens Goldfish brainstorm and
    `/egm:egm-review` Stages 5–9, with every Stage 7 and Stage 9 fix applied. Built in P1–P4 on
    2026-12-30 (see "Build notes"); ADR-0060 accepted; both themes reviewed against screen 04 by the
    author on 2026-12-30. Done.
*   **Date:** 2026-12-30
*   **Backlog item:** F-17b Route editing (Full), [`docs/backlog.md`](../backlog.md).
*   **Implements:**
    *   Route planner (adjusting a route) in the
        [Architecture Design Document](../architecture/architecture-design.md);
    *   screen 04, the parts F-17a left (see "Screen 04");
    *   decision D-24 ([ADR-0024](../adr/0024-route-planner-and-on-robot-replanning.md)), refined
        by a new ADR: ADR-0060, "Via-points and locked legs".
*   **Depends on:**
    *   F-17a: routes, drafts, route versions and validity
        ([design](F-17a-route-planner-workspace.md),
        [ADR-0059](../adr/0059-route-versions-and-validity.md));
    *   F-16: travel tables, leg lookups and plans ([design](F-16-route-planning-engine.md),
        [ADR-0058](../adr/0058-route-planning-on-the-graph.md)).
*   **Related records:** [ADR-0057](../adr/0057-poi-aims.md) (POI aims and the node heading);
    [ADR-0054](../adr/0054-zones-compiled-into-the-graph.md) (no published edge crosses a wall or
    no-go zone).
*   **Inputs:** input 5, the sample maps (the real site-A map in
    [`docs/inputs/maps/SOURCE.md`](../inputs/maps/SOURCE.md)). Input 4, the robot model specs, is still
    missing, so energy, battery and capture time stay "Not estimated", as in F-17a.
*   **Review history:**
    *   **Brainstorm (2026-12-30):** a seven-lens Goldfish brainstorm found 5 blockers, 15 majors and
        8 nits. The author kept locks, chose one rule for edits next to a lock, one planning button
        and compare with any published version. A via-point is built into the leg's node list,
        not sent to the robot as a navigate target.
    *   **`/egm:egm-review` round 1 (2026-12-30):** Stages 5–7 found 1 Blocker and about 25
        Majors; the author accepted every proposed fix ("auto accept"). The main changes: a chain a
        plan drops stays in the draft; the drop penalty is weighted by chain size; via-points are
        tied to their Map; precedence pairs and locks are refused together; Risks and
        Non-Functional Requirements sections.
        Stage 8 proposed trimming `viaMapId` and the TypeScript benchmark; the author kept both.
        Stage 9 found 4 Blockers and about 36 Majors in the plan (merged); the author accepted every
        fix: the audit schema in `actions.ts`, the intent contract and types, the worker wiring, the
        OR-Tools impossible-arc price, a fully specified benchmark, `loadSeq`, and compare's
        "moved" rule.

The author's decisions are F17b-D1 onwards (F-17a used F17-D1 to F17-D13).

--------------------------------------------------------------------------------

## Terms

The F-17a and F-16 terms apply unchanged. Those this design leans on most:

*   **Map, map version, re-map**: a Map is one coordinate frame of a site; its published versions
    (v7, v8, …) share route-graph node ids. A re-map imports a new Map that replaces the old one;
    node ids do not carry across Maps.
*   **Travel tables**: per map version, F-16 stores for every pair of nodes the least cost, the next
    hop on the cheapest path (`next`), and the hop the legacy robot's own search would take (`bfs`).
    Cost is travel time, with blind hops counted twice (ADR-0058).
*   **Anchor, `anchorsOf`, navigate target**: the legacy robot is sent a list of navigate targets and
    drives between them with its own fewest-hop search. `anchorsOf` walks a planned node list and
    marks an anchor wherever that search would leave the list; the robot is sent one navigate target
    per anchor, so it drives the planned nodes. The replicated search is checked against the robot's
    own `path_finder.cpp` on every pair of the real site graphs
    (`workers/worker/tests/routes/test_bfs_oracle.py`). The robot pauses at every navigate target.
    During on-board recovery it may leave the planned path (F-16 §2).
*   **Blind hop**: a hop on an edge marked blind; the robot drives it with obstacle avoidance off.
*   **Precedence pair**: F-16's `order.pairs` ("A somewhere before B", for `partial` orders),
    released with a warning when one side is dropped.
*   **Blocking finding**: a validation finding that stops publish (F-17a §5).
*   **Take-over, stale-revision reload**: a tenant admin taking a draft's lease from its holder, and
    the planner reloading a draft that someone else saved (F-17a §4).
*   **Try a plan**: the planner for operators, who may plan (`routes.plan`) but not publish
    (`routes.edit`); their document lives only in the browser.

F-17b adds:

*   **Via-point**: a route-graph node that a leg must pass through, chosen by a person. It belongs to
    the leg into a stop (or the leg into the end dock). A leg can have several, in order. The robot
    drives through a via-point; it does not stop there. A via-point is a planning preference, not a
    barrier: during on-board recovery the robot may not pass it. Keeping a robot out of an area is a
    no-go zone in the map (CLAUDE.md rule 5: virtual zones are enforced by the robot's own
    navigation).
*   **Joined leg**: a leg with via-points, built as the cheapest path from the leg's start to the
    first via-point, then to the next, and so on to the leg's end, joined into one node list. Its
    anchors are worked out over the whole joined list, exactly as for any other leg. It is still one
    leg: via-points never split it and never change leg numbering.
*   **Locked leg**: a leg whose stop must always come right after the stop (or start dock) before
    it. A locked leg keeps its via-points. A lock fixes the order and the via-points only: the path
    itself is looked up again on a map change and recomputed at publish.
*   **Chain**: the longest run of stops joined by locked legs. A chain whose first leg is locked
    starts at the start dock; a chain whose leg into the end dock is locked ends there.
*   **Re-plan unlocked**: planning the route again while keeping every chain together and in order
    (the planning button's label: G3).
*   **Unlock all**: removes every lock and every via-point from the draft, as one undoable step.
*   **Intent**: what a person chose in a draft: the robot model, the docks, the ordered stops, and
    each leg's lock and via-points. Legs are not intent; they are derived from intent on a map
    version.
*   **`doc.plan`**: the plan a draft last accepted (its id and result); published with the version
    as its source while the draft still matches it (F-17a §2).
*   **Leg and stop numbers** on screen are 1-based: "Leg 4" is the leg into the fourth stop. Arrays in
    this design (`stops[k]`, `legs[k]`) are 0-based.
*   **Stop heading**: the heading stored on a POI's route node (ADR-0057). Aims are relative to it.

--------------------------------------------------------------------------------

## Overview

F-17a lets a tenant admin or site manager build a route from POIs, run Auto-plan, reorder stops
with buttons and publish immutable route versions. F-17b adds the editing that screen 04 shows and
F-17a left out:

1.  **Via-points.** A person makes a leg pass a particular route-graph node, for example the node in
    front of a door. The leg becomes one joined leg through that node. The existing anchors make the
    legacy robot drive through it in normal driving, so nothing new is sent to the robot. During
    on-board recovery it may not pass the node: a via-point is a preference, not a barrier.
2.  **Locked legs.** A person keeps a stop right after the one before it. Adding a via-point locks
    its leg. The planning button then reads "Re-plan unlocked": it re-orders the free stops and keeps
    each chain together. F-16's plan request gains the chains, as an addition.
3.  **Drag to reorder** the stop list, keeping the move-up and move-down buttons for the keyboard.
4.  **Undo and redo** of intent, in the browser, as in the map editor.
5.  **Compare** the draft with a published version (the latest by default, any by choice): both
    routes on the map, stops added, removed or moved, distance and time, and the legs whose paths
    differ.
6.  **The stop heading**, shown read-only on each stop.

Operators keep "Try a plan": every editing tool works there, and nothing is kept.

Keeping a robot out of an area stays in the map (no-go zones, walls, edge cost; temporary closures in
F-15c).

## The Problem

A site manager who has published a route with F-17a has three gaps.

**They cannot shape the path between two stops.** The planner always takes the cheapest path on the
route graph. A site manager who wants the robot to go through door D-4, because the other way passes
a loading bay or a corridor people use, has no way to say so. Editing the map to make the other way
expensive changes every route and every robot at the site, for a preference that belongs to one
route.

**Planning again throws away their work.** A site manager reorders a few stops by hand because they
know the site: the gate to the kiln area is only open from one side, or two pumps are always checked
together. Auto-plan, run again after adding a stop, re-orders everything and loses that. The only
way to keep the hand-made order today is to give up on Auto-plan and order every stop by hand.

**They cannot see what changed or take a step back.** Before publishing r4, the site manager cannot
see how it differs from r3, which the robots are running: which stops moved, whether it got longer,
which legs now go another way. An edit cannot be undone, except by remembering it.

Three easy answers do not work:

*   **A "this route avoids that corridor" setting.** It changes edge costs for one route, so the
    travel tables stored per map version no longer apply, and every edit would need a fresh path
    search on the server. Validity (ADR-0059) walks the same tables. The legacy robot only stays out
    of the corridor if the anchors force it, so the avoidance has to end up in the node list anyway.
*   **Sending each via-point to the robot as a navigate target.** Publish recomputes every leg as the
    plain cheapest path and refuses when nodes or anchors differ
    (`services/api/src/db/routes.ts:884-920`), and validity recomputes anchors over the stored nodes
    (`services/api/src/db/route-validity.ts:68-87`). Publish would refuse a route with a via-point,
    and validity would read `leg_changed` on it. The robot also pauses at every navigate target. The
    node list already makes the robot pass the node in normal driving, and a navigate target would
    not hold it during recovery either.
*   **A hard "B right after A" rule inside the OR-Tools model.** It conflicts with dropping
    unreachable stops and can leave the solver with no first solution. F-16 then returns an empty
    order and can report every stop `unreachable_in_order` (`_ortools` in
    `workers/worker/src/humanagi_worker/routes/engine/order.py`).

## Goals

*   **G1. Via-points.** A tenant admin or site manager can add via-points to any leg, including the
    first leg and the leg into the end dock, on the map or from a list.
    *   A via-point is a node of the current map version's route graph.
    *   The leg becomes one joined leg: its nodes go through every via-point in order, and its
        anchors are worked out over the joined list by the existing `anchorsOf`.
    *   Via-points are stored in the draft and in the route version, and come back when a draft is
        reopened or discarded.
    *   Publish, findings and the console's leg lookups all build a joined leg the same
        way, with one helper in TypeScript and its Python twin in the worker, checked against each
        other by a parity test.
    *   Validity needs no new rule: a via node that is gone shows as `hop_missing`.
*   **G2. Locks and Re-plan unlocked.**
    *   A person can lock any leg; adding a via-point locks its leg.
    *   **One rule for edits:** an edit that changes which stop comes before a locked stop unlocks
        that leg and removes its via-points, with a notice ("Leg into Valve V-220 unlocked; its
        via-point at Door D-4 (node 37) was removed"). Undo restores them. Edits next to a lock are never refused.
    *   Dragging a chain's first stop, or moving it up or down, moves the whole chain as a block.
    *   "Re-plan unlocked" re-orders the free stops and keeps every chain together and in order. A
        chain that cannot be driven (a via node or a member stop unreachable) is not planned as a
        whole, with its reason, and stays in the draft with its locks and via-points, after the
        planned stops; its blocking findings stop publish while its legs cannot be driven. A plan
        never releases a lock.
    *   Locks are stored in the draft and in the route version.
*   **G3. One planning button.** "Auto-plan" when nothing is locked, "Re-plan unlocked" when
    anything is. "Unlock all" sits beside it as one undoable step.
*   **G4. F-16's contract grows, and old requests keep their meaning.** The plan request and result
    gain chains and via-points as optional fields. For a request without them the order, drops and
    legs are identical to today's, checked by F-16's existing golden tests running unchanged (they
    compare orders, costs, solvers and drops); the result gains `engine.chains` and, on every `poi`
    and `end` stop, the echoed `locked: false, via: []`. The engine version does not
    change, so no travel table is rebuilt and no validity answer is recomputed.
*   **G5. Drag to reorder.** Stops are dragged in the stop list. Move up and move down stay, so every
    reorder is possible from the keyboard.
*   **G6. Undo and redo.** Every change to intent is one undo step: adding, removing and reordering
    stops, locks, via-points, Unlock all, accepting a plan, the robot model and the docks.
    *   Snapshots hold intent only. Legs are derived and looked up again when needed, from a cache
        in the browser.
    *   A leg lookup that comes back late never overwrites an undo. A map change refreshes legs and is
        not an undo step.
    *   History resets on reload, take-over, publish, discard and a stale-revision reload. Undo is not
        audited; publish is.
*   **G7. Compare.** "Compare with r{n}" compares the draft with the latest published version by
    default; a menu offers any published version.
    *   When both are on the same Map, both routes are drawn on the map, told apart by line style
        and a legend, not by colour alone.
    *   Stops added, removed and moved; distance and time for both; legs whose node lists or anchors
        differ, matched by their (from, to) stop pair.
    *   The version's time is its time on the current map version, from its validity answer, so both
        times use the same speeds. When that answer is not `valid`, the version's time reads "time on
        v{n} unavailable" with the reason (TP §10).
    *   After a re-map, compare shows stop changes and the two distances, no overlay and no time, and
        says "r{n} was planned on a replaced Map".
*   **G8. Stop heading.** Each stop shows its POI's stop heading, read-only, in degrees.
*   **G9. Operators.** In "Try a plan", operators can use every tool in G1–G8 on a document kept in the
    browser. Nothing is saved or handed over. They are warned before leaving with edits.
*   **G10. Usable without a mouse, in both themes.** Every map action has a list equivalent: adding,
    moving and removing via-points from the leg's row, locking from the stop row, and compare as a
    list. Both themes match screen 04 for the parts F-17b builds, with the departures listed in "Screen
    04".
*   **G11. Measured.**
    *   **End-to-end test on the real site A** (Playwright, against the stack), in both themes, with
        axe, keyboard only: add a via-point, lock a leg, add a stop, Re-plan unlocked, check that the
        chain kept its order and its via-point, compare with r1, undo and redo, publish r2.
    *   **Engine tests:** chains on the real sample graphs with both solvers (exact up to the limit,
        OR-Tools above), against an independently computed optimum; old requests unchanged.
    *   **Validity:** a route version with a via-point reads `valid` on its own map version and on an
        unrelated edit, and `needs_replan` when the via node's edge is removed.
    *   **Timing:** a TypeScript benchmark of a joined leg runs in CI against a committed baseline
        and fails above 2× it, as `bench_plan.py` does (Non-Functional Requirements). The 1 s
        leg-edit target on the minimum server (NFR-22) is measured with F-16's deferred measurement
        before the first pilot.

## Non-Goals

| Not in F-17b | Why | Where it goes |
| --- | --- | --- |
| A per-route "avoid this area" setting (F17b-D11) | Breaks the per-version travel tables and validity; the robot honours only the node list; no case needs it | Not planned; a new item if a case appears |
| Scheduled no-go zones (closed at certain times) | A map feature for every robot, not one route | Map editor or F-15c (a known gap) |
| Via-points as free positions on the floor | The engine plans on the route graph only (ADR-0058) | Not planned |
| Precedence pairs together with locks | No caller sends pairs (the planner sends `{ kind: "free" }`); refused with one 422 | A later item if a caller needs both |
| Stopping at a via-point | A stop is a POI; the robot drives through a via-point | Not planned |
| A settable approach heading | The robot drives the anchored path; the stop heading is the node's (ADR-0057) | Not planned |
| Archiving routes | No data shows a need | A new item if data shows one |
| Saving or handing over an operator's plan | F17-D9; F17b-D12 | Not planned |
| Time window, pass-through stops, dispatch, the live-map route layer | Need a departure time or runs | F-18 |
| POI tasks | Split by F-17a | F-15d |
| Corridor width and deviation policy | Nothing reads them yet | F-19 |
| Closures in route validation | F-15c not built | F-15c |
| Battery, energy and capture time | Input 4 missing | With input 4 |
| Automatic re-planning after a map publish | A person re-plans | Not planned |

## Screen 04

F-17b builds the rest of screen 04's planner, except what other items own. Where it departs from the
screen, the reason is given.

| On screen 04 | In F-17b |
| --- | --- |
| "Compare with r3" | Built; a menu also offers older versions |
| "Auto-plan" and "Re-plan unlocked" side by side | **One button** whose label depends on whether anything is locked, plus "Unlock all" (F17b-D6) |
| "Lock leg to this stop" | Built, on the stop row and in the stop panel |
| A via marker on a leg (on an unlocked leg) | Built as a hollow `accent` circle; adding one locks its leg |
| Drag a stop to reorder | Built |
| "Approach heading 270°" | Shown read-only as "Stop heading" (F17b-D7) |
| "1 leg locked · 1 via-point" | Built |
| "Stop type", "Time window", "Dispatch" | F-18 |
| "Tasks" | F-15d |
| "Battery", capture times | With input 4 |
| "Door D-4 closed until 16:00" | F-15c |

## Backlog and architecture changes

| Where | Today | After | Decision |
| --- | --- | --- | --- |
| `docs/backlog.md` F-17b | Via-points, locked legs, partial re-plan, undo/redo, compare, 1 s target, archiving "if data shows a need", operator mode "if any" | As built; archiving removed (no data); operators get every tool locally | F17b-D12 |
| CLAUDE.md §10 | "fix approach heading, stop/pass-through, corridor width per leg" in the adjust step | Via-points, locks, Re-plan unlocked, undo, compare; stop heading read-only; pass-through in F-18, corridor in F-19; an F-17b summary | F17b-D5, F17b-D6, F17b-D7 |
| CLAUDE.md §15 | RouteVersion and RouteDraft rows | Mention via-points and locks per leg | F17b-D1 |
| Architecture document, route planner section | Same as CLAUDE.md §10 | Same change, also made in the document's original in claude.ai, which `docs/` is exported from | F17b-D5, F17b-D6, F17b-D7 |
| F-17a design | Non-Goal "Approach heading: Not planned" and §2 "Nothing is stored for … via-points or locks" | Dated notes pointing to F-17b | F17b-D1, F17b-D7 |
| F-16 design | Plan request | A dated note pointing to the chain fields | F17b-D1, F17b-D2 |
| ADR-0058 | Anchors and leg lookups | A note: a joined leg's anchors come from the same `anchorsOf` | ADR-0060 |
| ADR-0059 | Validity | A note: via-points add no validity rule | ADR-0060 |
| ADR-0024 | D-24 | A note pointing to ADR-0060 | ADR-0060 |

## Open Questions

*   None open. The four questions left by the brainstorm are settled in the Technical Plan: the
    chain fields (§2, §6; F17b-D1), the exact solver's limit (§5; F17b-D3), the via-point rules (§3;
    F17b-D5) and the stop heading (§10; F17b-D7).

## Critical User Journeys (CUJs)

### CUJ 1: A site manager sends the robot through a door

*   **Given:** Route A, r3, published on map v7. Leg 4 goes from Pump P-101 to Valve V-220 through
    the loading bay.
*   **When:** the site manager opens the draft, selects leg 4 and clicks the node in front of door D-4
    (or picks it from the leg's node list).
*   **Then:**
    *   Leg 4 is redrawn through the node, with a hollow circle there, and shows a lock.
    *   Distance and time update.
    *   The panel reads "1 leg locked · 1 via-point".
    *   Publishing r4 stores the joined leg and its via-point. r4 reads `valid` on v7.

### CUJ 2: Adding a stop without losing a hand-made order

*   **Given:** a draft with ten stops; legs 3 and 4 are locked (stops 2, 3 and 4 form a chain), and
    leg 4 has a via-point.
*   **When:** the site manager adds Fan F-14 and clicks "Re-plan unlocked".
*   **Then:**
    *   The plan places Fan F-14 and re-orders the free stops.
    *   Stops 2, 3 and 4 stay together, in order, with the via-point on the leg into stop 4.
    *   If the plan had to drop the chain (for example its via node became unreachable), the chain is
        marked "Not planned: {the plan's message}" and stays in the draft after the planned stops, with its locks
        and via-points. While its legs cannot be driven, publish is blocked until the site manager
        fixes the via-point, unlocks the chain or removes it.

### CUJ 3: An edit next to a lock

*   **Given:** the chain from CUJ 2.
*   **When:** the site manager removes stop 3.
*   **Then:**
    *   Stop 4 now follows stop 2, so leg 4 unlocks and its via-point is removed.
    *   A notice reads "Leg into Valve V-220 unlocked; its via-point at Door D-4 (node 37) was
        removed".
    *   Undo brings back stop 3, the lock and the via-point.

### CUJ 4: Comparing before publishing

*   **Given:** the draft from CUJ 2, and r3 published on map v7, the current version.
*   **When:** the site manager clicks "Compare with r3".
*   **Then:**
    *   Both routes are drawn: r3 dashed, the draft solid, with a legend.
    *   A list shows Fan F-14 added, two stops moved, leg 4 changed (via door D-4), distance and time
        for both.
    *   If r3 had been planned on a replaced Map, compare would show stop changes and the two
        distances, no overlay and no time, and say "r3 was planned on a replaced Map".

### CUJ 5: An operator tries a change

*   **Given:** an operator, with `routes.plan` only, opens Route A.
*   **When:** they add a via-point at door D-4 and look at the time.
*   **Then:** the planner shows the joined leg and the new time. Nothing is saved; Publish is not
    offered. Leaving the page with edits asks for confirmation.

### CUJ 6: Undo after a re-plan

*   **Given:** a draft after "Re-plan unlocked".
*   **When:** the site manager clicks Undo.
*   **Then:** the previous order, locks and via-points come back, and the legs are redrawn from the
    browser's cache without new lookups. Redo returns to the plan.

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### §1 Shape

F-17b changes four places: the console, `api`, the worker and the shared package
(`packages/shared`: schemas, the via rules and the lock rule). Nothing new is sent to the robot, no job is added, and the engine version
does not change.

```text
 console (planner)                        api                               worker
 ─────────────────                        ───                               ──────
 intent (stops with locked/via,           GET …/route-leg?from&to&via=…     plan.route job
 endLocked/endVia, docks, model)            legVia() on stored tables        plan_order(): chains
   │  edits through applyEdit()             (one joined leg)                   merged into units,
   │  (the lock rule, notices)            POST …/route-plans                   then Held–Karp or
   │  History<Intent> (undo/redo)           checkStops(): new 422 checks       OR-Tools unchanged
   │  leg cache keyed by                  PUT …/draft (autosave)             build_result():
   │   (map version, from, via, to)       GET …/draft/findings                 leg_via() per leg,
   ▼                                      POST …/draft/publish                 stops echo locked/via
 legs (derived) ── drawn ──▶ canvas         legVia() per leg; compare          │
 compare: GET …/versions/{n}              route_versions: stops jsonb        legVia ≡ leg_via
   + /map-versions/{k}/graph                + end_locked, end_via            (parity test)
                                          validity: unchanged (§8)
```

### §2 Intent and where it is stored (F17b-D1: flags on each stop)

**Intent** is the robot model, the docks, the ordered stops, and per leg its lock and via-points.
It is written the same way in the plan request, the draft and the route version:

*   Every stop row gains two optional fields:
    *   `locked: boolean` (default `false`): this stop must come right after the row before it, or
        after the start dock when it is the first row;
    *   `via: nodeId[]` (default `[]`, at most 8): the via-points of the leg into this stop, in
        order.
*   The leg into the end dock has the same two fields:
    *   in the plan request, on `end`: `end: { nodeId, locked?, via? }`;
    *   in the draft and the version JSON, as `endLocked` and `endVia` (beside the existing flat
        `startNode` and `endNode`);
    *   in the `app.route_versions` table, as the columns `end_locked` and `end_via`.

    The three spellings are deliberate: each follows its own document's existing shape. The one
    mapping between them lives in `packages/shared/src/routes/intent.ts`, used by the request
    builder and by the reopen copy.
*   A row with via-points is always locked (§6 keeps this true). A locked row may have no
    via-points.
*   **Chains come from the order of the array**, so a stop cannot have two successors and locks
    cannot form a cycle: neither can be written down.

**Leg numbering is unchanged.** `legs[k]` (0-based) is the leg into `stops[k]` for `k < n`, and
`legs[n]` is the leg into the end dock. On screen the same leg is "Leg k+1". Via-points never add a
leg.

**Storage:**

*   **Draft** (`app.route_drafts.document`, jsonb): `routeDraftSchema` gains the optional stop fields
    and optional `endLocked`, `endVia` and `viaMapId`. No migration: drafts without them read as unlocked with no
    via-points.
*   **Route version** (`app.route_versions`): the `stops` jsonb items gain the optional fields. One
    additive migration (its file name and date are set when it is written) adds
    `end_locked boolean NOT NULL DEFAULT false` and `end_via jsonb NOT NULL DEFAULT '[]'` with
    `CHECK (jsonb_typeof(end_via) = 'array')`. The version's Map is already known from its
    `map_version_id`, so it needs no `viaMapId`. Existing rows read as unlocked. The table stays
    insert-only; the grant test is unchanged.
*   **Reopen and discard** (F-17a §4) copy the latest version's stops with their `locked` and `via`,
    and its `endLocked` and `endVia`, into the document, with the legs empty as today, and set
    `viaMapId` to the version's Map.
*   **Via-points belong to a Map.** Node ids do not carry across a re-map, and `endVia` is not tied
    to a POI, so its ids could exist in a new Map and point at unrelated nodes. The draft records
    `viaMapId` (a uuid, or null), the Map its via-points were chosen on. `addVia` and `setLock(on)`
    set it to the current Map when it is null; reopen and discard set it to the version's Map. When the site's
    current Map differs:
    *   reopen and discard copy no via-points and no locks;
    *   the planner runs the edit `syncMap()` when it loads the current version, which clears them
        with one undoable notice, "The map was replaced: locks and via-points were removed";
    *   publish and findings report the blocking finding `route_via_other_map` while the document
        still has any lock or via-point and `viaMapId` is not the current Map; a null `viaMapId`
        counts only when the draft has via-points, so a lock-only draft saved before its first
        via-point publishes (§7).

    The version view gains `mapId` (the Map of its map version), so an operator's document seeded
    from a version gets the right `viaMapId`.
*   **`doc.plan`**: any edit that adds, moves or removes a via-point, including unlocking a leg that
    has them, sets it to null, because the legs no longer match the plan's. Locking, and unlocking a
    leg with no via-points, keep it. Adding or removing a stop sets it to null, as in F-17a.

### §3 Joined legs

A **joined leg** from `a` through via-points `v1 … vk` to `b`:

1.  `nodes = path(a, v1) ++ path(v1, v2)[1:] ++ … ++ path(vk, b)[1:]`, each `path` the least-cost
    path from the stored `next` table. If any piece is empty, the leg is unreachable.
2.  Everything else comes from one function over the node list, `legFromNodes(t, nodes)`: the hops
    from the arc table, `anchors = anchorsOf(nodes)`, the length, the warnings (blind, one-way), and
    `timeS` = the sum of the hops' arc times plus `navigateOverheadS` × the number of anchors.

`legFromNodes` is factored out of today's `legOf` and `walkStored`, which already repeat that step:
`legOf(t, a, b)` becomes `legFromNodes(t, path(a, b))`, `legVia` the joined path plus `legFromNodes`,
and `walkStored` reuses its hop and time part. Computing over the joined list counts the navigate
time once per anchor by construction; adding up the pieces' times would wrongly count it at each
via node, which is an anchor only when the robot's own search needs one there.

A joined leg can pass a node twice (for example a U-turn at a via-point at the end of a dead-end
corridor). `anchorsOf` already handles this: the robot's search would not turn back by itself, so
the turn becomes an anchor.

**One helper per language.**

*   TypeScript: `legVia(t, from, via, to)` and `legFromNodes` in
    `services/api/src/db/route-tables.ts`. `legVia` is used by the leg endpoint, findings, publish
    and nothing else.
*   Python: `leg_via(tables, a, via, b, label)` and `leg_from_nodes` in
    `workers/worker/src/humanagi_worker/routes/engine/legs.py`; `leg(…)` becomes `leg_via(…, [], …)`.
    Used by the result builder.
*   A parity test runs both on the real site-A tables over a fixed list of (from, via, to) cases,
    including a U-turn and an unreachable via, and requires identical nodes, anchors, hops, length
    and time. It extends F-16's existing leg parity golden file.

**Via-point rules** (F17b-D5). One pure function holds them, `viaProblems(has, from, via, to)` (`has` says whether a node is in
the version) in
`packages/shared/src/routes/`, which returns the first broken rule. The plan request check, findings
and publish, the leg endpoint and the console all call it. The worker needs no copy, because `api`
checks every request before enqueueing it. The rules:

*   a via node must be a node of the map version;
*   it may not equal the leg's own start or end node;
*   two consecutive via nodes may not be equal;
*   at most 8 per leg (the schema's `maxItems`);
*   a dock or another stop's node is allowed: the robot drives through it.

### §4 The leg endpoint

`GET /v1/sites/{siteId}/map-versions/{n}/route-leg` gains an optional, repeatable `via` query
parameter (`?from=12&to=40&via=31&via=33`), at most 8 values, in order. It answers one joined leg in
the existing `route-leg` shape. Problems:

*   `unknown-node` when `from`, `to` or any via is not in the version (unchanged type);
*   `invalid-via` (new, 422) when a via equals `from` or `to`, or two consecutive vias are equal.

The rate limit stays at 120 lookups per minute per session. A via-point edit changes one leg, so it
costs one lookup.

### §5 The engine: chains (F17b-D2: merge each chain into one unit)

`plan_order` (`engine/order.py`) gains the chains from the request. Before solving:

1.  **Build units.** Walk the request's stops in order. A stop with `locked` joins the unit of the
    row before it; otherwise it starts a new unit. A locked first row makes its unit **tied to the
    start**. `end.locked` makes the last unit **tied to the end**. Each unit has its members, a head
    (its first stop), a tail (its last stop), a weight (its member count) and its tied flags. No
    inside cost is kept: it is a constant that changes neither the order nor a drop; only whether
    the inside legs can be driven matters (step 2).
2.  **Check reachability per unit**, in F-16's order of checks (node in the version, reachable from
    the start, a way to the end):
    *   any member not in the version, or a via node not in the version → the unit is dropped;
    *   any inside leg unreachable (through its via-points) → dropped;
    *   the head unreachable from the start (for a start-tied unit: the first member from the start,
        through its via-points) → dropped;
    *   the tail with no way to the end (for an end-tied unit: through `end.via`) → dropped.

    Every member of a dropped unit is reported with the reason `chain_dropped` and the detail
    `{ "cause": <reason>, "node": <node id>, "via": <bool> }`: the cause is one of
    `unreachable_from_start`, `no_way_to_end`, `unreachable_in_order`, `node_not_in_version` or the
    new `via_unreachable`; `node` is the member's or via-point's node that caused it; `via` says
    which. The message is "{who} was left out with its locked chain: {cause text}", with one cause
    text per cause (for example "via-point at node 37 can't be reached"). `via_unreachable` only
    ever appears as a cause. A lock is never released by a plan (F17b-D13); §9 keeps the dropped
    chain in the draft.

    When a start-tied unit exists, "reachable from the start" for the free units means from that
    unit's tail, because the solver starts there; when an end-tied unit exists, "a way to the end"
    means to that unit's head, because the solver ends there (step 3).
3.  **Solve on units.** The cost from unit u to unit w is `cost[tail_u][head_w]`; from the start,
    `cost[start][head_w]`; to the end, `cost[tail_u][end]`. A start-tied unit is taken out of the
    free set, and the solver starts from its tail. An end-tied unit is taken out, and the solver ends
    at its head. If one unit is tied to both, or no free unit is left, the order is fixed and no
    solver runs (`solver: "fixed"`).
    *   **The solvers' search does not change; their inputs do.** `_held_karp`, `_ortools` and
        `_fixed` take a unit cost matrix (tail → head), the start and end costs and the unit
        weights, instead of node lists. Precedence positions are not needed with locks (step 4).
        OR-Tools prices an impossible arc at `DROP_PENALTY × 10 × the total weight` (today
        `DROP_PENALTY × 10`; at most 2e12 for 200 stops, within int64), so crossing one is never
        cheaper than dropping any unit. Its post-pass works on units: it drops the whole unit whose
        head cannot be reached from the previous tail, then checks the last tail to the end.
        With no locks the matrix equals today's node costs and every weight is 1, so the golden
        cases see the same input.
    *   **`EXACT_MAX = 12` counts free units** (F17b-D3). The exact solver's work grows with the
        number of things it orders, and a chain is one thing. A request with no locks has one unit
        per stop, so today's 12/13 boundary is unchanged.
    *   **A unit's drop penalty is `DROP_PENALTY` × its weight**, in both solvers: Held–Karp sums
        the weights of the missing units, and OR-Tools sets each unit's disjunction penalty. So
        dropping a five-stop chain costs five times as much as dropping one stop, and when the solver
        must choose it keeps more stops. A unit the solver drops drops all its members with
        `chain_dropped`.
    *   **`fixed`** keeps the array order; locks are satisfied by construction. A unit that cannot be
        reached in that order is dropped as a whole.
4.  **Precedence pairs and locks are not combined.** No caller sends pairs: the planner sends
    `{ kind: "free" }` (`apps/console/src/pages/routes/PlannerPage.tsx`). A request with
    `order.pairs` and any lock or via-point is refused with 422 `pairs-with-locks`. If one reaches
    the worker anyway, `plan_job.load()` fails the plan with `bad_input` and the new code
    `pairs_with_locks`. Requests with pairs and no locks are planned as today. Mapping pairs onto units waits for a caller that needs
    both.
5.  **Expand the order** back into stops: each unit's members in array order.

A request with no `locked`, no `via` and no `end.locked` builds one unit of weight 1 per stop, so
the solvers see the same input. F-16's golden tests run unchanged and must pass unchanged; this is
the check that old requests keep their meaning (G4).

**The OR-Tools hard constraint was rejected** (Alternatives): merging units leaves the solvers' drop
and first-solution behaviour as it is; with no locks the input is identical.

### §6 The plan contract

`humanagi.route-plan-request.v1` gains, all optional (`additionalProperties: false` stays):

*   `stops[].locked: boolean`, `stops[].via: nodeId[]` (≤ 8);
*   `end.locked: boolean`, `end.via: nodeId[]` (≤ 8); `end.nodeId` stays required whenever `end` is
    given, as today.

New checks, all 422, in this order inside `requestPlan` (`services/api/src/db/route-plans.ts`):

1.  The existing `route_nodes` check, which now includes the via ids: `unknown-node` for a start,
    end or via not in the version.
2.  `checkStops` (no database):
    *   `via-without-lock`: a row or `end` with via-points and `locked` not true;
    *   `pairs-with-locks`: §5 step 4.
3.  After reading each POI's `node_id` (today `requestPlan` reads only the POI ids):
    *   `invalid-via` when the first row has via-points but `start` is omitted (the worker's default
        home is not known in `api`, so the "equals the leg's start" rule cannot be checked);
    *   `invalid-via` for any other `viaProblems` rule (§3).

`humanagi.route-plan-result.v1` gains:

*   `stops[].locked` and `stops[].via` on `poi` and `end` stops: the intent the engine honoured,
    echoed;
*   `legs[]` built with `leg_via`;
*   `engine.chains: true` on every result from F-17b's worker (a new optional property of the
    `engine` object, which has `additionalProperties: false`);
*   `DROP_REASONS` += `chain_dropped`; `via_unreachable` is only a `cause` inside a `chain_dropped`
    detail, listed in its own `CHAIN_CAUSES`; the result schema describes that detail's shape
    (`{ cause, node, via }`); `FAILED_REASONS` += `engine_outdated`.
*   When an end-tied chain is left out, the end stop echoes no `locked` or `via` and the end leg is
    plain: the draft keeps its own end lock, with the chain after the planned stops (§9).

**Version skew guard.** On one host, `humanagi upgrade` restarts every container, so `api` and
`worker` change together. The worker does not validate requests against the schema; it reads the
fields it knows (`workers/worker/src/humanagi_worker/routes/plan_job.py`), so an old worker would
ignore locks and answer `ok`. When the planner reads a plan whose request has any lock or via-point,
whose state is `ok`, `ok_with_warnings` or `infeasible`, and whose result lacks `engine.chains`,
`api` returns it as `state: "failed"`, `reason: "engine_outdated"`, `result: null`; the stored row is
not changed. Plans that failed for another reason keep their own reason. The planner shows "The
planner service is out of date. Plan again when the upgrade has finished."

### §7 Publish and findings

Publish and findings (F-17a §5) change in three places:

1.  **Stop checks** add, as blocking findings:
    *   `route_via_missing`: a via node is not in the current version;
    *   `route_via_invalid`: §3's rules, or via-points on an unlocked row;
    *   `route_via_other_map`: the document's `viaMapId` is not the site's current Map (§2).
2.  **Legs** are recomputed with `legVia` from each row's `via` (and `endVia`), and compared with
    the document's legs on nodes and anchors, as today. `route_leg_unreachable`'s message names the
    via node when a via makes the leg unreachable.
3.  **The version row** stores the stops with `locked` and `via`, and `end_locked` and `end_via`.

Validity (F-17a §3) is unchanged; §8 below explains why.

### §8 Validity needs no change

A route version's stored legs hold the joined node lists and the anchors `anchorsOf` gave over them.
Validity walks the stored nodes on a later version's tables and recomputes `anchorsOf` over the same
list (`services/api/src/db/route-validity.ts:68-87`). So:

*   a via node that is gone, or an edge into it removed, shows as `hop_missing`;
*   an edge added elsewhere that changes where the robot's search leaves the joined path shows as
    `leg_changed`, as for any leg;
*   a via node that moved is not a drivability fact: the robot still drives the same nodes. Stop
    nodes that move are not checked either (F-17a).

No reason code is added, and validity answers stored before F-17b stay correct.

### §9 The lock rule (F17b-D4)

All intent edits go through one pure function in `packages/shared/src/routes/intent.ts`:

```text
Intent = { robotModel, startNode, endNode, stops: { poiId, locked, via: number[] }[],
           endLocked, endVia: number[], viaMapId: string | null }
Target = number | "end"                       // a stop row, or the leg into the end dock
Edit   = addStop(poiId, at?) | removeStop(index) | moveStop(from, to) | moveChain(head, to)
       | setLock(target, on) | addVia(target, nodeId, at?) | moveVia(target, from, to)
       | removeVia(target, index) | setStart(node) | setEnd(node) | setRobotModel(code)
       | unlockAll() | removeChain(index) | acceptPlan(result) | syncMap()
Notice = { kind: "leg_unlocked", stop: poiId | "end", removedVia: number[] }
       | { kind: "all_unlocked" } | { kind: "map_replaced" }
ApplyContext = { currentMapId: string }
applyEdit(intent, edit, ctx) → { intent, notices: Notice[], planCleared: boolean }
```

*   Notices are structured; the console formats them with POI and node names (below), so
    `applyEdit` stays pure.
*   `doc.plan` is not intent. It stays in the draft document beside it; when `planCleared` is true
    (§2's rule), the planner sets it to null. History snapshots `{ intent, plan }`, so undo restores
    both together.
*   `moveChain(head, to)`: `to` is the index the head occupies in the resulting list. Move up on a
    chain head moves the block above the whole previous unit (a chain or a single stop), and move
    down below the whole next unit, so neither chain breaks.
*   `syncMap()` clears every lock and via-point with the `map_replaced` notice when `viaMapId` is set
    and differs from `ctx.currentMapId`; `addVia` and `setLock(on)` set `viaMapId` to
    `ctx.currentMapId` when null. `removeChain(index)` removes the whole unit row `index` belongs to
    ("Remove chain" on a not-planned chain), as one undo step.

After the edit, one rule runs over the result:

*   **The rule.** For every locked leg, compare its two ends before and after the edit. A row's leg
    runs from the previous row's POI (or the start node, for the first row) to the row's own POI;
    the end leg runs from the last row's POI to the end node. If either end changed, set
    `locked = false`, clear `via`, and add the notice
    "Leg into {stop} unlocked; its via-point at {node} was removed" ("…its {m} via-points were
    removed"; "Leg into {stop} unlocked" when it had none). `{stop}` is the stop's POI name ("the end
    dock" for the end leg); `{node}` is the node's name and id, "Door D-4 (node 37)", or "node 37"
    when it has no name. Naming the stop avoids leg numbers that shift after the edit.
*   **`moveChain`** moves rows head…tail as one block. Inside the block, predecessors do not change,
    so the locks stay. The head's own lock (a start-tied chain) unlocks if the block leaves the
    first position, by the same rule.
*   Move up and move down on a chain's head call `moveChain`; on any other member they call
    `moveStop`, and the rule unlocks what breaks. Dragging the head drags the block; dragging another
    member drags that stop alone.
*   `addVia` on an unlocked row also sets `locked = true`. `setLock(…, false)` clears `via`, with the
    same notice. `unlockAll` clears every lock and via-point, with one notice "All legs unlocked".
*   `acceptPlan` merges the result into the intent. The planned stops take the solver's order, with
    their locks and via-points from the result's echo. Each chain the plan dropped (`chain_dropped`)
    stays in the intent whole, with its locks and via-points, after the planned stops in its old
    order. The "Not planned: {the plan's drop message, which names the cause}" mark is not stored: it is worked out from `doc.plan`, as the
    members listed in its result's `dropped` with `chain_dropped`, so it lasts as long as
    `doc.plan`. When the chain's legs cannot be driven (the usual case: an unreachable via-point or
    member), `route_via_missing` or `route_leg_unreachable` block publish until the person fixes the
    via-point, unlocks the chain or removes it. A chain the solver dropped whose legs can be driven is
    simply kept after the planned stops and can be published. A single free stop that F-16 drops is
    left out and listed, as in F-17a.

The function is the only place the rule lives. The console calls it, and its unit tests cover the
state × edit table (Detailed Implementation Plan, item 18).

### §10 Console

**Planner panel.**

*   **One planning button** (F17b-D6): "Auto-plan" when no leg, including the end leg, is locked;
    "Re-plan unlocked" when any is. "Unlock all" beside it, shown only when something is locked. When every
    row is in one chain tied to both docks, the button reads "Re-plan unlocked" and is disabled with
    the tooltip "Every stop is locked".
*   **Stop rows** gain:
    *   a lock toggle ("Lock leg to this stop", Lucide `lock` / `lock-open`, `aria-pressed`);
    *   the via-points as chips ("via Door D-4 (node 37)", or "via node 37" with no name), each with
        a remove button;
    *   "Add via-point", which opens a searchable node list (by id and name, as `PoiPicker` does)
        and also arms the map: the next node clicked on the map becomes the via-point. Under it the
        line "The robot passes this point in normal driving. It is not a barrier: use a no-go zone to
        keep a robot out.";
    *   the stop heading, read-only: "Stop heading 270°", in degrees anticlockwise from the map's x
        axis (`nodeYaw`, rounded, 0–359), in Roboto Mono with tabular figures, as other values
        (CLAUDE.md §20.2 `data` style) (F17b-D7).
*   **The End row** shows the leg into the end dock with the same lock toggle and via-points.
*   **Drag to reorder** with pointer and touch, built on Pointer Events in `StopList` with no new
    dependency; the move-up and move-down buttons stay for the keyboard. Dragging a chain's head
    moves the whole chain; the row it will land on is ringed while dragging.
*   **Notices** from `applyEdit` appear in a polite live region above the stop list, and stay until
    the next edit.
*   **Not planned** chains (§9) show their cause on each row and a "Remove chain" action.
*   **Summary line** "{k} legs locked · {m} via-points" under the KPIs.

**The canvas.** `EditorCanvas` is unchanged apart from the planner's props:

*   while "Add via-point" is armed, the planner removes `"graph"` from the canvas's set of
    unpickable layers (its `locked` prop, unrelated to locked legs), so nodes can be picked, and the canvas's existing node click (`{ layer: "node", nodeId }`) adds the via-point;
    Escape disarms;
*   `extraLayers` add: via-points as hollow `accent` circles; a lock glyph at the middle of each
    locked leg; in compare, the version's route as a dashed line.

**Legs in the browser.**

*   A cache keyed by `(map version, from, via, to)` holds every leg the planner has looked up or
    received in a plan result, for the page's life. The robot model does not change a leg (the leg
    endpoint only checks that it exists), and the engine version cannot change without a reload.
*   After an edit, only legs whose key is not in the cache are looked up, one after another as
    today; the cache removes the case that would need more (undo after a plan).
*   On a 429 the planner waits 5 s and retries, up to 3 times, and the legs still missing read
    "Refreshing"; after that it shows "Legs could not be refreshed. Try again."
*   Autosave saves the intent with the legs when every leg is known, and with
    `legs: { versionNumber: null, items: [] }` otherwise; it never waits for lookups. Publish
    recomputes the legs and, on `legs-mismatch`, the planner looks them up and retries, as in F-17a.
*   Each lookup carries the edit's generation number; an answer for an older generation is only put
    in the cache, never applied to the document.
*   A drag looks up legs only on drop.

**Undo and redo** (F17b-D8).

*   `History` in `packages/shared/src/maps/editor/edit.ts` becomes `History<T = MapDocument>` where
    it is, unchanged in behaviour; the map editor's uses keep their meaning.
*   The planner keeps a `History<Intent>`. Snapshots hold intent only. After undo or redo, legs come
    from the cache or are looked up.
*   A map refresh (F-17a CUJ 5) looks legs up again and is not an undo step.
*   History resets on reload, take-over, publish, discard and a stale-revision reload.
*   Keyboard: Ctrl/Cmd+Z and Ctrl/Cmd+Shift+Z, plus Undo and Redo buttons with `aria-label`.

**Compare** (F17b-D9).

*   "Compare with r{n}" (the latest), with a menu of every published version. It reads
    `GET …/routes/{id}/versions/{n}` (stops, legs, `endLocked`, `endVia`, and validity on the current
    version) and, when both are on the same Map, `GET …/map-versions/{k}/graph` for the version's
    node positions. Both reads need only `fleet.view`. Reading the validity may store it, as any
    first read does (F-17a §3).
*   **Same Map:** the version is drawn dashed in the map's neutral colour (`MapColours.neutral`, the
    secondary text colour), the draft solid in `accent`, with
    a legend naming both.
*   **The list:** stops added, removed and moved. Among the stops both contain, the longest common
    subsequence in order is unmoved and every other shared stop is "moved", so adding one stop at
    the front moves nothing;
    distance for both; legs that differ, matched by their (from POI or start, to POI or end) pair and
    compared on nodes and anchors; a leg whose via-points changed but whose nodes did not is listed
    as "via-points changed, same path".
*   **Time** by the version's validity on the current version: `valid` shows its `time_s` beside the
    draft's; `needs_replan` shows "Time on v{n} unavailable: needs re-plan"; `evaluating` and
    `tables_unavailable` show "Time unavailable".
*   **Re-map:** the validity answer is `map_replaced`; compare shows stop changes and the two
    distances, no overlay and no time, and the line "r{n} was planned on a replaced Map".
*   Compare is read-only and closes with Escape or "Close compare".

**Operators** (F17b-D12). "Try a plan" uses the same intent, `applyEdit`, history, cache and compare, in the
browser. TanStack Router's `useBlocker` (with `enableBeforeUnload`) warns on leaving when the local
intent differs from the intent the planner seeded. `use-route-draft` exposes `loadSeq`, a counter
bumped on every load, reload, take-over, stale-revision reload, publish and discard; the planner
resets its History when it changes.

### §11 Observability

*   The worker's `plan_completed` log event (in `plan_job.run()`) gains `unit_count`, `chain_count`,
    `via_count` and `chain_dropped_count`, carried from `solve()` on its `Finish`.
*   The publish audit `routes.version.published` details gain `locked_legs` and `via_points`
    (counts).
*   Via-point and lock edits set new timing marks `route-edit-start` and `route-edit-end`; reorders
    keep F-17a's `route-reorder-start` and `route-reorder-end`.

### §12 Rollout and rollback

*   **Order:** one migration (additive columns with defaults), then `api`, `worker` and the console
    together, as `humanagi upgrade` does on one host.
*   **No engine version bump** (F17b-D10): travel tables, `legOf` and `anchorsOf` give the same
    answers for every leg without via-points, so no table is rebuilt and no validity answer is
    recomputed.
*   **Rollback to F-17a code:** published versions keep their joined legs, and validity walks them
    correctly; the old `api` ignores the new columns, and its response serializer drops properties
    its schemas do not list, so locks and via-points are hidden but not lost. (Requests are validated
    with Ajv's `removeAdditional: false`, `services/api/src/server.ts`, so the old `api` refuses a
    request carrying the new fields rather than storing part of it.) Open drafts lose their locks
    and via-points at the next autosave. The rollback note in the release says so.

## Decisions

| ID | Decision | Where |
| --- | --- | --- |
| F17b-D1 | Locks and via-points are flags on each stop row (`locked`, `via`) plus `end`/`endLocked`/`endVia`, the same in the plan request, the draft and the version | §2 |
| F17b-D2 | Each chain is merged into one unit before solving; the solvers' search is unchanged, their inputs become units with weights | §5 |
| F17b-D3 | `EXACT_MAX` counts free units | §5 |
| F17b-D4 | One lock rule: an edit that changes either end of a locked leg unlocks it and removes its via-points, with a notice and undo; the chain head moves the block | §9 |
| F17b-D5 | A via-point is passed, never stopped at: a joined leg, no extra navigate target; one rules helper and a cap of 8; tied to its Map | §2, §3 |
| F17b-D6 | One planning button, "Auto-plan" or "Re-plan unlocked", plus "Unlock all" | §10 |
| F17b-D7 | Stop heading read-only; no settable heading (reverses F-17a's "Not planned" only for display) | §10 |
| F17b-D8 | Undo over intent with a generic `History<T>`; legs from a browser cache | §10 |
| F17b-D9 | Compare with any published version, the latest by default; overlay only on the same Map | §10 |
| F17b-D10 | No engine version bump; additive contract; a skew guard; pairs and locks refused together | §5, §6, §12 |
| F17b-D11 | Keeping out stays in the map; no per-route avoidance | Non-Goals |
| F17b-D12 | Operators get every tool locally and keep nothing | §10 |
| F17b-D13 | A chain that cannot be driven is not planned as a whole and stays in the draft; a lock is never released by a plan; drop penalty weighted by chain size | §5, §9 |

--------------------------------------------------------------------------------

## Alternatives Considered

### Shaping the path

#### A per-route "avoid this area" setting (F17b-D11)

*   **Mechanism:** a route lists edges or an area to avoid; its legs are planned with those edges
    removed or made expensive.
*   **Pros:** says what the site manager means for the "busy corridor" case; one setting instead of
    several via-points.
*   **Cons:** the travel tables are stored per map version for the whole graph; a per-route cost
    change makes them wrong for that route, so every edit needs a fresh path search in `api`, and the
    1 s leg-edit target gets harder. Validity (ADR-0059) walks the same tables and would need the
    route's own costs. The legacy robot only stays out if the anchors force it, so the result has to
    end in the node list anyway.
*   **Reason for rejection:** Rejected by author: keeping out belongs to the map (no-go zones, walls,
    edge cost) and to F-15c closures, for every robot; no case needs per-route avoidance yet. A new
    item if one appears.

#### Via-points as free positions on the floor

*   **Mechanism:** a person drags the route line to any point; the planner routes through it.
*   **Cons:** the engine plans on the route graph only (ADR-0058); a point off the graph means
    nothing to the robot.
*   **Reason for rejection:** Rejected by author: a free point would need a path search off the
    graph that the robot cannot follow; snapping to a node costs only the choice of a nearby node.

#### A via-point as an extra navigate target (F17b-D5)

*   **Mechanism:** each via-point is stored as an anchor and sent to the robot as its own navigate
    step.
*   **Pros:** the robot is told about the door explicitly.
*   **Cons:** publish recomputes each leg and refuses on any anchor difference
    (`services/api/src/db/routes.ts:884-920`), and validity recomputes anchors over the stored nodes
    (`route-validity.ts:68-87`). F-17b changes publish to `legVia` anyway, so the lasting costs are
    these: validity's `anchorsOf` would not find a forced anchor again and would read
    `leg_changed`; the robot pauses at every navigate target, so at every door; and during on-board
    recovery the robot leaves the planned path whatever its targets are, so a forced target is no
    stronger guarantee. The joined node list already makes the robot drive through the node in
    normal driving.
*   **Reason for rejection:** Rejected after review: a pause at every via-point and a validity
    mismatch, for no gain in the one case (recovery) where the robot might miss the node.

#### Splitting a leg into sub-legs at each via-point

*   **Mechanism:** a leg with k via-points is stored as k + 1 legs.
*   **Cons:** leg numbering, validity's `leg` field, "Leg 4 changed" marks and compare's leg matching
    all assume one leg per stop pair.
*   **Reason for rejection:** Rejected after review: one joined leg per stop pair.

### Locks

#### Via-points without locks (the simplest option weighed)

*   **Mechanism:** a via-point belongs to the leg between its two stops; Auto-plan is unchanged; a
    `fixed` order keeps a hand-made sequence.
*   **Pros:** no engine or contract change for ordering; no lock rule to learn.
*   **Cons:** the next Auto-plan loses every via-point whose two stops end up apart, and every
    hand-made order unless everything is fixed.
*   **Reason for rejection:** Rejected by author: via-points must survive planning again. The cost
    of the coupling is accepted: each via-point removes the solver's freedom to separate its two
    stops, for one simple rule (a via-point always sits on a locked leg).

#### Via-points as arc overrides, dormant when their stops are apart

*   **Mechanism:** a via-point is keyed by its ordered (from, to) stop pair; the solver prices the
    move from one to the other with the joined leg's cost; when the two stops end up apart the
    via-point stays in the intent, inactive, and returns if they become adjacent again.
*   **Pros:** the solver keeps its freedom to order the stops; a path preference does not force an
    order.
*   **Cons:** intent stops being positional, so the states that F17b-D1 removed come back (a pair
    naming a removed stop, the same pair in both directions); inactive via-points need their own
    display and clean-up; every request needs per-pair cost overrides in the worker.
*   **Reason for rejection:** Rejected after review: more states and UI for freedom the author did
    not ask for; locks keep one rule.

#### A hard "next stop" constraint in OR-Tools

*   **Mechanism:** `NextVar(a) == b` for each locked pair, plus the same in Held–Karp.
*   **Cons:** conflicts with the disjunctions that drop unreachable stops; with the first-solution
    strategy F-16 uses, OR-Tools may find no solution, which today reports every stop unreachable.
    Held–Karp needs a new state rule. Costs inside a chain through via-points are not on any arc.
*   **Reason for rejection:** Rejected after review: chains are merged into units before solving
    (F17b-D2), and neither solver changes inside.

#### A separate chains list in the plan request

*   **Mechanism:** `chains: [{ pois, atStart, atEnd, via }]`, with stops unchanged; `api` translates
    the draft's flags into it.
*   **Pros:** close to how the solver groups stops.
*   **Cons:** needs checks for a POI in two chains, a chain POI not in stops, empty chains and two
    start-tied chains; two shapes to keep in step.
*   **Reason for rejection:** Rejected by author: flags on each stop (F17b-D1) make those states
    impossible to write.

#### Intent stored on legs

*   **Mechanism:** `locked` and `via` on each stored leg; the request gains a legs list.
*   **Pros:** no version migration (the end leg is the last leg).
*   **Cons:** draft legs are derived and cleared on reopen, so the draft needs a separate intent list
    anyway; a leg keyed by its stop breaks when the stop is removed.
*   **Reason for rejection:** Rejected by author: it saves one small migration but needs a second
    intent list in the draft and breaks when a stop is removed; flags on each stop (F17b-D1) need
    neither.

#### Refusing edits next to a lock

*   **Mechanism:** removing, inserting or dragging next to a locked stop is refused until the person
    unlocks it.
*   **Cons:** a different refusal per edit; more clicks for the common case.
*   **Reason for rejection:** Rejected by author: one rule (the edit unlocks that leg, with a notice
    and undo) covers every edit, where refusals would need a message per edit and an extra unlock
    step each time (F17b-D4).

#### Releasing a lock when a chain cannot be planned

*   **Mechanism:** like F-16's released precedence pairs: the plan breaks the chain and warns.
*   **Cons:** changes a person's decision; only a warning in the plan result records it.
*   **Reason for rejection:** Rejected by author: the chain is not planned as a whole, stays in the
    draft with its reason, and blocks publish until the person acts
    (F17b-D13).

#### Two buttons, Auto-plan beside Re-plan unlocked (screen 04)

*   **Cons:** Auto-plan would remove every lock and via-point while looking like the default action.
*   **Reason for rejection:** Rejected by author: one button whose label follows the state, plus
    "Unlock all" (F17b-D6).

### Undo and compare

#### Undo over whole documents, legs included

*   **Mechanism:** snapshot the draft document as the map editor does, legs and all.
*   **Cons:** a leg lookup that comes back after an undo overwrites it; a map refresh becomes an undo
    step that restores old-version legs; snapshots carry up to 201 legs of hops each.
*   **Reason for rejection:** Rejected after review: snapshots hold intent; legs come from a cache
    (F17b-D8).

#### Compare with the latest version only

*   **Pros:** what screen 04 shows; less UI.
*   **Cons:** an older version cannot be checked before rolling back to it.
*   **Reason for rejection:** Rejected by author: offering any version adds one menu to the same
    code, which takes the version number; the latest stays the default (F17b-D9).

#### Drawing the version's route on the current map after a re-map

*   **Cons:** node ids do not carry across a re-map, so the line would be drawn at wrong positions or
    not at all.
*   **Reason for rejection:** Rejected after review: after a re-map, compare shows stop changes and
    the two distances, no overlay and no time.

### Engine and rollout

#### Bumping the engine version (F17b-D10)

*   **Pros:** marks results that may contain chains.
*   **Cons:** every version's tables are rebuilt and every route is re-validated, for identical
    answers; lookups answer "tables pending" meanwhile.
*   **Reason for rejection:** Rejected after review: tables, `legOf` and `anchorsOf` are unchanged;
    `engine.chains` and the skew guard mark the new results.

#### A v2 plan contract

*   **Mechanism:** a `humanagi.route-plan-request.v2` with the chain fields, beside v1.
*   **Cons:** two contracts to serve; every change is additive, and stored `plan_result` rows stay
    valid under v1.
*   **Reason for rejection:** Rejected after review: CLAUDE.md rule 18 asks for a new major version
    only for a breaking change, and within a version changes are additive only; this one is
    additive, so v1 is widened.

### Other

#### A settable approach heading (F17b-D7)

*   **Mechanism:** a heading per stop that the robot would turn to on arrival.
*   **Cons:** the robot drives the anchored path, so its arrival edge is already decided; the stop
    heading is the node's (ADR-0057). A setting here would not reach the robot.
*   **Reason for rejection:** Rejected by author: a setting that cannot reach the robot would
    mislead; the stop heading is shown read-only.

#### Saving operators' tried plans

*   **Mechanism:** an operator's tried plan is kept as a second kind of draft, or handed to a site
    manager.
*   **Cons:** a draft with no owner, lease or audit; a site manager can rebuild a via-point in
    seconds.
*   **Reason for rejection:** Rejected in F-17a (F17-D9), unchanged here (F17b-D12): the cost of a
    second draft kind outweighs rebuilding a tried change.

#### Archiving routes

*   **Mechanism:** an archived flag that hides a route from the list and from dispatch.
*   **Cons:** a new state for lists, dispatch (F-18) and validity, while obsolete routes cost
    nothing until read and a route with no published version can already be deleted.
*   **Reason for rejection:** Rejected by author for F-17b: no data shows a need; removed from the
    backlog item and left to a new item if data shows one.

## Risks and Mitigations

| Risk | Mitigation | Owner |
| --- | --- | --- |
| The robot misses a via-point during on-board recovery or a local re-plan, and drives the way the site manager wanted to avoid | The design and the UI call a via-point a preference, not a barrier, and point to no-go zones for keeping out (CLAUDE.md rule 5). F-19's deviation policy should respect via-points | F-17b (wording); F-19 (policy) |
| A plan cannot drive a chain | The chain stays in the draft whole, marked "Not planned", and its blocking findings stop publish until the person acts (§9) | F-17b |
| The solver drops a large chain to keep one stop | Drop penalty weighted by member count (§5), with an engine test where a chain and a stop exclude each other | F-17b |
| Via node ids from an old Map point at unrelated nodes after a re-map | `viaMapId`, cleared via-points and locks, and `route_via_other_map` (§2, §7) | F-17b |
| `legVia` and `leg_via` drift apart | One `legFromNodes` step per language; parity cases on the real site graphs, including a U-turn and an unreachable via; one `viaProblems` helper for the rules | F-17b |
| An old worker ignores locks | The skew guard returns `engine_outdated` (§6) | F-17b |
| Rapid edits hit the 120 per minute leg-lookup limit | The browser cache, lookups only on drop, and retry after `Retry-After` with "Refreshing" legs (§10) | F-17b |
| Publish cost with many via-points | At most 8 per leg: 9 path walks in memory per leg, up to 201 legs, on tables already loaded; the leg benchmark tracks it | F-17b |
| Compare shows a time from older speeds | The version's time is shown only when its validity is `valid`; otherwise "time unavailable" with the reason (§10) | F-17b |
| A rollback to F-17a loses locks and via-points in open drafts | Published versions keep them (the old serializer only hides them); the release note says so (§12) | F-17b |
| The 1 s leg-edit target is not met on the minimum server | Measured with F-16's deferred measurement before the first pilot; the CI benchmark catches regressions until then | Before the first pilot |

**Security.** F-17b adds no endpoint and no permission. The `via` parameter and the new request and
draft fields are checked by JSON Schema (`additionalProperties: false`, at most 8 integers per leg)
and every node id is checked against the version. `end_locked` and `end_via` are columns of an
existing tenant table with forced row-level security and insert-only grants, so no new tenancy path
exists. Compare reads only versions and map data the person can already open under `fleet.view`.
Operators' documents never leave the browser.

## Non-Functional Requirements

*   **Performance (NFR-22).** A joined leg with 8 via-points on site A's tables is benchmarked in CI
    against a committed baseline and fails above 2× it, as `bench_plan.py` does for plans. The 1 s
    leg-edit target, end to end on the minimum self-hosted server (4 vCPU, 16 GB), is measured with
    F-16's deferred measurement before the first pilot. Plans without locks take the same time as
    today; a 100-stop case with chains joins the plan benchmark.
*   **Security and tenancy.** As in "Risks and Mitigations": no new endpoint or permission; schema and
    node checks on every new field; existing RLS and grants.
*   **No data loss.** Autosave saves the intent every time and never waits for legs (§10). Publish stores the server's
    legs. Undo history is in the browser and is not audited; publish is.
*   **Accessibility.** G10: every map action has a list equivalent, keyboard only, both themes, axe in
    the stories and the end-to-end test; notices in a polite live region.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Each item names its files, marked (new) or (modify), and what changes; the reason is in the
Technical Plan section the item cites. Paths are from the repository root.

*   Each phase ends with the Verification Plan's automated checks passing locally before the push.
*   Generated files are never edited by hand: each item names the command that regenerates them.

### Phase P1: contract, joined legs and chains

1.  **Contract.** `packages/shared/src/routes/schema.ts` (modify):
    *   `routePlanRequestSchema`: `stops[].locked` (boolean), `stops[].via` (array of node ids,
        `maxItems: 8`); `end.locked`, `end.via` (same); `end.nodeId` stays required when `end` is
        given (TP §6);
    *   `routePlanResultSchema`: `stops[].locked`, `stops[].via` (optional), `engine.chains`
        (optional boolean), the `chain_dropped` detail shape (TP §5 step 2);
    *   `DROP_REASONS` += `chain_dropped`; `FAILED_REASONS` += `engine_outdated`;
        `BAD_INPUT_CODES` += `pairs_with_locks`;
    *   `ROUTE_PROBLEM_TYPES` += `invalid-via`, `via-without-lock`, `pairs-with-locks`;
    *   `routeLegSchema` unchanged (a joined leg has the same shape).

    `packages/shared/src/routes/index.ts` (modify): the hand-written `RoutePlanRequest` gains the
    same fields. `packages/shared/src/routes/via.ts` (new): `viaProblems` with the signature and
    rules of TP §3; exported from `index.ts`. `packages/shared/src/routes/via.test.ts` (new): each
    rule, and `null` for a valid list.

    Generated: `route-plan-request.schema.json`, `route-plan-result.schema.json` and
    `validators.gen.ts`, by `pnpm --filter @humanagi/shared gen:routes`.
    `packages/shared/src/routes/schema.test.ts` (modify): a request with locks and via-points
    validates; `via` with 9 items, a non-boolean `locked` and an unknown field fail; an F-16 request
    and a stored F-16 result still validate.
2.  **Joined legs, Python.** `workers/worker/src/humanagi_worker/routes/engine/legs.py` (modify):
    `leg_from_nodes(tables, nodes, label=None)` extracts the current hop, warning, anchor, length and
    time step from `leg`; `leg_via(tables, a, via, b, label=None)` builds the joined node list and
    calls it (TP §3); `leg` calls `leg_via` with no via-points. `path` and `anchors` are unchanged.
    `workers/worker/src/humanagi_worker/routes/engine/__init__.py` (modify): `__all__` exports
    `leg_via` and `leg_from_nodes`.
    `workers/worker/tests/routes/test_engine.py` (modify), beside the existing leg tests: a leg
    through one and through three via nodes on site A; a U-turn via at the first degree-1 node
    becomes an anchor; an unreachable via gives an empty leg; time counts the navigate overhead once
    per anchor of the joined list, against a hand-computed value.
3.  **Joined legs, TypeScript.** `services/api/src/db/route-tables.ts` (modify): `legFromNodes(t,
    nodes)` takes the shared step out of `legOf` and `walkStored` (which reuses its hop and time
    part and keeps returning the first missing arc); `legVia(t, from, via, to)` (TP §3);
    `legOf(t, a, b)` returns `legVia(t, a, [], b)`. `walkStored`'s answers do not change: the
    existing validity tests pass unchanged. `services/api/src/db/route-tables.test.ts` (new): the
    same cases as item 2.
4.  **Parity.** `workers/worker/tests/routes/gen_golden_legs.py` (modify): `legs_for` returns
    `{ source, legs, joined }`, `joined` a list of `{ from, via, to, leg }`. Cases are chosen
    deterministically: seeded like `pairs_for`, plus a U-turn at the first degree-1 node and one
    unreachable via. `packages/shared/fixtures/routes/golden-legs-site-{a,c}.json` (modify) are
    regenerated by `uv run python tests/routes/gen_golden_legs.py` in `workers/worker`; the
    freshness test in `test_legs.py` stays valid because `joined` comes from `legs_for`.
    `services/api/src/routes/route-legs.test.ts` (modify) gains `goldenJoined()` and checks `legVia`
    against every case: identical nodes, anchors, hops, length and time.
5.  **Chains in the engine.** `workers/worker/src/humanagi_worker/routes/engine/order.py` (modify):
    *   `plan_order` gains `locks: list[bool]`, `vias: list[list[int]]`, `end_locked: bool`,
        `end_via: list[int]` (defaults: none locked, no via-points);
    *   units as TP §5 step 1 defines them, built with the reachability checks of step 2 (from a
        start-tied tail and to an end-tied head when there are any), which drop a unit with
        `chain_dropped` and the detail shape of step 2;
    *   the three solvers take a unit cost matrix (tail → head), start and end costs and unit
        weights instead of node lists; the drop penalty is weighted; OR-Tools' impossible-arc price
        is `DROP_PENALTY × 10 × total weight`; its post-pass works on units (TP §5 step 3);
    *   `EXACT_MAX` compares with the number of free units;
    *   the order is expanded back to stop nodes;
    *   `Ordering` gains `units: int = 0` and `chains: int = 0`, after `reason`, so the two
        positional constructions (`order.py`, `plan_job.py`) still work.

    `workers/worker/src/humanagi_worker/routes/engine/__init__.py` (modify): the `plan()` wrapper
    gains the keyword arguments `locks`, `vias`, `end_locked`, `end_via` and forwards them.
6.  **Result and job.** `workers/worker/src/humanagi_worker/routes/engine/result.py` (modify):
    `build_result` gains `stop_intent: Mapping[int, tuple[bool, list[int]]]` (keyed by stop node) and
    `end_intent: tuple[bool, list[int]]`; legs with `leg_via`; `stops[]` echo `locked` and `via` on
    `poi` and `end` stops; `engine.chains = True`; the `chain_dropped` message and one cause text per
    cause (TP §5 step 2).
    `workers/worker/src/humanagi_worker/routes/plan_job.py` (modify):
    *   `load()` fails the plan with `bad_input` and `{ code: "pairs_with_locks" }` when the request
        has `order.pairs` and any lock or via-point (TP §5 step 4);
    *   `solve()` reads `locked`, `via`, `end.locked` and `end.via`, passes them to `plan()` and to
        `build_result`, and puts `unit_count`, `chain_count`, `via_count`, `chain_dropped_count` on
        `Finish.stats` (a new field, `dict[str, int]`, default empty);
    *   `run()`'s `plan_completed` event logs `Finish.stats` (TP §11).
7.  **Engine tests.** `workers/worker/tests/routes/test_engine.py` (modify):
    *   a request with no locks gives exactly the same `Ordering` as before for every existing case
        (the unchanged golden tests in `test_golden.py` also cover this);
    *   chains on site A and site C with Held–Karp (≤ 12 free units, including a 20-stop request in
        8 units) and OR-Tools (13+ free units), against a brute-force optimum over unit orders for
        up to 8 units;
    *   a start-tied, an end-tied and a both-tied chain; every stop locked (`solver: "fixed"`);
    *   a chain with an unreachable member and with an unreachable via: every member
        `chain_dropped` with the cause in `detail`, other stops still planned;
    *   a chain of 10 stops and a single stop that cannot both be placed (a one-way edge): the chain
        is kept, in both solvers, and no impossible arc is crossed;
    *   a free unit reachable from the start but not from a start-tied tail is dropped with
        `unreachable_from_start`; likewise to an end-tied head with `no_way_to_end`;
    *   `fixed` with locks; the result's echoed `locked`/`via` equal the request's.

    `workers/worker/tests/routes/test_plan_job.py` (modify): a locked request end to end through
    `solve`; pairs with locks fail with `bad_input` `pairs_with_locks`; `Finish.stats` filled.
    `workers/worker/tests/routes/test_contract_schemas.py` (modify): results with chains validate
    against the regenerated result schema.
8.  **Request checks in `api`.** `services/api/src/db/route-plans.ts` (modify): `checkStops` adds
    `via-without-lock` and `pairs-with-locks`. `requestPlan` selects `poi_id, node_id`, adds the via
    ids to its `route_nodes` check and applies TP §6 step 2 with `viaProblems`.
    `services/api/src/plugins/problem.ts` (modify) registers, all 422: `invalid-via` ("Invalid
    via-point"), `via-without-lock` ("Via-points need a locked leg"), `pairs-with-locks` ("Order
    pairs can't be combined with locks"). `services/api/src/routes/route-plan-schemas.ts`: no
    change, it derives the body from the shared schema.
    `services/api/src/routes/route-plans.test.ts` (modify): each new 422; an F-16 request accepted
    unchanged. `services/api/test/db/route-plans.int.test.ts` (modify): the node and via checks
    against the database.
9.  **Skew guard.** `services/api/src/db/route-plans.ts` (modify), in the plan read (`planOf`): TP
    §6's rule, only for `ok`, `ok_with_warnings` and `infeasible`, the row unchanged. Tested in
    `services/api/src/routes/route-plans.test.ts`.
10. **Leg endpoint and OpenAPI.** `services/api/src/routes/route-legs.ts` (modify): `via` in
    `LegQuery` (`Type.Optional(Type.Array(NodeId, { maxItems: 8 }))`, a repeatable query parameter),
    `viaProblems` mapped to `unknown-node` and `invalid-via`, `legVia`.
    `services/api/src/routes/route-legs.test.ts` (modify): a joined leg, each problem, the 9th via
    refused by the schema. `services/api/openapi/v1.json` (modify, generated) by
    `pnpm --filter @humanagi/api openapi:update`, so `src/openapi.test.ts` passes at the end of P1.
11. **Benchmarks** (both record their first baseline from a CI run, as F-16 did).
    *   `services/api/scripts/bench-route-leg.ts` (new), inside the existing `scripts` tsconfig
        include: builds a joined leg with 8 via-points on site A's golden tables 200 times and
        prints the median; with `--baseline <file>` it exits 1 above 2× the file's `median_ms`, and
        passes with a printed median while `median_ms` is `null`.
        `services/api/scripts/bench-route-leg-baseline.json` (new) holds
        `{ "source": "not yet recorded", "median_ms": null }` until the first CI value is committed.
        `services/api/package.json` (modify) adds `"bench:route-leg": "tsx
        scripts/bench-route-leg.ts"`. `.github/workflows/ci.yml` (modify): a step in the `node` job
        runs `pnpm --filter @humanagi/api bench:route-leg --baseline
        scripts/bench-route-leg-baseline.json`.
    *   `workers/worker/tests/routes/bench_plan.py` (modify) becomes multi-case: `site_a_100`
        (today's case, unchanged) and `site_a_100_chains` (100 stops in 40 units with 10
        via-points, through OR-Tools, 3 runs to bound CI time), each compared with its own entry.
        `workers/worker/tests/routes/bench-baseline.json` (modify) moves today's values under
        `cases.site_a_100` and adds `cases.site_a_100_chains` with `median_s: null`.

### Phase P2: drafts, versions, publish

12. **Draft and version schemas.** `packages/shared/src/routes/schema.ts` (modify):
    `routeDraftSchema` gains `stops[].locked`, `stops[].via`, `endLocked`, `endVia`, `viaMapId`
    (optional); `routeVersionSchema` gains the same on its stops and `endLocked`, `endVia`, `mapId`
    (required in the response; `false`, `[]` for old versions). `ROUTE_FINDING_RULES` +=
    `route_via_missing`, `route_via_invalid`, `route_via_other_map`.
    `packages/shared/src/routes/index.ts` (modify): `RouteDraftDocument` and `emptyRouteDraft` gain
    the fields. Regenerate with `pnpm --filter @humanagi/shared gen:routes`.
    `services/api/src/routes/route-schemas.ts`: no change, it derives from the shared schemas.
13. **Migration.** `db/migrations/<timestamp>_route_version_end_leg.sql` (new; the timestamp is set
    when written, after `20270118100000`), in the house form: a header comment naming F-17b,
    `-- migrate:up`, `SET LOCAL ROLE humanagi_owner;`, `ALTER TABLE app.route_versions ADD COLUMN
    end_locked boolean NOT NULL DEFAULT false, ADD COLUMN end_via jsonb NOT NULL DEFAULT '[]' CHECK
    (jsonb_typeof(end_via) = 'array');`, `RESET ROLE;` and an empty `-- migrate:down`. No grant
    change. `services/api/test/db/catalog.int.test.ts` (modify): a new test, modelled on the
    `robot_presence` column test, checks the two columns, their defaults and NOT NULL, and the
    CHECK constraint's definition (an insert would need a whole route version; the definition is
    what PostgreSQL enforces).
14. **Publish, findings and reads.** `services/api/src/db/routes.ts` (modify):
    *   the stop checks add `route_via_missing`, `route_via_invalid` (both from `viaProblems`) and
        `route_via_other_map` (TP §7);
    *   legs computed with `legVia` from each row's `via` and `endVia`; `route_leg_unreachable`'s
        message names the via node when a via makes the leg unreachable; the comparison with the
        document's legs is unchanged;
    *   the insert stores stops with `locked` and `via` and the two new columns;
    *   `VERSION_SELECT`, `VersionRow`, `VersionView` and `versionView` read and return `endLocked`,
        `endVia` and `mapId`;
    *   `documentFromLatest`, the one function behind reopen and discard, uses `intent.ts`'s mapping
        (item 18): it copies `locked`, `via`, `endLocked`, `endVia` and sets `viaMapId` when the
        latest version's Map is the current one, and copies no via-points or locks otherwise (TP §2);
    *   `routes.version.published` details add `locked_legs` and `via_points`.

    `packages/db/src/audit/actions.ts` (modify): the `routes.version.published` details schema gains
    `locked_legs` and `via_points`, both `Type.Integer({ minimum: 0 })`.
15. **API tests.** `services/api/test/maps/route-versions.maps.test.ts` (modify):
    *   publish with a via-point on a middle leg and on the end leg stores joined legs and the
        intent; the version reads them back with `mapId`;
    *   the version's validity on its own map version is `valid` (no `leg_changed`);
    *   reopen after publish brings back locks and via-points;
    *   `route_via_missing` for a via node not in the version, and (in
        `route-validity.maps.test.ts`) after a map edit that removes the via node;
        `route_via_invalid` for a via on an unlocked row; a lock-only draft with no via map
        publishes;
    *   `legs-mismatch` when the document's leg ignores its via;
    *   a document carrying another Map's `viaMapId` and a lock gets `route_via_other_map`; that
        reopening after a re-map copies no via-points or locks is tested on `intentFromVersion`
        (`intent.test.ts`), which `documentFromLatest` calls;
    *   the publish audit carries `locked_legs` and `via_points`.

    `services/api/test/maps/route-validity.maps.test.ts` (modify): a version with a via-point reads
    `valid` after an unrelated edit and `needs_replan` (`hop_missing`) when the edge into the via
    node is removed. `packages/shared/fixtures/synthetic/maps/f17a-site-c-edits.json` (modify) gains
    an edit set that removes the edge into the via node the test uses; the file keeps its
    "synthetic" header.
16. **OpenAPI.** `services/api/openapi/v1.json` (modify, generated) by
    `pnpm --filter @humanagi/api openapi:update`: the draft and version fields and the new finding
    rules.

### Phase P3: console

17. **Generic history.** `packages/shared/src/maps/editor/edit.ts` (modify): `History` becomes
    `History<T = MapDocument>` in place, with no change in behaviour.
    `packages/shared/src/maps/editor/edit.test.ts` (modify) adds a `History<number>` case (apply,
    undo, redo, the 200 limit, reset). `apps/console/src/pages/maps/editor/EditorPage.test.tsx`
    passes unchanged.
18. **Intent and the lock rule.** `packages/shared/src/routes/intent.ts` (new): the types and
    `applyEdit` of TP §9, and the one mapping between the request's `end`, the draft's
    `endLocked`/`endVia` and the version's fields (TP §2). Exported from
    `packages/shared/src/routes/index.ts` (modify). `packages/shared/src/routes/intent.test.ts`
    (new) covers the state × edit table (F17b-D4):

    | Edit | Expected intent | Notices |
    | --- | --- | --- |
    | remove a stop before a locked stop | that stop unlocks, its via-points cleared | one `leg_unlocked` |
    | remove a middle member of a chain | the member after it unlocks; the chain splits in two | one `leg_unlocked` |
    | insert a stop inside a chain | the stop after the insert unlocks | one `leg_unlocked` |
    | `moveStop` of a middle member | its own leg and the next member's leg unlock | two `leg_unlocked` |
    | `moveChain` of a free chain | every lock inside kept | none |
    | move up on a chain head below another chain | the block moves above the whole other chain; both intact | none |
    | `moveChain` of a start-tied chain away from first | the head unlocks | one `leg_unlocked` |
    | `setStart` with a locked first row | it unlocks | one `leg_unlocked` |
    | `setEnd` with `endLocked` | the end leg unlocks, its via-points cleared | one `leg_unlocked` (`stop: "end"`) |
    | remove the last row with `endLocked` | the end leg unlocks | one `leg_unlocked` (`stop: "end"`) |
    | `addVia` on an unlocked row | the row locks; `viaMapId` set if null; `planCleared` | none |
    | `setLock(false)` with via-points | via-points cleared; `planCleared` | one `leg_unlocked` |
    | `setLock(false)` with no via-points | unlocked; plan kept | none |
    | `unlockAll` | everything unlocked | one `all_unlocked` |
    | `acceptPlan` | planned stops from the result's echo, in the solver's order | none |
    | `acceptPlan` with a `chain_dropped` chain | the chain stays whole after the planned stops, locks and via-points kept | none |
    | `acceptPlan` with a dropped free stop | the stop is left out (listed from `doc.plan`) | none |
    | `syncMap` with a different current Map | every via-point and lock cleared | one `map_replaced` |
    | `setRobotModel` | no leg end changes; every lock kept | none |
    | any edit, then undo through `History<{ intent, plan }>` | the exact previous intent and plan | — |

19. **Planner.** `apps/console/src/pages/routes/PlannerPage.tsx` (modify):
    *   the intent edited only through `applyEdit` with `{ currentMapId }`; `syncMap()` when the
        current version loads; notices formatted with POI and node names (TP §9) in a polite live
        region; `doc.plan` nulled on `planCleared`;
    *   `History<{ intent, plan }>` with Undo and Redo buttons and Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z,
        reset when `loadSeq` changes (TP §10);
    *   `apps/console/src/pages/routes/leg-cache.ts` (new): the cache keyed by (map version, from,
        via, to), generation numbers, sequential lookups, lookups only when a drag ends, the 429
        retry (TP §10); `leg-cache.test.ts` (new) covers the key and the generation rule, and the
        retry, which lives in the planner's lookup, is covered by `PlannerPage.test.tsx`;
    *   autosave as TP §10 says;
    *   the planning button and "Unlock all" (TP §10); the request built with locks and via-points;
    *   "Add via-point" removes `"graph"` from the canvas's unpickable layers; dock markers stay
        unpickable, so a click on a dock falls through to its node; Escape disarms; the "not a
        barrier" line;
    *   the "Not planned" marks worked out from `doc.plan` (TP §9);
    *   the summary line "{k} legs locked · {m} via-points" and the `route-edit-start`/
        `route-edit-end` marks (TP §10, §11);
    *   operators: `useBlocker` with `enableBeforeUnload` while the local intent differs from the
        seeded one (TP §10);
    *   `documentOf` copies `locked`, `via`, `endLocked`, `endVia` and sets `viaMapId` from the
        version's `mapId`;
    *   the `engine_outdated` text (TP §6).

    `apps/console/src/pages/routes/use-route-draft.ts` (modify): exposes `loadSeq`, bumped on every
    adopt. `apps/console/src/pages/routes/routes-api.ts` (modify): `leg(siteId, mapVersion, from,
    to, via?)` sends repeated `via` parameters; `RouteVersionView` gains `endLocked`, `endVia`,
    `mapId`; `PlanResult` gains the echoed `locked`/`via`, the `chain_dropped` detail and
    `engine.chains`.
20. **Stop list.** `apps/console/src/pages/routes/StopList.tsx` (modify): drag to reorder on
    Pointer Events (pointer and touch, a chain dragged as a block from its head), the lock toggle
    (its state in its accessible name: the design system's Button has no `aria-pressed`), via chips
    with remove buttons, "Add via-point", the read-only stop heading, the End row, the "Not planned"
    cause with "Remove chain". Each row carries its own `locked`, `via`, `heading`, `notPlanned` and
    `chainHead`; new props `end`, `onEdit(edit)`, `onAddVia(target)`, `onDrop(from, to)`. Move up and down stay. `apps/console/src/pages/routes/NodePicker.tsx` (new): a
    searchable list of the version's nodes by id and name, modelled on `PoiPicker.tsx`, props
    `nodes`, `exclude`, `onPick`.
21. **Map layers.** `apps/console/src/pages/routes/route-layers.ts` (modify): `routeLayers(...)`
    gains `vias`, `lockedLegs` and `compare` inputs: via-points as hollow `accent` circles; a lock
    glyph on each locked leg as an `IconLayer` (`@deck.gl/layers`) whose icon is the Lucide `lock`
    SVG as a data URL, in `accent`, decorative because the stop list carries the state; the compare
    version's route dashed in `MapColours.neutral` with `PathStyleExtension` (`@deck.gl/extensions`,
    already a dependency). `apps/console/src/pages/routes/route-layers.test.ts` (modify) covers
    each layer.
22. **Compare.** `apps/console/src/pages/routes/ComparePanel.tsx` (new) and
    `apps/console/src/pages/routes/compare.ts` (new, pure): the diff of TP §10 (added and removed
    stops; moved by the longest common subsequence; legs matched by stop pair, compared on nodes and
    anchors; "via-points changed, same path"; distance; time by validity state; the re-map case).
    The version's graph comes from the planner's existing `versionDocument`.
    `apps/console/src/pages/routes/compare.test.ts` (new): adding one stop at the front moves
    nothing; two swapped stops are two moved; a via-only change; each validity state; the re-map
    case.
23. **Console tests.** `apps/console/src/pages/routes/PlannerPage.test.tsx` (modify): add a via-point
    from the list and from the map; lock and unlock; a lock-rule notice and its undo; the button
    reads "Auto-plan" with no locks, "Re-plan unlocked" with any, and is disabled when every stop is
    locked; Re-plan unlocked sends the intent and applies the echo; a chain that is not planned
    stays in the draft, marked, and "Remove chain" removes it (publish is blocked on the server by
    `route_via_missing` and `route_leg_unreachable`, tested in item 15); Escape disarms "Add
    via-point"; a 429 retries; undo after a
    plan needs no lookup; a late lookup does not overwrite an undo; compare on the same Map and
    after a re-map; an operator's tools and the leave warning (CUJ 5); axe in both themes.
    `apps/console/src/pages/routes/StopList.test.tsx` (new): drag with pointer, keyboard moves, the
    block drag, the End row. Fixtures in `apps/console/src/pages/routes/fixtures/synthetic/routes.ts`
    (modify; "synthetic" header kept).
24. **End to end.** `apps/console/e2e/fleet/routes.spec.ts` (modify): CUJ 1 to CUJ 4 and CUJ 6 on the
    real site A, keyboard only, both themes, axe (G11). The test picks its via node from site A's
    graph: the first node not on the leg's current path that has a path from and to the leg's ends.
    CUJ 5 is covered by item 23. `apps/console/e2e/measure/route-reorder.spec.ts` (modify) also
    measures a via-point edit. `apps/console/bundle-budget.json` (modify) only if the build exceeds
    it, with the reason in the commit.

### Phase P4: documents

25. **ADR-0060.** `docs/adr/0060-via-points-and-locked-legs.md` (new, from `docs/adr/template.md`):
    refines D-24; records F17b-D1, D2, D4, D5, D10 and D13; a "Design" line pointing here.
    `docs/adr/README.md` (modify) lists it. Notes, not rewrites, in
    `docs/adr/0024-route-planner-and-on-robot-replanning.md`,
    `docs/adr/0058-route-planning-on-the-graph.md` (joined legs use the same `anchorsOf`) and
    `docs/adr/0059-route-versions-and-validity.md` (via-points add no validity rule).
26. **Architecture document.** `docs/architecture/architecture-design.md` (modify), route planner
    section: the adjust step reads via-points, locks, Re-plan unlocked, undo, compare; stop heading
    read-only; pass-through in F-18, corridor in F-19; an F-17b summary; the RouteVersion entity
    mentions per-leg locks and via-points. The same changes in its claude.ai original, the Claude Doc
    `e82407da-ac77-494f-9bbd-9fe964507feb`, so the next re-export keeps them.
27. **CLAUDE.md** (modify): the ADR range and list (ADR-0060 in F-17b); §10 (the adjust step and an
    F-17b summary paragraph); §15 (RouteVersion and RouteDraft rows); §17 D-24 adds "via-points and
    locked legs: ADR-0060".
28. **Backlog and designs.** `docs/backlog.md` (modify): F-17b's bullets as built (archiving
    removed; operators get every tool locally) and its status through `approved`, `building`, `done`.
    `docs/designs/F-17a-route-planner-workspace.md` and `docs/designs/F-16-route-planning-engine.md`
    (modify): dated notes pointing here (F-17a's "Approach heading: Not planned" and "Nothing is
    stored for … via-points or locks"; F-16's plan request). `docs/designs/README.md` (modify)
    updates this design's row. `docs/designs/F-17b-route-editing.md` (this file): a "Build notes"
    section added during the build.

### Verification Plan

*   **Build and lint** (every phase): `pnpm lint` (check the exit status, not the output),
    `pnpm typecheck`, the console build and `pnpm --filter @humanagi/console check:budget`,
    `pnpm check:migrations`, `pnpm check:audit-migrations`, `pnpm check:live`, `pnpm check:docs`,
    `node tools/check-workspace-tests.mjs`, `uv run --no-project --with pytest pytest tools/`; in
    `workers/worker`: `uv run ruff check`, `uv run ruff format --check`, `uv run mypy src`.
*   **Unit tests** (every phase): `pnpm test`; `uv run pytest` in `workers/worker`.
*   **Benchmarks** (every phase): `pnpm --filter @humanagi/api bench:route-leg --baseline
    scripts/bench-route-leg-baseline.json`; `uv run python tests/routes/bench_plan.py --baseline
    tests/routes/bench-baseline.json` in `workers/worker`.
*   **Database and API** (every phase, P1 for `route-plans.int.test.ts`): `pnpm test:db`, then
    `pnpm test:maps`, never at the same time.
*   **End to end** (P3): `pnpm test:stack` including `routes.spec.ts`; `pnpm test:e2e` for the stories
    and component tests in both themes with axe; `pnpm --filter @humanagi/console test:measure` for
    `route-reorder.spec.ts` alone, with the medians recorded in the "Build notes" section.
*   **After P3:** a person compares both themes against `docs/screens/04-*` for the parts F-17b
    builds, with the departures in "Screen 04", and records the review in the commit.
*   **Before the first pilot:** measure the 1 s leg-edit target on the minimum server, together with
    F-16's deferred measurement.

--------------------------------------------------------------------------------

## Build notes

Built on 2026-12-30 in four commits: P1 `9be22b0` (contract, joined legs, chains, leg endpoint,
benchmarks), P2 `22079d5` (drafts, versions, publish), P3 `b78b598` (console), P4 (documents).

**Measured.**

*   Reorder (`route-reorder.spec.ts`, fixture C, 20 runs): median 17 ms (min 15, max 66). Via-point
    edit (same spec, 20 runs, `route-edit-start` → `route-edit-end`): median 17 ms (min 13, max 36).
*   Joined leg with 8 via-points on site A (`bench:route-leg`): 5.639 ms per 1,000 legs on the CI
    runner, the committed baseline (3.2 ms locally).
*   Plan benchmark (`bench_plan.py`): `site_a_100` unchanged; `site_a_100_chains` (100 stops in 40
    units, 10 via-points) 3.71 s on the CI runner, the committed baseline (1.8 s locally).
*   The 1 s leg-edit target on the minimum server stays with F-16's deferred measurement.

**Differences from the plan, each kept.**

*   **OR-Tools' impossible-arc price** is `DROP_PENALTY × 10 × the heaviest unit's weight`, not × the
    total weight (TP §5): it is still above any unit's drop penalty, and with no locks it equals
    F-16's price exactly, so old requests see the same model.
*   **`viaMapId`** is `{ type: ["string", "null"], pattern }`, not `oneOf` null or uuid: `api`'s Ajv
    coerces types, and with `oneOf` it refused every draft save carrying `viaMapId: null` (found by
    the stack e2e; P2's CI failed on it, P3 fixed it). The stack tests now send the console's full
    draft shape.
*   **The leg benchmark** times batches of 1,000 legs after a warm-up batch: one leg takes
    microseconds, too little to time alone on a shared runner.
*   **The lock toggle** says its state in its accessible name ("Lock the leg to …" / "Unlock the leg
    to …"): the design system's Button has no `aria-pressed`.
*   **The end-to-end journey** runs on fixture C, like F-17a's stack test it extends, not site A;
    the via node is node 15.
*   **The planner seeds its leg cache** with the document's own legs when they are on the current
    map version, so undo after the first edit needs no lookup.
*   **The planner chunk's budget** rose from 1,800 to 1,830 KiB raw (485 KiB gzip) for deck.gl's
    `IconLayer`, compare and the intent edits.

**Drift report (2026-12-30) resolved.** The rest of that report's F-17b findings were fixed the same
day: the end-to-end journey now runs keyboard only, locks a leg directly, adds a stop before
"Re-plan unlocked", checks the chain's order and the lock rule's notice with undo, and runs axe in
both themes on the planner and on compare; a dropped end-tied chain no longer echoes an end lock
(the end leg is plain); the result schema describes the `chain_dropped` detail; the chain optimum
test runs on sites A and C; `route_via_missing` is tested after a map edit that removes the via
node. The remaining items were wording, corrected in the text above (G4's echo, TP §3's
`viaProblems` signature, TP §6's check order and `CHAIN_CAUSES`, TP §10's compare colour and drag
display, the "Not planned" text, and plan items 13, 15, 19, 20 and 23).

**Drift check (2026-12-30), fixed after the build.** A fresh drift check found that a draft which
locked a leg without a via-point could never publish: only `addVia` set `viaMapId`, and the findings
treated a null `viaMapId` with any lock as "map replaced". `setLock(on)` now sets it too, and a null
`viaMapId` blocks only when the draft has via-points (TP §2). The same check found two parts of TP §10
not built, now added: Escape disarms "Add via-point", and a not-planned chain has "Remove chain"
(`removeChain`). Tests cover all three.

**Screen 04:** the author compared both themes against `docs/screens/04-*` for the parts F-17b builds,
with the departures listed in "Screen 04", on 2026-12-30.

