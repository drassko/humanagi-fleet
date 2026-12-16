# EDGE_CHANGES_GRAPH — nav stack: give maps and pose graphs a stable identity

**Audience:** the nav-stack team — whoever owns pose-graph authoring, mission authoring,
the meta sidecar writer, and `robot_navigator.proto`.
**Status:** **shipped on both sides.** The nav stack implemented the file header, the three
sidecar keys and `graph_id = 9`; the platform carries all three fields end to end and stores
them. Both §3.1 and §3.3 were confirmed — see the answers inline, and note that *neither
invariant held before the nav-stack fix*, which matters for reading historical data.
This change is **additive and non-blocking** — nothing breaks on an un-upgraded robot.
**Scope:** one new file header, three new sidecar keys, one new proto field. No field is
removed, renamed, or renumbered. No mission-file change is requested.

**Companion doc:** `EDGE_CHANGES.md` (mission names). Same conventions, same optionality
rules. Read §3 there if you have not — the "empty means no opinion" contract is identical.

---

## 1. Why

Every measurement the platform stores is tagged with a bare `node_id INT` and nothing else.
That integer is scoped to one pose-graph file, and node numbering restarts at 0 in every
graph. So `node_id = 7` means nothing on its own.

This is not hypothetical. It is in the platform database right now:

```
 mission                      | robot            | node_id | measurements
------------------------------+------------------+---------+--------------
 Klivanos 2 burst test        | burst-test-robot |       7 |           40
 no-such-mission-uuid-zzz     | verify-robot     |       7 |           11
```

Two different physical places, two different robots, one integer, no column that
distinguishes them.

Three consequences:

1. **Node names are lost.** Names live only inside the pose-graph JSON on the robot. The
   platform re-pulls that file on every sync, so the historical `node_id → name` mapping is
   overwritten. Re-generating last month's inspection report renders it against *today's*
   graph — wrong names on real inspection records.
2. **No graph-scoped query is possible.** "Show me every reading at node 7 of `route_a`"
   also returns node 7 of every other graph.
3. **The fleet cannot grow cleanly.** Adding robot #2 multiplies the ambiguity, and there is
   no migration path, because scope was never part of the key.

Node IDs are monotonic and never reused *within* a graph, so `(graph_id, node_id)` is a
permanently stable key. The only missing piece is graph identity — and the robot is the only
place that knows it.

### The hierarchy the platform is modelling

```
map        (the .pcd the LiDAR loads)
  └── pose graph   (the poses .json — node ids, names, xyz, neighbours)
       └── mission (a set of instructions referencing node ids in that graph)
            └── run → measurements at nodes
```

A map has many graphs. A graph has many missions. Node IDs are unique **within a graph**,
nowhere else.

## 2. What to change

### 2.1 Pose-graph file — add an identity header

This is the core ask. Everything else is secondary.

Today the pose-graph JSON is:

```json
{
  "graph": [
    { "id": 0, "name": "home", "neighbors": [1],
      "pose": { "x": -0.009, "y": -0.087, "z": -0.104,
                "q_w": 0.999, "q_x": 0.040, "q_y": 0.009, "q_z": -0.0003 } }
  ]
}
```

Add four sibling keys next to `graph`:

```json
{
  "graph_id":   "8f2a1c40-6b3e-4d19-9a77-0c51e2d4b8a1",
  "graph_name": "route_a",
  "map_id":     "3e91b7d2-5a44-4c08-b6f1-9d2e7a05c3fb",
  "map_name":   "Klivanos plant",
  "graph": [ … unchanged … ]
}
```

- `graph_id` / `map_id` — UUIDs you generate. See §3, which is the part that matters.
- `graph_name` / `map_name` — operator-facing labels. Free text, renameable at any time.
- The `graph` array itself is **completely unchanged** — no new keys on nodes, no
  reordering, no renumbering.

The platform's existing parser reads `.graph` and ignores unknown sibling keys, so a file
with this header is readable by both the current and the new platform.

### 2.2 Meta sidecar — add three keys

Each measurement written to the upload queue has a `*.meta.json` sidecar. Add three keys:

```json
{
  "run_id":        "550e8400-e29b-41d4-a716-446655440000",
  "robot_id":      "HGI-Go2W",
  "mission_id":    "f7e6d5c4-b3a2-4190-8765-43210fedcba9",
  "mission_name":  "Demo Inspection — Full Sweep",
  "node_id":       7,

  "map_id":        "3e91b7d2-5a44-4c08-b6f1-9d2e7a05c3fb",
  "graph_id":      "8f2a1c40-6b3e-4d19-9a77-0c51e2d4b8a1",
  "node_name":     "pump-station-inlet",

  "sensor_type":   "camera",
  "timestamp_ms":  1709654400123,
  "file_extension":"jpg",
  "pose": { "x": 2.5, "y": 1.3, "z": 0.0, "qx": 0.0, "qy": 0.0, "qz": 0.0, "qw": 1.0 }
}
```

Copy `map_id` / `graph_id` verbatim from the header of the graph the mission is running
against. `node_name` is that node's `name` **at capture time** — this is what makes a
reading self-describing even if the node is renamed later.

Everything else about the sidecar is unchanged, including the filename.

> ⚠️ Same constraint as before: the `{run_id}__{sensor}__{timestamp}.meta.json` filename is
> parsed positionally on `__`. Do not introduce a double underscore into any of those parts.

### 2.3 `RobotStatus` — add `graph_id`

In your `robot_navigator.proto`, message `RobotStatus` (the one carrying `mission_id = 4`):

```proto
message RobotStatus {
  …
  string mission_id = 4;

  // Operator-facing mission name — see EDGE_CHANGES.md §2.1.
  string mission_name = 8;

  // graph_id of the pose graph this run is navigating, verbatim from the
  // graph file header. Optional; empty means "no opinion" (see §3).
  string graph_id = 9;
  …
}
```

**Field number 9** is free in the current definition. If it is taken in your working copy,
any unused number works — `12`–`19`, `24`–`29`, `33`–`39`, `43`–`49` and `51`–`59` were also
free when this was written. The platform reads the field **by name**, so the number is your
choice. Never reuse a number that once meant something else.

`map_id` is deliberately **not** requested here — the platform derives it from `graph_id`
via the graph header. One authority per fact.

### 2.4 Mission files — no change requested

Mission files already carry both paths in the `relocate` step:

```json
{ "action": "relocate",
  "map_file":   "/home/unitree/map/demo_map.pcd",
  "graph_file": "/home/unitree/poses/demo_poses.json",
  "init_node_id": 0 }
```

That is enough. The platform follows `graph_file` to the pose file and reads the ID from its
header. Putting `graph_id` in the mission file as well would create a second place the ID
can drift out of sync, and there is no benefit. **Please do not add it.**

## 3. Semantics — please read, this is the part that matters

### 3.1 The one hard requirement: IDs are generated once and never regenerated

Generate `graph_id` when the graph is first created. Generate `map_id` when the map is first
created. **Persist both across every subsequent save.**

If your mapping or graph-editing tool rewrites the file wholesale, it must carry the header
through — or re-apply it on write. If an ID is regenerated on edit, the platform sees a brand
new graph, every historical measurement stays bound to the old one, and the graph's history
forks permanently. There is no platform-side recovery from that; it is the single failure
mode this whole design cannot absorb.

**Please confirm explicitly that your tooling can hold an ID stable across saves.** If it
cannot, tell us before implementing — the platform has a fallback, but we need to know.

> **Answered: yes, now — and no, before.** `slam_pose` rebuilt the pose file from a fresh JSON
> document containing only `graph`, destroying every sibling key on every save, and it runs on
> the web app's "Add Poses" flow (the common path). Any id written would have survived until
> the next capture session. It now writes back into the document it parsed and never
> regenerates an id that is present.
>
> **One row of the table above is conditional.** "Rename or move the **file**" holds for
> `graph_id`, and for `map_id` on any existing graph (each graph carries its own). But map
> identity falls back to a central registry (`<map_dir>/maps.json`) keyed by `.pcd` path, and
> renaming a `.pcd` orphans its entry — so a *brand-new* graph built on a renamed map before
> the registry self-repairs mints a second `map_id` for the same physical place. **Renaming a
> map means editing its `maps.json` entry.** Reported by the nav-stack team rather than left
> for us to discover.

| Action | `graph_id` | `map_id` |
|---|---|---|
| Rename a node | unchanged | unchanged |
| Move a node / re-record its pose | unchanged | unchanged |
| Add or delete nodes | unchanged | unchanged |
| Change neighbours / edges | unchanged | unchanged |
| Rename the graph (`graph_name`) | unchanged | unchanged |
| Rename or move the **file** | unchanged | unchanged |
| Re-save for any reason | unchanged | unchanged |
| Record a genuinely **new** graph over the same map | **new** | unchanged |
| **Re-map** the space (new `.pcd`) | **new** | **new** |

The last row is the one to get right. Coordinates are only comparable within one map, so a
re-map invalidates every graph built on the old one. New PCD → new `map_id` → new `graph_id`
for every graph rebuilt on it. Do not reuse the old IDs to "keep continuity" — the platform
keeps continuity through the `map_name`, and reused IDs would silently mix two coordinate
frames in the same chart.

### 3.2 Copying a graph to another robot

If two robots patrol the same route from the same map, **give them the same `graph_id`**.
That is the correct answer, not a collision: the platform will show both robots' readings at
`route_a / node 7` as the same physical location, which is what an operator expects.

Give them different IDs only if the graphs are genuinely different (recorded separately,
different node numbering).

### 3.3 Node IDs must stay monotonic and never be reused

The platform's primary key is `(graph_id, node_id)`. That is only stable if, within one
graph, a node ID is never re-assigned to a different physical location after deletion.

Our understanding is that your numbering is already monotonic and non-reusing. **Please
confirm.** If a node ID can ever be recycled, tell us — it changes the key design.

> **Answered: yes, now — and no, before.** `nextId` was reseeded at every launch as
> `max(existing id) + 1`. Deleting the highest-numbered node and running "Add Poses" handed
> that id to a different physical place. The counter is now persisted as `next_node_id` in the
> graph file and never rewinds.
>
> **Consequence for data we already hold.** Node ids captured before this fix are not
> guaranteed to be stable identity: within a single graph, one `node_id` may refer to two
> different physical locations at two different times. The nav-stack team confirms their
> largest production graph is already missing ids 9, 83 and 84, so deletions have happened
> there; nothing was recycled only because the top id happened to survive. We have no way to
> detect a past recycle after the fact — there is no record of the deletion. Treat pre-fix
> `node_id` as a weak label, not a key, and do not backfill identity onto historical rows on
> the assumption that it is stable.

### 3.4 Empty means "no opinion", never "no value"

Identical contract to `mission_name`:

- The platform treats an absent or empty `graph_id` / `map_id` / `node_name` as *"I don't
  know"* and keeps whatever it already has. It does **not** blank the stored value.
- **Never send a placeholder** — no `"unknown"`, no `"-"`, no `"0"`, no all-zero UUID. Send
  the real value or send nothing. A placeholder overwrites good data with junk.
- Sending the same values repeatedly is free — idempotent upsert, not append.
- `node_name` may be empty for unnamed nodes. That is normal and fine.

### 3.5 UUID format

Any RFC 4122 UUID string, lowercase, hyphenated:
`8f2a1c40-6b3e-4d19-9a77-0c51e2d4b8a1`. v4 (random) is fine. The platform stores these in
Postgres `UUID` columns, so a non-UUID value is rejected rather than coerced — unlike
`mission_id`, there is **no** string-folding fallback here.

## 4. Compatibility

| Combination | Result |
|---|---|
| New platform + old nav stack | Works. The three identity columns simply stay NULL — exactly as they are for every row today. Node 7 remains ambiguous across graphs until §2.1 lands; the platform does **not** currently derive a fallback identity from file paths (planned, see §5). |
| New platform + new nav stack | Works fully. Authoritative identity, names preserved per version, clean multi-robot. |
| Old platform + new nav stack | Works. The extra header keys are ignored by the current parser, the extra sidecar keys are ignored by the uploader, unknown proto fields are ignored by proto3. |

No ordering requirement, no maintenance window. The header, the sidecar keys, and the proto
field can each ship independently. Both sides have now shipped, so the live combination is
row 2 for upgraded robots, and row 1 for any robot still on older firmware or any graph whose
header has not been backfilled.

## 5. What the platform does

### Implemented today

The platform carries the three sidecar keys end to end and stores them. Nothing is built on
top of them yet. The nav-stack side is also implemented, so the fields now arrive populated
from upgraded robots on graphs that carry a header.

- **On the wire.** `edge_comms_agent` forwards `map_id`, `graph_id` and `node_name` from the
  sidecar into `SensorDataChunk` (fields 16–18), and reads `graph_id` off `RobotStatus` for
  its status log. They are **not** in the sidecar's required-field list, so sidecars written
  before this change keep uploading normally — see §7 step 2.
- **Stored.** The ingest worker validates and persists them onto `processing_jobs` and
  `vision_detections` (`map_id UUID`, `graph_id UUID`, `node_name VARCHAR`, all nullable). A
  malformed UUID is logged and stored as NULL rather than failing the insert, so a bad value
  can never strand an upload in a retry loop.

These columns read NULL for any capture from a robot on older firmware, or on a graph whose
header has not been backfilled. That is the correct and expected state, not a fault — see §4.

### Planned — not built, do not depend on it

Listed so the edge team knows it is on our side of the line, not theirs. None of it exists yet:

- **Graph archive.** Keeping every distinct graph version seen, with node names, positions and
  neighbours, so old reports render against the graph as it was at capture time. Today the
  gateway still replaces pose files on sync and keeps no history.
- **Run pinning.** Recording which graph version a run navigated, so a later graph edit cannot
  rewrite history.
- **Derived identity for old and un-upgraded data.** Minting a deterministic ID from
  `(robot, graph file path)` where no header is present. Today no fallback identity is derived
  at all — an absent header means NULL, full stop.
- **Provenance.** Recording whether an identity came from a sidecar, was resolved by the
  platform, or was set by an operator.

This does not change what is asked of the edge team, and it does not make the change blocking
in either direction — §2.1 is still the thing that fixes identity permanently.

## 6. Explicitly out of scope

- **Uploading `.pcd` map files.** The platform does not want the point cloud. `map_id` and
  `map_name` in the header are sufficient for grouping and filtering.
- **Changing mission files.** See §2.4.
- **Changing the `graph` array or node schema.** See §2.1.

## 7. How to verify your side

Both sides have shipped, so the round-trip below is now genuinely checkable end to end. The
archive/versioning check is marked *(needs §5 planned work)* — it still cannot pass, because
that work is on the platform side and is not built.

1. Run a mission with the header in place and let a measurement upload. On the platform, that
   file's `processing_jobs` row should carry your `graph_id` and `map_id` verbatim, and
   `node_name` as written:
   `SELECT node_id, node_name, graph_id, map_id FROM processing_jobs ORDER BY created_at DESC LIMIT 5;`
2. **The one that matters most:** upload a measurement whose sidecar has none of the three
   new keys. It must still upload successfully and land with the three columns NULL. Nothing
   in `rejected/` — that directory is terminal and never re-scanned.
3. Confirm §3.1: save the graph file several times through your normal tooling and check the
   `graph_id` is byte-identical every time. This is entirely verifiable on your side.
4. Build a second graph over the same map, containing its own node 7. Both graphs' node 7
   readings must be separable by `graph_id` on the rows from step 1.
5. *(needs §5 planned work)* Edit a node's name and sync again: two versions retrievable, and a
   report for a run from **before** the edit still showing the **old** name. This is the
   regression that motivated the change, and it needs the graph archive and run pinning first.
