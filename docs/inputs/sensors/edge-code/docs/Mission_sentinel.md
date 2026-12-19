# File Output Spec — the mission artifact queue

What the nav stack produces at the end of a mission, and what the Edge Comms Agent expects to find.

**Provenance.** The contract itself is the platform team's (`NAV_CONTRACT_ANSWERS.md` §G). Every
claim about what *we* write is cited to `edge_navigation/src/mission/mission_command_impl.cpp`, which
is the only C++ writer. Corrected 2026-08-27; earlier versions of this document were wrong about the
required-field set, the microphone metadata, the queue directory, and gimbal and thermal outputs.

The agent watches a queue directory for **one** thing: **sensor file pairs** — a data file plus a
`.meta.json` sidecar, one pair per sensor reading. Its upload glob is `*.meta.json`.

There is no longer a completion sentinel. `MISSION_COMPLETE__{run_id}` was written until Phase 3 and
is described in §1 below for anyone reading an older queue directory or an older copy of this
document.

---

## Directory layout

**Deployed base:** `/home/unitree/edge/edge_comms_agent/queue/pending`
(`edge_navigation/config/navigation_config.json:87`).

The compiled-in fallback is `/var/edge-comms/queue/pending`
(`src/navigation/config.cpp:429-432`) — it applies only if the key is absent from the config, which
on the robot it is not. Note that both values already point *at* `pending/`; there is no separate
`pending` component appended by the writer.

```
<queue_base_dir>/
├── {run_id}__{sensor_type}__{timestamp_ms}.jpg       ← data file
├── {run_id}__{sensor_type}__{timestamp_ms}.meta.json ← sidecar
├── {run_id}__{sensor_type}__{timestamp_ms}.wav
├── {run_id}__{sensor_type}__{timestamp_ms}.meta.json
└── ...
```

> **Two writers, one directory.** `edge_navigation/vision_stack/edge_emitter.py:78-114` writes the
> **same filename grammar and the same envelope into the same directory**, from Python, with
> stringified metadata values and no burst keys. An ingest implementer reading only this document
> will not expect the Python variant. See `docs/THERMAL_SIDECAR_FORMAT.md`.

---

## 1. Sentinel file — removed in Phase 3

**We no longer write one.** `MissionOrchestrator::writeSentinel()` and its call gate are deleted;
`grep MISSION_COMPLETE` over the tree returns this section and nothing else.

The platform's answer (`NAV_CONTRACT_ANSWERS.md` §L1) is unambiguous and is what settled it:

> *"stop writing the sentinel immediately. No deprecation window needed. We never read it. Our upload
> glob is `*.meta.json`, which `MISSION_COMPLETE__{run_id}` does not match."*

So the file was never a completion signal to anything — the agent's flush is driven by the sidecars
themselves, not by a marker. **Nothing downstream needs a "run finished" event from us**; if a future
consumer does, it has to be designed against §G rather than resurrected from here.

For reference, what used to be written: an empty file named
`MISSION_COMPLETE__{run_id}` in `<queue_base_dir>`, after all sensor files, on any run whose step
loop reached the end — which included some `FAILED_NAVIGATION` runs, since a skipped navigate home
still leaves every capture worth uploading.

This deletion also closed DRIFT #14: the sentinel was the last artifact still written with a plain
`ofstream`, and Phase 2 deliberately left it non-atomic rather than harden a file already scheduled
to go.

---

## 2. Data file

**Filename pattern:** `{run_id}__{sensor_type}__{timestamp_ms}.{ext}`

```
550e8400-e29b-41d4-a716-446655440000__thermal_camera__1709654400123.tiff
```

| Field | Values |
|---|---|
| `sensor_type` | The authority is `edge_navigation/config/sensors.json`, not this document. In shipped missions: `thermal_camera`, `sound_imager`, `luxonis_camera`, `realsense`, `microphone`, `gimbal`, and the `wait` pseudo-sensor. The vision stack additionally emits `violation_detection`, `camera` and `camera_recording` (`vision_stack/inspection_session.py:48-50`), **none of which appears in `sensors.json`** |
| `timestamp_ms` | Unix epoch milliseconds (UTC), plain integer string |
| `ext` | Resolved from `sensors.json` via `Config::getSensorFileExtension`; unknown types fall back to `"bin"` (`src/navigation/config.cpp:349`). Must match `file_extension` in the sidecar |

**Gimbal produces no files at all.** Not a data file, not a sidecar. `MeasureCommand` positions the
gimbal and `continue`s (`src/mission/mission_command_impl.cpp:1171`) before either is written.
`producesDataFile()` is already `false` for it. (Removing `gimbal` from `sensors.json` is Phase 3.)

**`luxonis_camera` produces no files from this path either** — it drives the vision stack's HTTP
service, which owns its own artifacts and sidecars (`mission_command_impl.cpp:1175-1177`).

**Thermal emits two files per capture**, not three: the radiometric `.tiff` and its `.meta.json`.
**No thumbnail is ever written.** `_thumb` and `thumb_file` appear nowhere in the source tree.

---

## 3. Sidecar metadata file (`.meta.json`)

Same stem as the data file, with `.meta.json` in place of the extension.
Written by `MeasureCommand::writeSidecar` (`src/mission/mission_command_impl.cpp:644-786`).

### Always present

```json
{
    "run_id":         "550e8400-e29b-41d4-a716-446655440000",
    "robot_id":       "a2_w_despoinis",
    "mission_id":     "factory-inspection-v2",
    "node_id":        5,
    "sensor_type":    "thermal_camera",
    "timestamp_ms":   1709654400123,
    "file_extension": "tiff",
    "metadata":       { }
}
```

`run_id`, `robot_id`, `mission_id`, `node_id`, `sensor_type`, `timestamp_ms` and `file_extension` are
written unconditionally (`:765-798`). `metadata` is always present, possibly as an empty object
(`:859,880`).

`robot_id` is the config's `robot_name`, through `Config::getRobotId()` (`"unnamed-robot"` when
the name is absent or empty) — the per-robot UUID was retired from the shipped config in Phase 7. The platform validates it and then **discards
it** — their canonical identity is the agent's `ROBOT_ID` (§E1, §E2). It is still in their required
set, so keep writing it.

### Written only when known — the key is **absent** otherwise

This is the "omit, never placeholder" rule, and it is honoured at every site:

| Key | Condition | Line |
|---|---|---|
| `mission_name` | mission file has one | `:771-773` |
| `map_id` | graph carries an identity header | `:784-786` |
| `graph_id` | ditto | `:787-789` |
| `node_name` | the node is named | `:791-795` |
| `pose` | SLAM has a pose right now | `:801-809` |

**`pose` is not required.** The platform confirmed this directly (§G3): *"we want omission, and we
will store NULL rather than identity."* A capture taken without a SLAM fix yields a sidecar with no
`pose` key and that is correct behaviour, not data loss.

> Their agent currently defeats it: their agent's `upload_worker.py` (`:210-217`, not in this repository) defaults a missing pose to
> `(0, 0, 0, qw = 1.0)` before sending, so a capture with no fix is indistinguishable from one at the
> map origin by the time it reaches ingest. **That is theirs to fix** (§G3, §14.11) and they have it
> scheduled. Nothing changes on our side: keep omitting the key.

An empty `mission_name` means *"no opinion"* downstream and the platform keeps the label it already
holds for that `mission_id`. Never emit `"unknown"`, `"-"` or `"mission"` — that overwrites a good
label with junk. Renaming a mission does not change its `mission_id`.

`map_id` and `graph_id` disambiguate `node_id`: numbering restarts at 0 in every graph file, so a
bare `node_id` names different physical places across graphs. **None of the ten shipped graph files
carries an identity header yet**, so both keys are absent in practice today; running
`scripts/backfill_graph_identity.py` is the fix and is a Phase 2 item.

### `metadata` — sensor-specific

**Microphone** (`mission_command_impl.cpp:703-713`) — every value below is a **hardcoded literal**
matching the fixed `arecord` command. `duration_seconds` is **not** the mission's
`duration_seconds`: that field is parsed, validated as mandatory (`src/mission/mission_config.cpp:214-217`)
and then thrown away, because `MicrophoneSensor` records with its constructor defaults
(`src/sensors/microphone_sensor.cpp:44`). **Every recording is 15 s at 384 kHz regardless of what the
mission asked for.**

```json
"metadata": {
    "duration_seconds": 15.0,
    "sample_rate_hz":   384000,
    "num_channels":     1,
    "bit_depth":        16,
    "format":           "WAV",
    "codec":            "PCM",
    "file_size_bytes":  11520044
}
```

**Thermal** carries per-capture stats plus five burst-grouping keys. The burst keys are **strings**
while the stats are numbers, deliberately — see `docs/THERMAL_SIDECAR_FORMAT.md`, which is the
authority for that sensor.

**Everything else** gets `"metadata": {}` (`:860`).

**Gimbal has no metadata shape**, because gimbal writes no sidecar. A `pan_deg`/`tilt_deg` object is
never produced.

---

## 4. `node_id`

An integer identifying the waypoint node in the mission graph where the measurement was taken. It is
database metadata; it does not appear in the S3 path, and the agent passes it through unchanged.

`-1` is the unknown sentinel on the C++ side. Note the vision stack uses **`0`** for its
node-spanning raw recording (`vision_stack/inspection_session.py:456-457`), and `0` is also a valid
node id — two unknown-sentinels share one envelope.

---

## 5. Timing requirement

Write order:

1. Each data file → queue dir
2. Its `.meta.json` sidecar → queue dir, **after** the data file it describes

The agent polls the queue directory and uploads each `*.meta.json` pair as it appears. There is no
batch boundary and no end-of-run marker: a sidecar written later for the same `run_id` is picked up
on a later scan like any other. Rule 3 above is what makes this safe — the sidecar is the trigger, so
it must never appear before its data file is complete.

> **Both writers are atomic.** The C++ sidecar goes through `core::writeFileAtomic`
> (`include/core/atomic_write.hpp`) — temp file in the same directory, `fsync`, `rename(2)` — as the
> Python emitter already did (`vision_stack/edge_emitter.py:72-124`). A reader never observes a
> partial `.meta.json`, which matters because a torn read is a **permanent, terminal rejection** on
> the platform side: the file moves to `rejected/` and is never rescanned. Closed in Phase 2.

> **Both writers refuse `__` in a filename component.** A fourth `__`-separated part is **invisible**
> rather than rejected: the enumerator skips it, and the file sits in `pending/` forever re-erroring
> on every scan. `edge_emitter.py:64-70` always refused; the C++ writer now refuses at both
> prefix-construction sites and warns at mission load. It never rewrites or sanitises a component —
> `sound_imager` depends on the substring after the last `__`. Closed in Phase 2.

---

## 6. Example — one waypoint, two sensors

```
<queue_base_dir>/
├── abc-123__realsense__1709654400000.jpg
├── abc-123__realsense__1709654400000.meta.json
├── abc-123__microphone__1709654401000.wav
└── abc-123__microphone__1709654401000.meta.json
```

Sidecar for the realsense capture, on a robot whose graph has no identity header and whose node 3 is
unnamed — note which keys are simply absent:

```json
{
    "run_id":         "abc-123",
    "robot_id":       "a2_w_despoinis",
    "mission_id":     "factory-inspection-v2",
    "mission_name":   "Factory Inspection v2",
    "node_id":        3,
    "sensor_type":    "realsense",
    "timestamp_ms":   1709654400000,
    "file_extension": "jpg",
    "pose":           {"x": 1.0, "y": 0.5, "z": 0.0, "qx": 0.0, "qy": 0.0, "qz": 0.0, "qw": 1.0},
    "metadata":       {}
}
```

---

## Related

- `docs/THERMAL_SIDECAR_FORMAT.md` — the thermal sensor's envelope in full, and the Python writer
- `docs/ARCHITECTURE.md` §11 — the queue in the context of the rest of the system
- `NAV_CONTRACT_ANSWERS.md` §G — the platform's side of this contract
