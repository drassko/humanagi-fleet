# F-11 Sensor registry

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-19; built in four phases, deviations in "Build notes"). Approved 2026-12-19, after the brainstorm, the draft and two `/egm:egm-review` rounds (all findings resolved)
*   **Date:** 2026-12-19
*   **Backlog item:** F-11 (Full), [`docs/backlog.md`](../backlog.md)
*   **Implements:**
    *   UC-18: a tenant admin attaches sensor kits to robots;
    *   UC-20: the super admin adds sensor types by descriptor and assigns sensor kits to tenants (host commands; screens in F-28);
    *   the "Sensor and sensor-platform registry" section of the architecture document;
    *   decisions:
        *   D-14: tenant on every record, row-level security;
        *   D-15: new sensors by descriptor;
        *   D-31: the super admin acts on the platform only;
        *   D-35: hash-chained audit;
        *   D-37: database roles and the tenant entry point.
*   **ADRs relied on or amended:**
    *   relied on: [ADR-0035](../adr/0035-audit-hash-chain.md), [ADR-0038](../adr/0038-console-components-shadcn-tailwind.md), and [ADR-0040](../adr/0040-console-tenant-provisioning.md) (the cross-anchoring precedent);
    *   amended: [ADR-0015](../adr/0015-sensor-descriptors.md) (an appended amendment section), and [ADR-0031](../adr/0031-platform-admin-path.md) (a note: `humanagi_platform` also reaches tenant tables through the two `platform_*_sensor_kit` functions, §4.3);
    *   noted:
        *   [ADR-0037](../adr/0037-database-roles-and-tenant-context.md): the platform functions (§4.3), the tenant-callable attach and detach functions and the retirement trigger (§4.4), and the platform role's SELECT on `app.robot_models`;
        *   [ADR-0017](../adr/0017-optional-gpu-worker.md): the fielded camera is an OAK-D.
*   **Inputs:**
    *   [`docs/inputs/sensors/`](../inputs/sensors/SOURCE.md), input 7 in [`docs/inputs/README.md`](../inputs/README.md).
    *   **Present:** the Optris and Sorama documents, the robot's sensor drivers, and its configuration values.
    *   **Missing:** the microphone model and the Luxonis output formats.
    *   Input 6 (sample captures) is also missing; it does not block this item.
*   **Review history:**
    *   A brainstorm: the author decided 11 questions.
    *   Design review round 1 (2026-12-19). The author accepted all proposed fixes, including:
        *   deferring the aim to F-15;
        *   recording host commands as `system`;
        *   a SECURITY DEFINER attach function.
    *   Design review round 2 (2026-12-19): 15 fixes accepted. The main ones:
        *   a definer detach function, and a retirement trigger;
        *   release-owned descriptor IDs;
        *   asset tags;
        *   the functions renamed out of `prov_*`;
        *   the person taken from the session.
    *   Design review round 2, Stages 8–9: every finding accepted. The main ones:
        *   operator descriptor IDs must start with `local.`;
        *   an ADR-0031 note;
        *   the audit actor set in the platform functions;
        *   the `robot_models` grant;
        *   implementation-plan contracts for the CLI, the library, tests and the dev fleet.

--------------------------------------------------------------------------------

## Terms

*   **CLAUDE.md, the architecture document:** two files. CLAUDE.md is the repository's build guide. The architecture document is `docs/architecture/architecture-design.md`. Their overlapping text must match (`pnpm check:docs`). The architecture document's original lives in claude.ai, and the author re-exports it.
*   **Platform:** the HumanAGI system. It is never used for sensor hardware, except in the term "sensor platform type", the schema names `SensorPlatformType` and `platform unit`, and the robot page's "Sensor platform" panel title (key screen 02).
*   **Platform owner:** the company that owns the sensor hardware and runs the platform.
*   **Sensor type, sensor platform type:** the two kinds of descriptor (§2). A sensor platform type is the slot layout one robot model carries.
*   **Sensor unit:** one physical sensor. It is identified by a vendor serial, or by an asset tag when it has no serial.
*   **Sensor kit:** a labelled set of sensor units, at most one per slot of a sensor platform type. Slots may be left empty. It is called a *platform unit* in the schema, and a "sensor kit" in the console, the CLI and this document. Only sensor kits are assigned and attached.
*   **Assignment:** a period during which a tenant holds a sensor kit. It carries a **snapshot** of the kit's identity, which is the tenant's only view of platform data about the kit.
*   **Attachment:** a period during which an assigned sensor kit is on one robot.
*   **Pool:** a tenant's current assignments that are not attached to any robot.
*   **Current holder:** the tenant that holds a kit now. It is recorded on the kit's platform row.
*   **Unit tables:** the platform tables `sensor_units`, `sensor_platform_units` and `sensor_platform_unit_members`.
*   **Unconfirmed:** a descriptor value not backed by an input. It is listed by JSON Pointer in the descriptor's `unconfirmed` list.
*   **Design value:** a descriptor value the inputs do not state, chosen in this design and marked as such in §3.
*   **Highest stored minor:** for a pinned major version, the stored version with the largest minor number. Capabilities are read from it.
*   **Run, POI, session:**
    *   A *run* is one mission run.
    *   A *POI* (point of interest) is a stop where captures are taken.
    *   A *session* is a device state that a run-scoped action opens and another closes. The Luxonis camera's recording is one.
*   **Aim:** the pan and tilt of a pan-tilt unit, and the robot's body pitch, set before a capture. Where aim lives is F-15's decision.
*   **Pan-tilt unit (actuator):** the motorised mount, the IQR PTU-2 on the A2-W. The legacy software calls it the "gimbal".
*   **Image digest:** the SHA-256 that pins a container image (`image@sha256:…`).
*   **Platform chain, tenant chain:** the hash-chained audit logs: one for the platform, and one per tenant (D-35). An action written on both is cross-anchored: the tenant entry records the platform entry's sequence number.
*   **Request ID:** every audit row carries one. Host commands use `cli:<command>:<uuid>`, and console requests use the HTTP request ID.
*   **Tenant context:**
    *   `tenantTx`, the API's tenant entry point (D-37), sets `app.tenant_id` and `app.person_id` for the transaction.
    *   `app.current_tenant()` reads the tenant setting.
    *   Row-level security filters every tenant table by it.
*   **Audit helpers:** `q.audit(...)` queues an audit entry in the current transaction and returns a reference. `q.afterAudit(cb)` runs `cb(tail)` after the entries are written but before commit. `tail.seqOf(ref)` gives an entry's sequence number, and `tail.query` runs SQL. By then `q` itself is closed (`packages/db/src/audited-tx.ts`).
*   **Shim:** the robot-side translator between today's robot software and the platform (F-41). It is retired robot by robot after the robot software rework (F-33).
*   **Navigator, sidecar:** the robot's navigation program, which triggers sensors; and the JSON file written beside each capture with its metadata (`docs/inputs/edge-navigation/docs/THERMAL_SIDECAR_FORMAT.md`).
*   **Installed, fits:** a sensor is *installed* on a robot physically. A kit *fits* a robot model when the model is in its `robotModels`.
*   **Rule n:** the numbered rules in CLAUDE.md §2. **Input n:** the numbered inputs in `docs/inputs/README.md`.

## Overview

F-11 gives the platform a catalogue of the sensors robots carry. The catalogue is built from descriptor files, not code (D-15). It has three levels:

*   **Sensor types:** one descriptor per sensor model. It lists the model's actions with their parameters, and its outputs with data kind and unit.
*   **Sensor platform types:** the slot layout one robot model carries. It also says how each sensor is mounted, and describes the pan-tilt unit that aims them, if there is one.
*   **Sensor units and sensor kits:** the physical hardware.

Only sensor kits move between owners:

*   The super admin loads descriptors, and registers sensor units and kits, with host commands. The screens come in F-28.
*   The super admin assigns a kit to a tenant.
*   Tenant admins, and site managers on their own sites, attach an assigned kit to a robot in the console.

The robot page's "Sensor platform" panel, empty since F-10, then shows what each robot carries.

The launch descriptors describe the hardware fielded today:

*   an Optris PI 400 thermal camera;
*   a Sorama L642V+ acoustic camera;
*   an ultrasonic microphone, model unconfirmed;
*   a Luxonis camera, which the robot code calls OAK-D;
*   on the A2-W, an IQR PTU-2 pan-tilt unit with ±60° pan and tilt.

Every descriptor value either comes from [`docs/inputs/sensors/`](../inputs/sensors/SOURCE.md) or is a design value marked in §3. Values the inputs lack are stored as unconfirmed, not guessed.

## The Problem

Later items need to know which sensors exist, what each can do, and which robot carries which device. Today the platform records none of this; the only sensor information is what a mission file names.

*   **The route editor and dispatch (F-15, F-18)** have to offer each POI only the actions its robot's sensors support, with valid parameters. Examples: the thermal camera's three temperature ranges, emissivity above 0.01 and at most 1.0, and at most 20 frames in a burst.
*   **Uploads (F-12)** have to record which sensor unit took each capture, so readings are tied to that device's calibration.
*   **Analysis (F-20)** has to know each output's data kind and unit to pick an analyser and a viewer.

The robots in the field work from a hard-coded list (`sensors.json`). Every robot registers every supported sensor type, installed or not.

Our own documents disagree with the hardware:

*   ADR-0015 names an Optris PI 450i and a Luxonis OAK-4S, and ADR-0017 names the OAK-4S. The fielded robots carry a PI 400 and, per the code, an OAK-D.
*   The descriptor example in CLAUDE.md §8, and in the architecture document's "Sensor and sensor-platform registry" section, describes the PI 450i with wrong values:
    *   emissivity minimum 0.1, where the robot accepts above 0.01;
    *   up to 30 frames, where the robot allows 20;
    *   no range parameter;
    *   an action ID, `capture_frame`, that the robot has never had.

A registry built on that example would describe sensors the fielded robots do not carry.

Sensor hardware is bought and owned by the platform owner but used inside one tenant at a time. Tenant data must stay invisible to other tenants (rule 8, D-37), and the super admin works only at platform level (D-31). A kit therefore cannot be a single row whose tenant changes, and its history has to stay with the tenant that used it.

## Goals

*   **G1 — Descriptor schema (§2).** A JSON Schema (2020-12) in `packages/sensor-schema`, shipped as plain files. It covers:
    *   actions with typed, bounded parameters and their defaults;
    *   outputs with data kind and unit;
    *   **session actions**, scoped to a run or a POI, with the closing action to run when a run ends early;
    *   a pan-tilt **actuator** with its axis limits;
    *   the `unconfirmed` list;
    *   a new download-only **`file`** data kind.
*   **G2 — Immutable versions (§2.4).**
    *   A stored descriptor version never changes. It is identified by ID, version and SHA-256 over RFC 8785 (JSON Canonicalization Scheme) canonical JSON.
    *   A compatibility rule says what a minor version may change; anything else needs a major version.
    *   The descriptor IDs that ship with a release belong to releases.
*   **G3 — Launch descriptors (§3).** Four sensor types and one A2-W sensor platform type, from the inputs or marked design values. A separate map gives each sensor type the name the legacy robot software uses for it.
*   **G4 — Units, kits and tenancy (§4).**
    *   Platform tables hold:
        *   sensor units, unique by identifier among those not retired;
        *   sensor kits, unique by label among those not retired.
    *   Tenants cannot read these tables.
    *   Each kit's platform row carries its current holder, so platform code never reads tenant tables.
    *   A tenant assignment table, written only by two platform functions, records which tenant holds which kit and when.
    *   A tenant attachment table records which kit is on which robot. The database refuses pairs from different tenants.
    *   Tenants attach and detach only through two SECURITY DEFINER functions, which use the session's tenant and person. Retiring a robot also detaches its kit, through an owner trigger.
    *   Calibration is metadata only.
*   **G5 — Host commands for the super admin (§5).** These run in the api image under the platform database login, recorded as actor `system`:
    *   `catalogue:import` loads the release's descriptors at install and upgrade, or one new descriptor from standard input. Loading the same file twice changes nothing.
    *   The other commands register, assign, withdraw, retire and list sensor units and kits.
*   **G6 — Attach in the console (§6, §7).** Tenant admins attach and detach kits on any robot, and site managers on robots at their own sites. Attaching checks that the kit fits the robot's model. The robot page's "Sensor platform" panel replaces F-10's empty state and shows the attached kit. Operators, analysts and viewers see it read-only, with the controls hidden.
*   **G7 — Audit (§8).** Every catalogue, unit, kit, assignment and attachment change is audited. Assignment and withdrawal are written to both the platform chain and the tenant's chain, cross-anchored as F-39 does for invitations.
*   **G8 — Correct the documents (§9).**
    *   An amendment section on ADR-0015, and notes on ADR-0031, ADR-0037 and ADR-0017.
    *   Every passage of CLAUDE.md and the architecture document that this design changes, listed with its new wording.
    *   Forward notes for F-12, F-15, F-18, F-28, F-29 and F-37, and a follow-up for F-39.

## Non-Goals

*   **The robot reporting the sensors it carries, and mismatch warnings:** F-37. In F-11 the panel shows what the tenant admin attached, and nothing checks it against the robot.
*   **Screens and HTTP routes for the catalogue, units and assignment:** F-28.
*   **Where the aim lives, and its checks:** F-15.
    *   F-11 stores only the pan-tilt unit's limits on the sensor platform type.
    *   F-15 decides, with its own ADR:
        *   whether aim belongs to the POI or the inspection task;
        *   the body-pitch limits of robot models;
        *   an aim check.
    *   The evidence is in the F-15 forward note.
*   **Turning inspection tasks into legacy mission steps**, including parameter renames: F-18.
*   **The missing skip record when a capture fails (rule 6):** F-18 adds a `TASK_SKIPPED` / `CAPTURE_FAILED` event and infers skips for legacy robots at run close. Until then rule 6 does not hold on legacy robots.
*   **Manifests and crediting captures to sensor units:** F-12, keyed on `(assignment_id, slot)`.
*   **Analysers and viewers:** F-20 and F-21.
*   **Real data kinds for the OAK-D video and the Sorama `.sorx`:** added later as new outputs, once real samples and formats are in `docs/inputs/`.
*   **Driver containers:** F-37.
*   **Swapping one sensor in an assigned kit, editing calibration in place, or member rows with validity periods:** F-28.
*   **Storing calibration files and pushing them to robots:** F-38.
*   **Per-unit parameter limits that are narrower than the type's:** no input supports them.

## Departures from the backlog

*   F-11 implements UC-18 and **UC-20**. The backlog cites UC-19, which is tenant and licence management.
*   F-11 depends on F-03, F-07 and **F-10** (the robot page panel it fills).
*   **Only sensor kits are assigned and attached.** The backlog says "sensor units assigned to tenants … and attached to robots". A single sensor unit is registered into a kit first (Alternative B).
*   **"Upload" of descriptors** is delivered as `catalogue:import --file -` (standard input) on the host, not as an HTTP upload. The HTTP path comes with F-28's screens.
*   **The aim placement and body pitch** are deferred to F-15.

## Values to confirm

These are not in the inputs and are stored as unconfirmed:

*   the mount of every slot of the A2-W kit: whether the sensor sits on the pan-tilt unit or the robot body, and its pose;
*   the microphone's vendor, model and serial. Microphones are registered by asset tag;
*   the exact Luxonis model, the `roi` format and the camera's outputs.

## Critical User Journeys (CUJs)

### CUJ 1: Install loads the launch catalogue

*   **Given**: a fresh install, or an upgrade, of a release that includes F-11.
*   **When**: `catalogue:import` runs as part of install or upgrade.
*   **Then**:
    *   The four sensor types and the A2-W sensor platform type are stored at version 1.0, as release-owned, with one platform audit entry each.
    *   A second run stores nothing and says so.
    *   A shipped file whose content differs from a stored version with the same number is refused with the reason. Nothing is stored, and the command exits 1.

### CUJ 2: The super admin registers a kit and assigns it to a tenant

*   **Given**: the catalogue is loaded; a person with shell access to the host; tenant T is active.
*   **When**: they:
    *   register a PI 400 sensor unit with its serial and calibration metadata;
    *   register the Sorama and Luxonis units by serial, and the microphone by asset tag;
    *   register a sensor kit labelled "A2-W kit 1" with those units in its slots;
    *   assign it to T.
*   **Then**:
    *   The kit is in T's pool.
    *   T's audit log shows that the platform assigned it, linked to the platform chain entry.
    *   No other tenant can see the kit or its serials.
    *   A second assignment of the same kit while it is held is refused.

### CUJ 3: A tenant admin attaches a kit to a robot

*   **Given**: tenant T has an `A2-W` robot Q-07, and "A2-W kit 1" in its pool.
*   **When**: the tenant admin opens Q-07's page and attaches the kit.
*   **Then**:
    *   The panel lists the kit and its sensors, with model, serial or asset tag, and data kinds.
    *   The change is in T's audit log.
    *   Others viewing Q-07 see it without reloading.
    *   Repeating the attach changes nothing and succeeds.

**CUJ 3a: wrong model.** Given a `GO2-W` robot Q-08, when the tenant admin tries to attach "A2-W kit 1" to it, the attach is refused: the kit fits `A2-W` only. The dialog shows the kit as "Fits A2-W only" and does not let it be selected.

**CUJ 3b: roles.** Given a site manager of site S only, when they open a robot at S they can attach and detach; at any other site they cannot (403). Given an operator, analyst or viewer, when they open Q-07 they see the panel with no controls.

### CUJ 4: A kit moves from tenant A to tenant B

*   **Given**: tenants A and B; "A2-W kit 1" assigned to A and attached to A's robot.
*   **When**: the super admin withdraws the kit from A, then assigns it to B.
*   **Then**:
    *   Withdrawal ends the attachment. A's audit log shows the detach, with reason `platform_withdrawn`, and the withdrawal.
    *   A can still read its ended assignment and attachment. B cannot.
    *   B sees only its own new assignment.

When F-12 adds captures, they key on the assignment, so A's captures stay with A.

### CUJ 5: The super admin adds a new sensor type after install

*   **Given**: a running install and a descriptor file for a new sensor ID on the super admin's machine.
*   **When**: they pipe it to `catalogue:import --file -` on the host. Its ID starts with `local.`.
*   **Then**:
    *   It is validated and stored as operator-owned, and tenants can read it. No release is needed.
    *   An invalid file is refused. Schema errors carry their JSON Pointer; parse errors carry a message.
    *   The ID must start with `local.` (for example `local.acme-camera`). Any other ID is refused as `descriptor-id-not-local`, because release IDs never start with `local.`.

### CUJ 6: A site manager detaches a kit

*   **Given**: "A2-W kit 1" attached to Q-07 at site S; a site manager of S.
*   **When**: they choose **Detach** and confirm.
*   **Then**:
    *   The kit returns to the pool.
    *   The detach, with reason `detached`, is in T's audit log.
    *   Others viewing Q-07 see the empty state.

### CUJ 7: A retired robot loses its kit

*   **Given**: "A2-W kit 1" attached to Q-07.
*   **When**: a tenant admin retires Q-07 (F-07).
*   **Then**:
    *   In the same transaction the kit is detached, with reason `robot_retired`, and returns to the pool.
    *   The audit log shows both the retirement and the detach.

## Traceability

| Backlog bullet (F-11) | Goal | CUJ | Section |
| --- | --- | --- | --- |
| JSON Schema for descriptors; upload, validate, version | G1, G2 | 1, 5 | §2, §5 |
| Sensor units assigned to tenants and attached to robots (as kits; see Departures) | G4, G5, G6 | 2, 3, 3a, 3b, 4, 6, 7 | §4, §5, §6 |
| Descriptors for the launch sensors | G3 | 1 | §3 |
| Session actions; pan-tilt limits (aim → F-15, see Departures) | G1 | — | §2.2, §2.3, §3 |
| Replaces F-10's empty state for the sensor panel | G6 | 3, 6 | §7 |
| Audit of every change (rule 16) | G7 | 2, 3, 4, 6, 7 | §8 |
| Documents match the design | G8 | — | §9 |

## Technical Plan (Architecture)

### 1. Components and data flow

```text
docs/inputs/sensors ──(written by hand, reviewed)──► packages/sensor-schema
                                                    ├─ schema/*.schema.json    JSON Schema 2020-12
                                                    ├─ descriptors/*.yaml      launch descriptors
                                                    ├─ legacy-bindings.json    sensor type → legacy sensor_type
                                                    └─ src/                    parse, validate, hash, compare (TS)

provision container (api image, login humanagi_platform, actor system)
  catalogue:import ─────────────────► app.sensor_descriptors          platform; tenants may read
  sensor:register-unit ─────────────► app.sensor_units                platform; no tenant access
  sensor:register-kit ──────────────► app.sensor_platform_units
                                      app.sensor_platform_unit_members
  sensor:assign / sensor:withdraw ──► app.platform_assign_sensor_kit()
                                      app.platform_withdraw_sensor_kit()
                                        ├─► app.sensor_platform_assignments   tenant, forced RLS
                                        ├─► app.sensor_attachments (withdraw ends it)
                                        ├─► current holder on the kit's platform row
                                        └─► audit: platform chain + tenant chain
  sensor:retire / sensor:list ──────► platform tables only

console ──REST──► api (tenantTx; fleet.view / robots.manage)
                   ├─► SELECT app.sensor_descriptors   catalogue reads
                   ├─► app.attach_sensor_kit()         SECURITY DEFINER, session tenant and person
                   ├─► app.detach_sensor_kit()         SECURITY DEFINER, session tenant and person
                   ├─► tenant audit chain
                   └─► bus.publish(robot.sensors.changed, q) ──NOTIFY at commit──► console

robot retire route (F-07) ─► UPDATE app.robots SET retired_at
                                └─► trigger sensor_attachments_end_on_robot_retire  (owner; robot_retired)
```

Nothing in F-11 touches `robot-link`, `ingest`, the protobuf contract or the shim.

### 2. The descriptor schema

#### 2.1 Format and identity

*   **Files.** The schema is plain JSON Schema 2020-12 in `packages/sensor-schema/schema/`. TypeScript loads it with JSON import attributes (`import … with { type: "json" }`), so the main entry has no file system access. Validation runs in Node; the console does not validate descriptors. Ajv 2020 (`ajv/dist/2020.js`) is used without `format` keywords.
*   **Descriptors.** Written in YAML or JSON, and parsed with the `yaml` package 2.9.1 (already in `pnpm-lock.yaml`), YAML 1.2 core schema:
    *   aliases, custom tags and duplicate keys are refused: options `uniqueKeys: true`, `maxAliasCount: 0`, `customTags: []` and `strict: true`, and any parser warning is treated as an error;
    *   JSON files go through the same parser, because `JSON.parse` silently keeps the last of two duplicate keys;
    *   size at most 64 KiB, nesting depth at most 16;
    *   `version` is a string, so YAML files quote it (`version: "1.0"`).
*   **Content hash.** SHA-256 (WebCrypto `crypto.subtle`, available in Node 24 and browsers) over RFC 8785 canonical JSON.
    *   The existing `canonicalJson` moves from `services/api/src/routes/commands.ts` to `packages/shared/src/canonical-json.ts`, exported as `@humanagi/shared/canonical-json`.
    *   `JSON.stringify` already writes numbers the RFC 8785 way, so the only change is that NaN and ±Infinity are refused instead of written as `null`.
    *   A YAML file and its JSON equivalent hash the same.

Every descriptor has this envelope:

| Field | Type | Meaning |
| --- | --- | --- |
| `kind` | `SensorType` or `SensorPlatformType` | |
| `id` | string, `^[a-z0-9]+(\.[a-z0-9-]+)+$` | Stable and opaque, never the model name |
| `version` | string, `^\d+\.\d+$` | `MAJOR.MINOR` |
| `vendor`, `model` | string or null | Null only when listed in `unconfirmed` |
| `unconfirmed` | array of JSON Pointers | Values not backed by an input |
| `source` | array of strings | Repository paths of the input files the values came from |

#### 2.2 SensorType

*   `category`: `thermal`, `acoustic_camera`, `ultrasonic`, `visual` or `other`.
*   `actions[]`, each with:
    *   `id`;
    *   `scope`: `poi` or `run`;
    *   `idempotent` (boolean, default false);
    *   optional `session: { name, role }`, with role `opens`, `closes` or `requires`;
    *   `onAbort`: required on an `opens` action, forbidden on others;
    *   optional `durationS: { typical, min?, max? }`, in seconds;
    *   `params`.
*   `params` map a name to a parameter, with these fields:
    *   `type`: `number`, `integer`, `boolean`, `enum` or `string`;
    *   for `enum`, `values`;
    *   optional `min`, `max`, `exclusiveMin` and `exclusiveMax`;
    *   optional `default` and `nullable` (default false);
    *   optional `unit`, on `number` and `integer` parameters only;
    *   `outOfRange`: `clamp` or `reject`, default `reject`. It is allowed only on `number` and `integer` parameters that have a bound, and is forbidden on all others;
    *   optional `fixed`: a value the device sets, which tasks cannot change.
*   `outputs[]`, each with:
    *   `id` and `dataKind`;
    *   `unit` (required for `scalar`, forbidden for `file`);
    *   optional `format`: free text such as "WAV, 384 kHz, mono, 16-bit";
    *   `thresholdable` (default false);
    *   `cardinality: { min, max }`, where `max` null means unbounded;
    *   `viewer`, which must fit the data kind (§2.4).
*   `analysers[]`: default empty. An unknown name is a warning until F-20.
*   `driver`: `{ image }`, which must name an image digest, or `{ legacy: true }`.

Limits the schema also sets: `source`, `actions[]`, `outputs[]`, `robotModels[]` and `slots[]` each hold at least one entry; IDs are at most 100 characters; parameter, action, output and slot names match `^[a-z][a-z0-9_]*$`, at most 64 characters; a platform type has at most 16 slots; actuator IDs match `^[a-z0-9]+(\.[a-z0-9-]+)*$`.

Checks the schema cannot express, run in `validate.ts`:

1.  Each `onAbort` names an action in this descriptor.
2.  Each session with role `closes` or `requires` has an action with role `opens` and the same session name.
3.  Each `default` is within its bounds, and each `fixed` equals its `default`.
4.  Each `unconfirmed` pointer resolves, and each null `vendor` or `model` is listed in `unconfirmed`.

#### 2.3 SensorPlatformType

*   `robotModels[]`: robot model codes, checked on attach.
*   `actuators[]`, each with all of these fields, all required:
    *   `id`, `vendor` and `model`;
    *   `axes: { pan: { minDeg, maxDeg }, tilt: { minDeg, maxDeg } }`;
    *   `speedDegS: { min, max }`;
    *   `positionToleranceDeg`.
*   `slots[]`, each with:
    *   `slot`;
    *   `sensorType: { id, major }`;
    *   `mount: { parent, pose }`. `parent` is `base`, an actuator `id`, or null when unconfirmed. `pose` is `{ xyzM: [x,y,z], rpyDeg: [r,p,y] }`, or null when unconfirmed.
*   `controlUnit`: free text.

Checks: each non-null mount parent is `base` or a declared actuator; each null mount `parent` or `pose` is listed in `unconfirmed`; at import, each `robotModels` entry is a code in `app.robot_models` (`unknown-robot-model`).

#### 2.4 Data kinds, viewers, units and compatibility

*   **Data kinds:** the nine of CLAUDE.md §8 (`image`, `thermal_image`, `audio`, `spectrum`, `acoustic_map`, `scalar`, `time_series`, `point_cloud`, `detections`), plus `file`, the download-only kind. When a data kind is later defined for what a `file` output holds, it is added as a new output, which is a minor change; the `file` output stays.
*   **Viewers:** `thermal`, `audio`, `image`, `value` and `download`. The schema ties three of them to their kind: `thermal` only for `thermal_image`, `value` only for `scalar`, and `download` only for `file`; a `file` output always uses `download`.
*   **Measurement units:** `degC`, `deg`, `s`, `ms`, `m`, `Hz`, `dB`, `ratio`.

**Compatibility.** `compareVersions(stored: StoredDescriptor[], incoming: Descriptor, incomingSha256: string): { result: CompatResult; reasons: string[] }`. `stored` is every stored version of the same ID. The results:

| Result | When | Import does |
| --- | --- | --- |
| `new-id` | No version of this ID is stored | Stores |
| `new-major` | No version of this major is stored | Stores |
| `same` | This exact version is stored with the same hash | Nothing |
| `conflict` | This exact version is stored with a different hash | Refuses |
| `out-of-order` | A higher minor of this major is stored | Refuses |
| `minor-ok` | Compared with the highest stored minor of this major, every change is allowed (below) | Stores |
| `needs-major` | Compared with that minor, any other change | Refuses |

A minor version may:

*   widen bounds;
*   add optional parameters with defaults;
*   add outputs, actions or `analysers` entries;
*   change `source`, `controlUnit`, an action's `durationS`, or an output's `viewer` or `format`. Each counts only at that place: a parameter with one of these names follows the other rules;
*   add an entry to `robotModels`;
*   A release that adds a schema field extends this list in the same change.
*   change a value under an `unconfirmed` pointer, such as a model, vendor, mount or output field. Removing the pointer confirms the value. Nothing under an unconfirmed pointer may be removed: an unconfirmed output or parameter stays until a new major.

> **Note from F-12 (2026-12-19, review decision RD9; [ADR-0015](../adr/0015-sensor-descriptors.md), "Amendment from F-12"):** a minor version may also mark as unconfirmed an element it adds itself, such as a new output. An element that already existed can't become unconfirmed. Keyed arrays are matched on their key, so reordering doesn't count as adding. The rule above is otherwise unchanged; [`packages/sensor-schema/README.md`](../../packages/sensor-schema/README.md) states the current list.

> **Note from F-15d (2026-12-31; [ADR-0061](../adr/0061-poi-tasks.md)):** "add … actions" has one limit: a sensor type has at most one `scope: poi` action, in any version. `validateDescriptor` refuses a second one, so a POI's default capture action never changes under it.

**Which version is used.** Sensor units, kits and assignments pin a major version. Capabilities are read from the highest stored minor of that major.

**Batches and ownership.**

*   **Order:** a batch (the shipped directory) holds at most one file per ID; every file of a repeated ID is refused (`descriptor-invalid`). Sensor types are compared before sensor platform types.
*   **Missing type:** a sensor platform type whose `slots[].sensorType` names an ID and major that is neither stored nor in the batch is refused (`unknown-type`).
*   **Ownership:** each stored version records its `origin`:
    *   `release`: imported from the shipped directory;
    *   `operator`: imported with `--file -`.

    The two never share an ID. `--file -` accepts only IDs that start with `local.`, and refuses any other (`descriptor-id-not-local`). Release IDs never start with `local.`: a shipped file whose ID does is refused with the same code. So a release can never meet an operator's version of its IDs, and an operator's import can never block an upgrade. Correcting a launch descriptor needs a release.
*   **Locking:** the import holds `pg_advisory_xact_lock(hashtextextended('sensor-catalogue', 0))` while it compares and stores. Two imports therefore never decide against the same stored state.
*   **Mapping to refusal codes (§5.2):**
    *   `conflict` → `descriptor-conflict`;
    *   `out-of-order` → `descriptor-out-of-order`;
    *   `needs-major` → `descriptor-needs-major`;
    *   a parse or schema error → `descriptor-invalid`. A parse error carries a message; a schema error also carries its pointer.

### 3. The launch descriptors

The five descriptors are given here in full. The YAML files carry exactly these values: no field outside this section is set, and every field not shown takes its §2 default. All are `version: "1.0"`, with `driver: { legacy: true }` and `analysers: []` on sensor types. Each `source` lists the input files named in [`docs/inputs/sensors/SOURCE.md`](../inputs/sensors/SOURCE.md).

Values marked † are **design values**: chosen here, not stated by the inputs. Every `outOfRange` choice is a design value. It follows the robot's clamping where `SOURCE.md` describes it (emissivity, transmissivity and frames are clamped).

**`optris.pi-thermal`**: vendor `Optris`, model `PI 400`, category `thermal`, `unconfirmed: []`.

*   Action `capture`:
    *   scope `poi`;
    *   no `durationS`. The inputs give only "a range switch adds 20–25 s".
*   Parameters:

    | Parameter | Type | Bounds | Default | Out of range | Other |
    | --- | --- | --- | --- | --- | --- |
    | `thermal_range` | `enum` | values `M20-100` (−20 to 100 °C), `0-250`, `150-900` | `150-900` | — | |
    | `emissivity` | `number` | `exclusiveMin` 0.01, `max` 1.0 | 0.95 | `clamp` | |
    | `transmissivity` | `number` | `exclusiveMin` 0.01, `max` 1.0 | 1.0 | `clamp` | |
    | `reflected_temp_c` | `number` | none | null (the camera measures its own; from the configuration) | — | unit `degC`, nullable |
    | `frames` | `integer` | `min` 1†, `max` 20 | 1 | `clamp` | |
    | `interval_ms` | `integer` | `min` 0† | 6000 | `reject`† | unit `ms` |

*   Outputs:

    | Output | Data kind | Unit | Cardinality | Other |
    | --- | --- | --- | --- | --- |
    | `radiometric_frame` | `thermal_image` | `degC` | 1–20 | viewer `thermal` |
    | `max_temp`, `min_temp`, `mean_temp`, `center_temp`, `hotspot_temp` | `scalar` | `degC` | 1–1 | thresholdable; viewer `value`. The values the robot writes to the sidecar; how they are read is F-12's |

The sidecar's actual range is capture metadata (F-12), not an output.

**`sorama.l642v-plus`**: vendor `Sorama`, model `L642V+`, category `acoustic_camera`, `unconfirmed: []`.

*   Action `leak_detection`: scope `poi`, `durationS: { typical: 4 }`, no parameters. The gas and electricity cost settings stay in the robot's configuration.
*   Output `capture_bundle`: `file`, `format` ".sorx ZIP", cardinality 1–1, viewer `download`.

**`luxonis.oak-camera`**: vendor `Luxonis`, model `OAK-D`, category `visual`, `unconfirmed: ["/model", "/actions/1/params/roi", "/outputs/0"]`.

*   Actions:

    | Action | Scope | Session | Other |
    | --- | --- | --- | --- |
    | `start` | `run` | `inspection`, opens | idempotent, `onAbort: stop` |
    | `capture` | `poi` | `inspection`, requires | `roi`: `string`, nullable, default null; `outOfRange` unset |
    | `stop` | `run` | `inspection`, closes | idempotent |

*   Output `capture_files`: `file`, cardinality 0 to unbounded (`max: null`), viewer `download`.

**`generic.ultrasonic-microphone`**: vendor null, model null, category `ultrasonic`, `unconfirmed: ["/vendor", "/model"]`.

*   Action `record`: scope `poi`, `durationS: { typical: 15, min: 15, max: 15 }`.
*   Parameter `duration_s`: `integer`, `min` 15, `max` 15, default 15, `fixed` 15, unit `s`, `outOfRange` `reject`†.
*   Output `recording`: `audio`, `format` "WAV, 384 kHz, mono, 16-bit", cardinality 1–1, viewer `audio`.

**`humanagi.a2w-inspection-kit`** (`SensorPlatformType`): vendor `HumanAGI`, model `A2-W inspection kit`, `controlUnit` "Robot computer", `robotModels: ["A2-W"]`.

*   Pan-tilt actuator `iqr.ptu-2` (vendor `IQR`, model `PTU-2`):
    *   pan and tilt each `minDeg` −60, `maxDeg` 60;
    *   `speedDegS` 0 to 30;
    *   `positionToleranceDeg` 1.5.
*   Slots, each with `mount: { parent: null, pose: null }`:

    | Slot | Sensor type | Major |
    | --- | --- | --- |
    | `thermal` | `optris.pi-thermal` | 1 |
    | `acoustic` | `sorama.l642v-plus` | 1 |
    | `ultrasonic` | `generic.ultrasonic-microphone` | 1 |
    | `visual` | `luxonis.oak-camera` | 1 |

*   `unconfirmed`: `["/slots/0/mount", "/slots/1/mount", "/slots/2/mount", "/slots/3/mount"]`.

Where the inputs disagree on a name, the robot code wins. `SOURCE.md`'s table uses the short names `thermal` and `luxonis`, but `sensors.json` registers `thermal_camera` and `luxonis_camera`.

**Legacy bindings.** `packages/sensor-schema/legacy-bindings.json` is `{ "_comment": "Retired with the last shim (F-41).", "bindings": { … } }`:

| Key | Legacy `sensor_type` |
| --- | --- |
| `optris.pi-thermal@1` | `thermal_camera` |
| `sorama.l642v-plus@1` | `sound_imager` |
| `generic.ultrasonic-microphone@1` | `microphone` |
| `luxonis.oak-camera@1` | `luxonis_camera` |

The names are those registered in `sensors.json`. F-12 and F-18 read the file.

### 4. Data model

The migrations are additive. Column types, `NOT NULL` and keys follow the tables below. Each tenant table follows the `app.robots` precedent:

*   `tenant_id uuid NOT NULL REFERENCES app.tenants`;
*   forced RLS with the `tenant_isolation` policy;
*   an index led by `tenant_id`;
*   `UNIQUE (tenant_id, id)`.

Every new function gets `REVOKE ALL … FROM PUBLIC` and a fixed `search_path`. Transactions run at READ COMMITTED, the default; the locking arguments below rely on it, and a test asserts it.

#### 4.1 Platform tables (no `tenant_id`)

**`app.sensor_descriptors`**: tenants may SELECT; no UPDATE or DELETE.

| Column | Type | Constraint |
| --- | --- | --- |
| `uid` | `uuid` | primary key, default `gen_random_uuid()`; the audit target |
| `id` | `text` | not null |
| `version` | `text` | not null |
| `major` | `int` | not null |
| `minor` | `int` | not null |
| `kind` | `text` | not null, `CHECK (kind IN ('SensorType','SensorPlatformType'))` |
| `origin` | `text` | not null, `CHECK (origin IN ('release','operator'))` |
| `body` | `jsonb` | not null |
| `sha256` | `text` | not null |
| `loaded_at` | `timestamptz` | not null, default `now()` |

*   `UNIQUE (id, version)`, and an index on `(id, major, minor DESC)`.
*   A row trigger, `sensor_descriptors_append_only`, refuses UPDATE and DELETE.

**`app.sensor_units`**: no tenant access.

| Column | Type | Constraint |
| --- | --- | --- |
| `id` | `uuid` | primary key |
| `type_id` | `text` | not null |
| `type_major` | `int` | not null |
| `vendor` | `text` | nullable; null only when the type lists `/vendor` as unconfirmed |
| `identifier_kind` | `text` | not null, `CHECK (identifier_kind IN ('vendor_serial','asset_tag'))` |
| `identifier` | `text` | not null, 1 to 128 characters: the serial, or the platform owner's asset tag |
| `identifier_key` | `text` | generated: `upper(regexp_replace(identifier, '\s', '', 'g'))`, as in `app.robots` |
| `calibration` | `jsonb` | nullable |
| `registered_at` | `timestamptz` | not null, default `now()` |
| `retired_at` | `timestamptz` | nullable |

*   Unique index on `(identifier_kind, coalesce(vendor, ''), identifier_key) WHERE retired_at IS NULL`.
*   That `(type_id, type_major)` exists among the stored descriptors is checked by the command, not by a foreign key, because it refers to a set of rows.

**`app.sensor_platform_units`** (sensor kits): no tenant access.

| Column | Type | Constraint |
| --- | --- | --- |
| `id` | `uuid` | primary key |
| `type_id` | `text` | not null |
| `type_major` | `int` | not null |
| `label` | `text` | not null, 1 to 64 characters |
| `registered_at` | `timestamptz` | not null, default `now()` |
| `retired_at` | `timestamptz` | nullable |
| `current_assignment_id` | `uuid` | nullable, no foreign key (the assignment is a tenant row) |
| `current_tenant_id` | `uuid` | nullable, `REFERENCES app.tenants` |

*   Unique index on `label WHERE retired_at IS NULL`.
*   `CHECK ((current_assignment_id IS NULL) = (current_tenant_id IS NULL))`.

**`app.sensor_platform_unit_members`**: no tenant access.

| Column | Type | Constraint |
| --- | --- | --- |
| `platform_unit_id` | `uuid` | not null, `REFERENCES app.sensor_platform_units` |
| `slot` | `text` | not null |
| `sensor_unit_id` | `uuid` | not null, `REFERENCES app.sensor_units` |
| `added_at` | `timestamptz` | not null, default `now()` |
| `released_at` | `timestamptz` | nullable |

*   Primary key `(platform_unit_id, slot, added_at)`.
*   Unique index on `sensor_unit_id WHERE released_at IS NULL`: a sensor unit is in at most one kit.
*   Unique index on `(platform_unit_id, slot) WHERE released_at IS NULL`.
*   A row trigger, `sensor_platform_unit_members_frozen_while_held`, refuses INSERT, UPDATE and DELETE while the kit's `current_assignment_id` is set.

**Grants to `humanagi_platform`:**

*   SELECT and INSERT on all four tables;
*   SELECT on `app.robot_models`, for the import's `robotModels` check (a platform catalogue with no tenant data; recorded in the ADR-0037 note);
*   UPDATE only on `sensor_units (retired_at)`, `sensor_platform_units (retired_at)` and `sensor_platform_unit_members (released_at)`.

The current-holder columns are updated only by the two platform functions, which run as the owner.

#### 4.2 Tenant tables (forced RLS)

**`app.sensor_platform_assignments`**: the tenant role may SELECT only.

| Column | Type | Constraint |
| --- | --- | --- |
| `id` | `uuid` | primary key |
| `tenant_id` | `uuid` | not null, `REFERENCES app.tenants` |
| `platform_unit_id` | `uuid` | not null, `REFERENCES app.sensor_platform_units` |
| `assigned_at` | `timestamptz` | not null, default `now()` |
| `withdrawn_at` | `timestamptz` | nullable |
| `snapshot` | `jsonb` | not null |

*   `UNIQUE (tenant_id, id)`.
*   Partial unique index on `platform_unit_id WHERE withdrawn_at IS NULL`.
*   The snapshot follows `schema/assignment-snapshot.schema.json` and holds identity only:
    *   `platformType { id, major }`;
    *   `label`;
    *   `slots[]`, each with `slot`, `sensorUnitId`, `sensorType { id, major }`, `vendor`, `identifierKind`, `identifier` and `calibration` (metadata, or null). Empty slots are omitted.

    Models, mounts, actions and outputs are read from the catalogue.

**`app.sensor_attachments`**: the tenant role may SELECT only. Attaching and detaching go through the functions in §4.4.

| Column | Type | Constraint |
| --- | --- | --- |
| `id` | `uuid` | primary key |
| `tenant_id` | `uuid` | not null, `REFERENCES app.tenants` |
| `assignment_id` | `uuid` | not null |
| `robot_id` | `uuid` | not null |
| `attached_at` | `timestamptz` | not null, default `now()` |
| `attached_by` | `uuid` | not null, `REFERENCES app.persons` |
| `detached_at` | `timestamptz` | nullable |
| `detached_by` | `uuid` | nullable, `REFERENCES app.persons`; null when the system detached |
| `detach_reason` | `text` | nullable, `CHECK (detach_reason IN ('detached','robot_retired','platform_withdrawn'))` |

*   `UNIQUE (tenant_id, id)`.
*   Foreign keys `(tenant_id, assignment_id)` to the assignments table and `(tenant_id, robot_id)` to `app.robots`.
*   `CHECK ((detached_at IS NULL) = (detach_reason IS NULL))`.
*   Partial unique indexes: `sensor_attachments_one_per_assignment` on `assignment_id WHERE detached_at IS NULL`, and `sensor_attachments_one_per_robot` on `robot_id WHERE detached_at IS NULL`.
*   A row trigger, `sensor_attachments_end_only`, refuses any UPDATE except the one that sets `detached_at`, `detached_by` and `detach_reason` on a current attachment (hint `humanagi:attachment-ended`). An ended attachment can never be reopened.
*   An index on `(tenant_id, robot_id) WHERE detached_at IS NULL`, `sensor_attachments_robot`, for the robot page's read.

**Further checks in the migrations.** The tables also check, beyond §4.1 and §4.2:

*   `sensor_descriptors`: the formats of `id`, `version` and `sha256`; `major` and `minor` equal the parts of `version` (`sensor_descriptors_version_parts`); `origin` is `operator` exactly when the ID starts with `local.` (`sensor_descriptors_origin_prefix`); `added_at` defaults to `clock_timestamp()`. The append-only trigger raises with hint `humanagi:descriptor-immutable`.
*   `sensor_platform_units`: a retired kit is not held (`sensor_platform_units_retired_not_held`).
*   `sensor_platform_unit_members`: `slot` matches the name pattern of §2.2.

The platform functions share one SECURITY DEFINER helper, `app.sensor_check_anchor`, for the platform-sequence check. Before the tenant entry they also clear `app.on_behalf_of`, with the other actor settings.

#### 4.3 Platform functions (assign and withdraw)

These are SECURITY DEFINER functions, executable by `humanagi_platform` only. They are named outside `app.prov_*`, because ADR-0037 grants the provisioning broker's login EXECUTE on `app.prov_*`. The catalog test asserts that `humanagi_provisioner` cannot execute them. They follow ADR-0040's cross-anchoring. Each raises with `ERRCODE 'P0001'` and `HINT 'humanagi:<code>'`, which the command maps to a refusal code (§5.2).

**`app.platform_assign_sensor_kit(p_tenant uuid, p_kit uuid, p_request_id text, p_platform_seq bigint) RETURNS uuid`**:

1.  Locks the kit's platform row `FOR UPDATE`.
2.  Checks that `p_platform_seq` names a platform audit row with action `sensors.platform_unit.assigned`, this kit as target, and this `request_id`. Otherwise it raises `anchor-mismatch`.
3.  Refuses:
    *   a retired kit (`unit-retired`);
    *   a kit already held (`unit-held`);
    *   a missing tenant (`tenant-not-found`) or an inactive one (`tenant-not-active`).
4.  Sets `app.tenant_id` to `p_tenant`, `app.actor_kind` to `system`, `app.actor_id` to `''` and `app.request_id` to `p_request_id`, each with `set_config(…, true)`, as `prov_invite_tenant_admin` does. `app.audit_append` reads them. It then builds the snapshot, inserts the assignment, and sets the current-holder columns.
5.  Appends `sensors.platform_unit.assigned` to the tenant chain, actor `system`, with details `{ assignment_id, platform_seq }`.
6.  Restores `app.tenant_id` to its earlier value, as the F-07 functions do, and returns the assignment ID.

**`app.platform_withdraw_sensor_kit(p_kit uuid, p_request_id text, p_platform_seq bigint) RETURNS TABLE (out_assignment_id uuid, out_ended_attachment boolean)`**:

1.  Locks the kit's platform row `FOR UPDATE` and reads its holder. If it has none, it raises `not-assigned`.
2.  Checks `p_platform_seq` as above, for action `sensors.platform_unit.withdrawn`.
3.  Sets `app.tenant_id` to the holder, and the actor and request ID as above, then locks the assignment `FOR UPDATE`.
4.  Ends a current attachment, if any, with `detach_reason = 'platform_withdrawn'`, and appends `sensors.platform_unit.detached` with details `{ assignment_id, reason }`.
5.  Sets `withdrawn_at`, clears the current holder, and appends `sensors.platform_unit.withdrawn` with details `{ assignment_id, platform_seq }`.
6.  Restores `app.tenant_id`, and returns the assignment ID and whether an attachment was ended.

**Sequence.**

1.  The command appends the platform row with `q.audit(...)`.
2.  It then calls the function from `q.afterAudit(async (tail) => …)`, passing `tail.seqOf(ref)` and running the call with `tail.query`. The helpers therefore take `Pick<Query, "query">`.
3.  The function runs before COMMIT, so a refusal rolls the platform row back too.

#### 4.4 Tenant functions (attach and detach) and the retirement trigger

Both tenant functions are SECURITY DEFINER, executable by `humanagi_tenant_rw` only.

**The session, not arguments.** The functions take no tenant or person argument. They read `app.current_tenant()` and `app.current_person()`, which `tenantTx` sets (ADR-0037 T5), and raise if either is unset. As the owner they stay bound by forced RLS, so they see only the session tenant's rows. Neither relaxes T2.

**`app.attach_sensor_kit(p_site uuid, p_robot uuid, p_assignment uuid) RETURNS TABLE (out_attachment_id uuid, out_created boolean)`**:

1.  With a plain read and no lock, it checks whether this assignment is already on this robot. If so, it returns `(id, false)` and takes no lock.
2.  It locks the robot `FOR SHARE` and checks it is at `p_site`. Otherwise it raises `not-found`. A retired robot has no site, so it also answers `not-found`, as `robotAtSite` does.
3.  It locks the assignment `FOR SHARE`. If the assignment is withdrawn or missing, it raises `assignment-not-current`.
4.  It raises `already-attached` if this assignment is on another robot, and `robot-has-kit` if another assignment is on this robot.
5.  It checks that the robot's model code is in the `robotModels` of the snapshot's sensor platform type, at its highest stored minor. Otherwise it raises `kit-model-mismatch`.
6.  It inserts the attachment with `attached_by` set to the session person, and returns `(id, true)`.

**`app.detach_sensor_kit(p_site uuid, p_robot uuid) RETURNS uuid`**:

1.  Locks the robot `FOR SHARE` and checks the site.
2.  Ends the robot's current attachment with `detach_reason = 'detached'` and `detached_by` set to the session person. With no current attachment, it raises `not-attached`.
3.  Returns the assignment ID.

**Errors.** Both functions raise `P0001` with `HINT 'humanagi:<code>'`. The route maps each hint to its problem type (§6). A 23505 from a concurrent attach is mapped by index name: `sensor_attachments_one_per_assignment` to `already-attached`, and `sensor_attachments_one_per_robot` to `robot-has-kit`.

**The retirement trigger.** `sensor_attachments_end_on_robot_retire` is an AFTER UPDATE trigger on `app.robots`. Its function is SECURITY DEFINER and runs as the owner. When `retired_at` changes from null to a value, it:

*   ends the robot's current attachment with `detach_reason = 'robot_retired'`;
*   sets `detached_by` to the session person (the admin retiring the robot), read from `app.person_id`. With no session person it is null: the trigger never blocks a retirement;
*   appends `sensors.platform_unit.detached` to the tenant chain. The session actor is the person.

The retire route publishes `robot.sensors.changed` after its UPDATE (§6).

**Concurrency:**

*   Withdrawal's `FOR UPDATE` on the assignment conflicts with an attach's `FOR SHARE`, so the two serialise.
*   Retirement updates the robot row, which conflicts with an attach's `FOR SHARE` on the robot, so a kit never ends up attached to a retired robot.
*   Detach and withdrawal both update the same attachment row, so the second waits and then finds it ended.

**ADR-0037 note.** An appended note records the two tenant-callable definer functions and the retirement trigger.

**History.** F-12's captures key on `(assignment_id, slot)`, so history stays with the tenant that held the kit.

### 5. Host commands

#### 5.1 Commands and output

The commands run in the `provision` container (`services/api/src/provision/cli.ts`) under `humanagi_platform`.

*   **Exit codes:** 0 done, 1 refused, 2 usage error or could not run.
*   **Actor:** always `system`. An optional `--performed-by <text>` is written to `details.performed_by` on the platform chain only. It is a free-text label, not an identity check, and it never reaches a tenant's chain.
*   **Details:** platform actions carry `details.command`, as the bootstrap commands do.
*   **Request ID:** each command run gets a request ID `cli:<command>:<uuid>`, as the bootstrap commands do.
*   **Command type:** the sensor commands use their own union, `SensorCommand`, in `sensors.ts`. `service.ts` keeps `CliCommand` for the bootstrap commands, and `cli.ts` dispatches over both.
*   **Shipped directory:** `LAUNCH_DESCRIPTORS_DIR` is exported by `@humanagi/sensor-schema/node`, resolved from `import.meta.url` to the package's own `descriptors/`.

| Command | Does | Prints (and returns with `--json`) |
| --- | --- | --- |
| `catalogue:import [--file -] [--performed-by t]` | With no flag, loads `LAUNCH_DESCRIPTORS_DIR` as `release`. With `--file -`, loads one descriptor from standard input as `operator`; its ID must start with `local.`. All-or-nothing: any refusal stores nothing. Audit: `sensors.descriptor.imported`, one per stored version | `N stored, M unchanged`, then one line per stored `id version`. JSON: `{ stored: [{id, version, sha256}], unchanged: [{id, version}] }` |
| `sensor:register-unit --type <id> (--serial <s> \| --asset-tag <t>) [--calibration -] [--performed-by t]` | Registers at the type's highest stored major. The vendor is copied from the descriptor, and is null when the descriptor's vendor is unconfirmed. Calibration JSON comes from standard input. Audit: `sensors.unit.registered` | The sensor unit ID. JSON: `{ id, type, major, vendor, identifierKind, identifier }` |
| `sensor:register-kit --type <id> --label <l> [--member <slot>=<sensor unit id>]… [--performed-by t]` | Registers a sensor kit. Slots may be left empty. Audit: `sensors.platform_unit.registered` | The kit ID. JSON: `{ id, label, members: [{slot, sensorUnitId}] }` |
| `sensor:assign --kit <id or label> --tenant <tenant id> [--performed-by t]` | Assigns the kit. Audit: `sensors.platform_unit.assigned` | The assignment ID. JSON: `{ assignmentId, tenantId }` |
| `sensor:withdraw --kit <id or label> [--performed-by t]` | Withdraws the kit. Audit: `sensors.platform_unit.withdrawn` | The assignment ID, plus "Attachment ended." when one was ended. JSON: `{ assignmentId, endedAttachment }` |
| `sensor:retire (--sensor-unit <id> \| --kit <id or label>) [--performed-by t]` | Exactly one of the two flags, or exit 2. Retiring a kit releases its members. Retiring a sensor unit releases it from an unheld kit first. Audit: `sensors.unit.retired` or `sensors.platform_unit.retired` | The retired ID |
| `sensor:list [--json]` | Reads platform tables only; no audit | Tables of types (`id`, highest version, origin), sensor units, and kits with their members and holders. JSON: `{ types, sensorUnits, kits: [{id, label, type, members, currentTenantId}] }` |

`parseArgs` gains repeatable flags (`--member`), optional flags, and one-of groups (`--serial`/`--asset-tag` and `--sensor-unit`/`--kit`).

**Test entry point.** `sensors.ts` exports `runSensorCommand(command, values, { platformDb, stdin: string, out })`. Tests call the commands through it, without a process. `cli.ts` reads standard input into a string and calls it.

**Swapping or recalibrating a sensor before F-28.** With "A2-W kit 1" assigned to T, and its thermal camera replaced:

1.  `sensor:withdraw --kit "A2-W kit 1"`
2.  `sensor:retire --kit "A2-W kit 1"`. This releases all its members.
3.  `sensor:retire --sensor-unit <old camera>`
4.  `sensor:register-unit --type optris.pi-thermal --serial <new> --calibration -`
5.  `sensor:register-kit --type humanagi.a2w-inspection-kit --label "A2-W kit 1" --member thermal=<new> --member acoustic=<same> …`
6.  `sensor:assign --kit "A2-W kit 1" --tenant <T>`

After that, the tenant attaches the kit again. Recalibrating the same camera follows the same path with the same serial in step 4: the retired row frees the serial. Captures made before the swap stay on the old assignment.

#### 5.2 Refusal codes

The **message** is the text in `refused.ts` (`MESSAGES`), used wherever a refusal is reported. The **CLI hint** replaces it on the command line, as `HINTS` does today. "Existing" means a code and text that `refused.ts` already has.

| Code | Condition | Raised in (SQL hint) | Message | CLI hint |
| --- | --- | --- | --- | --- |
| `descriptor-invalid` | Parse or schema error | TS | Descriptor not valid | Lists each error, with its pointer for schema errors |
| `descriptor-conflict` | Same version stored with a different hash | TS | Descriptor version already stored with other content | Give the file a new minor or major version |
| `descriptor-out-of-order` | A higher minor of that major is stored | TS | Descriptor version older than the stored one | — |
| `descriptor-needs-major` | Change not allowed in a minor | TS | Descriptor change needs a new major version | Lists the reasons |
| `descriptor-id-not-local` | `--file -` for an ID that does not start with `local.` | TS | Descriptor ID must start with local. | IDs without `local.` belong to releases |
| `unknown-type` | Type ID or major not in the catalogue or batch | TS | Sensor type not in the catalogue | Run `sensor:list` |
| `unknown-robot-model` | A `robotModels` entry is not a known model code | TS | Robot model code unknown | — |
| `unit-exists` | Identifier already registered and not retired (23505) | TS | Sensor unit already registered | — |
| `label-taken` | Label used by a kit that is not retired (23505) | TS | Kit label already used | Choose another `--label` |
| `unit-not-found` | ID or label matches nothing current | TS, SQL (`humanagi:unit-not-found`) | Sensor unit or kit not found | Run `sensor:list` |
| `slot-mismatch` | Unknown slot name, a slot given twice, a `--member` without `=`, or the unit's type or major differs from the slot's | TS | Sensor unit does not fit that slot | Names the slot and its type |
| `unit-in-kit` | The sensor unit is in another kit and not released | TS | Sensor unit already in a kit | Retire that kit first |
| `unit-retired` | Assigning or retiring a retired unit or kit | TS, SQL (`humanagi:unit-retired`) | Sensor unit or kit retired | — |
| `unit-held` | Assigning or retiring a held kit, or retiring a sensor unit in a held kit | TS, SQL (`humanagi:unit-held`) | Kit held by a tenant | Withdraw it first |
| `not-assigned` | Withdrawing a kit no tenant holds | SQL (`humanagi:not-assigned`) | Kit not held by a tenant | — |
| `tenant-not-found` (existing) | No tenant with that ID | SQL (`humanagi:tenant-not-found`) | existing | "No tenant has that --tenant ID." for sensor commands |
| `tenant-not-active` (existing) | Tenant not active | SQL (`humanagi:tenant-not-active`) | existing | existing |

`anchor-mismatch` is an internal error, not a refusal: it exits 2. `hasHint`, private in `platform.ts` today, is exported for `sensors-platform.ts`.

### 6. Tenant API

The routes follow `services/api/src/routes/robots.ts`: a factory taking `{ bus, now }` (as `RobotRouteOptions`), a console session, `tenantTx`, TypeBox schemas, and problem+json errors.

| Method and path | Capability | Success | Problems |
| --- | --- | --- | --- |
| `GET /v1/sites/:siteId/robots/:robotId/sensor-kit` | `fleet.view` at the site | 200 `SensorKitView` or `null` | `not-found` 404 |
| `GET /v1/sites/:siteId/sensor-kits/pool?cursor&limit` | `robots.manage` at the site | 200 `{ items: PoolItem[], nextCursor }`, sorted by `(label, assignmentId)`. The pool is tenant-wide by intent | — |
| `PUT /v1/sites/:siteId/robots/:robotId/sensor-kit` `{ assignmentId }` | `robots.manage` at the site | 200 `SensorKitView` | Existing type: `not-found` 404 (also for a retired robot, which has no site). New types: `assignment-not-current` 409, `already-attached` 409, `robot-has-kit` 409, `kit-model-mismatch` 409 |
| `DELETE /v1/sites/:siteId/robots/:robotId/sensor-kit` | `robots.manage` at the site | 204 | `not-found` 404, `not-attached` 409 |

**When the PUT changes nothing.** When `attach_sensor_kit` returns `created = false`, it has taken no lock and written nothing. The route then queues no audit entry and publishes nothing. ADR-0035's commit check passes, because no transaction ID was assigned (`packages/db/src/audited-tx.ts:180-185`).

**`SensorKitView`**:

*   `attachmentId`, `assignmentId`, `attachedAt`, and `attachedBy` (a display name, or null when the person is no longer a member of the tenant);
*   `label`;
*   `platformType { id, major, version, model }`;
*   `slots[]`, each with:
    *   `slot`;
    *   `sensorUnitId` and `sensorType { id, major, version }`, both null for an empty slot;
    *   `vendor`, `model`, `identifierKind` and `identifier` (nullable);
    *   `dataKinds[]`;
    *   `calibrationRecordedAt` (nullable);
    *   `modelUnconfirmed` and `mountUnconfirmed` (booleans).

**`PoolItem`**: `assignmentId`, `label`, `platformType { id, major, model }`, `robotModels[]`, `assignedAt`.

**The five new problem types, with titles:**

| Type | Title |
| --- | --- |
| `assignment-not-current` | Sensor kit withdrawn |
| `already-attached` | Sensor kit attached to another robot |
| `robot-has-kit` | Robot already has a sensor kit |
| `kit-model-mismatch` | Sensor kit does not fit this robot model |
| `not-attached` | Robot has no sensor kit |

**Live event.** An attach that creates an attachment, and every detach, publish inside the transaction. This is how `robots.ts` publishes `robot.certificate.changed`:

```text
await bus.publish({ v: 1, type: "robot.sensors.changed", tenantId, siteId, robotId, at }, q)
```

Delivery happens at commit, with the bus's tenant check. The retire route publishes `robot.sensors.changed` when its own transaction ended an attachment. After the UPDATE, it checks for an attachment of the robot with `detach_reason = 'robot_retired'` and `detached_at = now()` (`now()` is the transaction's timestamp), so no read before the UPDATE is needed. Withdrawal, a platform transaction, publishes nothing.

### 7. Console

The robot page's **Sensor platform** panel (its title on key screen 02) shows the robot's sensor kit. It fetches on page load and on window focus (the TanStack Query defaults), and on `robot.sensors.changed`. A withdrawal therefore shows the next time the page is loaded or focused.

**No kit attached:**

*   The text "Sensor kit: none attached".
*   For users with `robots.manage`: **Attach sensor kit**. It opens a dialog listing the pool: one page of up to 1,000 kits, the route's maximum, since a tenant's pool is in the tens. When the pool cannot be read, the dialog says so in an error notice. Kits that do not fit the robot's model are listed with "Fits A2-W only" (their models) and cannot be selected. That says why, as CLAUDE.md §20.6 asks of disabled controls.

**Kit attached:**

*   The kit's label and type.
*   Per slot:
    *   sensor model;
    *   serial or asset tag, in the data style (CLAUDE.md §20.2);
    *   data kinds;
    *   "Calibration on record" with its date, when present;
    *   "Empty slot" for an empty slot;
    *   a neutral "Model not confirmed" or "Mount not confirmed" beside an unconfirmed value.
*   For users with `robots.manage`: **Detach sensor kit**, with a confirm step naming the robot ("Detach the sensor kit from Q-07?").

Read-only roles see the same panel without the buttons. It uses only design tokens (CLAUDE.md §20.3) and existing components (Panel, EmptyState, Button, Dialog; ADR-0038), and no status or severity colours. "Not confirmed" is not a status.

### 8. Audit actions

*   **Stage:** all are `done`.
*   **Details:** IDs, versions, hashes and fixed values only.
*   **Both chains:** an action written on both chains has one `details` schema. Each chain's fields are optional, with `additionalProperties: false`, because `ActionSpec.details` is one object.

| Action | Chain | Target kind and ID | `details` |
| --- | --- | --- | --- |
| `sensors.descriptor.imported` | platform | `sensor_descriptor`, `uid` | `command`, `id`, `version`, `origin`, `sha256`, `performed_by?` |
| `sensors.unit.registered` | platform | `sensor_unit`, `id` | `command`, `type_id`, `type_major`, `identifier_kind`, `performed_by?` |
| `sensors.unit.retired` | platform | `sensor_unit`, `id` | `command`, `performed_by?` |
| `sensors.platform_unit.registered` | platform | `sensor_platform_unit`, `id` | `command`, `type_id`, `type_major`, `label`, `member_count`, `performed_by?` |
| `sensors.platform_unit.retired` | platform | `sensor_platform_unit`, `id` | `command`, `released_members`, `performed_by?` |
| `sensors.platform_unit.assigned` | platform and tenant | `sensor_platform_unit`, `id` | Platform: `command`, `tenant_id`, `performed_by?`. Tenant: `assignment_id`, `platform_seq` |
| `sensors.platform_unit.withdrawn` | platform and tenant | `sensor_platform_unit`, `id` | Platform: `command`, `tenant_id`, `performed_by?`. Tenant: `assignment_id`, `platform_seq` |
| `sensors.platform_unit.attached` | tenant | `robot`, `id` | `assignment_id`, `site_id` |
| `sensors.platform_unit.detached` | tenant | `robot`, `id` | `assignment_id`, `reason` (`detached`, `robot_retired` or `platform_withdrawn`) |

### 9. Documents

**ADR-0015.** An "Amended by: F-11" header line, and an appended amendment section ("nothing above is rewritten"). The section covers:

*   the fielded models;
*   session actions;
*   pan-tilt actuators on the sensor platform type, and mounts relative to the base or to an actuator;
*   the `file` data kind, and adding a new output when a real kind arrives;
*   `unconfirmed` and design values;
*   immutable versions and the compatibility rule; release IDs, and operator IDs that must start with `local.`;
*   sensor units identified by serial or asset tag;
*   the split into units, kits, assignments and attachments, with only kits assigned;
*   calibration as metadata only, with files deferred to F-38;
*   loading by host command until F-28;
*   the `analysers` field name, kept from the existing example.

**ADR-0031.** An "Amended by: F-11" header line, and a note: `humanagi_platform` also reaches the sensor assignment and attachment tables, and the tenant chain, through `app.platform_assign_sensor_kit` and `app.platform_withdraw_sensor_kit`, which `humanagi_provisioner` cannot execute.

**ADR-0037.** An "Amended by: F-11" header line, and a note on:

*   the two platform functions;
*   `attach_sensor_kit` and `detach_sensor_kit`;
*   the retirement trigger;
*   the platform role's SELECT on `app.robot_models`.

**ADR-0017.** An "Amended by: F-11" header line, and an appended note: the fielded camera is an OAK-D, not an OAK-4S.

**CLAUDE.md and the architecture document** change in the P1 PR, passage by passage:

| Passage | Today | After F-11 |
| --- | --- | --- |
| CLAUDE.md §6 capability table; architecture roles table | "assign sensor units", "Assign sensor units to tenants" | "assign sensor kits", "Assign sensor kits to tenants" |
| CLAUDE.md §8, three levels | "Physical unit (serial, calibration; super admin assigns to tenant, tenant admin attaches to robot)" | "Sensor units (serial or asset tag, calibration metadata) grouped into sensor kits; the super admin assigns kits to tenants, and the tenant admin attaches them to robots" |
| CLAUDE.md §8 and architecture example | `id: optris.pi450i`, model PI 450i, `capture_frame`, emissivity 0.1–1.0, frames 1–30, `driver.image`, `analysers: [hotspot_detect]` | `id: optris.pi-thermal`, model PI 400, `capture` with `thermal_range`, emissivity above 0.01 up to 1.0, frames 1–20, `driver: { legacy: true }`, `analysers: []` |
| CLAUDE.md §8 "Existing data kinds"; architecture data kinds | nine kinds | nine kinds plus `file` |
| Architecture "Sensor and sensor-platform registry", first line | "added by uploading a descriptor" | "added by loading a descriptor (a host command until F-28)" |
| Same section, level 2 | "mount pose relative to the robot base" | "mount pose relative to the robot base or to a pan-tilt actuator" |
| Same section, level 3 | "a serial-numbered sensor or platform with calibration files … assigns it" | "a sensor unit (serial or asset tag, calibration metadata) or a sensor kit; the super admin assigns kits" |
| Same section, the flow | "units are registered and assigned to a customer → the tenant attaches them" | "sensor units are registered into kits → kits are assigned to a customer → the tenant attaches a kit to a robot" |
| CLAUDE.md §15 and the architecture data model table | `SensorUnit, SensorPlatformUnit` with "assigned tenant, attached robot" | the four rows below |
| The ADR list line in CLAUDE.md | — | F-11 amended ADR-0015 and ADR-0031 and noted ADR-0037 and ADR-0017 |

The final data model rows:

*   `SensorType, SensorPlatformType`: descriptor (versioned JSON, immutable versions, release or operator origin); platform catalogue.
*   `SensorUnit, SensorPlatformUnit`: vendor, serial or asset tag, calibration metadata; kit label, slots, current holder; platform.
*   `SensorPlatformAssignment`: kit, period, snapshot; tenant.
*   `SensorAttachment`: assignment, robot, period, detach reason; tenant.

`pnpm check:docs` must pass. The author makes the same edits in the claude.ai original, outside the repository.

**Backlog forward notes:**

*   **F-12:**
    *   captures key on `(assignment_id, slot)`;
    *   shim uploads carry the legacy `sensor_type`, resolved through `legacy-bindings.json`;
    *   the thermal sidecar's actual range and its temperature fields are capture metadata, read by F-12.
*   **F-15:**
    *   decide where aim lives (POI or inspection task), with its own ADR;
    *   decide the robot-model body-pitch limits;
    *   decide the aim check (confirmed limits block, unconfirmed limits warn).

    Evidence:
    *   legacy missions set pan and tilt per measurement and often reset them;
    *   `body_tilt` pitches the A2-W up to 34.4° nose-down, unconfirmed for every A2-W;
    *   the pan-tilt limits are on the sensor platform type.
*   **F-18:**
    *   parameter renames and `body_tilt` entries for legacy missions, from the real mission files;
    *   the `TASK_SKIPPED` / `CAPTURE_FAILED` event, and skip inference at run close;
    *   refusing to detach during a run.
*   **F-28:**
    *   screens and HTTP routes for the catalogue, units, kits and assignment;
    *   member swaps without re-registering, using member rows with validity periods;
    *   calibration edits;
    *   hiding a mistaken descriptor version.
*   **F-29:** `humanagi install` and `upgrade` run `catalogue:import`, and abort on a non-zero exit.
*   **F-37:** the robot-reported sensor inventory, with the brainstorm's findings on provenance and matching. Units with only an asset tag cannot be matched to a robot's report.
*   **F-39 follow-up:** `prov_invite_tenant_admin` should check its `p_platform_seq`, including `request_id`, the way the F-11 functions do.

## Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| What is declared drifts from what is installed (a swapped camera) until F-37 | The panel shows only what the tenant admin attached. F-12 records the serial from each capture's sidecar, so an engineer comparing captures with the attached kit can see the difference |
| A kit is detached during a mission | Possible until F-18 adds the refusal. Nothing on the robot reads attachments in F-11 |
| Rule 6 does not hold on legacy robots: a failed capture leaves no skip record | Stated in Non-Goals; F-18 closes it |
| Swapping or recalibrating a sensor needs withdraw, retire, register and assign (§5.1) | Accepted until F-28; each step is audited. Captures before the swap stay on the old assignment |
| Correcting a launch descriptor needs a release | Accepted: release IDs and operator (`local.`) IDs never overlap, so an operator's import can never block an upgrade (§2.4) |
| A mistaken operator descriptor version is permanent and visible to tenants | A corrected minor of the same major replaces it at runtime, because the highest stored minor is used. F-28 adds hiding |
| Every tenant can read every descriptor, so tenants can see which sensor models other customers run | Descriptors hold models and capabilities only, never units, serials or tenants. Accepted |
| Units with only an asset tag cannot be matched to robot reports (F-37) | Recorded in the F-37 note. A real serial can be registered later with `sensor:retire` and `sensor:register-unit` |
| `catalogue:import` refuses a shipped file during install or upgrade | All-or-nothing, exit 1. `pnpm dev` stops, and F-29's upgrade aborts before restarting services |
| Install-time import depends on F-29, which is not built | Until then `pnpm dev` runs it, and a field install runs it by hand. F-29 note added |
| The `--performed-by` label is unverified | It is recorded only in platform `details`, never as an actor |
| Tenant-callable SECURITY DEFINER functions (attach, detach) and the retirement trigger | They take no tenant or person argument, read the session's, and stay bound by forced RLS. Tests cover an unset session, every refusal, and a tenant's attempt to reopen an attachment. Recorded in the ADR-0037 note |

## Non-Functional Requirements

*   **Tenancy (NFR-13):** every route checks user, role and tenant. Tenants never read the unit tables, and cross-tenant tests cover every new table.
*   **Robot latency (NFR-02, NFR-03):** not affected; `robot-link` and `ingest` are untouched.
*   **Scale:**
    *   descriptors at most 64 KiB each, with versions expected in the hundreds over the product's life;
    *   sensor units and kits in the thousands per install;
    *   a tenant's pool in the tens. The pool route is paginated.
*   **Rollout:** the migrations are additive and the import is idempotent. Rolling back the code leaves unused tables.

## Alternatives Considered

### Alternative A: A unit as one row whose tenant changes

*   **Pros**: One table; assigning is an update.
*   **Cons**: A nullable `tenant_id` cannot be under fail-closed RLS, and history moves with the row.
*   **Reason for Rejection**: Rejected by author: tenant isolation (rule 8, D-37) would fail, and tenant A's captures would appear under tenant B.

### Alternative B: Assign or attach single sensor units

*   **Pros**: A spare camera could go to a customer on its own; it matches the backlog's wording.
*   **Cons**: Each attach would need slot matching per robot, with no sensor platform type to check against.
*   **Reason for Rejection**: Rejected by author: kits keep the slot, mount and model check in one place, at the cost of registering a spare into a kit before it can be assigned.

### Alternative C: The robot reports its sensors in F-11

*   **Pros**: Mismatches would be visible from the start.
*   **Cons**:
    *   Today's robots cannot report truthfully: `sensors.json` lists everything, and most serials sit behind ports the navigator holds, or do not exist.
    *   The shim would have to query the devices itself.
*   **Reason for Rejection**: Rejected by author: a report from today's robots would be wrong more often than right. F-37's driver containers own the devices and can report them.

### Alternative D: The pan-tilt unit and body tilt as sensors

*   **Pros**: Matches how the legacy robot registers them.
*   **Cons**: They capture nothing, so they would be actions without outputs, and one capture's aim would be spread over several tasks.
*   **Reason for Rejection**: Rejected by author: modelling them as sensors would split one capture across tasks. The pan-tilt unit becomes an actuator on the sensor platform type instead.

### Alternative E: Settle the aim placement and body pitch in F-11

*   **Pros**: F-15 would start with an aim contract.
*   **Cons**:
    *   Nothing in F-11 calls it.
    *   A check without the slot cannot handle base-mounted sensors.
    *   Moving aim from the POI to the task changes the architecture's data model, which needs its own ADR (CLAUDE.md §5.1).
*   **Reason for Rejection**: Rejected by author: an aim contract fixed before its first user (F-15) would likely need changing, and the data-model change needs its own ADR.

### Alternative F: Screens, or platform HTTP routes, for the catalogue and assignment in F-11

*   **Pros**: The super admin would need no shell; routes would be tested over HTTP.
*   **Cons**: Screens would duplicate F-28, and routes alone would have no caller until F-28.
*   **Reason for Rejection**: Rejected by author: either would mean building work that F-28 rebuilds. Host commands serve until then.

### Alternative G: Host commands record a named super admin (`--as <email>`)

*   **Pros**: The audit log would name who acted from day one.
*   **Cons**:
    *   The name is only claimed at a shell, yet it would enter both hash chains as a person actor.
    *   This contradicts the convention stated in `platform.ts`, and F-39's tenant-chain entries.
    *   `audit_append` refuses a person actor without a session person.
*   **Reason for Rejection**: Rejected by author: an unverified name in the tamper-evident log would look like evidence. Actor `system`, plus a `performed_by` label in platform details, keeps the log honest.

### Alternative H: Real data kinds for video and the Sorama archive now

*   **Pros**: Operators could later view these captures in the console.
*   **Cons**:
    *   No samples or format documents exist.
    *   Video brings transcoding, large files and the open face-blurring question (CLAUDE.md §22).
    *   A published kind's meaning is frozen in v1.
*   **Reason for Rejection**: Rejected by author: the formats are unknown, so a kind defined now would freeze a guess into contract v1.

### Alternative I: Calibration files in object storage

*   **Pros**: The platform would hold the master copy.
*   **Cons**: It brings object-storage writes into F-11, and the files cannot reach robots before F-38.
*   **Reason for Rejection**: Rejected by author: storing files that nothing can deliver yet would add object-storage work for no user.

### Alternative J: Audit assignments on the platform chain only

*   **Pros**: No cross-anchoring.
*   **Cons**: A tenant's own log would not show that the platform owner gave or took a kit, which changes what the tenant's robots carry.
*   **Reason for Rejection**: Rejected by author: the tenant would lose evidence of a change to its own equipment.

### Alternative K: Withdrawal refused while attached

*   **Pros**: The platform never changes a tenant's configuration.
*   **Cons**: A tenant that never detaches, or a suspended tenant, would keep the platform owner's hardware indefinitely.
*   **Reason for Rejection**: Rejected by author: the platform owner could lose control of its own hardware. Withdrawal ends the attachment and records it on the tenant's chain.

### Alternative L: Supersede ADR-0015

*   **Pros**: One self-contained document.
*   **Cons**: D-15 itself does not change, and readers would follow a chain for a refinement.
*   **Reason for Rejection**: Rejected by author: superseding would retire a decision that still holds.

### Alternative M: Seed descriptors in a migration

*   **Pros**: No new command.
*   **Cons**: Migrations are forward-only.
*   **Reason for Rejection**: Rejected by author: every descriptor correction would need a new migration and a release, and no sensor could be added after install.

### Alternative N: Keep the PI 450i and OAK-4S of ADR-0015

*   **Pros**: No document change.
*   **Cons**: It describes hardware no robot carries, with wrong limits.
*   **Reason for Rejection**: Rejected by author: route planning and dispatch would offer parameters the cameras reject.

### Alternative O: Other ways to stop an attach racing a withdrawal

*   **A column-level UPDATE grant on the assignment**, so the tenant role may take `FOR SHARE`:
    *   **Pros:** the smallest change.
    *   **Cons:** tenants would hold a write grant on a table that only platform functions write.
*   **The foreign key's implicit key-share lock, plus an after-insert trigger that re-checks `withdrawn_at`:**
    *   **Pros:** no grant and no function.
    *   **Cons:** it depends on the order triggers fire in by name and on per-statement snapshots, which a later change can silently break.
*   **Reason for Rejection**: Rejected by author: both leave the guarantee resting on something a later migration could remove without noticing. One definer function holds every attach check and the lock.

### Alternative P: A tolerant shipped import, instead of separate ID spaces

*   **Pros**: Operators could correct launch descriptors themselves.
*   **Cons**: When a release ships a corrected version, an import that tolerates a newer stored version would keep the operator's one with no error, and the two would diverge.
*   **Reason for Rejection**: Rejected by author: silent divergence between releases and installs. Operators add IDs under `local.`, which releases never use. Ownership by whoever stored first was also rejected, because an operator's ID could later collide with a release's and abort its upgrade.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Four PRs, in order:

*   **P1:** the schema package, `canonical-json`, and the documents (items 1–10).
*   **P2:** database, host commands and audit (items 11–18).
*   **P3:** tenant routes, console and dev fleet (items 19–26).
*   **P4:** backlog notes and the design record (items 27–28).

### Target Files to Create/Modify

#### P1 — schema package, shared, documents

##### 1. `packages/sensor-schema/schema/` (Create)

*   **Files:** `descriptor.schema.json`, `sensor-type.schema.json`, `sensor-platform-type.schema.json` and `assignment-snapshot.schema.json`.
*   **Type / Scope**: JSON Schema 2020-12, with no `format` keywords.
*   **Proposed Changes**:
    *   The envelope, both kinds and the snapshot, field for field, as in Technical Plan §2.1–§2.4 and §4.2.
    *   `dataKind`, `viewer` and `unit` are enums of the lists in §2.4.

##### 2. `packages/sensor-schema/descriptors/` (Create)

*   **Files:** `optris.pi-thermal.yaml`, `sorama.l642v-plus.yaml`, `luxonis.oak-camera.yaml`, `generic.ultrasonic-microphone.yaml` and `humanagi.a2w-inspection-kit.yaml`.
*   **Type / Scope**: Data.
*   **Proposed Changes**:
    *   Exactly the values of Technical Plan §3. No field outside §3 is written; omitted fields take their §2 default when read.
    *   `version` is quoted.
    *   No ID starts with `local.`.

##### 3. `packages/sensor-schema/legacy-bindings.json` (Create)

*   **Type / Scope**: Data.
*   **Proposed Changes**: `{ "_comment": "…", "bindings": { … } }`, with the four rows of §3.

##### 4. `packages/sensor-schema/src/` (Create; `index.ts` replaces the stub, and the stub's `index.test.ts` is deleted)

*   **Files:** `index.ts`, `types.ts`, `parse.ts`, `validate.ts`, `hash.ts`, `compat.ts` and `node.ts`.
*   **Type / Scope**: TypeScript library. The main entry has no file system access.
*   **Proposed Changes**: the module signatures:
    *   **`types.ts`:**
        *   `Descriptor`: the union of the two kinds, mirroring the schema;
        *   `StoredDescriptor { id; version; major; minor; sha256; origin: "release" | "operator"; body: Descriptor }`;
        *   `CompatResult`.
    *   **`parse.ts`:** `parseDescriptor(text: string): unknown`.
        *   It parses YAML and JSON with the `yaml` package, using the options of §2.1 and a size and depth check.
        *   It throws `DescriptorParseError { message }`, with no pointer, on any parse error, warning, alias, custom tag, duplicate key, size limit or depth limit.
    *   **`validate.ts`:** `validateDescriptor(doc: unknown): { ok: boolean; errors: { pointer: string; message: string }[]; warnings: { pointer: string; message: string }[] }`.
        *   It runs `Ajv2020` (`ajv/dist/2020.js`), with the schemas imported as JSON (`with { type: "json" }`).
        *   It then runs the four checks of §2.2 and the two mount checks of §2.3. The `robotModels` check runs at import (item 15), because it needs the database.
    *   **`hash.ts`:** `descriptorSha256(doc): Promise<string>`, lower-case hex, computed with `crypto.subtle.digest` over `canonicalJson(doc)`.
    *   **`compat.ts`:**
        *   `compareVersions(stored: StoredDescriptor[], incoming: Descriptor, incomingSha256: string): { result: CompatResult; reasons: string[] }`, which is synchronous. `stored` is every stored version of `incoming.id`.
        *   `planImport(stored: StoredDescriptor[], batch: Descriptor[], origin): Promise<{ store: { d; sha256 }[]; unchanged: Descriptor[]; refused: { id; version; code: RefusalCode; reasons: string[] }[] }>`. Here `stored` is the whole stored catalogue. `planImport` hashes the batch itself, and applies the one-file-per-ID, order, `unknown-type` and `local.`-prefix rules of §2.4.
    *   **`node.ts`** (Node only, export `./node`):
        *   `loadDescriptorDir(dir): Promise<{ file: string; text: string }[]>` reads `*.yaml` and `*.json`;
        *   `LAUNCH_DESCRIPTORS_DIR` is resolved from `import.meta.url`.
    *   **`index.ts`:** exports everything except `node.ts`.

##### 5. `packages/sensor-schema/` package files (Modify / Modify / Create)

*   **Files:** `package.json`, `tsconfig.json` and `README.md`.
*   **Type / Scope**: Package.
*   **Proposed Changes**:
    *   **`package.json`:**
        *   **dependencies:** `ajv` (catalog), `yaml` (catalog) and `@humanagi/shared` (workspace);
        *   **exports:** `.` (`./src/index.ts`), `./node` (`./src/node.ts`), `./schema/*`, `./descriptors/*` and `./legacy-bindings.json`;
        *   **`files`:** `src`, `!src/**/*.test.ts`, `schema`, `descriptors` and `legacy-bindings.json`.
    *   **`tsconfig.json`:** `"resolveJsonModule": true`. It is kept explicit, so the build does not depend on a TypeScript 6 default.
    *   **`README.md`:**
        *   the three levels;
        *   the compatibility rule;
        *   adding a sensor type: `cat local.x.yaml | pnpm catalogue:import -- --file -`, where the ID starts with `local.`;
        *   the fixture policy of CLAUDE.md §5.2: synthetic data only under `fixtures/synthetic/`, each folder with a README header.

##### 6. `pnpm-workspace.yaml`, `pnpm-lock.yaml` (Modify)

*   **Type / Scope**: Dependencies.
*   **Proposed Changes**: Adds `yaml: 2.9.1`, already in the lockfile, to the catalog. `pnpm install` updates the lockfile.

##### 7. Canonical JSON moves to `packages/shared`

*   **Files:**
    *   create: `packages/shared/src/canonical-json.ts`, `packages/shared/src/canonical-json.test.ts`;
    *   modify: `packages/shared/package.json`, `services/api/src/routes/commands.ts`, `services/api/src/routes/commands.test.ts`.
*   **Type / Scope**: Shared utility.
*   **Proposed Changes**:
    *   Move `canonicalJson` (`commands.ts:101-111`) to `canonical-json.ts`. It now refuses NaN and ±Infinity.
    *   Add the export `./canonical-json`.
    *   `commands.ts` imports it.
    *   The `describe("canonicalJson")` block in `commands.test.ts:269-275` moves to the new test file. That file also has RFC 8785 vectors for strings with escapes, integers, decimals, nested objects and key order, and a check that NaN is refused.

##### 8. `packages/sensor-schema/fixtures/synthetic/` (Create)

*   **Type / Scope**: Synthetic fixtures.
    *   A `README.md` carries the synthetic header, so the JSON files need none.
    *   The YAML files have a one-line header comment.
    *   IDs are `synthetic.*`, and the vendor is `Synthetic`.
*   **Proposed Changes**:
    *   **Single-file cases** (`<case>.yaml`, plus `<case>.expected.json`, which is either `{ "stage": "parse", "message": "<fragment>" }` or `{ "stage": "validate", "pointer": "<pointer>" }`):
        *   `dangling-onabort`;
        *   `requires-without-opens`;
        *   `mount-on-undeclared-actuator`;
        *   `default-out-of-bounds`;
        *   `fixed-not-default`;
        *   `outofrange-on-unbounded`;
        *   `unit-on-file-output`;
        *   `unresolved-pointer`;
        *   `null-vendor-not-listed`;
        *   `alias`;
        *   `duplicate-key`;
        *   `too-large` (over 64 KiB) and `too-deep` (depth 17): only the `.expected.json` file, since `parse.test.ts` builds these inputs in code;
        *   `viewer-kind-mismatch`;
        *   `actuator-without-limits`.
    *   **Compatibility cases** (`<case>.stored.yaml` and `<case>.incoming.yaml`, plus `<case>.expected.json` with `{ "result": "<result>" }`):
        *   `new-id` (no stored file) gives `new-id`;
        *   `new-major` (1.0 stored, 2.0 incoming) gives `new-major`;
        *   `removes-unconfirmed-output` (an unconfirmed output removed in 1.1) gives `needs-major`;
        *   `parameter-named-format` (a parameter called `format` narrowed in 1.1) gives `needs-major`;
        *   `same` (the same 1.0 file) gives `same`;
        *   `changed-content` (1.0 stored, 1.0 incoming with a changed default) gives `conflict`;
        *   `narrowing` (1.0 stored, 1.1 with a narrower `max`) gives `needs-major`;
        *   `confirms-value` (1.0 with `/model` unconfirmed, 1.1 with the model set) gives `minor-ok`;
        *   `adds-robot-model` gives `minor-ok`;
        *   `older-minor` (`stored` 1.0, `stored2` 1.2, `incoming` 1.1) gives `out-of-order`.

##### 9. `packages/sensor-schema/src/` tests (Create)

*   **Files:** `parse.test.ts`, `validate.test.ts`, `hash.test.ts`, `compat.test.ts`, `descriptors.test.ts` and `bindings.test.ts`.
*   **Type / Scope**: Vitest.
*   **Proposed Changes**:
    *   **`parse.test.ts` and `validate.test.ts`:** each single-file fixture gives its expected result.
    *   **`compat.test.ts`:**
        *   each compatibility fixture gives its result;
        *   `planImport` accepts a sensor platform type whose sensor type is in the same batch;
        *   `planImport` refuses an `operator` import whose ID does not start with `local.`.
    *   **`hash.test.ts`:** the YAML and JSON forms of one descriptor hash the same.
    *   **`descriptors.test.ts`:**
        *   all five launch descriptors validate with no errors;
        *   each value of `optris.pi-thermal` equals §3;
        *   where `SOURCE.md` states the value (the range values, emissivity and transmissivity bounds and defaults, the maximum frames, the interval default), the test's comment cites the `SOURCE.md` line;
        *   the values marked † in §3 are asserted as design values.
    *   **`bindings.test.ts`:** every key under `bindings` names a launch descriptor in `descriptors/`, with its major; `_comment` is ignored.

##### 10. Documents (Modify)

*   **Files:** `docs/adr/0015-sensor-descriptors.md`, `docs/adr/0031-platform-admin-path.md`, `docs/adr/0037-database-roles-and-tenant-context.md`, `docs/adr/0017-optional-gpu-worker.md`, `CLAUDE.md` and `docs/architecture/architecture-design.md`.
*   **Type / Scope**: Documents.
*   **Proposed Changes**: As in Technical Plan §9.

#### P2 — database, host commands, audit

Both migrations follow the `20261219100000_robots.sql` skeleton:

*   `-- migrate:up`;
*   `SET LOCAL ROLE humanagi_owner` … `RESET ROLE`;
*   an empty `-- migrate:down`.

Every function, trigger functions included, has `REVOKE ALL … FROM PUBLIC` and `SET search_path = pg_catalog, app, pg_temp`. Every line naming `app.audit_*` or `app.platform_audit_*` carries `-- audit-reviewed: <reason>`. `pnpm check:audit-migrations` requires the marker, comments included.

##### 11. `db/migrations/20261222100000_sensor_catalogue.sql` (Create)

*   **Type / Scope**: Migration.
*   **Proposed Changes**:
    *   **Tables:** the four platform tables of §4.1, with their columns and constraints (`origin`, `identifier_kind`, nullable `vendor`).
    *   **Unique indexes, named:**
        *   `sensor_descriptors_id_version`;
        *   `sensor_units_identifier_current`;
        *   `sensor_platform_units_label_current`;
        *   `sensor_platform_unit_members_unit_current`;
        *   `sensor_platform_unit_members_slot_current`.
    *   **Triggers:** `sensor_descriptors_append_only` and `sensor_platform_unit_members_frozen_while_held`, with their functions.
    *   **Grants:**
        *   those of §4.1;
        *   `SELECT ON app.robot_models TO humanagi_platform`;
        *   `SELECT ON app.sensor_descriptors TO humanagi_tenant_rw`.

##### 12. `db/migrations/20261222100100_sensor_assignments.sql` (Create)

*   **Type / Scope**: Migration.
*   **Proposed Changes**:
    *   **Tables:** the two tenant tables of §4.2, each with:
        *   the `tenant_isolation` policy and forced RLS;
        *   an index led by `tenant_id`;
        *   `UNIQUE (tenant_id, id)`.
    *   **Indexes:** the two partial unique indexes on attachments, named as in §4.2.
    *   **Triggers:** `sensor_attachments_end_only`, and `sensor_attachments_end_on_robot_retire` on `app.robots`. The retirement trigger's function is SECURITY DEFINER, sets `detached_by` from `app.person_id` (null when unset), and appends with the session's actor.
    *   **Grants:** SELECT only, on both tables, to `humanagi_tenant_rw`.
    *   **Functions:**
        *   `platform_assign_sensor_kit` and `platform_withdraw_sensor_kit` (§4.3): EXECUTE to `humanagi_platform` only. Each sets `app.tenant_id`, `app.actor_kind`, `app.actor_id` and `app.request_id`, then restores `app.tenant_id`.
        *   `attach_sensor_kit` and `detach_sensor_kit` (§4.4): EXECUTE to `humanagi_tenant_rw` only. They use `app.current_tenant()` and `app.current_person()`.
        *   Each raises `P0001` with a `humanagi:<code>` hint.

##### 13. `packages/db/src/audit/actions.ts` (Modify)

*   **Type / Scope**: Audit action registry.
*   **Proposed Changes**:
    *   **`Command`:** add the literals `catalogue:import`, `sensor:register-unit`, `sensor:register-kit`, `sensor:assign`, `sensor:withdraw` and `sensor:retire`. `sensor:list` writes nothing.
    *   **The nine actions of §8**, each `ActionSpec` with `targetKind` and a `details` `Type.Object` (`additionalProperties: false`). Field types:
        *   `command`: the `Command` union;
        *   `id`: the §2.1 ID pattern;
        *   `version`: `^\d+\.\d+$`;
        *   `sha256`: `^[0-9a-f]{64}$`;
        *   `origin`: `release` or `operator`;
        *   `type_id`: the ID pattern;
        *   `type_major`: an integer, 1 or more;
        *   `identifier_kind`: `vendor_serial` or `asset_tag`;
        *   `label`: a string of 1–64 characters;
        *   `member_count` and `released_members`: integers from 0 to 16;
        *   `tenant_id`, `assignment_id` and `site_id`: `Uuid`;
        *   `platform_seq`: `Digits`, as F-39 does;
        *   `reason`: `detached`, `robot_retired` or `platform_withdrawn`;
        *   `performed_by?`: a string of 1–100 characters, the one free-text field.
    *   **Both chains:** for `assigned` and `withdrawn`, each chain's fields are optional within one object.

##### 14. Platform data access (Create / Modify)

*   **Files:** create `services/api/src/db/sensors-platform.ts`; modify `services/api/src/db/platform.ts`.
*   **Type / Scope**: Platform data access.
*   **Proposed Changes**:
    *   **`sensors-platform.ts`:** every helper takes `q: Pick<Query, "query">` first:
        *   `storedCatalogue(q): Promise<StoredDescriptor[]>`;
        *   `insertDescriptor(q, d, major, minor, sha256, origin): Promise<string>` returns the `uid`;
        *   `latestDescriptor(q, id, major?)`, the highest stored minor (of that major, when given);
        *   `insertSensorUnit`, `insertKit`, `findSensorUnit(q, id)` and `findKit(q, idOrLabel)`;
        *   `retireSensorUnit` and `retireKit`, which releases the members;
        *   `robotModelCodes(q)`;
        *   `callAssign(q, tenant, kit, requestId, seq)` and `callWithdraw(q, kit, requestId, seq) → { assignmentId, endedAttachment }`;
        *   `listCatalogue(q)`;
        *   `mapSensorDbError(err): RefusalCode | null`. It maps 23505 errors by constraint name, using `pgCode` and `pgConstraint` from `services/api/src/robots/store.ts`, and `humanagi:` hints, using `hasHint`.
    *   **`platform.ts`:** `hasHint` is exported. The header line saying provisioning SQL lives in `src/db/` already holds and is unchanged.

##### 15. Host commands (Create / Modify)

*   **Files:**
    *   create: `services/api/src/provision/sensors.ts`;
    *   modify: `services/api/src/provision/cli.ts`, `services/api/src/provision/cli.test.ts`, `services/api/src/provision/service.ts`, `services/api/src/provision/refused.ts`, `services/api/src/provision/broker.ts`, `services/api/src/routes/platform-tenants.ts`.
*   **Type / Scope**: Host commands.
*   **Proposed Changes**:
    *   **`sensors.ts`:**
        *   `SensorCommand = Extract<CommandSource, "catalogue:import" | …>` plus `"sensor:list"`.
        *   `runSensorCommand(command, values, ctx: { platformDb; stdin: string; out: (line: string) => void; requestId: string; descriptorsDir: string; json: boolean }): Promise<void>`. Each command prints the output of §5.1, as one JSON line when `json` is set. A refusal throws `ProvisionRefused`; `runSensorCli` (`cli.ts`) maps a refusal to exit 1 and any other error to exit 2.
        *   Assign and withdraw use `q.audit`, then `q.afterAudit` (§4.3).
        *   `catalogue:import`:
            *   takes the advisory lock of §2.4;
            *   checks `robotModels` against `robotModelCodes`;
            *   with `--file -`, parses the standard input as YAML (which also accepts JSON) and requires the `local.` prefix.
        *   Retiring a kit releases its members. Retiring a sensor unit releases it from an unheld kit first.
    *   **`service.ts`:** `CliCommand` is unchanged. It is listed only because `cli.ts`'s `COMMANDS` now spans both unions.
    *   **`cli.ts`:**
        *   **Parsed arguments:** `ParsedArgs` becomes `{ command; values: Record<string, string | string[]>; json: boolean }`.
        *   **Flags:** `FLAGS` becomes a `FlagSpec` table, `{ required: string[]; optional: string[]; repeatable: string[]; oneOf: string[][] }`, for each command. The bootstrap commands keep their current required lists.
        *   **Dispatch:** `main()` sends sensor commands to `runSensorCommand`. It skips the Keycloak setup, builds `createPlatformDb`, reads standard input into a string when `--file -` or `--calibration -` is given, and uses request ID `cli:<command>:<uuid>`.
        *   **Hints:** `explain(err, command)` uses a `SENSOR_HINTS` table for sensor commands. That table holds the `tenant-not-found` hint "No tenant has that --tenant ID.". Any detail carried by the refusal (error lists with pointers, reasons, the slot and its type) is printed after the hint.
    *   **`cli.test.ts`:** parser cases. Each asserts the parsed value, or the usage string that makes `main` exit 2:
        *   `--member` given twice;
        *   `--file -`;
        *   both, and neither, of `--serial` and `--asset-tag`, and of `--sensor-unit` and `--kit`;
        *   an unknown flag.
    *   **`refused.ts`:** the new codes of §5.2 and their messages.
    *   **`broker.ts`:** `REFUSAL_STATUS` maps the new codes to 422, as for the other CLI-only codes.
    *   **`platform-tenants.ts`:** `REFUSAL_PROBLEM` maps them to `null` (500).

##### 16. Scripts, dependency and dev override (Modify)

*   **Files:** `package.json` (root), `services/api/package.json`, `deploy/compose/scripts/dev.sh`, `deploy/compose/docker-compose.dev.yml`.
*   **Type / Scope**: Scripts, dependency and dev override.
*   **Proposed Changes**:
    *   **Root scripts:** `catalogue:import`, `sensor:register-unit`, `sensor:register-kit`, `sensor:assign`, `sensor:withdraw`, `sensor:retire` and `sensor:list`. Each is `docker compose … run --rm -T provision <command>`. `-T` disables the pseudo-terminal, so piped standard input reaches the container.
    *   **`services/api/package.json`:** adds `"@humanagi/sensor-schema": "workspace:*"`, so the api, api-test and provision images install and ship it.
    *   **`dev.sh`:** runs `catalogue:import` after `realm-provision`, and stops on any non-zero exit.
    *   **Dev override:** for `provision` and `api`, read-only mounts of `packages/sensor-schema/src`, `schema`, `descriptors` and `legacy-bindings.json`. Each goes onto the same path under `/app/node_modules/@humanagi/sensor-schema/`, following the `packages/shared/src` precedent.

##### 17. Database tests

*   **Files:**
    *   create: `services/api/test/db/sensors.int.test.ts`, `services/api/test/db/support/sensors.ts`;
    *   modify: `services/api/test/db/fixtures/synthetic/tenants.ts`, `services/api/test/db/cross-tenant.int.test.ts`, `services/api/test/db/catalog.int.test.ts`.
*   **Type / Scope**: Database tests (`pnpm test:db`).
*   **Proposed Changes**:
    *   **`support/sensors.ts`:**
        *   `ensureLaunchCatalogue(superuser)` inserts the launch descriptors with `origin = 'release'`, when they are absent.
        *   `seedSensorKits(platform, superuser, db, seed)` follows the `seedPresence` pattern. For each tenant of `seed` it:
            1.  calls `ensureLaunchCatalogue`;
            2.  registers one synthetic kit;
            3.  assigns it through `platform_assign_sensor_kit`, after writing the matching platform audit row;
            4.  attaches it to the seeded robot through `attach_sensor_kit`, in a `db.tx` with `{ tenantId, personId: <seeded admin>, actor: person }`, as the console does, queuing `sensors.platform_unit.attached`.
    *   **`tenants.ts`:**
        *   `rowBuilders` entries for `sensor_platform_assignments` and `sensor_attachments`.
        *   `seedTwoTenants` is not changed. Descriptors are not added to `SEEDED_CATALOGUES`: the reset truncates them, since `TRUNCATE` bypasses the row trigger.
    *   **`cross-tenant.int.test.ts`:**
        *   its `beforeEach` calls `seedSensorKits`;
        *   `NO_UPDATE` and `NO_DELETE` (`:74-88`) gain both new tables.
    *   **`catalog.int.test.ts`:**
        *   **function grants:**
            *   `platform_assign_sensor_kit` and `platform_withdraw_sensor_kit` executable by `humanagi_platform` only, and not by `humanagi_provisioner`;
            *   `attach_sensor_kit` and `detach_sensor_kit` executable by `humanagi_tenant_rw` only;
            *   every new function has a fixed `search_path` and no PUBLIC grant;
        *   **table grants:**
            *   the `app.robot_models` grant set (`:374-379`) now includes `humanagi_platform`;
            *   the column grants of §4.1.
    *   **`sensors.int.test.ts`** (calls `ensureLaunchCatalogue` and `seedSensorKits`). Each case states its expected result:
        *   **Tenant access:** the tenant role's SELECT on each unit table fails with 42501.
        *   **Re-registration:** a retired identifier, and a retired label, can be registered again (an insert succeeds).
        *   **`sensor_platform_unit_members_frozen_while_held`:** refuses an insert while the kit is held.
        *   **`sensor_descriptors_append_only`:** refuses UPDATE and DELETE.
        *   **The platform functions:**
            *   with the platform audit row written first, a wrong `p_platform_seq`, a sequence from another `request_id`, and a missing one each raise `anchor-mismatch`;
            *   afterwards `app.tenant_id` is restored;
            *   both chain entries exist, and the tenant entry's `platform_seq` equals the platform row's sequence;
            *   withdraw ends an attachment with `platform_withdrawn` and returns `endedAttachment = true`;
            *   a refused assign leaves no platform audit row.
        *   **The attach function:**
            *   each `humanagi:` refusal;
            *   a repeat returns `created = false` and assigns no transaction ID;
            *   a `GO2-W` robot gives `kit-model-mismatch`;
            *   an unset tenant or person raises.
        *   **The detach function:** `not-attached`, and `detached_by` equals the session person.
        *   **Reopening an attachment:**
            *   the tenant role's `UPDATE … SET detached_at = NULL` fails with 42501;
            *   the same UPDATE as the owner is refused by `sensor_attachments_end_only`.
        *   **Retirement:** retiring a robot ends its attachment with `robot_retired`, `detached_by` set to the session person, and one audit entry.
        *   **Races:**
            *   a withdraw racing an attach leaves exactly one of them successful;
            *   a retire racing an attach never leaves a kit on a retired robot.
        *   **Isolation:** `current_setting('transaction_isolation')` is `read committed`.
        *   **Units:** an asset-tag unit registers. The vendor rule is not a database check: the validator refuses a null vendor not listed in `unconfirmed` (fixture `null-vendor-not-listed`), and `sensor:register-unit` copies the vendor from the descriptor (item 18).

##### 18. `services/api/test/provision/sensors.int.test.ts` (Create)

*   **Type / Scope**: Command tests through `runSensorCommand`, starting from an empty catalogue each time (the reset truncates it).
*   **Proposed Changes**:
    *   **CUJ 1:** the import prints `5 stored, 0 unchanged`; a second run prints `0 stored, 5 unchanged`. With `descriptorsDir` set to a synthetic directory holding one invalid file, nothing is stored and the exit code is 1.
    *   **CUJ 2:**
        *   register the units (one by asset tag), register a kit, and assign it;
        *   the kit's holder is T;
        *   T's chain has the `assigned` entry;
        *   a second assign gives `unit-held`.
    *   **CUJ 5:**
        *   `local.synthetic-camera` through `stdin` is stored as `operator`;
        *   `synthetic.camera` gives `descriptor-id-not-local`.
    *   **Refusal codes:** each §5.2 code reachable from the commands, as the `ProvisionRefused` code (`runSensorCli` in `cli.ts` turns any `ProvisionRefused` into exit 1). This includes `tenant-not-found` and `tenant-not-active`.
    *   **Vendor:** a unit of `optris.pi-thermal` records the vendor `Optris`; a unit of `generic.ultrasonic-microphone`, which lists `/vendor` as unconfirmed, records none.
    *   **Retire and register again:** `sensor:retire`, then `sensor:register-unit` with the same identifier, succeeds.
    *   **Empty slots:** a kit registered with an empty slot gets a snapshot without that slot.
    *   **`--performed-by`:** it appears in `details.performed_by` of the platform rows, and in no tenant entry.
    *   **Robot models:** an unknown robot model code gives `unknown-robot-model`.
    *   **The swap path of §5.1, end to end:** the final kit has the new camera, and the old assignment keeps its snapshot.
    *   **Audit:** every platform row carries `details.command`.

#### P3 — tenant routes, console, dev fleet

##### 19. Tenant routes (Create / Modify)

*   **Files:** create `services/api/src/routes/sensor-kits.ts`; modify `services/api/src/server.ts`, `services/api/src/plugins/problem.ts`.
*   **Type / Scope**: Fastify routes.
*   **Proposed Changes**:
    *   **The routes of §6**, as a factory taking `{ bus, now }`:
        *   **PUT:**
            *   declares `audit: { action: "sensors.platform_unit.attached" }`;
            *   calls `app.attach_sensor_kit`;
            *   when `created` is true, queues the audit entry and publishes;
            *   when false, does neither;
            *   then reads the `SensorKitView`.
        *   **DELETE:** declares `audit: { action: "sensors.platform_unit.detached" }`, calls `app.detach_sensor_kit`, queues the entry and publishes.
        *   **Publishing** uses `await bus.publish(…, q)`.
        *   **Errors:** `humanagi:` hints map to problem types. 23505 errors map by constraint name with `pgCode` and `pgConstraint`: `sensor_attachments_one_per_assignment` to `already-attached`, and `sensor_attachments_one_per_robot` to `robot-has-kit`.
    *   **`problem.ts`:** the five new types and titles of §6. `not-found` is reused.
    *   **`server.ts`:** registers the factory with the bus.

##### 20. `services/api/src/routes/robots.ts` (Modify)

*   **Type / Scope**: The retire route.
*   **Proposed Changes**: After the UPDATE, inside the same transaction, the route checks for an attachment of this robot with `detach_reason = 'robot_retired' AND detached_at = now()`. If there is one, it publishes `robot.sensors.changed`. The trigger in item 12 has already detached the kit and written the audit entry.

##### 21. Live event contract (Modify)

*   **Files:** `packages/shared/src/live/events.ts`, `packages/shared/src/live/schema.ts`, `packages/shared/src/live/schema.test.ts`, `packages/shared/src/live/schema/live-event.schema.json`.
*   **Type / Scope**: Live event contract.
*   **Proposed Changes**:
    *   `robot.sensors.changed` is added to `LIVE_EVENT_TYPES` (`events.ts`), and as a `Type.Literal` to the `type` union of `LiveEventSchema` (`schema.ts:46-54`), so the `sameShape` check holds.
    *   `schema.test.ts` gets a case for it: it goes on the robot channel, and `robotId` is required.
    *   The JSON is regenerated with `UPDATE_SCHEMAS=1 pnpm --filter @humanagi/shared test`.

##### 22. `services/api/openapi/v1.json` (Regenerate)

*   **Type / Scope**: OpenAPI snapshot.
*   **Proposed Changes**: Regenerated with `pnpm --filter @humanagi/api openapi:update`. It adds two paths and four operations.

##### 23. HTTP and audit-coverage tests

*   **Files:**
    *   create: `services/api/test/robots/sensor-kits.int.test.ts`;
    *   modify: `services/api/test/db/support/audit-drivers.ts`, `services/api/test/db/audit-coverage.int.test.ts`.
*   **Type / Scope**: HTTP tests, and the audit-coverage drivers.
*   **Proposed Changes**:
    *   **`audit-coverage.int.test.ts`:** `DriverHarness` gains `seedKit(): Promise<string>`, which answers an assignment held by tenant A; the platform and superuser clients stay in the test file.
    *   **`audit-drivers.ts`:** two `ROUTE_DRIVERS` entries, both using `newRobot` (an `A2-W` robot) and a fresh kit:
        *   `"PUT /v1/sites/:siteId/robots/:robotId/sensor-kit"`: attaches a fresh kit from the pool;
        *   `"DELETE /v1/sites/:siteId/robots/:robotId/sensor-kit"`: attaches, then detaches.
    *   **`sensor-kits.int.test.ts`:**
        *   **Roles (CUJ 3b, CUJ 6):**
            *   a tenant admin gets PUT 200 and DELETE 204 at any site;
            *   a site manager gets the same at their own site, and 403 at another site;
            *   an operator, analyst or viewer gets 200 on `GET /v1/sites/:siteId/robots/:robotId/sensor-kit`, and 403 on the pool, PUT and DELETE.
        *   **Problems:** each problem type, with its status:
            *   `kit-model-mismatch` on a `GO2-W` robot (CUJ 3a);
            *   `not-found` for a retired robot;
            *   the 23505 mapping, through a test of the mapper.
        *   **Idempotency:** a repeated PUT gives 200, with no new audit entry and no event.
        *   **Retire (CUJ 7):** retiring a robot detaches its kit and publishes one `robot.sensors.changed`.
        *   **CUJ 4:** after `platform_withdraw_sensor_kit`, A's GET on its robot returns `null`. That A can still read the ended rows and B reads neither is tested in `test/db/sensors.int.test.ts`.
        *   **Live events:** exactly one event per attach and per detach.

##### 24. Console

*   **Files:**
    *   create: `apps/console/src/pages/robot/SensorKitPanel.tsx`, `SensorKitPanel.test.tsx`, `AttachSensorKitDialog.tsx`, `AttachSensorKitDialog.test.tsx` and `sensor-api.ts` (all in `apps/console/src/pages/robot/`);
    *   modify: `apps/console/src/pages/robot/RobotPage.tsx`, `apps/console/src/pages/robot/RobotPage.test.tsx`, `apps/console/src/shell/LiveProvider.tsx`, `apps/console/src/shell/LiveProvider.test.tsx`.
*   **Type / Scope**: Console (component tests run under `test:components`).
*   **Proposed Changes**:
    *   **The panel and dialog of §7.** The detach confirm step uses the design system's `ConfirmDialog`.
    *   **`sensor-api.ts`:** four calls, typed from `SensorKitView` and `PoolItem`, and an exported query key, `sensorKitKey(robotId)`.
    *   **`RobotPage.tsx`:** the "Sensor platform" panel's `EmptyState` is replaced by `<SensorKitPanel robot=… />`.
    *   **`RobotPage.test.tsx`:** the assertion on "No sensors registered for this robot yet." is replaced by one on "Sensor kit: none attached".
    *   **`LiveProvider.tsx`:** `robot.sensors.changed` invalidates the robot's sensor kit key directly, without the fleet debounce. Like the other keys there, it is written in the shell, which imports no page module; `LiveProvider.test.tsx` checks that it equals `sensorKitKey(robotId)`.
    *   **Component tests:**
        *   both states, and an empty slot;
        *   hidden controls for read-only roles;
        *   the detach confirm step;
        *   the "Model not confirmed" and "Mount not confirmed" markers;
        *   kits for other models listed as "Fits A2-W only" and disabled;
        *   refetch on the live event.

##### 25. Stack end-to-end test (Create / Modify)

*   **Files:** create `apps/console/e2e/fleet/sensor-kit.spec.ts`; modify `apps/console/e2e/fleet/support.ts`.
*   **Type / Scope**: Stack end-to-end test (`pnpm test:stack`), with axe.
*   **Proposed Changes**:
    *   **`support.ts`:** `registerRobots(count, prefix, { kits })` passes `--kits` to the dev fleet when asked. `scale.spec.ts` does not ask, so it registers no kits.
    *   **`sensor-kit.spec.ts`:**
        1.  Calls `registerRobots(3, prefix, { kits: true })` for the run's tenant. The robots are all `A2-W`.
        2.  A tenant admin opens the third robot, which has no kit.
        3.  They attach the spare kit.
        4.  They see the panel in both themes.
        5.  They detach it.
        6.  axe passes on each step.

##### 26. `services/api/scripts/dev-fleet.ts` (Modify)

*   **Type / Scope**: Dev only.
*   **Proposed Changes**:
    *   **When it seeds kits:** in scene mode, always; in `--robots` mode, only with `--kits`. If the catalogue is empty, it prints "Run `pnpm catalogue:import` first" and exits 1.
    *   **Which robots:** the `A2-W` inspection robots, in scene-file order or `--robots` creation order. Each gets a kit except the last of them.
    *   **Names:**
        *   **Kit labels:** `DEV <tenant8> <robot name>`, with the robot name cut so the label fits 64 characters.
        *   **Serials:** `SYN-<tenant8>-<robot name>-<slot>`. The microphone gets an asset tag of the same form.
        *   **The spare kit:** `DEV <tenant8> spare`, with serials `SYN-<tenant8>-spare-<slot>`. It is assigned but not attached.
        *   `tenant8` is the first eight characters of the tenant ID, so each tenant's names are separate.
    *   **How:**
        1.  Registers, assigns and reuses kits through `runSensorCommand`, with `createPlatformDb(dbConfig("humanagi_platform"))`. The container already has the platform password.
        2.  Attaches through `app.attach_sensor_kit`, in a `db.tx` with `{ tenantId, personId: <first admin>, actor: system }`, queuing `sensors.platform_unit.attached`.
        3.  Publishes `robot.sensors.changed`, as the script does for `robot.certificate.changed`.
    *   **Re-runs:**
        *   a kit label this tenant already holds is reused: a robot that has a kit is skipped, and a held kit that is on no robot is attached to it;
        *   an existing sensor unit with the same identifier is reused.
    *   **Header:** a comment describes the serial pattern, marked synthetic.

#### P4 — backlog and design record

##### 27. `docs/backlog.md` (Modify)

*   **Type / Scope**: Backlog.
*   **Proposed Changes**:
    *   **F-11:** implements UC-18 and UC-20; depends on F-03, F-07 and F-10; input 6 is not blocking.
    *   **Forward notes:** the list in Technical Plan §9.
    *   **Status:** the P4 PR sets F-11 to `done`.

##### 28. Design record (Modify)

*   **Files:** `docs/designs/F-11-sensor-registry.md`, `docs/designs/README.md`, `docs/inputs/README.md`.
*   **Type / Scope**: Design record and indexes.
*   **Proposed Changes**:
    *   This design's `Status` is set to Done.
    *   The design's row in `docs/designs/README.md` is set to Done.
    *   Input 7's status gains "descriptors written in `packages/sensor-schema/descriptors` (F-11)".

### Verification Plan

*   **Build and types:** `pnpm typecheck`; `pnpm --filter @humanagi/console build`.
*   **Unit tests:** `pnpm test`.
*   **Console component tests:** `pnpm --filter @humanagi/console test:components`.
*   **Database and integration:** `pnpm test:db` (items 17, 18 and 23). It empties the dev catalogue, so run `pnpm catalogue:import` afterwards; `pnpm dev` also does this.
*   **Lint and repository checks:** `pnpm lint` (includes Prettier), `pnpm check:docs`, `pnpm check:migrations`, `pnpm check:audit-migrations`. The live-event contract is checked by `schema.test.ts` (item 21), not by `check:live`.
*   **Contract:** the OpenAPI snapshot shows two new paths with four operations.
*   **End to end:** `pnpm test:stack` (item 25, in both themes, with axe).
*   **Manual checks:**
    *   `pnpm dev`, then `pnpm dev:fleet -- --tenant <tenant>`, with an existing tenant. The `A2-W` dev robots show their kits, and the last `A2-W` robot shows "Sensor kit: none attached".
    *   Running `pnpm catalogue:import` again prints `0 stored, 5 unchanged`.
    *   `pnpm sensor:list --json` lists four sensor types and one sensor platform type, and the dev kits with their tenant.
    *   An operator import through standard input is covered by item 18 and is not run by hand, because stored versions are permanent.

## Build notes

### P1: the descriptor package and the documents (2026-12-19, `e04899d`)

Built as planned (items 1–10), with these choices:
- **Ajv options.** Ajv 2020 runs in strict mode with two checks relaxed: `strictRequired: false` (a conditional `required` inside `then` or `else` is valid 2020-12) and `allowUnionTypes` (nullable fields are typed `["string", "null"]`). Every `if` schema states `type: object`, which strict types requires.
- **Canonical JSON** moved from the commands route to `packages/shared/src/canonical-json.ts` (export `./canonical-json`), and refuses `NaN` and infinities; `routes/commands.ts` imports it. RFC 8785 vectors are in its test.
- **Node types.** `packages/sensor-schema` sets `types: ["node"]` and `resolveJsonModule`; `loadDescriptorDir` and `LAUNCH_DESCRIPTORS_DIR` are in a separate `./node` export, so the browser bundle never imports `node:fs`.

### P2: the database and the host commands (2026-12-19, `cec4aac`)

Built as planned (items 11–18), with these choices:
- **Refusals.** `ProvisionRefused` gains a `details` list, printed under the message; the sensor commands use 15 codes. The broker maps them to 422 and the platform tenants route to none, since neither calls a sensor command.
- **The command line.** Sensor commands run without Keycloak (`runSensorCli`, `loadPlatformDbConfig`), with a flag table (required, optional, repeatable, one-of) and per-command hints. `sensor:list --json` prints the catalogue as JSON.
- **The grant test** sorts in JavaScript: `ORDER BY 1 COLLATE "C"` fails on an integer column.

### P3: the routes, the console and the dev fleet (2026-12-19, `9dc8703`)

Built as planned (items 19–26), with these choices and deviations:
- **Route schemas** carry no `$id`, so the OpenAPI snapshot gains no `def-0` component; it shows the two paths and four operations only. `DELETE …/sensor-kit` answers 204 with no body.
- **Retirement's event.** The retire route publishes `robot.sensors.changed` when the retirement trigger ended an attachment in the same transaction (`detach_reason = 'robot_retired'`, `detached_at = now()`).
- **Console test helper.** `apps/console/src/test/fake-api.ts` can answer a `null` body (a robot with no kit).
- **Dev fleet re-runs.** A kit this tenant already holds is reused; when its robot has no attachment and the kit is unattached, the script attaches it instead of skipping the robot, so a run interrupted between assigning and attaching completes on the next run. A kit held by another tenant is skipped with a message. `dev-fleet.sh`'s usage line names `--kits`.
- **The end-to-end spec** sets the theme through the account menu, since the stack stores the theme on the server, and sets it back to dark; it first detaches the spare kit if an earlier failed run left it attached.
- **Checks:** lint, typecheck and unit tests (api 442, shared 98, sensor-schema 42, console 101); console component tests 163; `test:db` 526; `check:docs`, `check:migrations`, `check:audit-migrations` and `check:workspaces` pass; on the stack, `fleet/sensor-kit.spec.ts` and `fleet/commands.spec.ts` pass (18 with the sign-in setup). `test:db` empties the dev catalogue; `pnpm catalogue:import` reloads it.

### P4: the backlog and the design record (2026-12-19)

Items 27 and 28: F-11 is `done` in the backlog, with UC-18 and UC-20, F-10 as a dependency, and the forward notes of Technical Plan §9 in F-12, F-15, F-18, F-28, F-29, F-37 and F-39.

### Drift fixes (2026-12-19)

A drift report on this design (three reviewers, one per phase) found no High findings. Every finding was resolved, in the code or in this design:
- **Code:**
  - a minor version may no longer remove anything under an `unconfirmed` pointer;
  - the freely changeable fields count only at their place, not as parameter names;
  - an import batch with two files for one ID is refused;
  - the schema ties `thermal`, `value` and `download` to their data kinds, requires every actuator field, and gives `outOfRange` the default `reject`;
  - the detach route fails instead of auditing an empty assignment ID;
  - the attach dialog shows an error notice when the pool cannot be read.
- **Tests:** the withdrawal's sequence check, attach with no session tenant, `tenant-not-found` and `tenant-not-active` from `sensor:assign`, the vendor copy, `not-found` for a retired robot, exactly one event on retirement, the whole thermal descriptor and the microphone's design value, the sensor kit query key, and the new fixtures.
- **Design corrected to match the code:** the schema limits and migration checks, the `runSensorCommand` contract, the retirement trigger's `detached_by`, a malformed `--member`, helper signatures, the CUJ 4 test location, the dev fleet's re-runs, the pool's single page, and ADR-0017's header line. ADR-0015's amendment, the package README and the backlog's F-11 bullets were corrected too.
- **CI fix (after the drift fixes):** the stack's status-latency test failed twice on screen 02. The robot page subscribed to its site after the test's one battery change had been sent, and a site's subscription reloaded only the fleet query, so the page kept the old state. A site reload now also reloads every robot's state and sensor kit, and the robot page's own fleet row, marked standalone (`reloadSites` in `LiveProvider.tsx`; F-10 design amended). The first version reloaded every fleet row, which re-read each of the scale test's 50 cards and broke its request budget; the fleet's card rows are now left to the fleet read. This was a race from F-10 that the slower CI runner exposed.
- **Kept as built:** the shell writes the sensor kit query key itself, like its other keys, rather than import a page module; a test checks it equals `sensorKitKey`.

--------------------------------------------------------------------------------

*Drafted with EGM*

## Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. 

- **Corrected: `luxonis.oak-camera`.** The launch descriptor is version 1.1 since F-12 P1 (F-12 RD6): a second output, `image` (`dataKind: image`, `format: jpeg`, `viewer: image`, cardinality 0..null), `/outputs/1` in `unconfirmed`, and the visual samples' `SOURCE.md` as a second source. §3's "all are 1.0" and its one-output listing describe version 1.0.
- **Corrected: column defaults.** The line under `sensor_descriptors` that gives an `added_at` defaulting to `clock_timestamp()` belongs to `sensor_platform_unit_members`. The tables are: `sensor_descriptors.loaded_at` defaults to `now()`; `sensor_platform_unit_members.added_at` defaults to `clock_timestamp()`, not the `now()` §4.1 gives.

## Note (2027-01-02, F-18b)

F-18b ([F-18b-poi-progress.md](F-18b-poi-progress.md), ADR-0063) takes up the POI states this design left to F-18. It does not add the `TASK_SKIPPED` / `CAPTURE_FAILED` event: manifest skipped entries already record a skipped task with its slot and reason, so the event moves to the native agent (F-33). The rule 6 gap on legacy robots (no skip record when a capture fails) moves to F-34, when shim robots upload. Skip inference at run close is not done: the platform never calls a POI Skipped from missing evidence; it shows Not started, Not captured or Progress unknown with the reason. Refusing to detach a sensor kit during a run, which the forward notes and the risk row give to F-18, is in F-18c.
