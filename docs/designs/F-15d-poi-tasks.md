# F-15d POI tasks: capture settings per sensor slot

*   **Author:** Dragan Stankovski
*   **Status:** Approved (2026-12-31)
*   **Date:** 2026-12-31
*   **Backlog item:** F-15d POI tasks (Full), [`docs/backlog.md`](../backlog.md).
*   **Implements:**
    *   Inspection task (sensor action and parameters) in the
        [Architecture Design Document](../architecture/architecture-design.md);
    *   decisions D-15 ([ADR-0015](../adr/0015-sensor-descriptors.md), new sensors by descriptor) and
        D-23 (the map editor and versioned maps), refined by a new ADR: ADR-0061, "POI tasks:
        implicit per slot, map-versioned settings".
*   **Depends on:**
    *   F-11: the sensor catalogue, descriptors and kits ([design](F-11-sensor-registry.md));
    *   F-15b: POIs at route nodes and their aims ([design](F-15b-points-of-interest.md),
        [ADR-0057](../adr/0057-poi-aims.md));
    *   F-15a: the map draft, validation and publish ([design](F-15a-map-editor.md)).
*   **Related records:** [ADR-0059](../adr/0059-route-versions-and-validity.md) (route versions
    reference POIs, never copy tasks). The F-17a design split POI tasks out of F-17 into this item.
*   **Inputs** (team input 3, sensors):
    *   [`docs/inputs/sensors/SOURCE.md`](../inputs/sensors/SOURCE.md): the sensor descriptors' sources
        and the robots' sensor code;
    *   [`docs/inputs/edge-navigation/`](../inputs/edge-navigation/): the robots' navigation
        configuration and protocol;
    *   [`docs/inputs/maps/SOURCE.md`](../inputs/maps/SOURCE.md): the five real missions.
*   **Review history:**
    *   **Brainstorm (2026-12-31):** seven reviewers, each with a different focus, found that the
        thermal range is a per-run setting on today's robots, not a per-POI one, and raised open
        decisions; the author settled them (F15d-D1 to D6, in Decisions).
    *   **Draft (2026-12-31):** reconciled with the brainstorm brief; the author kept `tasks` required
        on every POI (F15d-D7).
    *   **Review (2026-12-31):** `/egm:egm-review` Stages 5–9. The author chose F15d-D10 to D14, and
        the review's fixes were applied: a Risks section, a one-POI-action rule, the
        dispatch rule moved to F-18, a smaller run-level list, existing components only, and a
        corrected implementation plan.

--------------------------------------------------------------------------------

## Terms

*   **POI, aim, aim step, slot**: as in F-15b. A POI stands at one route node; its aim is up to 8
    ordered steps; each step names the **slots** of the POI's sensor platform type that capture in
    that position (on today's A2-W kit: `thermal`, `acoustic`, `ultrasonic`, `visual`).
*   **Sensor platform type and kit**: a sensor platform type is the catalogue descriptor of a set of
    sensors with their slots (for example `humanagi.a2w-inspection-kit`); a kit is a physical set of
    that type held by the tenant. A POI's aim names a sensor platform type (`id` and `major`);
    "changing the kit" in the POI panel changes that type.
*   **Capturing slot**: a slot that at least one aim step of the POI names.
*   **Sensor type descriptor**: the catalogue entry for one sensor model (F-11), with its
    **actions**. An action has a **scope**: `poi` (done at a stop) or `run` (done once per run, such
    as opening the visual camera's recording). Each action lists **parameters** with a type, limits
    or allowed values, a default, and what the robot does with an out-of-range value
    (`outOfRange: clamp` or `reject`). A descriptor may mark fields **unconfirmed** (its `unconfirmed`
    list of JSON pointers): values not yet confirmed against the hardware, which only warn
    ([ADR-0057](../adr/0057-poi-aims.md)).
*   **Task**: the action a capturing slot performs at a POI, with its parameter values. In this
    design a task is not a separate record: every capturing slot has one, identified by (POI id,
    slot).
*   **Default task**: a capturing slot's task when nobody has changed it: the single POI action of its
    sensor type (F15d-D10) with the descriptor's defaults.
*   **Capture settings**: the parameter values a site manager changes for one slot at one POI. The
    console calls them "capture settings"; only changed values are stored in the draft.
*   **Effective settings**: a slot's full parameter values at publish: the descriptor's defaults with
    the changed values applied. Stored with the map version.

## Background

*   **Roles.** Site managers and tenant admins edit maps (the `maps.manage` permission at the site);
    everyone who can see the fleet can read published map layers (`fleet.view`). Analysts set
    thresholds (F-22). CLAUDE.md §6 has the roles table.
*   **The map draft and publish (F-15a).** A Map has at most one draft, a JSON document held by one
    editor at a time. The draft was opened from a **base version**, the published version it started
    from; validation compares the draft with it. Publishing is two steps:
    *   `requestPublish` (api) validates the draft against its base, compiles it, builds the rows to
        store (`toRows`) and **parks** them in a `map_publishes` row, then queues a `map.publish` job,
        all in one transaction;
    *   the worker's publish job calls the database function `app.map_publish_commit`, which inserts
        the version and copies the parked rows into the version's tables (`route_nodes`, `map_pois`
        and others).

    Findings that block publish must be fixed first. Findings marked `inheritable` that the base
    version already has can be acknowledged, through the **ratchet** (ADR-0055).
*   **Handover and current version.** The **current version** is the Map's latest published
    version. The **handover version** is the version last given to a robot ("Version given", F-15a,
    ADR-0053). `graph_canonical_sha256` hashes the robot's graph file (nodes, edges, speeds), not POIs
    or aims, which the robot's graph file does not carry. Which version a dispatch uses is F-18's
    decision (F15d-D11).
*   **The shim (F-41).** Today's robots run their own mission software. A robot-side shim translates
    between it and the platform's protocol; files that describe today's robots
    (`legacy-bindings.json`) are retired with the last shim.

--------------------------------------------------------------------------------

## Overview

F-15b gave each POI an aim: where the robot looks and which sensors capture there. It did not say
how each sensor captures. Today's robots use their own defaults for that: the five real mission
files carry no capture parameters at all (`docs/inputs/maps/SOURCE.md`).

F-15d lets a site manager change how a sensor captures at one POI without adding a separate list of
tasks:

1.  **Every capturing slot has a task already.** It is the slot's sensor type's POI action (thermal
    `capture`, acoustic `leak_detection`, ultrasonic `record`, visual `capture`) with the
    descriptor's defaults. A POI needs nothing more, unless a descriptor has a parameter with no
    default (no launch descriptor has one).
2.  **A site manager can change a slot's capture settings** at one POI, for example emissivity 0.85
    for an oxidised steel pipe, or five thermal frames instead of one. Only the changed values are
    kept in the draft; publishing stores each slot's full effective settings with the map version.
3.  **The map editor checks the values** against the slot's descriptor.

In practice the settings are thermal ones: the acoustic camera has no parameters, the ultrasonic
microphone's duration is fixed, and the visual camera's region of interest has an unconfirmed
format. The model is the same for every sensor type, so a new sensor with parameters needs only its
descriptor (D-15).

## The Problem

**A thermal reading depends on its radiometric settings.** The thermal camera converts radiation to
temperature with an emissivity. The robot's configuration notes that a cement kiln shell is about
0.90–0.95 and that other surfaces differ
(`docs/inputs/edge-navigation/src/config/navigation_config.json`); one site-wide value cannot fit
every asset. Today's robots already accept emissivity, transmissivity and reflected temperature per
capture, and reset to the configured default when a capture omits them. Nothing on the platform can
set them.

**F-18 needs a task for every capture it sends.** Missions built on the platform name, for each
capture, the sensor action and its parameters. F-18 must get them from somewhere that is reviewed,
audited and the same for every run of a map version.

**Rejected approaches:**

*   **A separate list of tasks per POI**, as the backlog first worded it. The aim already says which
    slots capture; a second list can disagree with it (a task on a slot nothing captures, a capturing
    slot with no task), and the real missions show most POIs would carry tasks equal to the defaults.
*   **The thermal range per POI.** The descriptor lists `thermal_range` on the POI-scoped `capture`
    action, but today's robots set it once per run (`robot_navigator.proto`: "Thermal range enum to
    switch to for this run"), and a switch costs about 20–25 s of camera warm-up
    (`thermal_camera_sensor.cpp`, in the sensors input). A per-POI range would promise what no robot
    does.
*   **Settings read from the latest descriptor at dispatch.** A descriptor minor version may add a
    parameter with a default or change an unconfirmed value; a map version published last month would
    silently capture differently next month.

## Goals

*   **G1. A default task per capturing slot.** For every capturing slot, the platform knows the
    task without anyone adding it: the slot's sensor type's single POI action with the descriptor's
    defaults. No sensor type may have a second POI action in any version (F15d-D10), so the default action of
    an existing POI never changes under it. The action is also stored with each published entry.
*   **G2. Capture settings per slot per POI.** A site manager or tenant admin changes parameter
    values for a slot at a POI in the map editor's POI panel. Two captures of the same slot at one
    POI (site C's real missions take two thermal captures at one node) share the settings.
*   **G3. Versioned with the map.** Settings are part of the map document and publish with it,
    audited, as POIs and aims are (F-15a, F-15b). At publish, each capturing slot's changed values,
    full effective settings and descriptor version are stored, so a published version always means
    the same captures.
*   **G4. Checked against the descriptor.** Unknown parameters, wrong types (including an enum value
    outside its list and null where not allowed) and changes to `fixed` parameters block publish. A
    number outside its limits blocks when the descriptor says `reject` and warns when it says `clamp`.
    A number under an unconfirmed descriptor field only warns, whatever its range. A parameter with
    no default must be set.
*   **G5. Honest about today's robots.** Run-level parameters (the thermal range) are not offered at
    a POI, and the camera's region of interest warns that its format is unconfirmed.
*   **G6. No stray settings.** An edit that leaves settings without a capturing slot (unticking a
    capture, clearing the aim) removes them, with a notice and undo; changing the kit removes all of
    the POI's settings. A save that still carries stray settings is refused, as from an outdated
    editor.
*   **G7. The editing split recorded.** Site managers and tenant admins set what the robot does;
    analysts correct radiometric interpretation after capture in F-22. A new ADR and the
    architecture document say so.
*   **G8. Measured.**
    *   Unit tests for every validation rule, on the real launch descriptors (the thermal descriptor
        has `clamp` and `reject` bounds, an exclusive bound, a nullable parameter; the microphone a
        `fixed` one; the camera an unconfirmed one) and on synthetic descriptors for what the launch
        set lacks (a parameter with no default, an unconfirmed enum, an exclusive bound with `reject`,
        a missing sensor type).
    *   A stack test: set emissivity on a POI, publish, read the effective settings back from the
        version; a save shaped like an F-15b editor is refused.
    *   An end-to-end test of the POI panel in both themes, keyboard only, with automated
        accessibility checks (axe).

## Non-Goals

| Not in F-15d | Why | Where it goes |
| --- | --- | --- |
| Which version supplies settings, aims and stops at dispatch; sending `params` or `effective` | Needs F-18's mission model and F-15c's bundles (F15d-D11) | F-18 |
| The thermal range | Today's robots set it per run; a switch costs 20–25 s | F-18, as a route or run setting; the descriptor's POI-scoped placement is a known inaccuracy, fixed then |
| Analysts correcting emissivity for past captures | Interpretation, not capture; the thermal sidecar file beside each capture records what was applied | F-22 (forward item) |
| Run-scoped actions (the visual camera's recording start and stop) | Once per run, not per stop | F-18 |
| Thresholds and the analysis location | Analysts' settings, outside map versions; keyed by (POI id, slot) | F-22 |
| Choosing between POI actions | No sensor type may have two (F15d-D10) | A later item, with a new major |
| Settings per aim step | One set per slot is enough until a case appears | A later item if needed |
| Mapping settings to legacy mission entries, and parameter renames | Mission building | F-18 |
| Capture time estimates from frames and interval | Planner input | A later item |

## Backlog and architecture changes

This is the full list of documents F-15d changes.

| Where | Today | After |
| --- | --- | --- |
| `docs/backlog.md` F-15d | A list of tasks per POI; a capturing slot without a task warns | Settings per capturing slot, default tasks implicit, no "missing task" warning |
| `docs/backlog.md` F-18 | Builds missions; records the tasks a run used | Also: open items for which version supplies settings, aims and stops at dispatch, and whether to send `params` or `effective` (robot defaults versus platform defaults); the thermal range as a route or run setting with the descriptor correction; the visual camera's run session |
| `docs/backlog.md` F-22 | Thresholds and the analysis location per POI task | Thresholds keyed by (POI id, slot); also an analysts' radiometric correction of past captures, outside map versions |
| Architecture document | Inspection task as a record; roles "analysts edit tasks and thresholds only"; the POI and InspectionTask data-model rows; D-15 | Implicit tasks with capture settings per slot, map-versioned; analysts edit thresholds and radiometric corrections, site managers and tenant admins set capture settings; the two rows; D-15 names ADR-0061 |
| Its Claude Doc original | Same | Same changes |
| CLAUDE.md §6, §8, §9, §11, §15, §17 | Tasks on POIs (F-17 / F-15d); analysts "thresholds only" | Capture settings per slot, implicit default tasks; the POI and InspectionTask rows; D-15 names ADR-0061; the reference list |
| ADR-0015 | — | A note: ADR-0061, including the one-POI-action rule |
| ADR-0057 | — | A note pointing to ADR-0061 |
| `packages/sensor-schema/README.md` | Minor-version rules | The one-POI-action rule (checked by validation) |

## Decisions

| ID | Decision | When |
| --- | --- | --- |
| F15d-D1 | Implicit default tasks; settings per slot with the action stored; one set per slot | Brainstorm |
| F15d-D2 | `thermal_range` is a route or run setting (F-18), not a POI setting | Brainstorm |
| F15d-D3 | Site managers and tenant admins set capture settings, map-versioned; analysts correct radiometric interpretation in F-22; a new ADR | Brainstorm |
| F15d-D4 | Effective settings and the descriptor version stored at publish | Brainstorm |
| F15d-D5 | Leftover settings removed with undo; a full validation table | Brainstorm |
| F15d-D6 | F-15d stays before F-18 | Brainstorm |
| F15d-D7 | `tasks` required on every POI; older editors refused with `draft-outdated-editor` | Draft |
| F15d-D8 | Published entries store both `params` (changed values) and `effective` | Draft |
| F15d-D9 | No backfill: versions published before F-15d have no entries, meaning the robot's own defaults | Draft |
| F15d-D10 | A sensor type has at most one POI action, in any version (descriptor validation refuses a second; first written as a minor-version rule, moved by the 2026-12-31 drift report) | Review (A1) |
| F15d-D11 | The dispatch rule (which version supplies settings; `params` or `effective`) is F-18's | Review (A2) |
| F15d-D12 | The POI panel uses existing design-system components only | Review (A3) |
| F15d-D13 | Run-level parameters are a constant in the api listing only `thermal_range`; no legacy notes file | Review (A4) |
| F15d-D14 | No publish-time check for changed effective settings; recorded as a risk | Review (A5) |

## Critical User Journeys (CUJs)

### CUJ 1: A site manager corrects emissivity on a pipe

*   **Given:** POI "Burner pipe" with an aim step capturing `thermal`; map version v8 current.
*   **When:** the site manager opens the map draft, selects the POI and, under "Capture settings",
    changes the thermal camera's emissivity from 0.95 to 0.85.
*   **Then:** the field shows "Changed from default (0.95)"; validation passes; publishing v9 stores
    the thermal slot's changed value, its effective settings (emissivity 0.85, the other values at
    their defaults) and the descriptor version.

### CUJ 2: A value outside the limits

*   **Given:** the same POI.
*   **When:** the site manager types 25 frames (the descriptor allows 1–20, `clamp`).
*   **Then:** a warning reads "Frames 25 is above 20: the robot will use 20". An interval below 0 ms
    (the descriptor says `reject`) blocks publish: "Interval −5 ms is below 0 ms: the descriptor
    rejects it".

### CUJ 3: Unticking a capture

*   **Given:** the POI has changed thermal settings.
*   **When:** the site manager unticks `thermal` in the only aim step that captured it.
*   **Then:** the thermal settings are removed, a notice says so, and undo brings both back.

### CUJ 4: A sensor with nothing to set

*   **Given:** a POI capturing `acoustic`.
*   **When:** the site manager opens "Capture settings".
*   **Then:** the acoustic block reads "Sorama L642V+: Leak detection · No settings".

### CUJ 5: An unconfirmed setting

*   **Given:** a POI capturing `visual`.
*   **When:** the site manager sets a region of interest.
*   **Then:** a warning under the field says its format is unconfirmed; publish is not blocked.

--------------------------------------------------------------------------------

## Technical Plan

### TP §1. What changes, at a glance

```text
 descriptors (catalogue, F-11)
          │
          ▼
 api: sensorPlatformTypes()  ──►  SensorPlatformTypeView, each slot now with its sensor type,
          │                       its POI action and parameters (run-level ones left out, TP §6)
          │
          ├──► console PoiPanel "Capture settings" (TP §7) ──► edits in the draft document:
          │                                                     DocPoi.tasks = { slot: {action, params} }
          │                                                     (changed values only, TP §2)
          │
          ├──► shared taskFindings(): the same checks in console and api (TP §5)
          │
          └──► api requestPublish ──► shared poiRowTasks() ──► parked rows
                                                                 │
                       worker publish job → app.map_publish_commit (replaced) ◄┘
                                                                 ▼
                                     app.map_pois.tasks jsonb (new column, TP §3):
                                     { slot: {action, params, effective, sensorType:{id, version}} }
                                                                 │
                                     GET …/map-versions/{n}/pois ◄┘ (fleet.view; F-18 reads this)
```

No new table, endpoint, job or container. The changes:

*   one database column and one replaced database function;
*   one widened read and one widened view;
*   two new shared modules (`sensors/params.ts`, `maps/editor/tasks.ts`);
*   one descriptor validation rule in sensor-schema;
*   one console panel group.

### TP §2. The draft document

`DocPoi` gains one **required** field:

```ts
interface DocPoi {
  id: string; nodeId: number; name: string;
  sensorPlatformType: { id: string; major: number } | null;
  aim: AimStep[];
  /** F-15d: changed capture settings per capturing slot. Only slots with at least one changed value. */
  tasks: Record<string, DocTask>;   // key: slot id
}
interface DocTask {
  action: string;                   // the POI-scoped action of the slot's sensor type
  params: Record<string, string | number | boolean | null>;  // changed values only
}
```

*   **Changed values only.** A value equal to the descriptor's default is dropped by the edit
    function; an entry whose `params` becomes empty is dropped. The draft records intent
    ("emissivity 0.85 here"), not a copy of the defaults.
*   **The action.** Each sensor type has at most one POI action (F15d-D10). A `DocTask`
    names it, so the server can check it.
*   **Key order.** Compare uses `canonicalJson` (TP §7), so key order in `tasks` and `params` never
    matters, even though PostgreSQL's `jsonb` reorders keys in both the draft and the version.
*   **JSON Schema** (in `documentSchema`, from which `validators.gen.ts` is generated), one rule per
    object:
    *   POI: `tasks` is required.
    *   `tasks`: an object; keys match `^[a-z][a-z0-9_]{0,63}$`; at most 16 keys.
    *   Each entry: `{action, params}`, both required, `additionalProperties: false`; `action` is a
        string of 1–64 characters.
    *   `params`: at most 32 keys. Each value is a number, a boolean, null, or a string of at most 256
        printable ASCII characters (`^[\x20-\x7E]*$`).

**Rollout (roll-forward only).** The api and the console ship together, but a browser tab opened
before the upgrade keeps the old console.

*   `upgradeDocument` adds `tasks: {}` to every POI that lacks it, so drafts saved before F-15d open
    unchanged.
*   `saveDraft` refuses a document with any POI that lacks `tasks`, or with a `tasks` key that is not
    a capturing slot, with the existing `draft-outdated-editor` problem ("This editor is older than
    the draft. Reload the page."), the pattern F-15b used for `pois`. An old editor that adds a POI,
    or that rebuilds POI objects without unknown fields, therefore cannot erase settings.
*   There is no downgrade path: an older api would refuse the new field (`additionalProperties:
    false`). This matches every earlier map item.

### TP §3. The published version

**Migration** `db/migrations/20270120100000_map_poi_tasks.sql`:

```sql
ALTER TABLE app.map_pois
  ADD COLUMN tasks jsonb NOT NULL DEFAULT '{}'
    CONSTRAINT map_pois_tasks_object CHECK (jsonb_typeof(tasks) = 'object'),
  ADD CONSTRAINT map_pois_tasks_need_type
    CHECK (sensor_platform_type_id IS NOT NULL OR tasks = '{}'::jsonb);
-- app.map_publish_commit is replaced: its map_pois INSERT also writes tasks.
```

Adding a column with a constant default does not rewrite the table; the two CHECK constraints scan
the existing rows once. Neither fires the append-only trigger (`map_pois_append_only` fires on
UPDATE and DELETE only). Existing rows get `'{}'`.

`CREATE OR REPLACE FUNCTION app.map_publish_commit` copies the current definition
(`20270112100000_map_pois.sql`, lines 84–212) unchanged except that the `map_pois` INSERT reads
`tasks jsonb` from the parked rows and writes `coalesce(p.tasks, '{}')`. It keeps
`LANGUAGE plpgsql SECURITY INVOKER`, `SET search_path = pg_catalog, app, pg_temp` and the
`-- audit-reviewed` marker that `tools/check-audit-migrations.sh` requires. `CREATE OR REPLACE`
keeps the owner and the grants (`20270101100000_map_editor.sql`, lines 505–506).

**Stored shape**, one entry per **capturing slot** (not only changed ones):

```json
{ "thermal": {
    "action": "capture",
    "params": { "emissivity": 0.85 },
    "effective": { "emissivity": 0.85, "frames": 1, "interval_ms": 6000,
                   "reflected_temp_c": null, "transmissivity": 1.0 },
    "sensorType": { "id": "optris.pi-thermal", "version": "1.0" } } }
```

*   `params` is the draft's changed values, so a draft opened from this version (`poiFromVersion`)
    gets back exactly what the site manager set, and rollback (republish of an old version)
    carries intent, not stale defaults.
*   `effective` holds every parameter of the action, including `fixed` ones, with the default where
    unchanged, and without run-level parameters (TP §6). Values are stored as entered; a `clamp`
    value outside its limits is stored unclamped, and the robot clamps it. For the launch kit:

    | Slot | `effective` with no changes |
    | --- | --- |
    | thermal | `{emissivity: 0.95, frames: 1, interval_ms: 6000, reflected_temp_c: null, transmissivity: 1.0}` |
    | acoustic | `{}` |
    | ultrasonic | `{duration_s: 15}` |
    | visual | `{roi: null}` |

*   `sensorType.version` is the descriptor version (`major.minor`) the effective values were built
    from: the highest stored minor of the slot's sensor type at publish (`catalogueFor`). Descriptor
    versions are immutable, so the stored version identifies the defaults the effective values came
    from.
*   Every capturing slot of a version published after F-15d has an entry: a slot whose sensor type
    is missing or has no POI action blocks publish (TP §5), and blocking task findings cannot be
    acknowledged.

**Versions published before F-15d** keep `tasks = '{}'`. For them, a capturing slot without an
entry means "the robot's own defaults", which is what today's missions do. No backfill (F15d-D9):
the table is append-only, and a backfill would record defaults nobody chose under a descriptor
version nobody reviewed.

**Rows.** `poiRowTasks(doc, types)` in `tasks.ts` builds a map from POI id to the stored shape.
`toRows(doc, edgeSettings, taskRows)` takes it as a required third argument and writes each POI
row's `tasks` from it (`{}` for a POI without a type); `document.ts` keeps importing only constants.
The api passes the views it loaded for the checks in the same transaction, so validation and
publish see the same descriptor minor.

**Read** (`readPois` in `map-editor.ts`, `VersionPoi`, `VersionPoisSchema`): each POI gains
`tasks` with the stored shape. `GET …/map-versions/{n}/pois` keeps `fleet.view`: capture settings
are not sensitive, and F-18 and the live map's POI details need them. `poiFromVersion` copies
`{action, params}` per slot into the draft, skipping slots whose `params` is empty, and ignores
`effective` and `sensorType`.

### TP §4. The platform-type view and the shared modules

Each item of `SensorPlatformTypeView.slots` gains two fields:

```ts
interface SlotView {
  slot: string; mountParent: string | null; mountConfirmed: boolean;   // as today
  /** null: the slot's sensor type is not in the catalogue. */
  sensorType: { id: string; major: number; version: string; name: string } | null;
  /** The sensor type's POI action, or null if it has none. */
  action: { id: string; params: Record<string, ParamView>; runLevel: string[] } | null;
}
interface ParamView {
  type: "number" | "integer" | "boolean" | "enum" | "string";
  values?: string[]; min?: number; max?: number; exclusiveMin?: number; exclusiveMax?: number;
  default?: string | number | boolean | null;
  unit?: "degC" | "deg" | "s" | "ms" | "m" | "Hz" | "dB" | "ratio";
  nullable?: boolean;
  outOfRange: "clamp" | "reject";   // absent in the descriptor means reject
  fixed?: string | number | boolean | null;
  confirmed: boolean;               // false when the descriptor's `unconfirmed` list covers the parameter
}
```

*   `sensorPlatformTypes` (in `services/api/src/db/sensor-catalogue.ts`) makes a second
    `catalogueFor` call for the slots' sensor types once the platform types are loaded (their refs
    are in the platform-type bodies). `catalogueFor` itself does not change, so its other caller,
    `routes/sensor-kits.ts`, keeps working; that file only changes where it imports `covered`.
*   `name` is the descriptor's `vendor` and `model` ("Optris PI 400"); when either is null, the slot
    id in sentence case ("Ultrasonic").
*   `confirmed` is computed with `covered` on the descriptor's own pointer,
    `/actions/<index in the descriptor>/params/<escaped name>` (the OAK camera's `roi` is
    `/actions/1/params/roi`, because action 0 is the run-scoped `start`).
*   Run-level parameters (TP §6) are left out of `params` and listed by name in `runLevel`, so the
    shared check can word a stale value.
*   `GET /v1/sites/:siteId/sensor-platform-types` keeps `maps.manage`; its response grows
    (additive within `/v1`).

**`packages/shared/src/sensors/params.ts`** (new, browser-safe), exported as
`@humanagi/shared/sensors`. `@humanagi/sensor-schema` already depends on `@humanagi/shared`, so it
imports these; shared cannot import sensor-schema, because that dependency would be circular.

*   `ParamSpec`: `type`, `values`, `min`, `max`, `exclusiveMin`, `exclusiveMax`, `nullable`.
    sensor-schema's `Param` and `ParamView` both satisfy it.
*   `typeOk(p, v)`: the type, the enum list, and null only when `nullable`.
*   `inBounds(p, v)`: `min`, `max`, `exclusiveMin`, `exclusiveMax`.
*   `acceptable(p, v)` = `typeOk && inBounds`, moved from `packages/sensor-schema/src/validate.ts`.
*   `covered(unconfirmed, pointer)` and `escape(name)` (JSON pointer escaping), moved from
    sensor-schema's `validate.ts`. `validate.ts` re-exports both, so `compat.ts` and other importers
    keep working; `sensor-catalogue.ts` replaces its own copy of `covered` with a re-export from
    shared, and `routes/sensor-kits.ts` imports it from `@humanagi/shared/sensors`.
*   `clampValue(p, v)`: `number | null`. For an inclusive bound, the bound; for an exclusive bound,
    null (no value can be named).

**`packages/shared/src/maps/editor/tasks.ts`** (new, browser-safe):

*   `taskFindings(doc, types)`: the checks of TP §5; `poiFindings` calls it, so `validate()` and the
    api's `findingsOf` run them with no new wiring.
*   `poiRowTasks(doc, types)`: the stored entries of TP §3 for every capturing slot.
*   The edits of TP §7.

**`packages/sensor-schema/src/validate.ts`**: `validateDescriptor` refuses a sensor type with more than one `scope: poi` action, whatever its version (F15d-D10; moved here from a minor-version check in `compat.ts` by the 2026-12-31 drift report, since a valid descriptor can never hold two).

### TP §5. Checks

Each finding's id is `poi:<poi id>:task:<slot>`, with `:<param>` appended when it is about one
parameter, so the panel can place it on the field. Every task rule is `blocks` or `warning`, never
`inheritable`.

| Rule | When | Severity | Message text (example) |
| --- | --- | --- | --- |
| `task_slot_stray` | A `tasks` key is not a capturing slot | blocks | "Settings for thermal, which no aim step captures" |
| `task_sensor_unknown` | A capturing slot's sensor type is not in the catalogue | blocks | "The sensor type of thermal isn't in the catalogue" |
| `task_no_action` | A capturing slot's sensor type has no POI action | blocks | "Thermal has no action to run at a POI" |
| `task_action_unknown` | `action` is not the sensor type's POI action | blocks | "Thermal has no POI action 'scan'" |
| `task_param_unknown` | A parameter the action does not have, including a run-level one | blocks | "Thermal capture has no setting 'gain'"; for `thermal_range`: "The thermal range is set per run (F-18), not per POI" |
| `task_param_type` | Wrong type, enum value outside its list, or null where not allowed | blocks | "Emissivity must be a number" |
| `task_param_fixed` | A value set on a `fixed` parameter | blocks | "Duration is fixed at 15 s" |
| `task_param_required` | A parameter with no default left unset | blocks | "Set gain: it has no default" |
| `task_param_range` | A number outside its limits, `reject` | blocks | "Interval −5 ms is below 0 ms: the descriptor rejects it" |
| `task_param_range` | A number outside its limits, `clamp`, inclusive bound | warning | "Frames 25 is above 20: the robot will use 20" |
| `task_param_range` | A number outside its limits, `clamp`, exclusive bound | warning | "Emissivity 0.005 is outside 0.01 (not included) to 1: the robot clamps it" |
| `task_param_unconfirmed` | A value set under an unconfirmed parameter | warning | "The format of ROI is unconfirmed" |

*   **Scope.** A POI without a platform type, or whose type is not among the loaded views, gets no
    task findings (F-15b's own findings apply). A capturing slot that is not in the kit gets none
    either (F-15b's `aim_slot_unknown` blocks it). `task_sensor_unknown` and `task_no_action` fire
    once per capturing slot; `task_slot_stray` once per stray key. `task_param_fixed` fires whenever
    a fixed parameter appears in `params`; edits never store it (a value equal to the default is
    dropped), so it only catches malformed input. `task_param_unknown` uses the F-18 wording when
    the name is in the action's `runLevel`.
*   **Type, then range.** A wrong type always blocks, confirmed or not; an enum value outside its
    list is a type error. Only a number of the right type outside its limits uses `outOfRange`.
*   **Unconfirmed parameters** (ADR-0057's rule): range is not checked under an unconfirmed field; a
    value set there warns once (`task_param_unconfirmed`).
*   **Why nothing is inheritable.** Under `compat.ts` a descriptor minor only widens bounds, adds
    enum values, adds parameters with defaults and changes values under an unconfirmed pointer, so a
    minor never makes a stored value invalid. A blocking task finding is therefore always new in the
    draft and must be fixed before publish. A broken install (`task_sensor_unknown`) is fixed by
    loading the catalogue. Because task findings are never acknowledged, their ids never reach the
    audit's `FindingIdentity` pattern, which allows no `_`; a unit test asserts every task rule's
    severity so a later change cannot make one inheritable without widening that pattern.

### TP §6. Run-level parameters

`RUN_LEVEL_PARAMS` in `services/api/src/db/sensor-catalogue.ts` (F15d-D13):

```ts
/** Parameters today's robots set once per run, kept out of POI settings until F-18 (F-15d TP §6).
 *  robot_navigator.proto: "Thermal range enum to switch to for this run". */
const RUN_LEVEL_PARAMS: Readonly<Record<string, readonly string[]>> = {
  "optris.pi-thermal@1": ["thermal_range"],
};
```

*   The api leaves these parameters out of the view's `params` and lists them in the action's
    `runLevel`, so the panel does not show them, `effective` leaves them out, and a stale value
    fails `task_param_unknown` with the F-18 wording.
*   The descriptor still lists `thermal_range` on the POI action; F-18 corrects it (a known
    inaccuracy, Non-Goals) and removes the entry.

### TP §7. Editing in the console

**Edits** (in `tasks.ts`; each returns a new document; one edit is one undo step):

*   `setTaskParam(doc, poiId, slot, param, value, slotView: SlotView)`: sets a changed value, or drops it when it
    equals the default; creates the entry with the slot's POI action when absent. Throws
    `EditRefused` when the slot is not capturing or the action has no such parameter.
*   `resetTaskParam(doc, poiId, slot, param)`: drops one changed value.
*   `pruneTasks(poi, previousType)`: when the POI's platform type (`id` or `major`) changed, drops
    every entry; otherwise drops entries for slots no longer capturing. `setAim` calls it, so
    unticking a capture, clearing the aim or changing the kit removes the settings in the same undo
    step.
*   `removedSlots(before, after)`: the slot keys an edit removed, for the notice.

**`PoiPanel.tsx`**: a "Capture settings" group under "Aim" (h3, then one block per capturing slot,
in first-use order), built by `CaptureSettings` from existing design-system components only
(F15d-D12): `Field`, `TextInput`, `Select`, `Checkbox`, `SeverityBadge` and `Notice`.

*   The block header: "<sensor name>: <action label>", for example "Optris PI 400: Capture". The
    action label is the action id in sentence case.
*   One `Field` per settable parameter, with the label from the parameter id (labels below) and the
    unit through `Field`'s `unit` prop.
    *   Number, integer and string: a `TextInput` holding a local value. Each `Field` sits in a
        wrapper element whose `onBlur` and `onKeyDown` (Enter) commit the value; React's focus and
        key events bubble from the input, so `TextInput` needs no new props. An empty commit resets
        to the default; a number field given a non-number shows the error "Enter a number" and
        commits nothing.
    *   Enum: `Select`. Boolean: `Checkbox`.
    *   Nullable parameters: a `Checkbox` outside the `Field`, with its own label ("Reflected temp
        not set"); ticked means `null`.
*   Help text (`Field`'s `help`, which the input's `aria-describedby` already names): "Changed from
    default (0.95)" for a changed value, followed by the warning sentence when a warning applies.
    A changed field also has a "Reset" ghost button.
*   Warnings: a `SeverityBadge severity="warning"` (the sanctioned severity treatment, with its word)
    beside the field's label row, and the sentence in the help text. Blocking findings use `Field`'s
    `error`. `CaptureSettings` uses no reserved colour directly, and colour is never the only signal.
*   Fixed parameters show read-only text ("Duration 15 s, fixed"). "· No settings" follows the
    header only when the action has no parameters at all (the acoustic camera).
*   A POI with no aim has no group. The map editor is not offered to roles without `maps.manage`, so
    neither is this group. When the draft is not editable, the fields are read-only.
*   When an aim edit removes settings, the page shows `Notice tone="info"` (which renders
    `role="status"`): "Thermal capture settings removed. Undo brings them back.", or "Capture
    settings for 2 sensors removed. Undo brings them back."

**Labels and units.** The label is the parameter id in sentence case, with a trailing unit word
dropped when the parameter has a `unit` (`reflected_temp_c` → "Reflected temp", `interval_ms` →
"Interval"). The unit is shown through a console map: `degC` "°C", `deg` "°", `s` "s", `ms` "ms",
`m` "m", `Hz` "Hz", `dB` "dB", `ratio` no unit. The result reads "Reflected temp · °C". The map lives in the console, because units are only shown
there.

**Compare** (`ComparePanel` of the map editor, F-15a). A POI whose `tasks` changed shows as
"changed", as any POI field does. `same` in `compare.ts` compares with `canonicalJson`, so key
order never makes a POI look changed. The details list each changed parameter ("Thermal emissivity
0.95 → 0.85"). The `canonicalJson` comparison also applies to zones, notes and extra keys, which
is intended: key order never means a change.

### TP §8. Publish audit

`poiCounts` in `map-editor.ts` adds `poi_settings_changed`: the number of POIs present in both the
base and the draft whose `tasks` differ, compared with `canonicalJson`. The publish audit row's details already carry
the POI counts (F-15b); this adds one optional number. Settings change what the robot is sent, and
`pois_changed` alone mixes them with renames and aim edits. The values themselves stay in the
version, not the audit log.

### TP §9. Handoffs

*   **F-18 (missions).** F-15d's contract: each version published after F-15d carries, for every
    capturing slot, `action`, `params`, `effective` and `sensorType.version`; a version published
    before F-15d carries none, meaning the robot's own defaults. F-18 decides (F15d-D11):
    *   which version supplies settings, aims and stops at dispatch: the route version's, the
        handover version or the current one, given that the graph hash ignores POIs and aims, and how
        F-15c's signed bundles change that;
    *   whether it sends `effective` (the platform owns the defaults and overrides a robot's local
        configuration) or only `params` (the robot's own defaults stay, and the run record reads the
        applied values back from the thermal sidecar);
    *   the thermal range as a route or run setting, with the descriptor correction;
    *   the visual camera's run session (`start` and `stop`);
    *   mapping parameters to legacy mission fields, and recording what each run sent.
*   **F-22 (thresholds).** Thresholds and the analysis location attach to a task, identified by
    (POI id, slot); a slot that stops capturing leaves its thresholds unused. An analyst's
    radiometric correction of captures already taken stays outside map versions, recorded beside the
    value the robot applied (the thermal sidecar).

### TP §10. ADR-0061 and documents

*   **ADR-0061 "POI tasks: implicit per slot, map-versioned settings"** refines D-15 and D-23 and
    records three decisions:
    *   every capturing slot has a default task (the sensor type's single POI action; validation
        refuses a second);
    *   capture settings are versioned with the map: changed values in the draft; changed values,
        effective settings and the descriptor version per published version; run-level parameters
        left out until F-18;
    *   site managers and tenant admins set capture settings; analysts correct interpretation in
        F-22.
*   The documents in the Backlog and architecture changes table.

### TP §11. Tests

*   **Shared unit tests** (`tasks.test.ts`, `params.test.ts`):
    *   every rule of TP §5 on the real launch kit and on synthetic descriptors for what the launch
        set lacks;
    *   `poiRowTasks` giving the four launch results of TP §3;
    *   the edits, including `pruneTasks` through `setAim` for untick, clear and kit change, with
        one-step undo;
    *   every task rule's severity is `blocks` or `warning`;
    *   compare ignoring key order.
*   **sensor-schema**: the existing descriptor tests pass with `acceptable` and `covered` imported
    from shared; validation refuses a second POI action, and `compat.test.ts` accepts a minor that
    adds a run action.
*   **api unit**: the view carries sensor types, the POI action, `confirmed` and `runLevel`, and
    leaves `thermal_range` out of `params`; the view built from the real descriptors equals the
    shared `A2W_KIT`.
*   **Database** (`pnpm test:db`): the column, its default and both constraints; the replaced
    `map_publish_commit` writing parked `tasks`; append-only still enforced.
*   **Stack** (`pnpm test:maps`): set emissivity on a POI, publish, read `effective` and
    `sensorType.version` back; open a new draft from that version and see only the changed value;
    a save without `tasks` or with a stray key is refused with `draft-outdated-editor`; a blocking
    task finding refuses publish; the audit carries `poi_settings_changed`.
*   **Console**: `CaptureSettings`, `PoiPanel` and `EditorPage` tests for each field kind, commit on
    blur and Enter, reset, fixed and no-settings blocks, warnings with the badge's word, and the
    removal notice; an end-to-end test in both themes, keyboard only, with axe.

--------------------------------------------------------------------------------

## Risks and Mitigations

| Risk | Mitigation |
| --- | --- |
| A browser tab opened before the upgrade saves a draft and erases settings | `tasks` is required; a save without it, or with stray slot keys, is refused with `draft-outdated-editor` (TP §2) |
| A new descriptor minor changes what a robot is sent at the next publish, even a publish that only moves geometry (F15d-D14) | `compat.ts` limits minors to adding defaulted parameters, widening bounds and changing unconfirmed values; validation allows one POI action per sensor type (F15d-D10). Each entry stores `sensorType.version`, so every version identifies the defaults it used. The thermal descriptor has no unconfirmed fields. Revisit if a minor adds a parameter today's robots would act on |
| Free text reaches the robot | String values are at most 256 printable ASCII characters (TP §2). The camera's `roi` is unconfirmed and warns; it is sent unchanged until F-18 confirms its format |
| Document size | Realistically 4 slots × at most 6 changed values per POI; the schema caps 16 slots × 32 values. The 1,000-POI validation benchmark covers the task checks |
| Tenant isolation | The column is on `map_pois`, which has row-level security; the cross-tenant check covers it |
| Run-level parameters set per POI | Left out of the view; `task_param_unknown` blocks a stale value (TP §6) |
| Versions published before F-15d have no settings | They mean the robot's own defaults (F15d-D9); F-18 handles them |
| Mixed versions at dispatch | Not settled here; F-18's open item (F15d-D11) |

--------------------------------------------------------------------------------

## Alternatives Considered

Every option below was rejected by the author, during the brainstorm, the draft or the review
(2026-12-31); the reasons follow each.

### From the brainstorm

*   **A separate task list per POI, as the backlog worded it.** Each POI would carry a list of tasks
    (slot, action, parameters) next to its aim. Rejected: it repeats the aim's capturing slots, so
    the two can disagree (a task for a slot nothing captures, a capturing slot without a task,
    needing a "missing task" warning); and today's real missions send no parameters at all, so most
    entries would only copy the defaults.
*   **Tasks outside map versions, editable by analysts.** Settings would live in their own table,
    changed at any time, as thresholds will be in F-22. Rejected: what is sent to the robot must be
    reviewed, audited and the same for every run of a version, which is what map versions give.
    Analysts correct the interpretation of captures already taken in F-22 instead.
*   **`thermal_range` per POI, with a check that warns when one route mixes ranges, or runs split by
    range.** Rejected: today's robots set the range once per run (`robot_navigator.proto`, "for this
    run"), and a switch costs about 20–25 s of camera warm-up. A per-POI setting would promise what
    no robot does.
*   **Fixing the thermal descriptor now** by moving `thermal_range` to a run-scoped action. Moving a
    parameter is not additive, so it needs a new major (`optris.pi-thermal@2`). Rejected: the new
    major ripples into the kit's platform type and every stored aim that names it. F-18 makes the
    correction together with the route or run setting; until then TP §6 keeps the range out of POI
    settings.
*   **Inferring the action from the sensor type** instead of storing it. Rejected: storing it costs
    one short string and lets the server check every entry.
*   **Keeping leftover settings greyed out, or blocking publish on them.** When an edit leaves
    settings without a capturing slot, they would stay in the draft, shown as inactive, or block
    publish until removed. Rejected: the edit that orphans them removes them, with a notice and
    one-step undo; keeping them invites stale values coming back unnoticed.
*   **Settings per aim step.** Two captures of one slot at one POI could use different values.
    Rejected: one set per slot per POI covers every case in the inputs; a later item can add per-step
    values if one appears.

### From drafting

*   **Storing only the effective settings in the version.** The draft would be rebuilt from the
    version by dropping values equal to the current defaults. Rejected: a descriptor minor that
    changed a default would turn an untouched value into a "changed" one, or hide a real change;
    storing the changed values next to the effective ones keeps intent exact (TP §3).
*   **Storing only the changed values and building effective settings when read.** Descriptor
    versions are immutable, so the full set could be rebuilt from the changed values and the stored
    descriptor version. Rejected: the version then needs descriptor logic in every reader, and a
    reader of the version cannot see the values directly.
*   **Backfilling versions published before F-15d** with the defaults of the descriptor current at
    upgrade time. Rejected: `app.map_pois` is append-only, so the migration would have to get around
    its trigger; and it would record values nobody chose under a descriptor version nobody reviewed.
*   **Copying `acceptable` into `packages/shared`** and leaving the original in sensor-schema.
    Rejected: two copies of one rule drift. Moving it is possible because sensor-schema already
    depends on shared (TP §4).
*   **A `label` field for parameters in the descriptor schema.** Rejected for F-15d: labels derived
    from the parameter id and unit give readable labels for every launch parameter ("Reflected temp ·
    °C"), and a schema addition reaches every descriptor; a later minor can add labels.

### From the review

*   **Choosing the default action as the first POI action, with action switching in the panel.**
    Rejected (F15d-D10): a minor may reorder or add actions, so untouched slots would switch silently.
    Storing the action for every capturing slot in the draft, or blocking at publish when the default
    changed, were also weighed; the one-POI-action rule (validation) removes the case at its source.
*   **Settling the dispatch rule here.** The current version's settings while its graph hash matches
    the handover version's. Rejected (F15d-D11): the hash ignores POIs and aims, and F-15c's bundles
    may replace handovers; F-18 owns it.
*   **New design-system components** (a number input, a warning tone for `Field`). Rejected
    (F15d-D12): the existing `TextInput`, `Select`, `Checkbox` and `Field` cover the panel.
*   **A file of legacy notes per parameter** (`taken`, `ignored`, `unknown_format`, `run`). Rejected
    (F15d-D13): only `run` changed behaviour; `ignored` could not fire on a `fixed` parameter and
    `unknown_format` repeated the descriptor's unconfirmed mark.
*   **A warning when effective settings change at publish** (`task_effective_drift`), and pinning the
    descriptor minor per slot. Rejected (F15d-D14): minors can change effective values only in narrow
    ways, recorded as a risk; pinning conflicts with F-11's "highest stored minor" rule.
*   **Making task findings inheritable through the ratchet.** Rejected: a minor cannot make a stored
    value invalid (TP §5), and changing the base validation would also change F-15b's aim findings.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Three phases, each a commit that passes the full local check set before it is pushed:

*   `pnpm lint`, `pnpm typecheck`, `pnpm test`;
*   `pnpm test:db`, `pnpm test:maps`, `pnpm test:worker`, `pnpm test:e2e`;
*   `pnpm check:docs`, `pnpm check:migrations`, `pnpm check:audit-migrations`;
*   `pnpm --filter @humanagi/console build` and `pnpm --filter @humanagi/console check:budget`.

P1 changes the shared types together with every caller and fixture, so it builds on its own; P2
adds only console code that uses them, and P3 only documents.

### P1. Shared core, sensor-schema, database and api

**Shared: parameters**

1.  **`packages/shared/src/sensors/params.ts`** (new): `ParamSpec`, `typeOk`, `inBounds`,
    `acceptable`, `covered`, `escape` and `clampValue`, as in TP §4. `acceptable`, `covered` and
    `escape` are moved from `packages/sensor-schema/src/validate.ts` without behaviour change.
2.  **`packages/shared/src/sensors/index.ts`** (new): re-exports `params.ts`.
    **`packages/shared/package.json`**: adds the exports `"./sensors": "./src/sensors/index.ts"` and
    `"./maps/editor/fixtures": "./src/maps/editor/fixtures/synthetic/sensor-types.ts"`.
3.  **`packages/shared/src/sensors/params.test.ts`** (new): each type, nullable, enum lists,
    inclusive and exclusive bounds for `typeOk`, `inBounds` and `acceptable`; `clampValue` returning
    a bound or null; `covered` on parents and exact pointers; `escape` of `~` and `/`.

**sensor-schema**

4.  **`packages/sensor-schema/src/validate.ts`**: deletes its `acceptable`, `covered` and `escape`,
    imports them from `@humanagi/shared/sensors`, and re-exports `covered` and `escape`, so
    `compat.ts` (`import { covered, escape } from "./validate.js"`) and `index.ts` keep working.
    **`packages/sensor-schema/src/validate.test.ts`**: a type-level check that `Param` is assignable
    to `ParamSpec`. The existing cases in `validate.test.ts` and
    `packages/sensor-schema/src/descriptors.test.ts` pass unchanged.
5.  **`packages/sensor-schema/src/validate.ts`**: `validateDescriptor` refuses a sensor type with
    more than one `scope: poi` action (F15d-D10), at `/actions/<i>/scope`, tested by the synthetic
    fixture **`packages/sensor-schema/fixtures/synthetic/two-poi-actions.yaml`** with its
    `.expected.json`. **`packages/sensor-schema/src/compat.ts`**: its header comment notes the limit.
    A new compat fixture, `run-action-added.stored.yaml`, `.incoming.yaml` and `.expected.json`,
    checks that a minor may add a run action. Both are rows in
    **`packages/sensor-schema/fixtures/synthetic/README.md`**; **`packages/sensor-schema/README.md`**
    states the rule beside the minor-version list.

**Shared: the map document and tasks**

6.  **`packages/shared/src/maps/editor/document.ts`**:
    *   `DocTask` and the required `DocPoi.tasks`; `VersionTask` (the stored shape of TP §3) and the
        required `VersionPoi.tasks`;
    *   `documentSchema`: the rules of TP §2 (one rule each for the POI, `tasks`, each entry and
        `params`);
    *   `upgradeDocument(doc)`: its parameter accepts documents without `pois` and POIs without
        `tasks`; it adds `tasks: {}` to each POI without one;
    *   `poiFromVersion`: copies `{action, params}` per slot, skipping empty `params`;
    *   `toRows(doc, edgeSettings, taskRows)`: `edgeSettings` loses its default, and `taskRows`
        (`ReadonlyMap<string, Record<string, VersionTask>>`) is a required third argument. Each POI
        row gets `tasks: taskRows.get(p.id) ?? {}`; the POI row type gains `tasks`.

    The file keeps importing only `../constants.js`.
7.  **`packages/shared/src/maps/editor/validators.gen.ts`**: regenerated with
    `pnpm --filter @humanagi/shared gen:validators` (never edited by hand).
8.  **`packages/shared/src/maps/editor/validate.ts`**: the `Rule` union gains the ten `task_*` rules
    of TP §5; the `Finding.id` comment mentions `poi:<id>:task:<slot>[:<param>]`.
9.  **`packages/shared/src/maps/editor/poi.ts`**:
    *   `SensorPlatformTypeView.slots` items gain `sensorType` and `action`; `SlotView` and
        `ParamView` are exported;
    *   `poiFindings` appends `taskFindings(doc, types)`;
    *   `setAim` applies `pruneTasks(poi, previousType)`;
    *   `makePoi` creates `tasks: {}`.
10. **`packages/shared/src/maps/editor/tasks.ts`** (new), importing only types from `poi.ts`
    (`import type`), so no runtime cycle forms:
    *   `capturingSlots`;
    *   `taskFindings`: the rules and scope of TP §5, with their ids, severities and message text;
    *   `poiRowTasks`;
    *   `setTaskParam(doc, poiId, slot, param, value, slotView)`, `resetTaskParam`, `pruneTasks`,
        `removedSlots`.
11. **`packages/shared/src/maps/editor/compare.ts`**:
    *   `same` compares with `canonicalJson` from `../../canonical-json.js` instead of
        `JSON.stringify` (for every layer, TP §7);
    *   new `taskChanges(before: DocPoi, after: DocPoi)` returns `{slot, param, before, after}[]`.
12. **`packages/shared/src/maps/editor/index.ts`**: exports `tasks.ts` and the new types.
13. **`packages/shared/src/maps/editor/fixtures/synthetic/sensor-types.ts`** (new; header:
    "Synthetic views, except `A2W_KIT`, whose values are copied from the four launch descriptors and
    checked against them by `services/api/src/db/sensor-catalogue.test.ts`"):
    *   `A2W_KIT`, moved here from `test-support.ts`, with each slot's `sensorType` and `action`
        (`runLevel: ["thermal_range"]` on thermal);
    *   synthetic views for a parameter with no default, an unconfirmed enum, an exclusive bound
        with `reject`, a `fixed` parameter set to a non-default value, and a slot whose sensor type
        is missing.

    Browser-safe, and exported (item 2), like `./access/fixtures`.
14. **`packages/shared/src/maps/editor/test-support.ts`**: imports and re-exports `A2W_KIT` from the
    fixture instead of defining it.
15. **`packages/shared/fixtures/synthetic/maps/f15b-site-a-pois.json`** and
    **`packages/shared/fixtures/synthetic/maps/f15b-site-c-pois.json`**: each POI gains
    `"tasks": {}`.
16. **Shared tests** (all under `packages/shared/src/maps/editor/`):
    *   `tasks.test.ts` (new):
        *   every rule and scope case on `A2W_KIT` and on the synthetic views;
        *   `poiRowTasks` for the four launch slots (TP §3's table);
        *   each edit;
        *   `pruneTasks` through `setAim` for untick, clear and kit change, with one-step undo
            through `History`;
        *   severities never `inheritable`;
    *   `poi.test.ts`: `upgradeDocument` adds `tasks`; `makePoi` creates it; its POI literals gain
        `tasks: {}`;
    *   `compare.test.ts`: two POIs that differ only in key order are the same; `taskChanges`;
    *   `generate.test.ts`: its `toRows(turned)` call becomes `toRows(turned, [], new Map())`, plus a
        case with a `taskRows` map;
    *   `validators.test.ts`: its POI literals gain `tasks: {}`. New cases: a valid `tasks`, a
        257-character string, 17 slot keys, a bad slot key, a missing `tasks`;
    *   `poi.bench.test.ts`: the 1,000-POI benchmark with task findings, keeping its budget.

**Database**

17. **`db/migrations/20270120100000_map_poi_tasks.sql`** (new; after `20270119100000`):
    *   the column, `map_pois_tasks_object` and `map_pois_tasks_need_type`;
    *   the replaced `app.map_publish_commit`, exactly as TP §3 says.

    It is laid out like `20270119100000_route_version_end_leg.sql`: `-- migrate:up`;
    `SET LOCAL ROLE humanagi_owner`, so `CREATE OR REPLACE` keeps the owner; the statements;
    `RESET ROLE`; and `-- migrate:down` with the forward-only comment. The `-- audit-reviewed` marker
    sits on the `PERFORM app.audit_append` line, as in `20270112100000_map_pois.sql`.

**api**

18. **`services/api/src/db/sensor-catalogue.ts`**:
    *   `RUN_LEVEL_PARAMS` (TP §6);
    *   `sensorPlatformTypes` makes the second `catalogueFor` call for the slots' sensor types;
    *   `platformTypeView(body, major, held, sensorTypes)` fills `sensorType` (with the name
        fallback) and `action`: the POI action's parameters without run-level ones, `runLevel`,
        `outOfRange` defaulting to `reject`, and `confirmed` from `covered` on the descriptor's own
        escaped pointer;
    *   its own `covered` becomes `export { covered } from "@humanagi/shared/sensors"`.

    **`services/api/src/routes/sensor-kits.ts`**: imports `covered` from
    `@humanagi/shared/sensors` instead of `../db/sensor-catalogue.js`.
19. **`services/api/src/db/sensor-catalogue.test.ts`**:
    *   the existing `platformTypeView` tests move to the four-argument signature and the new slot
        fields;
    *   its query mock tells the two `catalogueFor` calls apart by the refs passed, and the test
        expects three queries instead of two;
    *   a new case loads the real descriptors with `loadDescriptorDir(LAUNCH_DESCRIPTORS_DIR)` from
        `@humanagi/sensor-schema/node`, and asserts that the launch kit's view equals `A2W_KIT` from
        `@humanagi/shared/maps/editor/fixtures`;
    *   new cases: the camera's `roi` unconfirmed; `thermal_range` absent from `params` and present
        in `runLevel`; the ultrasonic name falling back to "Ultrasonic"; a missing sensor type giving
        `sensorType: null`.
20. **`services/api/src/routes/poi-schemas.ts`**:
    *   `SensorPlatformTypesSchema` slot items gain `sensorType` and `action`;
    *   `VersionPoisSchema` POI items gain `tasks`;
    *   every open map (`tasks`, `params`, `effective`, the view's `params`) is
        `Type.Record(Type.String({ pattern: "^[a-z][a-z0-9_]{0,63}$" }), …)`, because Fastify's
        serializer drops properties a schema does not name;
    *   values are `Type.Union([Type.String(), Type.Number(), Type.Boolean(), Type.Null()])`.

    Additive within `/v1`.
21. **`services/api/openapi/v1.json`**: regenerated with
    `pnpm --filter @humanagi/api openapi:update`; CI's OpenAPI diff must report no breaking change.
22. **`services/api/src/db/map-editor.ts`**:
    *   `readPois` selects `tasks`;
    *   `saveDraft` checks in this order, all refused with `draft-outdated-editor`:
        1.  before `validateDocument`, on the raw input: `pois` present (as today), then every POI
            has a `tasks` object;
        2.  after `validateDocument`: no `tasks` key that is not a capturing slot.
    *   `findingsOf` also returns the `types` it loaded, and `requestPublish` passes
        `poiRowTasks(doc, types)` to `toRows`;
    *   `poiCounts` adds `poi_settings_changed`, per TP §8.
23. **`packages/db/src/audit/actions.ts`**: `maps.publish.requested` details gain
    `poi_settings_changed: Type.Optional(ZoneCount)` beside `pois_added`. The details schema has
    `additionalProperties: false`, so the audit write fails without this. `ZoneCount` is the existing
    count type, despite its name.
24. **`services/api/src/plugins/problem.ts`**: the `draft-outdated-editor` entry's comment adds "or
    its POIs carry no capture settings (F-15d)"; its title and detail stay.
25. **api test support and existing tests that build POIs or rows**:
    *   **`services/api/test/db/support/maps.ts`**: `toRows(current.doc, edgeSettings, new Map())`,
        keeping its compiled `edgeSettings`; its POIs gain `tasks: {}`;
    *   **`services/api/test/db/pois.int.test.ts`**: the `poi()` builder gains `tasks: {}`;
    *   **`services/api/test/db/poi-links.int.test.ts`** and
        **`services/api/test/db/route-plans.int.test.ts`**: POIs gain `tasks: {}`;
    *   **`services/api/test/maps/pois.maps.test.ts`**: the `pump` and `valve` builders gain
        `tasks: {}`;
    *   **`services/api/test/maps/routes.maps.test.ts`**,
        **`services/api/test/maps/route-validity.maps.test.ts`** and
        **`services/api/test/maps/route-versions.maps.test.ts`**: the drafts they save gain
        `tasks: {}` on each POI.
26. **New api tests**:
    *   **`services/api/test/db/catalog.int.test.ts`**: `map_pois.tasks` exists with its default and
        both CHECK constraints (the F-17b column precedent);
    *   **`services/api/test/db/map-editor.int.test.ts`**: `map_publish_commit` writes parked
        `tasks`; a parked POI without `tasks` writes `{}`;
    *   **`services/api/test/db/pois.int.test.ts`**: `readPois` returns `tasks`; a row inserted
        without `tasks`, standing for a version published before F-15d, reads `{}`; append-only
        refuses UPDATE;
    *   **`services/api/test/maps/pois.maps.test.ts`** (stack), using `ensureLaunchCatalogue` and
        `seedKit` from `services/api/test/db/support/sensors.ts`:
        *   set emissivity 0.85 on a POI, publish, and read `params`, `effective` and
            `sensorType.version` from `GET …/map-versions/{n}/pois`;
        *   open a new draft and see only `{emissivity: 0.85}`;
        *   a save without `tasks`, and one with a stray key, are refused with
            `draft-outdated-editor`, next to the existing F-15b case;
        *   a blocking task finding refuses publish with `findings-block`;
        *   the publish audit carries `poi_settings_changed`;
    *   **`services/api/src/routes/pois.test.ts`** (new): both pois routes' responses match the new
        schemas, including non-empty `tasks` and `params` maps.

**Console fixtures that change in P1, so the phase builds**

27. **`apps/console/src/pages/maps/fixtures/synthetic/maps.ts`**: `A2W_KIT` becomes a re-export from
    `@humanagi/shared/maps/editor/fixtures`.
28. **`apps/console/src/pages/routes/fixtures/synthetic/routes.ts`**: its version POIs gain
    `tasks: {}`.
29. **`apps/console/src/pages/maps/editor/EditorCanvas.test.tsx`**,
    **`apps/console/src/pages/maps/editor/PoiTable.test.tsx`**,
    **`apps/console/src/pages/maps/editor/PoiPanel.test.tsx`** and
    **`apps/console/src/pages/live-map/LiveMapPage.test.tsx`**: their POIs gain `tasks: {}`.
30. **`apps/console/e2e/fleet/support.ts`**: the drafts it saves through the api gain `tasks: {}` on
    each POI.

### P2. Console

31. **`apps/console/src/pages/maps/editor/units.ts`** (new): the unit display map and label rule of
    TP §7.
32. **`apps/console/src/pages/maps/editor/CaptureSettings.tsx`** (new): the "Capture settings" group
    of TP §7.
    *   Props: `{poi: DocPoi, type: SensorPlatformTypeView, findings: Finding[], editing: boolean,
        onTask(edit: TaskEdit)}`, where `TaskEdit` is
        `{kind: "set", slot, param, value} | {kind: "reset", slot, param}`.
    *   Built from `Field`, `TextInput`, `Select`, `Checkbox` and `SeverityBadge`; commit through the
        wrapper element's `onBlur` and Enter `onKeyDown`; fields read-only when `editing` is false.
    *   Design tokens only.
33. **`apps/console/src/pages/maps/editor/CaptureSettings.test.tsx`** (new): each field kind; commit
    on blur and on Enter; an empty commit resetting; "Enter a number"; reset; "Not set"; the fixed
    line on the ultrasonic block and "· No settings" on the acoustic block; a clamp warning (badge
    word and help sentence) and a reject block (`Field` error); keyboard order.
34. **`apps/console/src/pages/maps/editor/PoiPanel.tsx`**:
    *   renders `CaptureSettings` under "Aim" when the POI has a type and a capturing slot;
    *   gains the prop `onTask(edit: TaskEdit)`;
    *   its POI-level findings filter also excludes ids containing `:task:`, so task findings show
        only on their fields.

    **`apps/console/src/pages/maps/editor/PoiPanel.test.tsx`**: the group appears and disappears with
    captures; findings are not shown twice.
35. **`apps/console/src/pages/maps/editor/EditorPage.tsx`**:
    *   maps `onTask` to `setTaskParam` and `resetTaskParam` through the existing edit and history
        path;
    *   holds `removedNotice: string | null`, set when an aim edit removes slots (`removedSlots`) and
        cleared on the next edit, on undo and on a selection change; it renders it with
        `Notice tone="info"`.

    **`apps/console/src/pages/maps/editor/EditorPage.test.tsx`**: the notice appears after unticking
    a slot with settings and clears on undo.
36. **`apps/console/src/pages/maps/editor/ComparePanel.tsx`**: for a changed POI (keys `poi:…`), it
    reads `Change.before` and `Change.after` as `DocPoi` and lists `taskChanges` lines ("Thermal
    emissivity 0.95 → 0.85") under the POI's row.
    **`apps/console/src/pages/maps/editor/ComparePanel.test.tsx`**: one case.
37. **`apps/console/src/pages/maps/editor/editor-api.ts`**: no edit. It already imports `VersionPoi`
    and `SensorPlatformTypeView` from shared, so the new fields arrive with the types; its existing
    `draft-outdated-editor` case shows the reload message.
38. **`apps/console/e2e/fleet/support.ts`**: a new helper `seedTypedPoi`, which publishes a POI typed
    `humanagi.a2w-inspection-kit@1` with a thermal aim step through `publishEdit`.
    **`apps/console/e2e/fleet/map-editor.spec.ts`**: a capture settings flow against the stack, in
    both themes, keyboard only, with axe. Setup: `registerRobots(..., { kits: true })`, as in
    `sensor-kit.spec.ts`, then `seedTypedPoi`. Steps:
    *   select the POI;
    *   set the "Emissivity" field to 0.85 and see "Changed from default (0.95)";
    *   type 25 in the "Frames" field (limit 20, `clamp`) and see "the robot will use 20";
    *   publish;
    *   untick thermal and see the notice;
    *   undo.
39. **`apps/console/bundle-budget.json`**: raised only if the build exceeds it, by the measured
    amount.

### P3. Documents

40. **`docs/adr/0061-poi-tasks.md`** (new, from `docs/adr/template.md`): the three decisions of TP
    §10 and F15d-D10, with the alternatives of this design; status accepted.
41. **`docs/adr/0015-sensor-descriptors.md`** and **`docs/adr/0057-poi-aims.md`**: a dated note
    pointing to ADR-0061 (ADR-0015's note names the one-POI-action rule). Accepted ADRs are amended
    by note, never rewritten.
42. **`docs/adr/README.md`**: the ADR-0061 row.
43. **`docs/architecture/architecture-design.md`**: the changes in the Backlog and architecture
    changes table. The same changes go into the Claude Doc original (doc
    `e82407da-ac77-494f-9bbd-9fe964507feb`), by find and replace through the Claude Docs tools.
44. **`CLAUDE.md`**: §6, §8, §9, §11, §15, §17 and the reference list, as in the Backlog and
    architecture changes table.
45. **`docs/backlog.md`**: F-15d rewritten to the shipped scope with the design link and dates;
    F-18 and F-22 as in the Backlog and architecture changes table.
46. **`docs/designs/F-15d-poi-tasks.md`**: build notes per phase and any corrections found while
    building. The row in `docs/designs/README.md` exists already and is updated at each status
    change.

### Acceptance check before "done"

*   All criteria of the rewritten F-15d backlog entry met; CI green on the last phase.
*   The POI panel reviewed by the author in both themes. No key screen in `docs/screens/` shows it,
    so the review checks:
    *   the TP §7 layout;
    *   that axe reports no contrast violations in either theme;
    *   keyboard order and focus rings;
    *   that clamp warnings and reject blocks show the badge word or the error text, never colour
        alone.
*   `/egm:egm-drift-report` on `docs/designs/` run and its findings resolved.

--------------------------------------------------------------------------------

## Build notes

### P1 (2026-12-31)

Built as planned (items 1–30), with these differences:

*   **Label and unit helpers live in shared.** The check messages need the labels ("Frames 25 is
    above 20", "Duration is fixed at 15 s"), so `paramLabel`, `unitText`, `valueText` and
    `UNIT_TEXT` are in `packages/shared/src/maps/editor/tasks.ts`, not in a console `units.ts` (item
    31). P2 uses them from shared. `paramLabel` upper-cases a one-word id of up to three letters
    ("ROI"), so the camera's `roi` reads as an abbreviation.
*   **Test homes.** The commit writing parked `tasks`, `map_pois_tasks_need_type` refusing settings
    without a platform type, and `readPois` on a row inserted without `tasks` are in
    `services/api/test/db/pois.int.test.ts`, beside the F-15b placement tests, not in
    `map-editor.int.test.ts` (item 26). `publishSeedVersion` (`test/db/support/maps.ts`) gained an
    optional `taskRows` argument for them.
*   **One literal, checked.** `A2W_KIT` built by the api from the real descriptors equals the shared
    fixture exactly (`sensor-catalogue.test.ts`), and `GET …/sensor-platform-types` serves it
    unchanged through the response serializer (`src/routes/pois.test.ts`).
*   **OpenAPI.** oasdiff against the previous commit flags the new required response properties
    (`tasks`, `sensorType`, `action`) as `response-required-property-added`, because the response
    objects are declared with `additionalProperties: false`; earlier items added response properties
    the same way. CI's breaking-change step compares against `main`, which has no snapshot yet, so it
    does not run. Raised as an open point for the contract rules (rule 18), not changed here.

Checks before the push: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:db` (888),
`pnpm test:maps` (59), `pnpm test:worker`, `pnpm test:e2e`, `pnpm check:docs`,
`pnpm check:migrations`, `pnpm check:audit-migrations`, console build and budget.

### P2 (2026-12-31)

Built as planned (items 31–39), with these differences:

*   **No `units.ts`.** The labels and units come from shared (P1 note), so item 31's file was not
    needed; `CaptureSettings.tsx` imports `paramLabel`, `unitText` and `valueText`.
*   **Reset buttons name their parameter** ("Reset emissivity"). The design system's `Button`
    takes either text or an `aria-label`, never both, and several "Reset" buttons in one panel would
    share one accessible name.
*   **The compare panel's lines show "default"** for a value that was not changed, since the
    compare reads the draft's changed values, not the descriptor defaults ("Thermal frames default →
    5").
*   **The end-to-end flow** (`apps/console/e2e/fleet/map-editor.spec.ts`) publishes over the
    already published version 2, where the editor offers "Publish" and "Publish the draft", not
    "Publish to hand over".

### P3 (2026-12-31)

Built as planned (items 40–46): ADR-0061 accepted, with notes in ADR-0015 and ADR-0057 and its row in
the ADR index; the architecture document and its Claude Doc original (rev 213) and CLAUDE.md §6, §8,
§9, §11, §15, §17, the glossary and the reference list; the backlog's F-15d, F-18 and F-22 entries.
The POI panel was reviewed in both themes by the author on 2026-12-31; F-15d is done.

### Drift fixes (2026-12-31)

The 2026-12-31 drift report's findings, resolved:

*   **One POI action, enforced by validation.** `validateDescriptor` refuses a second `scope: poi`
    action in any version (fixture `two-poi-actions`). The minor-version check in `compat.ts` and
    its `second-poi-action` fixture are removed: no valid descriptor could reach them. ADR-0061 and
    ADR-0015 carry dated amendments; F15d-D10, G1, TP §4 and the plan's item 5 are corrected here.
*   **Compare lines** list the setting changes of a POI reported as "moved" too, and drop a trailing
    unit word from the label ("Thermal interval default → 3000").
*   **Read-only controls.** Without the lease, enum and boolean settings show as read-only text and
    the "Not set" box is hidden.
*   **`platformTypeView`'s `sensorTypes` is required.**
*   **The end-to-end flow** reaches the POIs tab, the POI and publish by keyboard too; only the site
    choice and the import, F-15a's flows, use the mouse.
*   **TP §5** shows the shipped message "The format of ROI is unconfirmed".

### Note from F-18a (2027-01-01)

F-18a settled this design's open items: a dispatch uses the site's current published version; it sends each capture's `effective` values (bare entries for versions published before F-15d); the thermal range is a run setting chosen at dispatch from the major-1 parameter; the visual camera's session opens at the start and closes at the end when a stop uses it. The descriptor's new major is the backlog item "Thermal descriptor 2.0" ([F-18a design](F-18a-mission-dispatch.md) §3.1, §3.4, §3.6, §3.7). The text above is kept as built.
