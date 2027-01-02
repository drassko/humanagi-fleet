# F-18b POI progress: what happened at each point of interest of a dispatched run

*   **Author:** Dragan Stankovski
*   **Status:** Approved by the author on 2027-01-02, after `/egm:egm-review` Stages 5–9 and the
    resolution of their findings. Built 2027-01-02 (P1–P3); awaiting the author's review of the run page
    and the dashboard panel in both themes (Build notes).
*   **Date:** 2027-01-02
*   **Backlog item:** F-18b Missions: schedules, POI progress and the robot dashboard (Full),
    [`docs/backlog.md`](../backlog.md). This design splits the item. **F-18b** (this design) covers POI
    progress. **F-18c** takes the rest of the old item:
    *   schedules and `Planned` runs;
    *   Pause, Resume and Skip POI;
    *   closing a run;
    *   raising F-12's 1,000-entry run limit;
    *   refusing a kit detach during a run;
    *   the live-map route layer and pass-through stops;
    *   F-10's mission empty states and New mission.
*   **Implements:** the POI states of Inspection missions (CLAUDE.md §11); UC-23; D-06 (rule 6's skip
    record).
*   **Depends on:** F-12 (uploads, captures, manifest skips), F-15b (POIs and `poi:` references), F-18a
    (dispatched runs, `sent`, mission status).
*   **Related records:** [ADR-0005](../adr/0005-chunked-upload-integrity-chain.md) (upload integrity),
    [ADR-0038](../adr/0038-console-components-shadcn-tailwind.md) (console components, reserved colours),
    [ADR-0041](../adr/0041-robot-protocol-v1-and-robot-side-shim.md) (robot protocol v1 and the shim),
    [ADR-0062](../adr/0062-mission-delivery-behind-the-shim.md) (mission delivery). Designs:
    [F-11](F-11-sensor-registry.md), [F-12](F-12-upload-integrity.md),
    [F-15b](F-15b-points-of-interest.md), [F-18a](F-18a-mission-dispatch.md), [F-41](F-41-robot-shim.md).
*   **Review history:**
    *   a brainstorm with two rounds of seven independent reviewers (2027-01-02), whose brief the author
        decided (D1–D10, in "Decisions");
    *   `/egm:egm-review` Stages 5–9 (2027-01-02), with the findings resolved and every proposed fix
        accepted by the author, and three escalated choices taken as proposed (D15–D17).

--------------------------------------------------------------------------------

## Terms

| Term | Meaning in this design |
| --- | --- |
| POI | A point of interest: an asset at one route node, with aim steps and one capture task per capturing slot (F-15b, F-15d). |
| Stop | One entry of a route version's ordered `stops`: a POI and its node. Each stop of a route version has a POI (`VersionStop`, `services/api/src/db/routes.ts`), and a route lists each POI once. |
| Anchor | A node where a leg's path leaves the robot's own shortest path. The compiled mission sends one `navigate` per anchor. A leg's last anchor is its stop's node (F-16, `anchorsOf`). |
| Legacy mission | Today's robot mission file: a list of steps (`stand_up`, `relocate`, `navigate`, `measure`, `stand_down`) that F-18a compiles from a route version (`packages/shared/src/missions/compile.ts`). |
| Legacy sensor | The sensor name a `measure` step uses in a legacy mission (for example `thermal_camera`), bound to a kit slot in `packages/sensor-schema/legacy-bindings.json`. |
| Session entry | A `measure` entry that opens or closes a sensor's session (for example `luxonis_camera` `start` / `stop`). It is placed after `relocate` and after the end leg, never at a stop. |
| `sent` | What F-18a recorded as sent with a run: per stop, aim step and slot, the capture settings (`mission_runs.sent`). |
| Handover | A map version given to a robot (F-15a). The POI-link sweep resolves `node:` references against the robot's latest handover. |
| POI-link sweep | F-15b's worker job that links each verified capture to a POI once, in `app.poi_links`. |
| F-12 gate | A run's `data_status`: `awaiting_files` until the final manifest has arrived and every file is verified, lost or skipped. It then becomes `all_accounted_for`, or `abandoned` when the robot is retired. Both end values are terminal ([F-12, Goals 4 and Terms](F-12-upload-integrity.md)). |
| Rule n | A non-negotiable rule in CLAUDE.md §2: rule 6 says a robot never drops a POI without recording a skip and its reason; rule 8 covers tenant RLS; rule 9 says no silent data loss; rule 22 reserves status and severity colours. |

## Overview

F-18a lets a site manager or operator dispatch a published route version to a robot, and follow the
run's mission status on a run page. It says nothing about the points of interest (POIs) on that route.
After a run, nobody can see in the console which POIs were captured, which data has arrived, which POIs
the robot skipped and why, or which POIs it did not capture.

F-18b shows, for every dispatched run, one row per stop: its POI, a state, a reason line where there is
one, and a "POI n of m" counter. The rows appear on the run page and in the robot dashboard's "Points of
interest" panel, which is an empty state today (`apps/console/src/pages/robot/RobotPage.tsx`). A new
PoiProgress component in the design system draws them.

Every state is worked out from four sources:
*   the run's manifests, which record the captures and skips the robot made;
*   its captures' states, which show what data arrived;
*   the run's mission status and `data_status`, which show how it ended;
*   the agent kind recorded for the run.

Nothing new is stored per POI, and the robot sends nothing new for it.

**What a real robot shows today.** Every robot in the field runs the shim (F-41). The shim uploads
nothing until F-34. So once a real run ends, its POIs show On robot ("Uploads from this robot are not
supported yet (F-34)"), or Not started if the run never began. Captured, Uploaded and Skipped appear
first on the simulator, then on real robots once they upload (F-33, F-34).

F-18b is built ahead of F-34 for three reasons:
*   the fold, the API and the console are then ready and tested when uploads arrive;
*   the counter fix helps every shim robot now;
*   the simulator path makes the whole chain testable in CI.

## The Problem

1.  **No per-POI outcome exists.** A run page shows only the run's mission status. A run can end
    `completed` with no sensor fired at some POIs, and the console cannot say so. This happens because a
    `measure` step is optional on the robot: it is compiled with `required: false`.
2.  **Skips are recorded but never shown.** Robots record skipped tasks with a reason in their manifests
    (`app.run_skips`, rule 6), and the console shows none of them.
3.  **Movement signals cannot be trusted today.** The shim's "waypoint reached" event fires on the nav
    stack's mission-step count, not on waypoints reached
    (`docs/inputs/edge-navigation/proto/robot_navigator.proto:641-668`), so any "reached" built on it
    would be wrong. Before the native agent (F-33), upload evidence is the only source the platform can
    trust.
4.  **The dashboard's counter is wrong on shim robots.** "Waypoint n of m" shows mission steps, because the
    shim fills `MissionProgress.reached_waypoints` with the nav stack's step count
    (`edge/shim/src/humanagi_shim/mapper.py`). The nav stack input gives an example: 60 steps for a
    mission of 29 waypoints (`robot_navigator.proto:650-651`).
5.  **The simulator cannot exercise any of this.** It captures at every navigate, route anchors
    included. It records skips only in answer to the platform's Skip POI command, and it sends no run-tied
    POI references. Before F-33 and F-34 it is the only robot that uploads, so it must produce faithful
    evidence for the feature to be testable.

**Solution in one line:** one pure function folds a run's facts into each stop's displayed state. It is
read through a run API and drawn by PoiProgress. The simulator is fixed to produce those facts, and the
counter gets its own step fields.

## Goals

1.  **Per-stop state for dispatched runs.** For every run with `origin = 'dispatch'`, each stop of its
    route version has exactly one displayed state. The states are Pending, Captured, Uploaded, Skipped,
    Not started, Not captured, Progress unknown, and On robot (§4).
2.  **Only evidence, never invention (rule 6).** Skipped appears only where the robot recorded a skip
    with a reason in a manifest. Not started, Not captured and Progress unknown each say why, and appear
    only under the rules of §4 (rules 6, 7, 9–12). No POI is shown Skipped by platform inference.
3.  **Order-independent.** The same facts give the same states whatever order they arrived in. This
    includes a capture that uploads after the run ended (F-18a Goal 7).
4.  **Evidence shows as it arrives.** A manifest entry for a POI shows Captured as soon as `ingest`
    records it, and a verified capture shows Uploaded. Updates reach the open run page through
    `robot.captures.changed` (uploads, debounced per robot) and `site.run.changed` (mission status).
    Verdicts drawn from missing evidence wait for the F-12 gate (rules 10–12). Rules 6 (never started),
    7 (a shim run with no manifest) and 9 (abandoned) need no wait.
5.  **No hidden loss (rule 9).** A lost capture shows on its POI with its reason. A capture that will
    never arrive, in an abandoned run, says so.
6.  **One rule in one place.** The fold is one pure, tested function in `packages/shared`. The API runs
    it, and the console uses its types. One ADR records its truth table.
7.  **The console.** PoiProgress is in `packages/design-system`: both themes, axe, tokens only, status
    never shown by colour alone. The run page and the dashboard's "Points of interest" panel use it.
    "POI n of m" counts stops with an outcome (§4).
8.  **The simulator produces faithful evidence.** It captures only at stop `measure` steps, never at
    session entries. Each capture carries its current node as a `node:` reference. Script skips become
    manifest skipped entries with a reason.
9.  **The counter fix.** `MissionProgress` gains optional `completed_steps` and `total_steps`, and the
    shim moves its step counts there. The dashboard and the fleet card then show "Step n of m" or
    "Waypoint n of m", from whichever is present. Mixed versions degrade as described in §7. The rollout
    order is platform first, then the shim.
10. **Tenancy.** The progress API reads through the tenant entry point (RLS, rule 8). A cross-tenant test
    shows that another tenant's run cannot be read.

## Non-Goals

*   **Movement progress.** "Reached", the robot's current POI, per-stop visit records, a step map in
    `sent`, and matching robot events to stops all wait for the native agent (F-33). F-33 is designed to
    report per-waypoint outcomes.
*   **The shim reading the nav stack's status itself.** F-41 rejected this
    ([F-41, Alternatives](F-41-robot-shim.md)). Reconsider it at F-42 if it is still needed.
*   **New robot event types and fields.** `TASK_SKIPPED`, `CAPTURE_FAILED`, and a slot or step on `Event`
    come with F-33. Manifest skipped entries already record task skips with a slot and a reason.
*   **Commands.** Skip POI, Pause and Resume come in F-18c.
*   **Closing a run.** It comes with F-12's close and `ingest`'s handling of uploads to closed runs
    (F-18c).
*   **Storing POI states.** No table, column or job holds a per-POI state. `ingest` and the POI-link
    sweep are unchanged.
*   **Analysis states.** Analysed and Reviewed need F-20 / F-22, and F-18b never shows them.
*   **Runs a robot started itself** (`origin = 'robot'`). They have no route version to list POIs from.
*   **Changing the captures list.** It keeps showing the POI-link sweep's result (see §3 on where the two
    can differ).
*   **Adopting the new POI diamond in the two map canvases.** See Future Improvements.
*   **Moved to F-18c:** schedules, the time window, `Planned` runs, the live-map route layer, pass-through
    stops, raising the 1,000-entry run limit, kit-detach refusal, and F-10's empty states and New mission.
*   **Uploads from shim robots.** They come in F-34.

## Open Questions

*   None. The backlog split was decided at approval: F-18b (this design) and F-18c.

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### 1. Data flow

```text
 robot (simulator today; native agent F-33; shim from F-34)
   │ manifests (captures with poi refs, skips)       Ingest.Upload (unchanged)
   ▼
 ingest ──► app.captures (listed / verified / lost)   app.run_skips   mission_runs.data_status
   │                                                   ▲
   └─ robot.captures.changed (existing live event)     │ robot-link: mission_status, mission_reason
                                                       │
 api  GET /v1/sites/{siteId}/runs/{runId}/progress ────┘ one tenant transaction reads the facts
        │  facts = route stops + POI names (run's map version) + captures + skips + run end
        ▼
   foldRunProgress(facts)  ◄── packages/shared/src/missions/progress.ts (pure)
        │
        ▼
 console: run page + robot dashboard "Points of interest" panel → PoiProgress (design system)
```

F-18b writes two additions, and stores no state per POI:
*   the agent kind, on presence and on each dispatched run (§6);
*   the progress unit, on presence and on state changes (§7).

### 2. The facts

For one dispatched run, the API reads in one tenant transaction:

*   **The stops.** The run's route version's `stops` (`{ poiId, nodeId }`, in order), each with its POI
    name from `app.map_pois` at the run's map version (`mission_runs.map_version_id`). The route version
    is immutable, and route validation refuses a POI listed twice (`route_poi_repeated`). So each POI is
    exactly one stop (D8). F-15b's rule of one POI per node (F15b-R3) makes each node name at most one
    stop; see "Risks".
*   **The Map's graph ID**, `app.maps.robot_graph_id` (a UUID, or NULL), for `node:<graph id>:<n>`
    references.
*   **Captures** of the run: `id`, `poi_ref`, `slot`, `state` (`listed`, `verified`, `lost`),
    `lost_reason`.
*   **Skips** of the run: `skip_id`, `poi_ref`, `slot`, `reason` (`app.run_skips`).
*   **The run:** `mission_status`, `mission_reason`, `data_status`, `agent_kind`, `mission_ended_at`, and
    whether any manifest was accepted for it, with the time of the last one
    (`app.run_manifests.accepted_at`).

The value sets are closed by database checks:
*   `mission_status` is `dispatched`, `running`, `paused`, `completed`, `aborted` or `failed`
    (`db/migrations/20270125100000_mission_dispatch.sql`);
*   `data_status` is `awaiting_files`, `all_accounted_for` or `abandoned`
    (`db/migrations/20261223100100_uploads.sql`).

"Ended" means `mission_status` is `completed`, `aborted` or `failed`.

A run's size is bounded by two limits. Stops are bounded by its route version. File entries are bounded
by F-12's limit of 1,000 per run (`MAX_FILE_ENTRIES_PER_RUN`). Skips and lost entries are bounded only by
the 4 MiB manifest size. F-18c may raise the file limit (see "Risks").

### 3. Matching captures and skips to stops

A robot names where it captured in each manifest entry's `poi` field. The grammar is described in
`packages/shared/src/manifest/index.ts`. Until now it had no TypeScript parser, only SQL regular
expressions inside the POI-link sweep (`db/migrations/20270112100000_map_pois.sql`). F-18b adds one
parser, `parsePoiRef` in `packages/shared/src/manifest/poi-ref.ts`, using the same patterns:

| Reference | Parsed as | Resolves to |
| --- | --- | --- |
| `poi:<uuid>`, matched case-insensitively | a POI ID | the stop with that `poiId` |
| `node:<n>`, where `<n>` is 1–9 digits | a node | the stop with `nodeId = n` |
| `node:<graph id>:<n>` (the graph ID is everything before the last colon) | a graph ID and a node | the stop with `nodeId = n`, if `lower(<graph id>)` equals `lower(robot_graph_id)`. If the Map has no `robot_graph_id`, or the IDs differ, the reference is unmatched. |
| anything else, such as a node name, or NULL | a label | unmatched |

For a dispatched run, the fold resolves references against the run's own stops. It never uses
`app.poi_links` or the robot's handover version. A node is trusted without a graph ID because the run
fixes the Map. A graph ID, when given, guards against a robot reporting a different graph.

*   **Unmatched references** are never dropped (rule 9). The run shows "n captures and skips not matched
    to a POI of this route", and the notice lists the references.
*   **Node names** are deliberately unmatched here. The POI-link sweep does resolve them (F-15b), so for a
    capture referenced by node name the captures list can show a POI while the run page shows it as
    unmatched. ADR-0063 records this difference. One shared table of grammar examples
    (`packages/shared/src/manifest/fixtures/synthetic/poi-refs.json`) is checked by both the TypeScript
    tests and the SQL sweep test, so the two parsers cannot drift.
*   **The simulator's node is the stop's node.** The simulator tags a capture with its current node
    (§8). That is the stop's node, because the compiler places a stop's `measure` steps after the leg's
    last anchor, and the last anchor is the stop's node (F-16, `anchorsOf`). Whether shim robots will send
    `node:` references, node names or something else once they upload is unverified. F-34 must check it
    against this table.

### 4. The fold

`foldRunProgress(facts)` returns one row per stop, in stop order, and a run summary. It is pure: no
clock and no I/O. Outputs are sorted deterministically: captures by `id`, skips by `skip_id`, unmatched
references by kind (captures first), then by `ref`. So the same facts always give the same result (Goal 3).

Each row's state is decided by the first rule that applies, in this order. Rules 6–12 apply only to
ended runs, because rule 5 catches every run that has not ended.

| # | Condition for this stop | State | Reason |
| --- | --- | --- | --- |
| 1 | some capture not `lost`, and some of those `listed` | `captured` | `uploading {verified, total}`, or `will_not_arrive {listed}` when `data_status = 'abandoned'` |
| 2 | some capture not `lost`, and all of those `verified` | `uploaded` | `awaiting_analysis` |
| 3 | captures exist, and all are `lost` | `lost` | `captures_lost {count}` |
| 4 | no capture, and at least one robot skip | `skipped` | `skipped {reason, more}` (the robot's reason, first by `skip_id`) |
| 5 | run not ended | `pending` | none |
| 6 | run ended, and `mission_reason` is `delivery_expired`, `delivery_rejected_*`, `command_expired` or `command_rejected_*` | `not_started` | `run_never_started {missionReason}` |
| 7 | run ended, `agent_kind = 'shim'`, and no manifest accepted for the run | `on_robot` | `uploads_not_supported` |
| 8 | run ended, and `data_status = 'awaiting_files'` | `pending` | none; the run summary shows `waitingSince` |
| 9 | run ended, and `data_status = 'abandoned'` | `progress_unknown` | `uploads_ended {missionReason}` |
| 10 | run ended, `data_status = 'all_accounted_for'`, and `mission_reason` is `robot_idle` or `robot_on_other_run` | `progress_unknown` | `end_unobserved {missionReason}` |
| 11 | run ended, `data_status = 'all_accounted_for'`, and `mission_status` is `aborted` or `failed` | `not_captured` | `run_ended {missionStatus, missionReason}` |
| 12 | run ended, `data_status = 'all_accounted_for'`, and `mission_status = 'completed'` | `progress_unknown` | `completed_without_record` |

Notes on the rules:
*   `robot_idle` and `robot_on_other_run` mean robot-link ended the run because the robot reported idle,
    or reported another run, without a result for this run. They are stored with status `failed`, so
    rule 10 must come before rule 11.
*   The twelve rules cover every combination of the closed value sets (§2).

Additions to a row's reason, after the main reason:
*   `captures_lost {count}`, when lost captures sit beside others (rule 9 of CLAUDE.md);
*   `tasks_skipped {count}`, when a skip sits beside captures. A skip never makes a stop with captures
    `skipped`.

Rules 1–4 take evidence as it arrives (D4). A late capture moves a stop out of `not_captured` or
`progress_unknown`, because rules 1–3 come first. Rules 10–12 wait for the F-12 gate. Rule 6 needs no
wait, because a run that never started has no data. Rule 7 needs no wait, because a shim run with no
manifest will send none before F-34. Rule 9 needs no wait, because `abandoned` is final. Rule 8 is the
waiting case.

**Run summary:**
*   `counted` and `total` for "POI n of m". `total` is the number of stops. `counted` is the number of
    rows in `captured`, `uploaded`, `lost`, `skipped`, `not_started`, `not_captured` or
    `progress_unknown`. Rows in `pending` and `on_robot` do not count.
*   the unmatched references;
*   `waitingSince`, when rule 8 applies: the later of `mission_ended_at` and the last accepted manifest.

**Reason codes.** The API returns a reason code and its parameters. The console turns them into words
in `apps/console/src/pages/runs/progress-text.ts`, and reuses `runReasonText`
(`apps/console/src/pages/routes/dispatch-text.ts`) for every `missionReason`. The sentences:

| Code | Sentence |
| --- | --- |
| `uploading` | "Uploading {verified} of {total}" |
| `will_not_arrive` | "{listed} captures will not arrive" |
| `awaiting_analysis` | "Waiting for analysis" |
| `captures_lost` | "{count} captures lost" (each reason listed when the row is opened) |
| `skipped` | "{reason}", or "{reason} (+{more} more)" when there are other skips |
| `run_never_started` | "Run never started. {runReasonText(missionReason)}" |
| `uploads_not_supported` | "Uploads from this robot are not supported yet (F-34)" |
| `uploads_ended` | "Uploads ended before this POI was reported. {runReasonText(missionReason)}" |
| `end_unobserved` | "The run ended without the robot reporting how. {runReasonText(missionReason)}" |
| `run_ended` | "Not captured: the run {aborted / failed}. {runReasonText(missionReason)}" |
| `completed_without_record` | "The run completed, but the robot recorded no capture or skip here" |
| `tasks_skipped` | "{count} tasks skipped" (each reason listed when the row is opened) |

### 5. The read API

`GET /v1/sites/{siteId}/runs/{runId}/progress` sits in `services/api/src/routes/dispatch.ts`, beside the
run endpoint. It has the same authority and capability as the run endpoint (`view`), `audit: "none"`,
and returns 404 for a run that is not a dispatched run of that site. The response has a TypeBox schema,
so it appears in the OpenAPI document:

```text
RunProgress {
  runId, computedAt, counted, total,
  rows: [ { stop, poiId, poiName | null, nodeId,
            state: pending | captured | uploaded | lost | skipped | not_started | not_captured
                   | progress_unknown | on_robot,
            reason: { code, params } | null, extra: [ { code, params } ],
            captures: { listed, verified, lost },
            lost: [ { captureId, reason } ], skips: [ { slot | null, reason } ] } ],
  unmatched: [ { kind: capture | skip, ref | null } ],
  waitingSince: timestamp | null
}
```

`poiName` is null when the POI is missing from `app.map_pois` at the run's map version. The console then
shows "Unknown POI" with the node. The endpoint is separate from `GET …/runs/{runId}` so that run lists
stay cheap and the run page can refresh progress on its own (D12).

### 6. Recording the agent kind

Rule 7 needs to know whether a run was carried out by the shim. `Hello.agent_kind` says so, but no table
keeps it today: `robot-link` only logs it.

*   `app.robot_presence` gains `agent_kind text`: `v1_agent`, `shim`, `simulator`, or NULL. `robot-link`
    writes it from `Hello`, with the other Hello facts F-18a added.
*   `app.mission_runs` gains `agent_kind text`, set by dispatch from presence in the same transaction that
    creates the run.

Rule 7 also requires that no manifest was accepted. Two cases follow from that:
*   A stale or NULL agent kind does no harm. If the robot was upgraded before it ran and it uploads, the
    rule no longer applies. If the kind is NULL (runs dispatched before F-18b, or a robot that has not
    said hello since), rule 7 never applies, and the run falls to rule 8.
*   Shim robots that upload after F-34 fall through rule 7 with no change to the table (D15).

### 7. The counter fix

*   **Protocol.** `MissionProgress` (`packages/proto/humanagi/robot/v1/state.proto`) gains
    `optional uint32 completed_steps = 7` and `optional uint32 total_steps = 8`.
    *   The comments say that `reached_waypoints` and `total_waypoints` count navigate steps, and that the
        step fields count every mission step.
    *   The change is additive within v1 (rule 18), and `buf breaking` must pass.
*   **Shim.** It fills `completed_steps` and `total_steps` from `mission_completed_nodes` and
    `mission_total_nodes`, and leaves the waypoint fields at 0.
*   **robot-link.** It stores a progress unit with the numbers:
    *   when `total_steps` is present, it stores the step counts with unit `step`;
    *   otherwise, when `total_waypoints` is above 0, it stores the waypoint counts with unit `waypoint`;
    *   otherwise it stores no progress.

    The last case changes today's behaviour: a snapshot reporting 0 of 0 is now stored as no progress.
    `app.robot_presence` and `app.robot_state_changes` gain `progress_unit text`, either `waypoint` or
    `step`.
*   **API and console.** `ProgressSchema` gains `unit`. `RobotPage.tsx` and the fleet card's task line
    (`apps/console/src/pages/fleet/view.ts`) show "Step n of m" or "Waypoint n of m" from it. Robot
    history (F-14b) returns the unit with each state change.
*   **Mixed versions.**
    *   An old shim with a new platform still sends steps as waypoints. They show as today, labelled
        "Waypoint".
    *   A new shim with an old platform: the old `robot-link` ignores the new fields and sees waypoint
        totals of 0, so no counter shows. That is why the platform must be deployed before the shim.
    *   Each case gets a test.
*   **Old history rows** keep a NULL unit. They are read as `waypoint`, and old shim rows therefore stay
    labelled "Waypoint", though they hold step counts.

### 8. The simulator

*   **Reads where the mission captures.** From a delivered mission's steps the simulator keeps, beside
    its navigate nodes, the number of stop `measure` steps after each navigate, those before the first
    navigate (taken at the relocate node), the relocate node, the graph file it names, and the step count
    with each navigate's position among the steps (`MissionFile.captures`, `startCaptures`, `startNode`,
    `graphFile`, `steps`).
*   **Captures at stop measures only.** The run walks the steps. A `navigate` works as today and sets the
    current node. A `relocate` sets the current node to its `init_node_id`. A `measure` produces one
    capture if it has at least one entry that is not `body_tilt`, not `gimbal`, and not a session entry.
    *   The simulator recognises session entries as those whose `action` is a session action (`opens` or
        `closes`) of the sensor type bound to that legacy sensor. This is read from
        `packages/sensor-schema/legacy-bindings.json` and the descriptors, the same data the compiler
        uses.
    *   The capture is tagged `node:<graph id>:<n>` with the current node. The graph ID is the delivered
        graph file's header `graph_id`, lower-cased. When it is null, the tag is `node:<n>`.
    *   An anchor `navigate` with no stop `measure` after it captures nothing.
    *   Missions without `measure` steps (the simulator's own test missions) behave as today.
*   **The camera's slot (D16).** Each capture uses the slot the simulator's camera sits on: the script's
    `slot`, `visual` by default, changed by `swap-kit`. The output is `image`, with synthetic JPEG bytes
    from `packages/robot-sim/fixtures/synthetic/payloads.ts`. A POI with two capturing slots therefore
    yields one simulator capture. This is enough to test progress, and it is not a model of real sensors.
*   **Skips come from scripts (D17).** A script `skip` action, which already takes an explicit `poi` and a
    reason, writes a manifest skipped entry. The platform's Skip POI command stays as it is (F-18c). The
    simulator adds no skip behaviour of its own.
*   **Uploads go through the robot's existing `Uploader`.** `MissionUploads` shares the `Uploader` that
    `ScriptUploads` already holds for the robot, so one run has one manifest. It receives captures
    through a new `SimRobotOptions.onNavEvents`, and finishes the run's manifest when the mission ends. A
    run with no entries sends no manifest, because F-12 requires at least one entry (see "Risks").
*   **Step counts are off by default.** The simulator sends `completed_steps` and `total_steps` only when
    its `reportSteps` option is set (default off). So both progress units get exercised, and the existing
    "Waypoint" tests keep passing.

### 9. Live updates

No new event is added.
*   `ingest` publishes `robot.captures.changed` (site and robot) whenever it records a manifest, a
    verified capture or a loss. The console debounces that event per robot (`capturesLater`). The
    debounced invalidation also invalidates `["runs", siteId, "progress"]`, a prefix covering every
    progress query of that site, so a run of 1,000 captures reloads progress at most once per debounce
    window, not once per file.
*   `robot-link`'s `site.run.changed` already invalidates `["runs", siteId]`, which covers the progress
    keys too.

On WebSocket reconnect the console reloads its state, as it does today.

### 10. The console

*   **PoiDiamond** (`packages/design-system/src/components/PoiDiamond.tsx`, new). An SVG diamond, 12 px
    (the map's POI size), drawn with `hf` token classes only. Its variants are outline, half fill,
    filled, dashed, slash, question mark and dot. The two map canvases keep their own deck.gl polygons for
    now.
*   **PoiProgress** (`packages/design-system/src/components/PoiProgress.tsx`). Each row holds the
    diamond, the POI name, the state word and the reason; the value column comes with analysis (F-20). A
    row with details (lost captures with their reasons, skip reasons) is a `<button>` that expands inline
    to list them; a row without details is not interactive. The unmatched references are listed in their
    run-level notice.

    | State | Diamond | Word |
    | --- | --- | --- |
    | `pending` | outline, `text-muted` | Pending |
    | `captured` | half fill, `text-secondary` | Captured |
    | `uploaded` | filled, `text-secondary` | Uploaded |
    | `lost` | outline with slash, `text-secondary` | Captures lost |
    | `skipped` | dashed outline, `text-secondary` | Skipped |
    | `not_started` | slash, `text-muted` | Not started |
    | `not_captured` | slash, `text-muted` | Not captured |
    | `progress_unknown` | question mark, `text-muted` | Progress unknown |
    | `on_robot` | outline with a dot, `text-muted` | On robot |

    The diamonds use no status, severity or `accent` colour:
    *   severity fills stay reserved for analysed results (F-20);
    *   status colours are reserved for robot states (rule 22);
    *   `accent` is for interaction only (CLAUDE.md §20.3).

    States differ by shape and word. `tones.ts` is unchanged; PoiDiamond.md records the diamonds and
    PoiProgress.md the rows.
    The guideline's `accent` "robot is here now" ring is removed until movement progress exists (F-33).
*   **Run page** (`apps/console/src/pages/runs/RunPage.tsx`). It gains a "Points of interest" section with:
    *   "POI n of m";
    *   the unmatched notice and the waiting notice ("No report from <robot name> since <time>"), both
        using the existing `Notice` component;
    *   the PoiProgress list.
*   **Robot dashboard** (`RobotPage.tsx`). The "Points of interest" panel shows the robot's newest
    dispatched run (`runsApi.latest(siteId, robotId)`, key `["runs", siteId, "latest", robotId]`), which is
    its open run when it has one, since `run_active` refuses a second; with its progress and a link to the
    run page. A robot with no dispatched run shows "No dispatched run yet.".

### 11. Security and tenancy

The feature is read-only. No endpoint writes, so no audit entry is made (rule 16 covers state changes).
The progress query runs inside `request.tenantTx`, so RLS scopes every table it reads (rule 8). The new
columns sit on tables that already have RLS and table-level grants, so no grant changes. A cross-tenant
test reads another tenant's run and gets 404. The response returns capture IDs and reasons only: no
secret, personal data, capture bytes or signed links.

### 12. Decisions

D1–D10 come from the brainstorm and were decided by the author. D11–D14 were added while drafting, D11
by the author. D15–D17 were settled in review.

| ID | Decision |
| --- | --- |
| D1 | Split the old F-18b. This part covers POI progress from evidence; movement progress waits for F-33, and the rest goes to F-18c. |
| D2 | A stop's state is derived on read by one pure fold over facts, never stored. |
| D3 | Stops without a capture end in distinct outcomes, never merged. Skipped is used only for the robot's own record (rule 6). The others are Not started, Not captured and Progress unknown, each with its reason. |
| D4 | Positive states show as evidence arrives. The F-12 gate holds only verdicts drawn from missing evidence. |
| D5 | The counter gets additive `completed_steps` and `total_steps` on `MissionProgress`. |
| D6 | Ended shim runs that uploaded nothing show On robot instead of Pending (narrowed by D15). |
| D7 | Shim runs get no per-POI evidence before F-34. |
| D8 | One row per stop. Each stop has a POI, and a route lists each POI once. |
| D9 | "POI n of m" counts stops with an outcome. Pending and On robot do not count. |
| D10 | A run that ends and never uploads stays Pending with a waiting notice until Close run (F-18c). |
| D11 | Simulator captures carry `node:` references, resolved through the run's own stops. The two rejected options were a POI ID in `measure` steps and feeding the simulator `sent` (Alternatives I1, I2). |
| D12 | Progress has its own endpoint, not a field on the run. |
| D13 | The agent kind is stored on presence and copied to the run at dispatch. |
| D14 | A progress unit column, instead of more count columns. |
| D15 | Rule 7 applies only to ended shim runs with no manifest accepted. Its wording says uploads are not supported yet. The other options were dropping On robot for a run-level notice, or keeping it unconditional. |
| D16 | Simulator captures use the camera's script slot, one capture per stop `measure`. The other option was a configured slot map from the legacy bindings. |
| D17 | Simulator skips come from script `skip` actions only. The other option was a new blocked-anchor fault. |

ADR-0063 records D2, D3, D4, D11, D15 and the truth table. The others are recorded here.

### 13. Documents

*   **ADR-0063 "POI progress derived from evidence"** refines D-06 and D-24. It records:
    *   that a stop's state is a pure fold over captures, skips and the run's end, never stored;
    *   the truth table of §4;
    *   matching through the run's stops, and the stated difference from the POI-link sweep;
    *   the outcomes without a capture, and rule 6;
    *   the F15b-R3 dependency.
*   **Architecture document** (sections "Robot edge agent and robot link", "Inspection missions, upload
    and data integrity", "Data model and storage", "APIs and contracts"), **CLAUDE.md** (§7, §11, §15,
    §16), and the claude.ai original of the Architecture Design Document. They get the `MissionProgress`
    step fields, how POI states are worked out, the outcomes without a capture, the agent kind and
    progress unit, and the progress endpoint. `pnpm check:docs` must pass.
*   **`docs/design-system/components/PoiProgress.md`:** the states, diamonds, words and reasons; the
    removal of the "robot is here now" ring; rows that expand rather than open a capture.
*   **F-11 design:** a dated note. The `TASK_SKIPPED` and `CAPTURE_FAILED` events move to F-33. The rule 6
    gap on legacy robots (no skip record when a capture fails) moves to F-34.
*   **F-18a design:** a dated note. Assumption A3 (the shim's waypoint event means a reached waypoint) is
    contradicted by the navigation input, and F-18b does not rely on it. Items F18a-D20 gave to F-18b
    (closing a run, the 1,000-entry limit) move to F-18c.
*   **`docs/backlog.md`:** F-18b is narrowed to this design, and F-18c is added with the items listed in
    the header.
*   **`packages/proto/README.md`:** the step fields.

## Alternatives Considered

### A. "Reached" as a state in the POI state machine

*   **Pros:** operators see movement during a run, before any data arrives.
*   **Cons:**
    *   it mixes movement with data: a POI can be reached with no sensor fired;
    *   a forward-only chain cannot absorb late evidence;
    *   no trustworthy signal exists today (see C).
*   **Reason for rejection:** a wrong "reached" on every shim run costs more than having no movement
    state until F-33, which is designed to report it. The brief considered it as a fact beside the state
    first, then deferred it (D1).

### B. The full first scope: visit rows, a step map, a shim status client, Skip POI, Close run, new events

*   **Pros:** movement progress on shim robots; a per-stop record kept beyond the 90 days of
    `robot_events`; Skip POI and Close run in one part.
*   **Cons:** the brainstorm's second review found seven blockers. Among them:
    *   the shim reading the nav stack directly reverses F-41's rejection. It would also talk to an
        unauthenticated port that exposes `StartMission` and `EmergencyStop`;
    *   the shim has no step map, and no wire field carries the paired counts;
    *   Close run conflicts with F18a-D20. `ingest` must first handle uploads to closed runs, and F-12's
        abandoned sweep deletes captures. Close run would also record an `aborted` the robot never
        reported;
    *   outcome ownership had two writers, and nothing wrote a verdict when the last upload landed.
*   **Reason for rejection:** most of it cannot be exercised by a real robot before F-33. The smaller slice
    works with evidence the platform already checks (D1).

### C. The shim's `WAYPOINT_REACHED` event as "reached"

*   **Pros:** it exists today, with no robot change.
*   **Cons:**
    *   it fires when the nav stack's `mission_completed_nodes` rises. That counts every mission step
        (stand up, relocate, measures, skipped navigates), not waypoints reached
        (`robot_navigator.proto:641-668`);
    *   the agent samples status once a second (F-41), so several steps merge into one report;
    *   events without a node carry 0, the relocation node.
*   **Reason for rejection:** the input contradicts it, and F-18a's assumption A3 does not hold.

### D. Matching robot *movement* events to stops by node ID

*   **Pros:** simple.
*   **Cons:** a robot passes later stops' nodes on the way elsewhere, which gives false "reached".
*   **Reason for rejection:** false positives. Captures differ: they happen only at a stop's `measure`
    steps, after the leg's last anchor, which is the stop's node. That is why node references are sound
    for simulator captures (§3, D11), and not for movement.

### E. Inferring Skipped at run end

*   **Pros:** one word for every POI without data.
*   **Cons:** a platform inference is not the robot recording a skip. A run that ends `completed` with POIs
    missing means the evidence is incomplete, not that the robot skipped.
*   **Reason for rejection:** rule 6 (D3).

### F. Showing data states only once all files are accounted for

*   **Pros:** the whole run settles at one moment, and no state changes while uploads run.
*   **Cons:** a manifest entry already means Captured, and a verified capture means Uploaded. Operators
    would wait for the last file of the run to see the first.
*   **Reason for rejection:** positive states show as evidence arrives (D4).

### G. Storing POI states (a table written by `ingest`, the sweep or `robot-link`)

*   **Pros:** cheap reads for many runs at once. Old runs keep the outcome they were given.
*   **Cons:**
    *   it adds writers to `ingest` and the POI-link sweep, inside rule 11's transactions;
    *   it needs a backfill;
    *   two writers must agree on every transition.
*   **Reason for rejection:** the fold on read needs no writer, and one run's facts are bounded (§2). A
    later part that shows many runs at once revisits it. The cost, that old runs are re-read under the
    current rules, is accepted (see "Risks").

### H. Using `app.poi_links` for dispatched runs

*   **Pros:** already built by F-15b, and shared with runs robots start themselves.
*   **Cons:**
    *   it is written once and append-only, so a fix cannot correct rows already written;
    *   it resolves `node:` references against the robot's last handover, not the run's map version, and
        F-18a deliveries are not handovers;
    *   it runs every 60 s.
*   **Reason for rejection:** the run's own stops resolve references exactly and at once (§3).

### I1. A POI ID inside each `measure` step, for the simulator

*   **Pros:** exact matching through `poi:` references.
*   **Cons:** real shim robots receive the same file. Nobody has checked that today's legacy stack accepts
    an unknown key in a `measure` step. If it refuses one, every dispatch to a real robot fails.
*   **Reason for rejection:** the risk to real robots outweighs exactness that node references already
    give the simulator (D11).

### I2. Tests feed the simulator the run's `sent`

*   **Pros:** no contract change.
*   **Cons:** it tests a path no robot uses, and leaves matching for real robots unspecified until F-34.
*   **Reason for rejection:** it proves nothing about the path robots will use (D11).

### J. New `TASK_SKIPPED` and `CAPTURE_FAILED` robot events now

*   **Pros:** delivers the events F-11 planned for F-18, and the simulator could emit them.
*   **Cons:**
    *   manifest skipped entries already carry POI, slot and a required reason (`app.run_skips`);
    *   only the simulator would emit them before F-33;
    *   rule 18 allows additive fields after the F-42 freeze.
*   **Reason for rejection:** they duplicate the manifest for a robot that does not exist yet. They move to
    F-33, with a dated note in F-11.

### K. An automatic time limit that ends stale runs

*   **Pros:** no run stays open forever, and no operator action is needed.
*   **Cons:** it contradicts F-18a's rule that only explicit evidence ends a run, and the limit would need
    an ADR.
*   **Reason for rejection:** a wrong automatic end is worse than a visible wait. Until F-18c's Close run,
    a run that never uploads stays Pending, with its waiting notice (D10).

### L. Fixing the counter in the console only ("Step n of m" for shim robots)

*   **Pros:** no protocol change.
*   **Cons:** the v1 field `reached_waypoints` keeps a wrong meaning on the wire, and every future reader
    needs to know the exception.
*   **Reason for rejection:** the additive fields fix the meaning at the source (D5). Hiding the counter
    on shim robots was also weighed: it trades a wrong number for none.

### M. The progress inside `GET …/runs/{runId}` instead of its own endpoint

*   **Pros:** one request for the run page.
*   **Cons:** every run list and notice would pay for the fold, and progress could not refresh on its own.
*   **Reason for rejection:** a separate endpoint (D12).

## Risks & Mitigations

| Risk | Effect | Mitigation |
| --- | --- | --- |
| F-15b drops F15b-R3, its rule of one POI per node, which F-15b calls droppable | a node would name several stops, and node matching would become ambiguous | recorded in ADR-0063; when F15b-R3 is dropped, a node that matches several stops resolves as unmatched, and the fold is revisited |
| The fold re-reads history | a later change to the rules changes how old runs show | accepted (Alternative G); ADR-0063 is amended with each rule change, and tests pin the table |
| A run with no manifest entry never reaches `all_accounted_for` (F-12 needs at least one entry) | such runs stay Pending with a waiting notice; rules 10–12 cannot apply to them | accepted; shim runs are covered by rule 7, and F-18c's Close run settles the rest |
| F-18c raises the 1,000-entry limit | the bound on one run's facts grows | F-18c re-measures the progress read |
| A new shim is deployed before the platform | no counter shows | the rollout order is platform first, then the shim (§7); a test covers this case |
| Shim robots send another reference form at F-34 | their captures are unmatched | F-34 checks its references against §3's table |
| Live updates during a large upload | refetch load | debounced per robot, and narrowed to progress keys (§9) |

## Non-Functional Requirements

*   **Security and privacy:**
    *   the feature is read-only;
    *   tenant scope comes from `request.tenantTx` and RLS;
    *   there is no new outbound path;
    *   responses return capture IDs and reasons only, never bytes or signed links.
*   **Performance:**
    *   one progress read is six indexed queries (the run read for the 404; the run's facts with its stops
        and graph ID; POI names; captures; skips; the manifests) and one in-memory fold;
    *   a run is bounded as in §2;
    *   the expectation is p95 under 100 ms for a 100-POI run with 1,000 captures. The database test
        records the timing in its log and does not fail on it.
*   **Rollout and rollback:**
    *   additive migrations with nullable columns, and one additive protobuf change;
    *   the first migration fills `progress_unit = 'waypoint'` on existing presence rows. History rows keep
        NULL, read as `waypoint`;
    *   rolling back the application leaves the columns unused. Presence has no check tying the unit to the
        counts (dropped by `20270203100000_presence_progress_unit_rollback.sql`), so a robot-link rolled back
        past F-18b still writes presence; until the new robot-link returns, a robot whose unit was `step`
        may show its waypoint counts labelled "Step". The history table's one-way check accepts the older
        robot-link's inserts. Rolling back the shim returns today's counter;
    *   the platform deploys before the shim.

--------------------------------------------------------------------------------

### Future Improvements

*   The two map canvases (`MapView`, `EditorCanvas`) adopt `PoiDiamond`'s geometry, so a POI looks the
    same on the map and in the list.
*   Per-state counts next to "POI n of m", so that a settled run with nothing captured reads clearly.
*   Movement progress and Skip POI with a stop target (F-33, F-18c).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

The work comes in three phases. Each phase is its own commit with green CI:
*   **P1:** the fold, the API, the recorded facts, and robot-link writing the unit;
*   **P2:** the step fields and the simulator;
*   **P3:** the console, the documents and the end-to-end tests.

### P1. The fold, the API and the recorded facts

#### 1. `db/migrations/20270202100000_poi_progress.sql` (Create), and `20270203100000_presence_progress_unit_rollback.sql` (Create, 2027-01-02 drift report: drops the presence check below so that a rolled-back robot-link still writes presence)

*   **Type / Scope:** SQL migration (dbmate, forward-only).
*   **Proposed Changes:**
    *   **New columns.**
        *   `app.robot_presence` and `app.mission_runs` gain `agent_kind text`, checked to be one of
            `v1_agent`, `shim` or `simulator`. On `mission_runs`, it must be NULL when
            `origin = 'robot'`.
        *   `app.robot_presence` and `app.robot_state_changes` gain `progress_unit text`, checked to be
            `waypoint` or `step`.
    *   **Presence backfill.** A per-tenant loop sets the tenant for each tenant (the pattern of
        `db/migrations/20270104100000_map_backfill_keys.sql`), because presence uses FORCE RLS. It sets
        `progress_unit = 'waypoint'` where `progress_total` is not NULL. Afterwards it adds the check
        `(progress_unit IS NULL) = (progress_total IS NULL)`.
    *   **History.** `app.robot_state_changes` is append-only: its trigger refuses updates. It gets no
        backfill, and a one-way check, `progress_unit IS NULL OR progress_total IS NOT NULL`. Old rows keep
        a NULL unit.
    *   **No grant change.** The grants on these tables are table-level already.

#### 2. `packages/shared/src/manifest/poi-ref.ts` (Create), its test, and `fixtures/synthetic/poi-refs.json` (Create)

*   **Type / Scope:** TypeScript module, pure.
*   **Proposed Changes:**
    *   `parsePoiRef(ref: string | null)` returns a POI ID, a node with an optional graph ID, or a label,
        using §3's patterns.
    *   `resolvePoiRef(parsed, stops, graphId)` applies §3's resolution rules.
    *   The test reads the shared JSON table of examples (header: synthetic). Each example gives an input
        and the expected parse.
    *   Export it from `packages/shared/src/manifest/index.ts`.

#### 3. `services/api/test/db/poi-links.int.test.ts` (Modify)

*   **Proposed Changes:** a case that runs the POI-link sweep over captures referenced with each example in
    `poi-refs.json`, and checks that its parse (POI, node, graph ID) agrees with the table.

#### 4. `packages/shared/src/missions/progress.ts` (Create) and `packages/shared/package.json` (Modify)

*   **Type / Scope:** TypeScript module, pure, browser-safe. It imports no `node:` module.
*   **Proposed Changes:**
    *   the types `ProgressFacts`, `StopRow`, `RunProgress`, `ReasonCode`;
    *   `foldRunProgress(facts)`, implementing §4: the twelve rules, the additions, the summary and the sort
        keys.
    *   `package.json` gains the export `"./missions/progress": "./src/missions/progress.ts"`.
        `missions/index.ts` stays server-only, because it uses `node:crypto`.

#### 5. `packages/shared/src/missions/progress.test.ts` (Create)

*   **Type / Scope:** Vitest unit tests.
*   **Proposed Changes:**
    *   one test per truth-table row, plus precedence tests:
        *   a late capture beats `not_captured`;
        *   a shim run with a manifest falls past rule 7;
        *   `robot_idle` (stored as `failed`) gives `progress_unknown`;
        *   `abandoned` with listed captures gives `will_not_arrive`;
    *   the additions: a skip beside a capture, and lost captures beside verified ones;
    *   order independence: a seeded shuffle of the facts over 200 iterations gives identical output;
    *   the counter: `pending` and `on_robot` do not count;
    *   a stop list from a real legacy mission: `packages/shared/fixtures/maps/site-a/mission.json`, one
        stop per navigate followed by a capturing `measure`, each capture referenced by that navigate's
        node; every capture resolves to its stop.

#### 6. `services/api/src/db/run-progress.ts` (Create)

*   **Type / Scope:** database access, as `humanagi_tenant_rw` in a tenant transaction.
*   **Proposed Changes:** `getRunProgress(q, siteId, runId)`.
    *   It uses `getRun` (`services/api/src/db/runs.ts`) for existence and the 404.
    *   Then it reads the stops and POI names, the Map's graph ID, captures, skips, and whether a manifest
        was accepted with its last time: five queries in total.
    *   It calls `foldRunProgress`, with `computedAt` from the database clock.

#### 7. `services/api/src/routes/dispatch-schemas.ts` and `services/api/src/routes/dispatch.ts` (Modify)

*   **Proposed Changes:**
    *   `RunProgressSchema` in TypeBox, as in §5, with the reason codes as a string union;
    *   the route `GET /v1/sites/:siteId/runs/:runId/progress`, with the run endpoint's auth configuration.

#### 8. `services/api/openapi/v1.json` (Modify)

*   **Proposed Changes:** regenerated with `pnpm --filter @humanagi/api openapi:update`, for the new route
    and for `ProgressSchema.unit` (P2 regenerates it again).

#### 9. `services/api/src/db/dispatch.ts` (Modify)

*   **Proposed Changes:**
    *   the presence read of check 1 also selects `agent_kind`;
    *   `Prepared` carries it through `prepare()`;
    *   the run insert in `dispatch()` writes it.

#### 10. `services/robot-link/src/connection.ts`, `services/robot-link/src/presence.ts` (Modify), and their tests

*   **Proposed Changes:**
    *   `HelloFacts` gains `agentKind`, mapped from `AgentKind`, and presence writes it with `features` and
        `signing_key_ids`;
    *   the progress fields return `progressUnit`: `waypoint` whenever progress is present. P2 adds the
        `step` branch;
    *   a 0 of 0 report stores no progress;
    *   tests cover the Hello fact, the unit, and 0 of 0 (`connection.test.ts`, `presence.test.ts`).

#### 11. `packages/db/src/robot-link.ts` (Modify) and `packages/db/src/robot-link.test.ts` (Modify)

*   **Proposed Changes:**
    *   `PresenceChange` gains `agentKind` and `progressUnit`, and the presence column map gains both;
    *   `RecordedState`, `RecordedRow`, `toRecordedState` and the recorded column list gain
        `progress_unit`;
    *   `RECORDED_FIELDS.progress` includes the unit, so a change of unit alone counts as a progress
        change;
    *   the state-change insert's parameter numbering shifts by one, and `recordStateChange` passes the
        unit;
    *   tests cover each of these changes.

#### 12. `services/api/src/robots/store.ts` and `services/api/src/routes/robot-schemas.ts` (Modify)

*   **Proposed Changes:**
    *   `ProgressSchema` gains `unit: "waypoint" | "step"`;
    *   the store reads `progress_unit`, taking NULL as `waypoint`;
    *   robot history returns the unit.

#### 13. Test fixtures that set `progress_total` (Modify)

*   `services/api/test/db/fixtures/synthetic/tenants.ts`
*   `services/api/test/db/fleet.int.test.ts`
*   `services/api/test/robots/robots.int.test.ts`
*   `services/api/test/db/robot-link-db.int.test.ts`
*   `services/api/scripts/measure-history.ts`

Each gains `progress_unit = 'waypoint'` wherever it sets `progress_total`, so that the presence check
holds.

#### 14. `services/api/test/db/run-progress.int.test.ts` (Create)

*   **Type / Scope:** database integration test (`pnpm test:db`).
*   **Proposed Changes:** a dispatched run with synthetic captures and skips gives the expected rows. The
    test also covers:
    *   a cross-tenant read returns 404, and so does a robot-started run;
    *   dispatch records `agent_kind` from presence;
    *   the migration's presence backfill;
    *   a timing case (100 POIs, 1,000 captures, 50 reads), with p95 logged and not asserted.

### P2. The step fields and the simulator

#### 15. `packages/proto/humanagi/robot/v1/state.proto` (Modify) and the generated Python

*   **Proposed Changes:**
    *   `MissionProgress` gains `optional uint32 completed_steps = 7;` and `optional uint32 total_steps = 8;`,
        with comments, and the two existing fields gain comments;
    *   `packages/proto/python/src/humanagi/robot/v1/state_pb2.py` and `state_pb2.pyi` are regenerated with
        `uv run python generate.py` in `packages/proto/python`;
    *   the TypeScript output is regenerated on `prepare`;
    *   `buf lint` and `buf breaking` against `develop` must pass.

#### 16. `packages/proto/src/roundtrip.test.ts`, `packages/proto/python/tests/test_roundtrip.py`, `packages/proto/README.md` (Modify)

*   **Proposed Changes:**
    *   compatibility tests: bytes hand-encoded without fields 7 and 8 decode with the fields absent, and
        bytes carrying them are skipped as unknown fields by a message that lacks them;
    *   the README documents the step fields.

#### 17. `edge/shim/src/humanagi_shim/mapper.py` and `edge/shim/tests/unit/test_modules.py` (Modify)

*   **Type / Scope:** Python shim module (Python 3.8 and 3.10) and its tests.
*   **Proposed Changes:**
    *   the shim fills `completed_steps` and `total_steps` from the nav stack's step counts, and leaves the
        waypoint fields at 0;
    *   the existing snapshot tests assert the new mapping.

#### 18. `services/robot-link/src/presence.ts` and `presence.test.ts` (Modify)

*   **Proposed Changes:**
    *   the `step` branch: when `totalSteps` is present, store the step counts with unit `step`;
    *   tests for an old shim, a new shim and the simulator.

#### 19. `apps/console/src/pages/robot/RobotPage.tsx`, `apps/console/src/pages/fleet/view.ts`, `apps/console/src/pages/fleet/fleet-api.ts` (Modify), with `RobotPage.test.tsx`, `view.test.ts`

*   **Proposed Changes:**
    *   "Step n of m" or "Waypoint n of m" from `progress.unit`;
    *   the progress type gains `unit`.

#### 20. Fleet fixtures (Modify)

*   `apps/console/src/pages/fleet/fixtures/synthetic/fleet.ts`
*   `packages/design-system/src/stories/fixtures/synthetic/fleet.ts`
*   `services/api/src/routes/fleet.test.ts`

Each progress object gains `unit`.

#### 21. `packages/robot-sim/src/nav.ts`, `packages/robot-sim/src/robot.ts` (Modify), with `nav.test.ts`, `robot.test.ts`

*   **Proposed Changes:**
    *   **Where the mission captures.** `missionFile()` reads `mission_steps` into `MissionFile.captures`
        (stop `measure` steps per navigate), `startCaptures`, `startNode`, `graphFile` and `steps`, and
        `startRun` copies them into `NavState`.
    *   **Walking the steps.** The run walks steps as in §8: it tracks the current node, captures at stop
        `measure` steps, and never captures at session entries.
    *   **Events.** `NavEvent` gains `captures`: a list of `{ node }`. `SimRobotOptions.onCaptures(runId,
        captures)` passes them out already tagged, and `onRunClosed(runId, result)` is called however a
        run ends.
    *   **Graph ID.** The graph ID comes from the delivered graph file's header.
    *   **Step counts.** A `reportSteps` option (default off) makes `MissionProgress` carry
        `completed_steps` and `total_steps`.
    *   **Skip POI.** The command keeps its current behaviour. It advances to the next navigate step.
    *   **Tests** (`packages/robot-sim/src/mission-captures.test.ts`): a synthetic mission in the compiler's
        shape, with a session slot, yields captures only at stops, each at its stop's node; the first stop
        is on the start node; an anchor with no `measure` after it captures nothing.

#### 22. `packages/robot-sim/src/mission-uploads.ts` (Create), tested in `mission-captures.test.ts`

*   **Type / Scope:** simulator module.
*   **Proposed Changes:** `MissionUploads(uploads: ScriptUploads)`.
    *   **Captures.** On each nav capture, it calls
        `uploads.uploader.capture(run, { slot: uploads.slot, output: "image", poi: <tag>, data })`, with
        `syntheticJpeg()` bytes.
    *   **Mission end.** When the mission ends, it finishes the run's manifest. A run with no entries sends
        none.
    *   **Skips.** Script skips keep going through `ScriptUploads`.
    *   **Tests:** one manifest per run, with the captures' references.

#### 23. `packages/robot-sim/src/fleet.ts`, `packages/robot-sim/src/index.ts` (Modify)

*   **Proposed Changes:**
    *   when the fleet has an `ingest` target, each robot's `ScriptUploads` also gets a `MissionUploads`,
        wired to `onNavEvents`;
    *   the module is exported for tests that build `SimRobot` directly.

### P3. The console, the documents and the end-to-end tests

#### 24. `packages/design-system/src/components/PoiDiamond.tsx`, `PoiProgress.tsx` and their stories (Create)

*   **Type / Scope:** React components and Storybook stories (both themes, axe).
*   **Proposed Changes:**
    *   **`PoiDiamond`:** the SVG and its variants (§10), in `hf` classes.
    *   **`PoiProgress`:** props `rows` (name, state, reason text, extras, counts, details) and `counted`
        and `total`. Each row is a `<button>` that expands inline with `aria-expanded`.
    *   **Stories:** every state, a long list, lost captures, a skip beside captures, and an unknown POI.
    *   Both are exported from `packages/design-system/src/index.ts`.

#### 25. `apps/console/src/pages/runs/runs-api.ts` and `apps/console/src/pages/runs/progress-text.ts` (Modify, Create)

*   **Proposed Changes:**
    *   `runsApi.list({ robotId, limit })` and `runsApi.progress(siteId, runId)`;
    *   the keys `["runs", siteId, "list", …]` and `["runs", siteId, "progress", runId]`;
    *   types imported from `@humanagi/shared/missions/progress`;
    *   `progress-text.ts` holds §4's sentences, reusing `runReasonText`, with its own tests.

#### 26. `apps/console/src/pages/runs/RunPage.tsx` and `RunPage.test.tsx` (Modify)

*   **Proposed Changes:**
    *   a "Points of interest" section: "POI n of m", the unmatched and waiting notices (using `Notice`,
        with the robot's name), and PoiProgress;
    *   tests for each notice and for the counter.

#### 27. `apps/console/src/pages/robot/RobotPage.tsx` and `RobotPage.test.tsx` (Modify)

*   **Proposed Changes:**
    *   the "Points of interest" panel shows the open dispatched run, else the latest, with its progress and
        a link to the run page;
    *   the empty state stays when the robot has no dispatched run.

#### 28. `apps/console/src/shell/LiveProvider.tsx` and `LiveProvider.test.tsx` (Modify)

*   **Proposed Changes:**
    *   the `capturesLater` flush also invalidates `["runs", siteId, "progress"]`;
    *   a test that several events within the window cause one invalidation.

#### 29. `apps/console/e2e/fleet/poi-progress.spec.ts` (Create)

*   **Type / Scope:** Playwright end-to-end test with axe, in both themes.
*   **Proposed Changes:**
    *   **Setup.** Dispatch a route to a simulated robot built with an `ingest` target, a `MissionUploads`
        and a script.
    *   **Run page.** It shows the POI Uploaded once its capture verifies, and "POI 2 of 2" with the skip;
        the Captured state before it is covered by the unit and database tests.
    *   **Skip.** A script skip for one POI shows Skipped with its reason.
    *   **Dashboard.** The robot dashboard's panel shows the same run.

#### 30. `services/api/test/link/poi-progress.link.test.ts` (Create)

*   **Type / Scope:** link test (robot-link, ingest, api and the simulator).
*   **Proposed Changes:**
    *   **Uploads.** A dispatched run completes with uploads, and once all files are accounted for every
        stop shows `uploaded`.
    *   **Shim.** A shim run with no manifest ends and shows `on_robot`. It uses the shim fixture harness
        of `shim-fixture.link.test.ts`.
    *   **Expired delivery.** A run whose delivery expires shows `not_started` without waiting for the
        F-12 gate.
    *   **Step counts.** A simulator with `reportSteps` has its progress stored with unit `step`.

#### 31. `docs/adr/0063-poi-progress-derived-from-evidence.md` (Create)

*   **Proposed Changes:** the ADR, as described in §13.

#### 32. `docs/architecture/architecture-design.md`, `CLAUDE.md` and the claude.ai original (Modify)

*   **Proposed Changes:**
    *   the architecture sections and CLAUDE.md sections named in §13, and the ADR list;
    *   `pnpm check:docs`, the repository's drift check, must pass.

#### 33. `docs/design-system/components/PoiProgress.md` (Modify) and `docs/design-system/components/PoiDiamond.md` (Create)

*   **Proposed Changes:**
    *   the states, diamonds, words and reasons of §10;
    *   the "robot is here now" ring is removed until F-33;
    *   rows expand inline and no longer open a capture.

#### 34. `docs/designs/F-11-sensor-registry.md` and `docs/designs/F-18a-mission-dispatch.md` (Modify)

*   **Proposed Changes:** the dated notes of §13.

#### 35. `docs/backlog.md` and `docs/designs/README.md` (Modify)

*   **Proposed Changes:**
    *   F-18b is narrowed to this design;
    *   F-18c is added with the items in this design's header;
    *   the index entry is updated.

### Verification Plan

*   **Build and types:** `pnpm install`, `pnpm typecheck` and `pnpm lint`; `buf lint` and `buf breaking`
    in `packages/proto`.
*   **Unit tests:**
    *   `pnpm test` (shared, api, db, robot-link, robot-sim, console, design-system, proto);
    *   `uv run pytest` in `edge/shim` on Python 3.8 and 3.10;
    *   `uv run pytest` in `packages/proto/python`.
*   **Database and link tests:** `pnpm test:db` and `pnpm test:link`. The migration applies to a database
    that already has presence and state-change rows with progress.
*   **End to end:** `pnpm test:e2e`, covering the PoiDiamond and PoiProgress stories in both themes with
    axe, and the new console spec. The console bundle budget check (`pnpm --filter @humanagi/console
    check:budget`) stays within its limit.
*   **Documents:** `pnpm check:docs`.
*   **Coverage:** every truth-table row, every reference form and every reason code has a unit test. The
    new endpoint has a cross-tenant test.

--------------------------------------------------------------------------------

## Build notes (2027-01-02)

Built in three commits (P1, P2, P3). Where the build differs from the plan:

*   **Python bindings (item 15).** `packages/proto/python/src/` is generated and not committed; the
    regenerated files are checked by `proto-python`'s CI job, not kept in the repository.
*   **Robot history (item 12).** F-14b's history reads do not return progress, so nothing there changed;
    the robot and fleet reads return `progress.unit`.
*   **Simulator hooks (items 21–23).** `SimRobotOptions` gains `onCaptures(runId, captures)`, already
    tagged `node:<graph id>:<n>` (the robot resolves the graph ID from the delivered graph file), and
    `onRunClosed(runId, result)`, called however a run ends, in place of one `onNavEvents`.
    `MissionUploads` takes the robot's `ScriptUploads` and finishes a run's manifest only if it has
    entries. Session entries are recognised in `packages/robot-sim/src/legacy-sensors.ts` from the
    legacy bindings and the launch descriptors (actions with session role `opens` or `closes`).
*   **The Pending diamond** is `text-muted`: the theme has no text utility for `border-control`.
*   **Link test (item 30).** The link-level checks went into the F-18a dispatch link test (Hello's agent
    kind on presence; step counts stored with unit `step`); the rules for shim runs and runs that never
    started are covered by the fold's unit tests and the database test, since they need no robot.
*   **End to end (item 29).** The spec dispatches through the API, not the dialog (F-18a's spec covers
    the dialog), and records the skip from a script on the robot's uploader.
*   **Migration.** The presence backfill ran on the dev database (621 rows); no separate test replays it.
*   **Timing.** The progress read of a 100-POI run with 1,000 captures logged p95 6 ms (dev machine).

**Drift report (2027-01-02).** The text above was corrected to match the build (the PoiProgress rows,
the simulator's `MissionFile`, the dashboard query, six queries a read, the test files). Two code
changes came from it: a node several stops share resolves as unmatched (`resolvePoiRef`), and the
presence check tying the unit to the counts was dropped so that rollback works. The maps-stack dispatch
test now checks that the run keeps presence's agent kind.

Checks run before each push: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:db`,
`pnpm test:link`, the design-system stories in both themes, the console component tests, the stack
spec `e2e/fleet/poi-progress.spec.ts`, the shim on Python 3.8 and 3.10 with its conformance scenarios,
`proto-python`, `buf lint` and `buf breaking`, and `pnpm check:docs`.

--------------------------------------------------------------------------------

*Drafted with EGM*
