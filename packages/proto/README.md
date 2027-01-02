# @humanagi/proto — the robot contract `humanagi.robot.v1`

This package holds the protobuf contract between robots and the platform: the `RobotLink` control stream and the `Ingest` upload stream. It is the normative copy of the robot rules that `robot-link` (F-08), the robot-side shim (F-41) and every v1 agent implement against. The decisions behind it are in [ADR-0041](../../docs/adr/0041-robot-protocol-v1-and-robot-side-shim.md); the design is [F-06](../../docs/designs/F-06-protobuf-contract.md).

| File | Holds |
| --- | --- |
| `humanagi/robot/v1/envelope.proto` | `Envelope`, and the authoritative table of body numbers |
| `humanagi/robot/v1/robot_link.proto` | `service RobotLink` |
| `humanagi/robot/v1/common.proto` | Shared enums: `AgentKind`, `CommandVerb`, `CommandEffect`, `MissionResult` |
| `humanagi/robot/v1/hello.proto` | `Hello`, `CommandCapability` |
| `humanagi/robot/v1/state.proto` | `StateSnapshot` and its parts |
| `humanagi/robot/v1/pose.proto` | `Pose` |
| `humanagi/robot/v1/events.proto` | `Event` |
| `humanagi/robot/v1/commands.proto` | `Command` and its verbs, `CommandAck`, `ClockProbe`, `ClockSample` |
| `humanagi/robot/v1/missions.proto` | `MissionInventory`, `RobotMissionFile` |
| `humanagi/robot/v1/delivery.proto` | F-18a: `MapRegistry`, `DeliveryOffer`, `DeliveryManifest`, `DeliveryFile`, `DeliveryAck` |
| `humanagi/robot/v1/routes.proto`, `guide.proto` | Placeholder messages owned by F-18, F-19 and F-27 |
| `humanagi/robot/v1/ingest.proto` | `service Ingest` (`Upload`, and F-18a's `Fetch`), `Chunk`, `ChunkAck`, `FetchRequest`, `FetchChunk` |

Commands, run from this folder:

```bash
pnpm exec buf lint
pnpm exec buf format --diff --exit-code
pnpm exec buf breaking --against '../../.git#branch=develop,subdir=packages/proto'
```

## Generated code

Generated code is never committed; it is rebuilt from the `.proto` files.

- **TypeScript** (`gen/ts`, exported by `src/index.ts`): `pnpm --filter @humanagi/proto generate`. It also runs on `pnpm install` and before `typecheck` and `test`. It uses `ts-proto` with gRPC services for `@grpc/grpc-js`; 64-bit integers are `bigint` and timestamps are `Date`.
- **Python** (`python/src`, imported as `humanagi.robot.v1`), from `python/`:

  ```bash
  uv sync --group robot --group dev
  uv run python generate.py
  uv run pytest
  ```

  The package `humanagi-robot-proto` targets Python 3.8 and 3.10 with protobuf 4.25.3 and grpcio 1.59.3, the robots' runtimes (ADR-0041).

- **The shared fixture** `fixtures/synthetic/hello-envelope.json` and `.bin` is read by both languages. After an intended change to `Hello` or `Envelope`, rewrite the `.bin` with `UPDATE_FIXTURES=1 pnpm --filter @humanagi/proto test` and commit it.

## Numbers

The body numbers of the `Envelope` are listed once, in the comment on `oneof body` in [`envelope.proto`](humanagi/robot/v1/envelope.proto). That comment is the single allocation table; do not copy it elsewhere. Numbers 30–39 are reserved by convention for the config path (map bundles, mission packages, temporary closures, signing key updates). Protobuf cannot reserve numbers inside a `oneof`, so nothing in the schema enforces this.

## The Envelope

- **`robot_id` and `tenant_id`** are required in `Hello`. On later messages over gRPC they may be empty, meaning "the connection's certificate identity". If present, they must match the certificate; a mismatch closes the stream. On MQTT (phase 2) they are required on every message.
- **`message_id`** is a UUID, required on every body except `Pose`.
- **`seq`** counts per direction and per connection. A connection runs from one `Hello` to the next. `Hello` is 1; the platform's first message is 1.
- **`sent_at`** is the sender's clock and only advisory.
- **`schema`** is `"humanagi.robot.v1"`, set in `Hello` only.

## Robot rules

Every v1 robot follows these rules. The simulated robot (`packages/robot-sim`) follows them, and its conformance scenarios test them.

1. **R1, order of checks for a command.** The robot checks, in this order, and answers with the first that applies:
   1. A command ID with a remembered final answer gets that answer.
   2. Form (`INVALID`): a malformed command, or a mission name with a path separator or an absolute path.
   3. Supported verb and target (`UNSUPPORTED`), including an unset or unknown verb (R11).
   4. Expiry (`EXPIRED`, `CLOCK_UNKNOWN`).
   5. Allowed in the current state (`NOT_ALLOWED_IN_STATE`).
   6. Mission name in the inventory (`UNKNOWN_MISSION`).
   7. Revision (`REVISION_MISMATCH`).
2. **R2, order on connect.** `Hello` within 5 s of connecting, then `ClockProbe`, `StateSnapshot`, `MissionInventory`, then (robots with `FEATURE_DELIVERY_V1`, F-18a) `MapRegistry`, then buffered events (R9) and live telemetry. Every reconnect starts the same way. `MapRegistry` is sent again whenever the robot's registry file changes.
3. **R3, `seq`.** Each direction counts from 1 on each connection.
4. **R4, expiry.** The robot rejects a command as `EXPIRED` when its age, estimated as in [Time](#time), exceeds `ttl_ms`, and as `CLOCK_UNKNOWN` when it has no accepted clock estimate yet. The platform may offer such a command again.
5. **R5, deduplication.** The robot remembers each command ID it gave a final answer to (`ACCEPTED`, `COMPLETED`, or any `REJECTED` except `CLOCK_UNKNOWN`), with its latest state, for that command's own `ttl_ms` plus 60 s. The period is counted from boot, so after a reboot every remembered ID is kept for a full period again. v1 agents persist this memory across restarts. A repeated ID gets the remembered answer and is never run again.
6. **R6, reset.** A `reset` whose revision differs from the currently latched `error_id` is rejected as `REVISION_MISMATCH`. The platform may offer a `reset` again within its time-to-live, like any command.
7. **R7, capabilities.** A command for an unsupported verb gets `REJECTED` / `UNSUPPORTED`; one not allowed in the current state gets `REJECTED` / `NOT_ALLOWED_IN_STATE`. The robot's refusal is the real guard; the console only reflects it.
8. **R8, missions.** A dispatch names a file from the robot's inventory, with the file's SHA-256 as its revision, and the platform's `run_id` for the new run. For a run started on the robot (a manual run, or one from the robot's web app), the robot creates a UUID `run_id`, reports it in `StateSnapshot` with `manual_run` = true for manual runs, and run-scoped commands use it as their revision.
9. **R9, robot-to-platform replay.** The robot keeps events across outages and reboots for 24 h and replays them oldest first after the `MissionInventory`. The platform deduplicates them on `event_id`. An event from before a reboot carries `age_ms` = 0 and `from_previous_boot` = true, and is ordered by its position in the replay. After a reconnect, the `StateSnapshot` (run ID, `mission_result` and error) is the authority; events add detail, not truth. The integrity of captured data is checked by `Ingest`, not by events.
10. **R10, one stream per robot.** If the same certificate opens a second stream, the newest wins and the platform closes the old one.
11. **R11, unknowns.** An unset or unknown verb, or a dispatch target the robot doesn't support (for example a route version), gets `REJECTED` / `UNSUPPORTED`. An unknown `Envelope` body is ignored and logged, on both sides. An unknown enum value is kept and shown as "unknown".
12. **R12, deliveries (F-18a).** The robot verifies a `DeliveryOffer`'s `signature` over its `manifest` bytes exactly as received, never over a re-encoding, with the key named by `key_id` (it holds at most two keys, from enrollment); then it parses the manifest. It refuses an offer for another robot (`WRONG_ROBOT`). It fetches each file it does not already hold with `Ingest.Fetch`, checks each file's size and SHA-256, and writes nothing before every file of the offer verifies. It answers each `delivery_id` once with `DeliveryAck` and answers a repeated offer with the same result. It never overwrites or deletes a file it did not write.

13. **R13, progress (F-18b).** `StateSnapshot.progress.reached_waypoints` / `total_waypoints` count navigate steps: reached and in the mission. A robot that counts every mission step instead (today's agent behind the shim, whose nav stack reports `mission_completed_nodes` / `mission_total_nodes`) sends them in the optional `completed_steps` (7) / `total_steps` (8) and leaves the waypoint fields at 0. Set means present, so an older robot's absence is told apart from 0; `robot-link` stores the step counts with unit `step` when `total_steps` is present, else the waypoint counts with unit `waypoint`, and a report of 0 of 0 as no progress. The platform is deployed before a shim that sends the step fields: an older `robot-link` ignores them and shows no counter.

**Revisions.** `Command.revision` names what the command applies to:

| Verb | Revision |
| --- | --- |
| dispatch | the mission file's SHA-256, lowercase hex. For a route dispatch (F-18a) the compiled mission names its graph file by a path carrying the first 12 hex characters of the graph's SHA-256, whose full hash the robot verified when it wrote the file, so the revision pins the graph too |
| pause, resume, skip POI, end mission | the `run_id` |
| reset | the latched `error_id` |
| stop request | empty: it applies to whatever the robot is doing |

**Acknowledgements.** Every verb is answered `ACCEPTED` (or `REJECTED` with a reason), then `COMPLETED`:

| Verb | `COMPLETED` when |
| --- | --- |
| dispatch | the run ends; `outcome` is the `MissionResult` |
| end mission | the robot is idle |
| stop request | the error is latched |
| reset | the error is cleared |
| pause, resume, skip POI | immediately |

**The platform side** (F-08's `robot-link` and `api` build it; [`docs/designs/F-08-robot-link.md`](../../docs/designs/F-08-robot-link.md)): the default time-to-live is 10 s, and 30 s for dispatch. `issued_at` is stamped by `api` from the install host's wall clock, which NTP adjusts by slewing only after boot. A command is offered again only until it expires, keeping its `command_id`, `issued_at` and `ttl_ms`. `robot-link` sends commands only after it has answered the connection's first `ClockProbe`. The console shows "not confirmed" when no acknowledgement arrives within the time-to-live plus 5 s.

## Time

Robots have no real-time clock and may not be synchronised, so a robot never compares the platform's wall-clock time with its own. It measures the offset by round trip:

1. **Probing.** The robot sends a `ClockProbe` holding its monotonic time `t0` in milliseconds. After `Hello` it probes every 1 s until one sample is accepted, for at most 20 tries, then every 5 s until one is accepted, then every 30 s.
2. **Answering.** `robot-link` answers immediately with a `ClockSample` that echoes `t0` and adds its current time `T`, from the clock that stamps `Command.issued_at`.
3. **Measuring.** When the sample arrives at the robot's monotonic time `t1`: `rtt = t1 − t0`. The sample is accepted while `rtt / 2` is under 10 s, the shortest time-to-live. `offset = T − (t0 + t1) / 2`, with an uncertainty of `rtt / 2`.
4. **Choosing.** The robot uses the accepted sample with the smallest `rtt` from the last 5 minutes on the current connection. Estimates are discarded on reconnect.
5. **Judging a command.** `age = (receive time + offset) − issued_at − rtt / 2`. Subtracting the uncertainty favours the command: it is rejected only when it is certainly older than its time-to-live.
6. **No estimate.** A command arriving before the first accepted sample on a connection, or when no sample in the 5-minute window was accepted, is rejected as `CLOCK_UNKNOWN`, and the robot probes every 1 s again. `CLOCK_UNKNOWN` is never remembered (R5), so a re-offer is judged afresh.

**Worked example.** The probe is sent at `t0` = 1,000 ms and answered with `T` = 50,000 ms; it arrives at `t1` = 1,200 ms. So `rtt` = 200 ms and `offset` = 50,000 − 1,100 = 48,900 ms. A stop request with `issued_at` = 10,000 arrives at the robot's 2,000 ms. Its age is (2,000 + 48,900) − 10,000 − 100 = 40,800 ms, over its 10 s time-to-live, so it is rejected as `EXPIRED`.

The robot-to-platform direction carries `age_ms` (how old a state, pose or event was when sent, on the robot's monotonic clock) instead of absolute times.

## Lineage

ADR-0041 checks every v1 message against today's Edge Comms Agent and nav stack messages in [`docs/inputs/`](../../docs/inputs/). Messages are carried over where they are clean, and replaced, with the reason recorded here, where they fail the check.

| v1 message | Source | Lineage | Reason |
| --- | --- | --- | --- |
| `Hello` | `navigation.v1.Hello` | Extended | Kept for conformance with the inputs; today's agent never sends the `Envelope` |
| `StateSnapshot` | `navigation.v1.NavigationStatus`, `robot.navigator.v1.RobotStatus` | Replaced | Drops the map identity, error reason, pause and maintenance; `IDLE = 0` and an `EMERGENCY_STOP` state that differ from the activity set; repeats `robot_id` and `timestamp` from the `Envelope` |
| `Pose` | `navigation.v1.Pose`, `ingest.v1.Pose`, `robot.navigator.v1.Pose` | Replaced | Three shapes that differ (`float` vs `double`, `q_x` vs `qx`); none carries a map version, a time or a confidence; an unknown position is encoded as the origin |
| `Event` | none | New | Today's agent has no point-reached or capture-done event |
| `MissionInventory`, `RobotMissionFile` | `mission.sync.v1.SyncedFile` | Replaced | Carries whole files of up to 32 MiB on the control stream; v1 carries name, size and SHA-256 only |
| `Command` and its verbs | `navigation.v1.PlatformCommand` | Replaced | No deduplicated command ID, only a relative time-to-live, no revision, an emergency-stop command that runs even when late, and a clock sample mixed in with the commands |
| `CommandAck` | `navigation.v1.CommandResult` | Replaced | A single `success` flag cannot express accepted, rejected with a reason, or completed |
| `ClockProbe`, `ClockSample` | `navigation.v1.Tick`, `PlatformCommand.issued_at_ms` | Replaced | A one-way estimate cannot detect a delay shared by a sample and a command |
| `MissionResult` (enum) | `robot.navigator.v1.MissionResult` | Imported unchanged | Names and numbers kept, so a v1 agent copies the nav stack's value directly. Checked against the A2-W nav stack only |
| `Ingest.Upload`, `Chunk`, `ChunkAck` | `ingest.v1.DataUploadService` | Replaced | CLAUDE.md §11 fixes `Chunk`'s numbers, which conflict with `SensorDataChunk`'s; the old checksum is a hex string, chunks are 5 MiB, and there is no "verified" answer |
| `Route`, `RouteVersionRef`, `RoutePatch`, `RouteDeviation`, `ResolveRequest`, `ResolveResult` | none | New placeholders | Owned by F-18, F-19 and F-27 |

**`Hello`, field by field** (from `navigation.v1.Hello` in `docs/inputs/edge-comms-agent/proto/navigation_service.proto`):

| No. | `navigation.v1.Hello` | v1 `Hello` |
| --- | --- | --- |
| 1 | `string robot_id` | reserved, number and name; identity comes from the certificate |
| 2 | `string agent_version` | `string agent_version`, unchanged |
| 3 | — | `AgentKind agent_kind` (new) |
| 4 | — | `string nav_build` (new) |
| 5 | — | `string robot_model_code` (new) |
| 6 | — | `repeated CommandCapability supported_commands` (new) |

**`MissionResult`, value by value** (from `robot.navigator.v1.MissionResult` in `docs/inputs/edge-navigation/proto/robot_navigator.proto`): every value is kept with its name and number.

| No. | Value |
| --- | --- |
| 0 | `MISSION_RESULT_UNSPECIFIED` |
| 1 | `MISSION_RESULT_DONE` |
| 2 | `MISSION_RESULT_DONE_CHARGING` |
| 3 | `MISSION_RESULT_DONE_CHARGE_FAILED` |
| 4 | `MISSION_RESULT_CANCELLED` |
| 5 | `MISSION_RESULT_FAILED_PREPARE` |
| 6 | `MISSION_RESULT_FAILED_RELOCATE` |
| 7 | `MISSION_RESULT_FAILED_NAVIGATION` |
| 8 | `MISSION_RESULT_FAILED_FINISH` |

Field-level translation for the replaced messages belongs to the shim's design (F-41).

## Encoding

A SHA-256 is 32 raw bytes in `RobotMissionFile.sha256`, `Chunk.sha256` and `Chunk.file_sha256`. In `Command.revision` the same hash is 64 lowercase hexadecimal characters. Convert with the hex encoding of the 32 bytes; never compare a hex string with raw bytes.

## Size bounds

Every body F-06 defines stays under 64 KiB, below AWS IoT Core's 128 KB MQTT message limit, the smallest common broker limit (phase 2 carries the same `Envelope` over MQTT).

| Field | Limit |
| --- | --- |
| `MissionInventory.files` | 200 entries |
| `RobotMissionFile.name`, `DispatchCommand.robot_mission_name` | 128 bytes, a basename |
| `Hello.supported_commands` | 32 entries |
| `ErrorInfo.message`, `CommandAck.detail` | 512 bytes |
| Stop, skip and event reasons, `Event.node_name`, `StateSnapshot.maintenance_reason` | 256 bytes |
| `agent_version`, `nav_build`, `robot_model_code`, `graph_id`, every ID | 64 bytes |
| `Hello.features` (F-18a) | 16 entries |
| `Hello.signing_key_ids`, and `DeliveryOffer.key_id` (F-18a) | 2 entries; 16 lowercase hex characters each |
| `MapRegistry.entries` (F-18a) | 64 entries; `map_id`, `pcd_file`, `pcd_dir` 256 bytes each |
| `DeliveryOffer.manifest` (F-18a) | 2 KiB; `DeliveryManifest.files` 4 entries (headroom for F-15c's bundles); `DeliveryFile.name` 128 bytes, a basename; `DeliveryFile.size` 4 MiB |

`StateSnapshot.link` (F-08, field 15) adds at most 10 bytes on the wire: `LinkInfo` holds an enum and one `uint32`. A robot that does not know its link leaves it unset; a snapshot from software that predates the field decodes with `link` unset (`fixtures/synthetic/state-snapshot-v1-without-link.bin`).

With more than 200 mission files, the robot sends the first 200 and sets `MissionInventory.truncated`; a dispatch naming a file beyond them is answered `UNKNOWN_MISSION`. Protobuf cannot enforce string limits, so they are checked by a test that encodes every message at these maximums. A body owned by a later item must state its own bound.

## Uploads

Design: [`docs/designs/F-12-upload-integrity.md`](../../docs/designs/F-12-upload-integrity.md) §2–§4.

- A file is identified by (tenant, robot, `run_id`, `file_id`); the tenant and robot come from the client certificate. `run_id` is a lower-case UUID. `Chunk` fields 1–6 are fixed by CLAUDE.md §11.
- **Manifest first.** Before uploading a data file, the robot uploads a run manifest that lists it: a JSON file (schema `humanagi.run-manifest.v1`, `packages/shared/src/manifest/`) sent as a file whose `file_id` is `manifest.` plus a suffix unique in the run, preferably the first 16 hex characters of the manifest's own SHA-256. The first accepted manifest creates the run. Manifests are append-only: each one repeats every accepted entry unchanged and may add entries, `lost` and `skipped` entries, or `final: true`.
- **Chunks** are 1 byte to 1 MiB. `file_sha256` and `file_size` are required on the last chunk and may be sent on any chunk.
- Each chunk is answered `RECEIVED` once it is durably stored, or `REJECTED` with a `ChunkRejectReason`. The last chunk is answered `VERIFIED` after the assembled file has been read back in full and its SHA-256 checked.
- Any chunk of a file that is already verified is answered `VERIFIED` at once, without storing it again, even if the hash it carries differs (the platform holds the bytes the manifest listed).
- A robot resumes from the highest `RECEIVED` index it was told about; `OUT_OF_ORDER` carries the index to resume from in `ChunkAck.index`. A new stream for a file supersedes any older one, which is closed with gRPC `ABORTED`. The robot deletes a file only after `VERIFIED` (CLAUDE.md §2 rule 9).
- Streams are closed with `UNAVAILABLE` during a platform outage and `UNAUTHENTICATED` when the robot's certificate stops being current. Neither is a refusal: the robot keeps the file and retries later.

What the robot does on each `ChunkRejectReason`:

| #   | Reason                  | The robot                                                                                                                      |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | `CHUNK_SHA256_MISMATCH` | Re-sends the chunk at once                                                                                                     |
| 2   | `FILE_SHA256_MISMATCH`  | Re-reads the file and re-sends from chunk 0, once; if refused again, lists it as `lost`                                        |
| 3   | `FILE_SHA256_CONFLICT`  | Never retries the file; lists it as `lost` in its next manifest                                                                |
| 4   | `OUT_OF_ORDER`          | Resumes at `ChunkAck.index`                                                                                                    |
| 5   | `TOO_LARGE`             | Data file: never retries; lists it as `lost`. Manifest: the run reached 1,000 file entries; what the robot does next is F-34's |
| 6   | `UNKNOWN_RUN`           | Sends the run's manifest first, then retries                                                                                   |
| 7   | `STORAGE_ERROR`         | Retries with backoff from `ChunkAck.index` (0 after a reset)                                                                   |
| 8   | `MANIFEST_INVALID`      | Never retries those bytes; reports a software fault; keeps the run's files                                                     |
| 9   | `MANIFEST_CONFLICT`     | As for 8                                                                                                                       |
| 10  | `NOT_LISTED`            | Sends a manifest listing the file, then retries; drops it if it listed it as `lost`                                            |
| 11  | `SENSOR_NOT_ATTACHED`   | Retries with backoff (minutes); a person attaches the kit or fixes the robot's configuration                                   |

The platform shows every refusal except 1, 4 and 7 on the robot's page. It clears one when the file it names is `VERIFIED`, when any manifest of its run is accepted (for a manifest's refusal, a resent duplicate too), or when its run ends, and after 30 days. The robot does nothing for this.

## Deliveries (F-18a)

Design: [`docs/designs/F-18a-mission-dispatch.md`](../../docs/designs/F-18a-mission-dispatch.md) §2–§5; ADR-0062.

- The platform sends `DeliveryOffer` (Envelope field 30) only to a robot whose `Hello` lists `FEATURE_DELIVERY_V1`. The offer carries no file contents: the robot pulls each file with `Ingest.Fetch`, on the ingest port over its mutual TLS, by the delivery ID and the file's SHA-256.
- The signing key is Ed25519. `key_id` is the first 16 hex characters of the SHA-256 of the raw 32-byte public key. Keys reach the robot only in its enrollment answer.
- `Fetch` serves a file only while the calling robot has an open delivery naming that hash; chunks are up to 1 MiB, each with its SHA-256, from `from_index` (the F-18a shim always asks from 0). Refusals are plain gRPC status codes with the reason as the message: `NOT_FOUND` "not_offered", `FAILED_PRECONDITION` "delivery_closed", `OUT_OF_RANGE` "bad_index".
- The robot answers with `DeliveryAck` (field 31): `WRITTEN` once every file is verified, written and listed in its inventory, or `REJECTED` with a reason. A delivery the robot has not answered within its deadline (120 s) fails its run on the platform.
- `MapRegistry` (field 18) reports the robot's point clouds; the platform writes the path into the compiled mission's `relocate` step.

## The freeze rule

- **Until the tag `robot-proto-v1-frozen` exists,** a breaking change passes CI only when one commit both contains `[proto-breaking-approved]` in its message and changes `docs/adr/0041-*.md`. The CI gate (`tools/proto_breaking_gate.py`) checks both, and only then skips `buf breaking`.
- **The tag is set** at the first connection of a v1 agent or the shim to a non-dev install (F-42, the field cutover of the shim; ADR-0041), or at the first customer install release (F-29), whichever comes first. A GitHub tag ruleset protects it.
- **After the tag,** CI runs `buf breaking` against both the previous commit and the tag, with no exceptions. A breaking change then needs a new major version, `humanagi.robot.v2` (CLAUDE.md §2 rule 18).

## Do not

- Do not reuse, renumber or retype a field, enum value or body number. Remove a field only by `reserved`, number and name.
- Do not put file contents on the control stream; files travel on `Ingest.Upload` and, platform to robot, `Ingest.Fetch` (CLAUDE.md §2 rule 20).
- Do not trust `Envelope.robot_id` or `tenant_id` over the client certificate.
- Do not compare `Command.issued_at` with a robot's own clock; use the round-trip estimate.
- Do not use body numbers 30–39 for anything but the config path.
- Do not add an import that the import graph of the F-06 design does not list; moving a type between files later is a breaking change.
