# F-06 Protobuf contract and simulated robot

*   **Author:** Dragan Stankovski
*   **Status:** Done (built in three phases; CI green 2026-12-16)
*   **Date:** 2026-12-16
*   **Backlog item:** F-06 (Full), [`docs/backlog.md`](../backlog.md), milestone M2
*   **Implements:** [CLAUDE.md](../../CLAUDE.md) §7 (Robot Link, the `Envelope`), §11 (`Ingest.Upload`) and §16; decisions D-03 (the robot opens the connection), D-04 (gRPC now, MQTT later, same envelope) and D-06 (command semantics); [ADR-0029](../adr/0029-robot-protocol-precedence.md), checked here against the inputs; [ADR-0027](../adr/0027-per-install-robot-ca-and-platform-keys.md) (robot identity)
*   **Source decisions:** [`RFC-F-06-robot-protocol.md`](RFC-F-06-robot-protocol.md): the brainstorm, its Goldfish review and the author's answers. The design review then changed some of them, as recorded in [Review changes](#review-changes) at the end.
*   **Inputs** (numbered as in [`docs/inputs/README.md`](../inputs/README.md)):
    *   **Input 1:** today's agent's source, in [`edge-comms-agent/`](../inputs/edge-comms-agent/SOURCE.md).
    *   **Input 2:** its protos, in [`edge-comms-agent/proto/`](../inputs/edge-comms-agent/proto/).
    *   **Input 3:** robot versions, in [`robots/versions.md`](../inputs/robots/versions.md).
    *   **Unnumbered:** the nav stack contract, in [`edge-navigation/`](../inputs/edge-navigation/SOURCE.md).
*   **New:**
    *   ADR-0041, which supersedes ADR-0029;
    *   backlog item F-41, "Robot-side shim for today's agent".
*   **Modifies:**
    *   CLAUDE.md §4, §7, §11 and §17, and the [architecture document](../architecture/architecture-design.md), identically;
    *   [ADR-0027](../adr/0027-per-install-robot-ca-and-platform-keys.md) (server certificates), [ADR-0006](../adr/0006-command-semantics-and-stop-request.md) (default expiries), and ADR-0029's status;
    *   the F-06 and F-08 backlog entries.

--------------------------------------------------------------------------------

## Terms

The inputs and this platform use the same words for different things. This design uses only the terms in this table.

| Term | Meaning |
| --- | --- |
| **Rule N** | CLAUDE.md §2 rule N. ADR-0029's own numbered list is written "ADR-0029 item N" |
| **Rn** | Robot rule n of Technical Plan §4 (R1–R11) |
| **Technical Plan §N** | A section of this design. "CLAUDE.md §N" is a section of CLAUDE.md |
| **v1** | The `humanagi.robot.v1` protobuf package this design defines |
| **Today's agent** | The existing Edge Comms Agent (input 1), at commit `9ab8e6f`. It speaks `navigation.v1` and `ingest.v1` to the pilot platform. It runs on the Go2-W and the A2-W |
| **Pilot platform** | The team's existing platform (`Human-AGI/humanagi-platform`), which today's agent connects to |
| **Nav stack** | The robot's navigation software, which serves `robot.navigator.v1` on loopback. Today's agent is its client |
| **Shim (F-41)** | A new process on the robot, built in backlog item F-41. It speaks `navigation.v1` to today's agent and v1 to the platform, using the robot's own certificate. It is not part of F-06 |
| **v1 agent** | Robot software that speaks v1 directly: the upgraded agent (F-33) or the shim |
| **Robot ID** | The platform's ID for a robot record. It appears in the certificate's URI SAN, and may appear in the `Envelope`. If the `Envelope` names a different robot or tenant, the stream is closed |
| **Legacy name** | Today's `ROBOT_ID` value (`HGI-Go2W`, `HGI-A2W`). It is stored on the robot record at registration (F-07) and never used to authenticate |
| **Supported commands** | The commands a robot's software can carry out at all, declared in `Hello` |
| **Allowed commands** | The commands the robot accepts in its current state, reported in each `StateSnapshot` |
| **Stop request** | The `stop_request` command. On today's nav stack it halts navigation in software and latches an error that needs a reset. It is not an emergency stop (rule 3). Today's nav stack and agent call it `EmergencyStop` |
| **End mission** | The `end_mission` command. It ends the run and returns to the mission's home node. It docks only if the mission file declares that the robot parks on a charger at the end ("the mission parks"). It is not "Return to dock", which is reserved for a later command |
| **Reset** | Clearing a latched error after an operator confirms the area is safe (rule 7). It is unrelated to the pilot console's "Reset identity" |
| **Robot mission file** | A mission file the robot's web app wrote. It is identified by its name and its SHA-256 |
| **Placeholder message** | An empty v1 message whose comment names the backlog item that will fill it |
| **Read-back** | `ingest` reading a stored file back from object storage and checking its SHA-256 before answering `VERIFIED` (rule 9) |

## Overview

F-06 defines how robots and the platform talk:
*   it writes the `humanagi.robot.v1` protobuf contract in `packages/proto`;
*   it generates TypeScript and Python code from it;
*   it gives the platform a simulated robot to test against before any real robot connects.

Everything in M2 builds on this contract:
*   F-07 issues the robot certificates it authenticates with.
*   F-08's `robot-link` serves `RobotLink.Connect`.
*   F-12's `ingest` serves `Ingest.Upload`.
*   The shim (F-41) and the upgraded agent (F-33) speak it on the robot.

**Today**, `packages/proto` holds only `buf.yaml` and `placeholder.proto`. CI's `proto` job runs `buf lint` with `breaking: false`.

**Rule 18** allows only additive changes within a version. v1 is frozen when the tag `robot-proto-v1-frozen` is set: at the first connection of a v1 agent or the shim to a non-dev install (one made with `humanagi install`), or at the first customer install release (F-29), whichever comes first. Until then, a breaking change is possible but needs an explicit, recorded approval (Technical Plan §6). `Envelope` fields 1–6 and bodies 10–15 and 20–24 are fixed by ADR-0029 and never change, even before the freeze.

## The Problem

ADR-0029 decided that the existing robot software's messages should fill the new `Envelope` body, keeping their field names and numbers. It asked for a check against that software before F-06's design starts. The inputs have now arrived, and seven messages fail the check:
*   **Acknowledgements.** Today's `CommandResult` is a single yes or no. Rule 4 needs accepted, rejected with a reason, and completed.
*   **Commands.** They carry only a relative time-to-live, with no command ID that the robot deduplicates and no revision. Today's `EmergencyStop` command runs even when it arrives late.
*   **Position.** It comes in three shapes that can't all be imported unchanged (`float` against `double`, `q_x` against `qx`). None of them carries a map version, a time or a confidence, and an unknown position is sent as the origin `(0, 0, 0)`.
*   **Status.** `NavigationStatus` is a summary that drops the map identity, the error reason, pause and maintenance.
*   **Upload chunks.** `ingest.v1.SensorDataChunk` has field numbers that conflict with CLAUDE.md §11, 5 MiB chunks, and no "verified" answer.
*   **Mission sync.** `SyncedFile` carries whole mission files, up to 32 MiB, on the control stream.
*   **The clock sample.** `Tick` supports only a one-way clock estimate, which can't detect a delay shared by a sample and a command.

Importing these as they are would freeze their gaps into v1.

**The field robots.** The Go2-W and the A2-W run that software today against the pilot platform, and must appear on this platform from F-08's release, for status, positions and commands.
*   The Go2-W is retired from development, and its edge software will not change.
*   Today's agent proves who it is with a shared API key, not a client certificate, so it can't meet rule 13 as it stands.

**The author's answer, from the brainstorm:**
*   **v1 gets clean messages.** Old messages carry over only where they are already clean.
*   **A shim (F-41) runs on each field robot.** It holds the robot's certificate and translates between today's agent and v1, so the platform speaks only v1.

**What F-06 delivers:**
*   the contract and the generated code;
*   a development robot CA;
*   a simulated robot that exercises every v1 message over mutual TLS against a test server.

The shim and the servers that use the contract come in later items.

## Goals

*   **The contract.** `packages/proto` defines `humanagi.robot.v1`:
    *   the `Envelope` with fields 1–6 and the body numbers in Technical Plan §2: CLAUDE.md §7's 10–15 and 20–24, plus new 16, 17 and 25, with 30–39 reserved by convention for the config path;
    *   `RobotLink.Connect` and `Ingest.Upload`;
    *   a message for every body type, with placeholder messages for the types later items own.
*   **Rules 4 and 7 in the messages.**
    *   Every command carries an ID the robot deduplicates on, its sent time and time-to-live, and the revision it applies to.
    *   Acknowledgements say accepted, rejected with a reason, or completed.
    *   A reset names the error it clears and carries the operator's safe-area confirmation.
*   **Expiry without synchronised clocks.** The robot judges a command's age from a round-trip clock estimate (Technical Plan §5), so a late command is refused even when its clock sample was delayed too.
*   **Capabilities.** `Hello` declares the robot's supported commands, and each command's effect, for example "stop request latches an error and needs a reset". `StateSnapshot` reports the allowed commands.
*   **Missions.**
    *   The robot reports its mission inventory (the name, size and SHA-256 of each file) in `MissionInventory`.
    *   Dispatch names a robot mission file, with its SHA-256 as the command's revision.
    *   The dispatch body reserves a second form for F-18's route versions.
*   **The ADR-0029 check is recorded.** `packages/proto/README.md` holds the lineage table; ADR-0041 links to it; Technical Plan §3 is its design copy. It has one row per v1 message: where it came from, and whether it was imported unchanged, extended, replaced or new, with the reason for each replacement. Only `Hello` and `MissionResult` are mapped field by field.
*   **Compatibility checks in CI.**
    *   `buf lint` runs with named exceptions, each with a reason.
    *   `buf breaking` is on from the commit after the one that replaces `placeholder.proto`, under the freeze rule of Technical Plan §6.
*   **Generated code that runs on the robots.**
    *   **TypeScript:** `ts-proto` on `@grpc/grpc-js`, type-checked.
    *   **Python:** `grpcio-tools` 1.59.3 with `mypy-protobuf`. CI imports and round-trips every message under the robots' runtime: protobuf 4.25.3 and grpcio 1.59.3 (today's agent's `requirements.txt`), on Python 3.10 (A2-W) and 3.8 (Go2-W) (today's agent's `docs/ROBOT_ONBOARDING.md` §1).
    *   Python is built now so that F-41 starts with code proven on the robots' runtime.
*   **A development robot CA.** For dev and CI only, it issues:
    *   robot client certificates with ADR-0027's URI SAN and client-authentication usage;
    *   server certificates for `robot-link`, `ingest` and the test server;
    *   a negative set: wrong CA, no SAN, expired, and server-only usage.
*   **The simulated robot.** `packages/robot-sim` runs one or many simulated robots in one process, each with its own certificate. Each robot:
    *   connects over mutual TLS (TLS 1.3 minimum) and follows the order and rules of Technical Plan §4;
    *   answers commands according to their expiry, deduplication, capabilities and revision;
    *   goes offline in three named ways: a clean close, a silent drop, and a process restart.

    Its behaviour is pinned by conformance scenarios that F-41 must also pass. It runs against a minimal test server shipped in the same package.

## Non-Goals

*   **The shim (F-41)**, and any translation from today's `navigation.v1` messages.
*   **`robot-link`** (F-08): its command delivery, re-offers, audit, live events, identity checks and the 50-robot reconnect test.
*   **`ingest`** and its storage of uploads (F-12). F-06 defines the `Ingest.Upload` messages only.
*   **Certificate enrollment, renewal and revocation** (F-07). The development CA is a stub F-07 replaces.
*   **Moving today's agent into `edge/agent/`** (F-32), and upgrading it (F-33).
*   **The config-path messages**: map bundles, mission packages, closures and key updates (F-15, F-18 and F-36). F-06 only fixes their number range.
*   **The fields of route, route patch, route deviation and guest resolution messages** (F-18, F-19 and F-27). F-06 creates them as placeholder messages.
*   **A simulated robot that speaks today's `navigation.v1` protocol.** F-41's tests run the real legacy agent against a simulated nav stack.
*   **MQTT** (phase 2). The contract must not prevent it (rule 19).

## Open Questions

*   **Does the nav stack allow a second `StatusStream` subscriber?** The shim needs positions at 1 Hz with map identity, directly from the nav stack, and today's agent already subscribes. To be confirmed with the nav stack's team in F-41; it does not change the contract. It is tracked in Risks & Mitigations.
*   **The published ports of `robot-link` and `ingest`.** F-08 and F-12 choose them. The development CA's server certificates name the services, not ports, so any port works.

## Critical User Journeys (CUJs)

CUJs 1–5 run against the simulated robot and the test server in CI, and F-08 repeats them against the real `robot-link`. CUJs 6 and 7 are CI-job journeys.

### CUJ 1: A robot connects and is known by its certificate

*   **Given:** the development CA issued a certificate for tenant T and robot R. The simulated robot starts with it.
*   **When:** it connects to the test server.
*   **Then:**
    *   The server reads T and R from the certificate's URI SAN.
    *   The robot sends, in this order:
        1. `Hello`, declaring its supported commands with their effects;
        2. a `ClockProbe`;
        3. a `StateSnapshot`;
        4. its `MissionInventory`;
        5. then positions, events and state changes.
    *   Each position carries a map version, an age and a confidence. An unknown position says "unknown", not the origin.

### CUJ 2: A dispatch names a mission file that changed on the robot

*   **Given:** the robot's inventory lists `line-3.json` with SHA-256 A. Someone edits the file in the robot's web app, so its SHA-256 is now B.
*   **When:** the platform dispatches `line-3.json` with revision A.
*   **Then:** the robot answers `rejected`, reason "revision mismatch", and does not start. It sends a new `MissionInventory` listing B.

### CUJ 3: A stop request arrives too late

*   **Given:** the platform sent `stop_request` with a 10 s time-to-live. The connection stalled without closing, and the bytes reach the robot 40 s later, when the link recovers.
*   **When:** the robot receives the command.
*   **Then:**
    *   It judges the age with its round-trip clock estimate (Technical Plan §5), taken before the stall, so the 40 s delay shows in the age. (The conformance scenario reproduces this by stamping the command 40 s in the past on a connection with a fresh estimate.) It answers `rejected`, reason "expired", and does not stop or latch an error.
    *   The platform received no acknowledgement within the time-to-live plus 5 s, so it has already told the operator that the stop was not confirmed.

### CUJ 4: A command is offered again after a reconnect

*   **Given:** the robot accepted dispatch D and started the mission, but the connection dropped before the platform received the answer.
*   **When:** the robot reconnects, and the platform offers D again with the same command ID, `issued_at` and time-to-live.
*   **Then:** the robot does not start a second run. Deduplication comes before the expiry check (R1), so the robot answers with D's remembered state and the platform's run ID, even if D's time-to-live has passed.

### CUJ 5: A reset after a stop

*   **Given:** a stop request latched error E on robot R. The robot's `StateSnapshot` reports E's `error_id`.
*   **When:** an operator confirms on the console that the area is safe, and the platform sends `reset` naming E.
*   **Then:**
    *   The command carries the confirmation (who, and when) and E's ID as its revision. Its 10 s time-to-live runs from the confirmation.
    *   If the answer is lost, the platform may offer the same `reset` again within those 10 s.
    *   A `reset` naming an error other than the one now latched is rejected as "revision mismatch", so it can never clear a newer error.

### CUJ 6: A breaking contract change is refused

*   **Given:** v1 is on `develop`.
*   **When:** a commit renumbers a field, changes its type, or deletes a message.
*   **Then:**
    *   Before the freeze tag, the CI `proto` job fails unless the commit message contains `[proto-breaking-approved]` and the same commit changes ADR-0041.
    *   After the freeze tag, it fails with no exception, compared against both the previous commit and the tag.
    *   A new field with a new number always passes.

### CUJ 7: The robots can use the generated Python

*   **Given:** the shim must run on the Go2-W (Python 3.8) and the A2-W (Python 3.10). Both have protobuf 4.25.3 and grpcio 1.59.3.
*   **When:** CI generates the Python code and runs its tests under each of those versions.
*   **Then:** every v1 message imports, type-checks and round-trips. Python also decodes one shared encoded fixture written by the TypeScript code.

## Technical Plan (Architecture)

### 1. Where things go

```text
packages/proto/                       @humanagi/proto
  buf.yaml                            lint (STANDARD + named exceptions), breaking (FILE)
  buf.gen.yaml                        TypeScript generation with a local ts-proto plugin
  humanagi/robot/v1/
    envelope.proto                    Envelope; its oneof comment is the single allocation table
    robot_link.proto                  service RobotLink { rpc Connect(stream Envelope) returns (stream Envelope); }
    common.proto                      CommandVerb, CommandEffect, MissionResult, AgentKind (shared enums; no imports)
    hello.proto                       Hello, CommandCapability
    state.proto                       StateSnapshot, Activity, ErrorInfo, ErrorReason, Battery, MissionProgress, MissionRef
    pose.proto                        Pose (map frame, geographic, or unknown)
    events.proto                      Event
    commands.proto                    Command, its verbs, CommandAck, AckState, RejectReason, ClockProbe, ClockSample
    missions.proto                    MissionInventory, RobotMissionFile
    routes.proto                      Route, RouteVersionRef, RoutePatch, RouteDeviation (placeholder messages)
    guide.proto                       ResolveRequest, ResolveResult (placeholder messages)
    ingest.proto                      service Ingest { rpc Upload(stream Chunk) returns (stream ChunkAck); }
  gen/ts/                             generated TypeScript sources, git-ignored; exported as the package entry
  python/                             uv project humanagi-robot-proto; generated code git-ignored
  fixtures/synthetic/                 hello-envelope.json and .bin, read by TypeScript and Python
  README.md                           robot rules, time rules, lineage table; points to envelope.proto for numbers
packages/robot-sim/                   @humanagi/robot-sim (new; placed by ADR-0041)
  src/                                SimRobot, the nav-like state machine, clock, dedup, scenarios, thin CLI
  src/testing/                        TestLinkServer (test-only export)
  fixtures/scenario.schema.json       the scenario format, shared with F-41
  fixtures/synthetic/                 conformance scenarios: inputs and expected v1 transcripts
deploy/compose/scripts/dev-robot-ca.sh   development robot CA (dev and CI only)
```

`@humanagi/proto` exports the generated TypeScript sources from `gen/ts`, the same way the repository's other packages export their sources (for example `packages/shared`, `"main": "./src/index.ts"`).

### 2. The Envelope and the body numbers

The `Envelope` keeps fields 1–6 exactly as CLAUDE.md §7 and ADR-0029 fix them: `message_id`, `robot_id`, `tenant_id`, `seq`, `sent_at` and `schema`. The rules for filling them:
*   **`robot_id` and `tenant_id`.** Required in `Hello`. On later messages over gRPC they may be empty, meaning "the connection's certificate identity". If present, they must match the certificate, and a mismatch closes the stream. MQTT (phase 2) has no connection identity, so there they are required on every message (rule 19).
*   **`message_id`.** Required on every body except `Pose`, where `seq` already orders and deduplicates telemetry.
*   **`seq`.** Each direction counts its own: `Hello` is 1, and each later message on the connection adds 1. The platform-to-robot direction starts at 1 with its first message. A connection runs from one `Hello` to the next, on gRPC and on MQTT. If `Hello` doesn't arrive within 5 s of connecting, the platform closes the stream.
*   **`sent_at`.** The sender's clock. It is advisory, because robot clocks are not synchronised (Technical Plan §5).
*   **`schema`.** Set in `Hello` only; it holds `"humanagi.robot.v1"`.

The body `oneof` numbers follow. The comment on the `oneof` in `envelope.proto` is the single authoritative copy of this table. `packages/proto/README.md` points to it, and CLAUDE.md §7 shows the `Envelope` itself. Numbers marked *new* are additions to CLAUDE.md §7.

| No. | Body | Direction | Owner | State in F-06 |
| --- | --- | --- | --- | --- |
| 10 | `Hello` | robot → platform | F-06 | complete |
| 11 | `StateSnapshot` | robot → platform | F-06 | complete |
| 12 | `Pose` | robot → platform | F-06 | complete |
| 13 | `Event` | robot → platform | F-06 | complete |
| 14 | `ResolveRequest` | robot → platform | F-27 | placeholder message |
| 15 | `RouteDeviation` | robot → platform | F-19 | placeholder message |
| 16 *new* | `MissionInventory` | robot → platform | F-06 | complete |
| 17 *new* | `ClockProbe` | robot → platform | F-06 | complete |
| 18–19 | free | robot → platform | — | — |
| 20 | `Command` | platform → robot | F-06 | complete |
| 21 | `CommandAck` | robot → platform | F-06 | complete |
| 22 | `RoutePatch` | platform → robot | F-19 | placeholder message |
| 23 | `Route` | platform → robot | F-18 | placeholder message |
| 24 | `ResolveResult` | platform → robot | F-27 | placeholder message |
| 25 *new* | `ClockSample` | platform → robot | F-06 | complete |
| 26–29 | free | both | — | — |
| 30–39 | config path: map bundle offer and acknowledgement, mission package, temporary closure, signing key update | both | F-15, F-18, F-36 | not defined |

**30–39 is reserved by convention, not by `reserved`.** Protobuf cannot reserve numbers inside a `oneof`; only a message-level `reserved` exists. With one, each later item's first use of a number would remove the reservation, which `buf breaking` reports as a breaking change. The `oneof` comment states the convention, so a reviewer of any PR that touches those numbers sees it.

**Size bounds.** Every body F-06 defines stays under 64 KiB:
*   a `MissionInventory` holds at most 200 files, each name a basename of at most 128 bytes (about 35 KB at the limit);
*   `supported_commands` holds at most 32 entries;
*   `ErrorInfo.message` and `CommandAck.detail` are at most 512 bytes;
*   stop, skip and event reasons, and `node_name`, are at most 256 bytes;
*   `nav_build`, `robot_model_code`, `agent_version`, `graph_id` and every ID are at most 64 bytes.

64 KiB stays below AWS IoT Core's 128 KB MQTT message limit, the smallest common broker limit. With more than 200 mission files, the robot sends the first 200 by name and sets `MissionInventory.truncated`; a file beyond them is answered `UNKNOWN_MISSION`. Protobuf can't enforce the string limits, so they are documented in the README and checked by a Phase 2 test that encodes every message at these maximums. Bodies owned by later items must state their own bound.

### 3. The messages, and what each owes to the inputs

The table below is the ADR-0029 check: `packages/proto/README.md` holds the lineage table; ADR-0041 links to it; this section is its design copy. Field-level translation for the replaced messages belongs to F-41's design.

| v1 message | Source | Lineage | Reason (ADR-0029 item 4) |
| --- | --- | --- | --- |
| `Hello` | `navigation.v1.Hello` | **Extended.** Keeps `agent_version` as field 2. Field 1 (`robot_id`) is reserved and never reused, because identity comes from the certificate. New fields from 3 | Kept for CLAUDE.md §5.2 conformance (reuse clean existing messages), not for the wire: today's agent never speaks the `Envelope` |
| `StateSnapshot` | `navigation.v1.NavigationStatus` and `robot.navigator.v1.RobotStatus` | **Replaced** | `NavigationStatus` drops the map identity, error reason, pause and maintenance; its `State` enum has `IDLE = 0` and an `EMERGENCY_STOP` state that differs from our activity set; and it repeats `robot_id` and `timestamp` from the `Envelope` |
| `Pose` | `navigation.v1.Pose`, `ingest.v1.Pose`, `robot.navigator.v1.Pose` | **Replaced** | The three shapes differ (`float` vs `double`, `q_x` vs `qx`), so no single import keeps all their numbers. None carries a map version, a time or a confidence. An unknown position is encoded as the origin |
| `Event` | none | **New** | Today's agent has no point-reached or capture-done event |
| `MissionInventory`, `RobotMissionFile` | `mission.sync.v1.SyncedFile` | **Replaced** | `SyncedFile` carries whole files of up to 32 MiB on the control stream: an upload in effect (rule 20), and too large for MQTT later (rule 19). v1 carries the name, size and SHA-256 only |
| `Command` and its verbs | `navigation.v1.PlatformCommand` | **Replaced** | No command ID that the robot deduplicates, only a relative time-to-live, no revision, today's `EmergencyStop` command running even when late, and a clock sample mixed in with the commands (rule 4) |
| `CommandAck` | `navigation.v1.CommandResult` | **Replaced** | A single `success` flag cannot express accepted, rejected with a reason, or completed (rule 4) |
| `ClockProbe`, `ClockSample` | `navigation.v1.Tick` plus `PlatformCommand.issued_at_ms` | **Replaced** | The old one-way estimate can't detect a delay shared by a sample and a command (Technical Plan §5) |
| `MissionResult` (enum) | `robot.navigator.v1.MissionResult` | **Imported unchanged** | Names and numbers are kept, so a v1 agent copies the nav stack's value across directly. Checked against the A2-W nav stack only; the Go2-W's nav build is unknown (Risks & Mitigations) |
| `Ingest.Upload`, `Chunk`, `ChunkAck` | `ingest.v1.DataUploadService` | **Replaced** | CLAUDE.md §11 fixes `Chunk`'s numbers (`run_id` = 1 … `last` = 6), which conflict with `SensorDataChunk`'s. The old checksum is a hex string, the chunks are 5 MiB rather than 1 MB, and there is no "verified" answer (rule 9) |
| `Route`, `RouteVersionRef`, `RoutePatch`, `RouteDeviation`, `ResolveRequest`, `ResolveResult` | none | **New placeholder messages** | Owned by F-18, F-19 and F-27 |

**Enum values.** Every enum value carries its type's prefix, for example `ACTIVITY_IDLE`, `ACK_STATE_REJECTED`, `CHUNK_STATE_REJECTED` and `REJECT_REASON_EXPIRED`. Each enum starts with `<TYPE>_UNSPECIFIED = 0`. The lists below leave off the type prefix; each list is complete, and adding a value later is allowed.

**What each message carries:**

*   **`Hello`:**
    *   `agent_version` (field 2);
    *   `agent_kind`: `V1_AGENT`, `SHIM` or `SIMULATOR`;
    *   `nav_build` and `robot_model_code`;
    *   `supported_commands`: one `CommandCapability` per verb, giving the verb and its `effect`.

    `Hello` holds only static facts: agent and capabilities.

    `CommandEffect` values: `HALTS_AND_LATCHES_ERROR` (the stop request on today's nav stack), `RETURNS_TO_MISSION_HOME`, `STARTS_RUN`, `PAUSES_RUN`, `RESUMES_RUN`, `SKIPS_POI`, `CLEARS_ERROR`. The console words its warnings from the effect.
*   **`StateSnapshot`:**
    *   `activity`, one of `IDLE`, `CHARGING`, `INSPECTING`, `GUIDING`, `NAVIGATING`, `PAUSED`, `ERROR` and `MAINTENANCE`: the eight activity states of CLAUDE.md §7. Connectivity is derived by the platform, so it is not here.
    *   `run_id` and `mission`: a `MissionRef`, which is either the robot mission file with its SHA-256 or, later, a route version.
    *   `mission_result`.
    *   `progress`: reached and total waypoints, current and target node, `graph_id`, and `map_version` (a `uint32`).
    *   `error`: an `ErrorInfo` with:
        *   `error_id`, a UUID the robot sets when the error latches and keeps until it is cleared;
        *   a `reason`: stop request, position lost, recovery failed, nav stack link failure (the robot's software lost contact with its navigation service), internal consistency check failed, or other;
        *   a message, and `reset_required`.
    *   `battery`: percentage, charging, and current in mA.
    *   `pose`: embedded, and possibly "unknown".
    *   `allowed_commands`: verbs from the same `CommandVerb` enum as the capabilities.
    *   `paused`, `maintenance_active` (with its reason) and `manual_run`.
    *   `age_ms`: how old the state was when sent, measured on the robot's monotonic clock. It is 0 for a live state.
*   **`Pose`:**
    *   a `oneof`, one of:
        *   `map_frame`: x, y and heading in metres and radians, `map_version` (a `uint32`), and `confidence` from 0 to 1;
        *   `geographic`: latitude, longitude, heading and accuracy in metres (CLAUDE.md §9 defines both position forms);
        *   `unknown`: an empty message;
    *   `age_ms`.
*   **`Event`:**
    *   `event_id`: a UUID, which the platform deduplicates on;
    *   `type`: `MISSION_STARTED`, `WAYPOINT_REACHED`, `WAYPOINT_SKIPPED` (a reason is required, rule 6), `CAPTURE_DONE`, `MISSION_FINISHED`, `ERROR_RAISED`, `ERROR_CLEARED` or `ARRIVED`;
    *   `run_id`, `node_id`, `node_name`, `capture_id` and `reason`;
    *   `age_ms`, and `from_previous_boot`.
*   **`Command`:**
    *   `command_id`: a UUID, unchanged across re-offers;
    *   `issued_at`: platform time, unchanged across re-offers;
    *   `ttl_ms`: unchanged across re-offers;
    *   `revision`: a string. For a dispatch it is the robot mission file's SHA-256 in lowercase hex. For a reset it is the `error_id` being cleared. For pause, resume, skip POI and end mission it is the `run_id` they apply to. It is empty only for `stop_request`, which applies to whatever the robot is doing.
    *   `verb`, a `oneof` with field numbers 10–16:
        *   `dispatch`: the `run_id` of the new run, a UUID the platform chooses, and a target: either a robot mission file name or a route version reference, the latter a placeholder message for F-18. The robot uses this `run_id` everywhere: in `StateSnapshot`, `Event`, `CommandAck` and `Chunk.run_id`. The shim (F-41) maps the nav stack's own run ID to it;
        *   `pause`, `resume`;
        *   `skip_poi`: a POI ID and a reason;
        *   `end_mission`;
        *   `stop_request`: a reason;
        *   `reset`: who confirmed and when, as the person ID and the confirmation time.

        Numbers 17–29 are free for later verbs, including `return_to_dock`.

    F-08 records the absolute expiry (`issued_at` + `ttl_ms`) in its own records. It is not sent, because the robot must never compare it with its own clock.
*   **`CommandAck`:**
    *   `command_id` and `state`: `ACCEPTED`, `REJECTED` or `COMPLETED`;
    *   `reject_reason`, one of:
        *   `EXPIRED`;
        *   `CLOCK_UNKNOWN`: no clock estimate yet on this connection;
        *   `UNSUPPORTED`;
        *   `NOT_ALLOWED_IN_STATE`;
        *   `REVISION_MISMATCH`;
        *   `UNKNOWN_MISSION`;
        *   `INVALID`: for example a mission name containing a path separator;
        *   `ROBOT_ERROR`;
    *   `detail`, `run_id`, and `outcome`, which holds a `MissionResult` for a dispatch.

    The acknowledgement sequence per verb:

    | Verb | `ACCEPTED`… | …then `COMPLETED` when |
    | --- | --- | --- |
    | dispatch | yes | the run ends; `outcome` is the `MissionResult` |
    | `end_mission` | yes | the robot is idle |
    | `stop_request` | yes | the error is latched |
    | `reset` | yes | the error is cleared |
    | pause, resume, skip POI | yes | immediately |

*   **`ClockProbe`:** `probe_t0_ms`, the robot's monotonic time in milliseconds when it sent the probe.
*   **`ClockSample`:** `echo_t0_ms` (the probe's `probe_t0_ms`) and `issued_at`, the platform's time when it answered.

The Wire schema appendix gives every field's number and type.
*   **`MissionInventory`:** the full list of `RobotMissionFile` (name, `size_bytes`, and `sha256` as 32 bytes on the wire; `Command.revision` carries the same hash as lowercase hex, and the README names the conversion).
*   **`Chunk`** (CLAUDE.md §11, numbers kept):
    *   `run_id` = 1, `file_id` = 2 (the file's ID from the run manifest), `index` = 3, `data` = 4, `sha256` = 5 (bytes) and `last` = 6;
    *   new: `file_sha256` = 7 and `file_size` = 8, on the last chunk only.
*   **`ChunkAck`:**
    *   `file_id`, `index`, and `state`: `RECEIVED`, `VERIFIED` (after read-back, on the last chunk, or on the first chunk of a file that is already verified) or `REJECTED`, with a `ChunkRejectReason`;
    *   a file is identified by (tenant, robot, `run_id`, `file_id`). Uploading one that is already verified answers `VERIFIED` without storing it again; if its `file_sha256` differs from the stored one, it is `REJECTED`, never silently dropped;
    *   a robot resumes from the highest `RECEIVED` index it was told about. F-12 may add a resume query;
    *   a robot deletes a file only after `VERIFIED` (rule 9).

### 4. Rules every v1 robot follows

These rules are written in `packages/proto/README.md`. F-08 and F-41 implement against them, and the simulated robot follows them.

1. **R1, order of checks for a command.**
   1. A command ID with a remembered final answer gets that answer.
   2. Form (`INVALID`): a malformed command, or a mission name with a path separator or an absolute path.
   3. Supported verb and target (`UNSUPPORTED`), which includes an unset or unknown verb (R11).
   4. Expiry (`EXPIRED`, `CLOCK_UNKNOWN`).
   5. Allowed in the current state (`NOT_ALLOWED_IN_STATE`).
   6. Mission name in the inventory (`UNKNOWN_MISSION`).
   7. Revision (`REVISION_MISMATCH`).
2. **R2, order on connect.** `Hello` within 5 s of connecting, then `ClockProbe`, `StateSnapshot`, `MissionInventory`, then buffered events (R9) and live telemetry. Each reconnect starts the same way (rule 19).
3. **R3, `seq`.** Each direction counts from 1 on each connection, as in Technical Plan §2.
4. **R4, expiry.** The robot rejects a command as `EXPIRED` when its age, estimated as in Technical Plan §5, exceeds `ttl_ms`. It rejects it as `CLOCK_UNKNOWN` when it has no accepted clock estimate yet. The platform may offer such a command again.
5. **R5, deduplication.** The robot remembers each command ID it gave a final answer to (`ACCEPTED`, `COMPLETED`, or any `REJECTED` except `CLOCK_UNKNOWN`), with its latest state, for that command's own `ttl_ms` plus 60 s. The period is counted from boot, so after a reboot every remembered ID is kept for a full period again. v1 agents persist this memory across restarts. A repeated ID gets the remembered answer and is never run again.
6. **R6, reset.** A `reset` whose revision differs from the currently latched `error_id` is rejected as `REVISION_MISMATCH`. The platform may offer a `reset` again within its time-to-live, like any command.
7. **R7, capabilities.** A command for an unsupported verb gets `REJECTED` / `UNSUPPORTED`. One not allowed in the current state gets `REJECTED` / `NOT_ALLOWED_IN_STATE`. The robot's refusal is the real guard; the console only reflects it.
8. **R8, missions.** A dispatch names a file from the robot's inventory, with the file's SHA-256 as its revision, and the platform's `run_id` for the new run. This closes a gap in today's agent, whose `commands.py` passes an absolute path straight to the nav stack, so any file on the robot could be loaded. For a run started on the robot (a manual run, or a run from the robot's web app), the robot creates a UUID `run_id`, reports it in `StateSnapshot` with `manual_run` = true for manual runs, and run-scoped commands use it as their revision.
9. **R9, robot-to-platform replay.**
   *   The robot keeps events across outages and reboots for 24 h, as CLAUDE.md §7 (an upload queue that survives restarts) and §10 ("Link lost: continue route; record everything") require, and replays them oldest first after the `MissionInventory`. The platform deduplicates them on `event_id`.
   *   An event from before a reboot carries `age_ms` = 0 and `from_previous_boot` = true, and is ordered by its position in the replay.
   *   After a reconnect, the `StateSnapshot` (run ID, `mission_result` and error) is the authority. Events add detail, not truth.
   *   The integrity of captured data is checked by `Ingest` (read-back before `VERIFIED`) and its manifests (rule 9), not by events.
10. **R10, one stream per robot.** If the same certificate opens a second stream, the newest wins, and the platform closes the old one.
11. **R11, unknowns.** An unset or unknown verb, or a dispatch target the robot doesn't support (for example a route version), gets `REJECTED` / `UNSUPPORTED`. An unknown `Envelope` body is ignored and logged, on both sides. An unknown enum value is kept and shown as "unknown". Conformance scenarios cover each case.

The platform side follows from these, and F-08 builds it:
*   **Default time-to-live:** 10 s, except dispatch at 30 s.
*   **`issued_at`:** stamped by `api` from the install host's wall clock: at the operator's confirmation for a reset, and when the request is accepted for other verbs. NTP adjusts that clock by slewing only, with no steps after boot. `robot-link` stamps `ClockSample` from the same clock; in phase 1 both run on one host, and after a phase 2 failover the standby's clock takes over.
*   **Re-offers:** a command is offered again only until it expires.
*   **Clock first:** `robot-link` sends commands, re-offers included, only after it has answered the connection's first `ClockProbe`.
*   **"Not confirmed":** shown when no acknowledgement arrives within the time-to-live plus 5 s. A later `ACCEPTED` or `COMPLETED` replaces the "not confirmed" message.
*   **Reconnect prompt:** if a stop expired unconfirmed and the robot reconnects still active, F-08 and F-10 prompt the operator to send a new stop (a new command and ID).

### 5. Time without synchronised clocks

Robots have no real-time clock and may not be synchronised. The robot therefore never compares the platform's wall-clock time with its own; it measures the offset by round trip. This adapts the method today's agent uses ([`command_channel.py`](../inputs/edge-comms-agent/agent/command_channel.py)), with one change: today's agent uses one-way samples, which can't detect a delay shared by a sample and a command.

1. **Probing.** The robot sends a `ClockProbe` holding its monotonic time `t0`. After `Hello` it probes every 1 s until one sample is accepted, for at most 20 tries, then every 5 s until one is accepted, then every 30 s.
2. **Answering.** `robot-link` answers immediately with a `ClockSample` that echoes `t0` and adds its current time `T`, from the same host clock that stamps `issued_at` (Technical Plan §4, platform side).
3. **Measuring.** When the sample arrives at the robot's monotonic time `t1`:
   *   `rtt = t1 − t0`;
   *   the sample is accepted while `rtt / 2` is under 10 s, the shortest time-to-live. The age calculation already subtracts `rtt / 2` in the command's favour, so a larger round trip only makes the robot more lenient; it never causes a wrong rejection;
   *   `offset = T − (t0 + t1) / 2`, with an uncertainty of `rtt / 2`.
4. **Choosing.** The robot uses the accepted sample with the smallest `rtt` from the last 5 minutes on the current connection. Old samples age out, so clock drift can't accumulate. Estimates are discarded on reconnect.
5. **Judging a command.** `age = (receive time + offset) − issued_at − rtt / 2`. Subtracting the uncertainty favours the command, so a command is rejected only when it is certainly older than its time-to-live.
6. **No estimate.** A command arriving before the first accepted sample on a connection, or when no sample in the 5-minute window was accepted, is rejected as `CLOCK_UNKNOWN`. The robot then probes every 1 s again. `CLOCK_UNKNOWN` is not remembered (R5), so the platform's re-offer is judged afresh. In practice it is rare, because `robot-link` sends commands only after answering the first probe (Technical Plan §4, platform side).

**Example.**
*   The probe is sent at `t0` = 1,000 ms and answered with `T` = 50,000 ms. It arrives at `t1` = 1,200 ms.
*   So `rtt` = 200 ms and `offset` = 50,000 − 1,100 = 48,900 ms.
*   A stop request with `issued_at` = 10,000 arrives at the robot's 2,000 ms.
*   Its age is (2,000 + 48,900) − 10,000 − 100 = 40,800 ms, which is over 10 s, so it is rejected as `EXPIRED`.

The robot-to-platform direction carries `age_ms` instead of absolute times.

### 6. Lint, breaking checks and the freeze

*   **Lint.** `buf.yaml` keeps STANDARD lint, with these exceptions, each with a reason in a comment:
    *   `RPC_REQUEST_STANDARD_NAME`, `RPC_RESPONSE_STANDARD_NAME` and `RPC_REQUEST_RESPONSE_UNIQUE`: CLAUDE.md §7 and §11 fix `Connect(stream Envelope) returns (stream Envelope)` and `Upload(stream Chunk) returns (stream ChunkAck)`.
    *   `SERVICE_SUFFIX`: the names `RobotLink` and `Ingest` are fixed by CLAUDE.md §7 and §11.

    Enum value prefixes are used everywhere, so `ENUM_VALUE_PREFIX` needs no exception.
*   **Breaking checks:** `FILE` level.
*   **Turning the check on.** The Phase 1 commit deletes `placeholder.proto`, creates ADR-0041 and turns `breaking` on, using the pre-freeze exception once. In CI, a gate script (`tools/proto_breaking_gate.py`) picks what to compare against: the previous state of the branch on a push, the merge base for a new branch, and the base branch for a pull request.
*   **The freeze.**
    *   **Until the tag `robot-proto-v1-frozen` exists,** a breaking change passes only when the commit message contains `[proto-breaking-approved]` and the same commit changes `docs/adr/0041-*.md`. A CI step checks both, and only then skips `buf breaking`. Commits go straight to `develop` in this project, so the exception lives in the commit, not in a pull-request label.
    *   **The tag is set** at the first connection of a v1 agent or the shim to a non-dev install (F-41 or F-08), or at the first customer install release (F-29), whichever comes first. Setting it, and creating its GitHub tag ruleset, is an acceptance item in all three.
    *   **After the tag,** CI runs `buf breaking` against both the previous commit and the tag, with no exceptions. A GitHub tag ruleset protects the tag from being moved or deleted.
*   **The local developer command** *(Changed later; see "Drift report (2026-12-17)" at the end.)* in CLAUDE.md §4 becomes `buf breaking --against '.git#branch=develop'`, because work happens on `develop`. It is a convenience for developers, separate from the CI rule above.
*   **Python job.** A new `proto-python` CI job, with a matrix of Python 3.8 and 3.10, installs `packages/proto/python` with protobuf 4.25.3 and grpcio 1.59.3, generates the code, and runs ruff, mypy and pytest.

### 7. Generated code

*   **TypeScript.**
    *   `ts-proto` with gRPC service output for `@grpc/grpc-js`. 64-bit integers become `bigint`, and timestamps become `Date`.
    *   The plugin runs locally from `node_modules`. The `buf` binary comes from the `@bufbuild/buf` npm package, so generation needs no network and no Buf registry. Both are pinned in the pnpm catalog.
    *   `@humanagi/proto` generates into `gen/ts` on `pnpm install` (its `prepare` script) and before typecheck and test, and exports those sources.
*   **Python.**
    *   `packages/proto/python` is a `uv` project. It generates with `python -m grpc_tools.protoc` from `grpcio-tools` 1.59.3, plus the `mypy-protobuf` plugin.
    *   That tool bundles `protoc` 24.x, whose output runs on protobuf 4.24 and later, so it fits the robots' 4.25.3.
    *   The package is `humanagi-robot-proto`, imported as `humanagi.robot.v1`. Its runtime dependencies are `protobuf>=4.25,<5` and `grpcio>=1.59,<1.60`.
*   **One shared fixture.** A TypeScript test writes one encoded `Envelope` carrying a `Hello` to `packages/proto/fixtures/synthetic/` (committed, labelled synthetic). The Python tests decode it and compare it field by field. Round trips in each language cover every other message, and `buf breaking` covers wire changes.

### 8. The development robot CA

`deploy/compose/scripts/dev-robot-ca.sh` mirrors [ADR-0027](../adr/0027-per-install-robot-ca-and-platform-keys.md), without its offline root:
*   **The CA:** *(Changed later; see "Drift report (2026-12-17)" at the end.)* an EC P-256 key named "HumanAGI Fleet DEV robot CA, not for production". It is separate from the internal service CA in `dev-ca/` ([ADR-0030](../adr/0030-tls-on-internal-hops.md)).
*   **`robot <tenant-id> <robot-id>`:** a robot certificate with URI SAN `urn:humanagi:tenant:<tenant_id>:robot:<robot_id>`, extended key usage `clientAuth`, valid one year.
*   **`server <name…>`:** a server certificate whose DNS SANs are exactly the given names, with extended key usage `serverAuth`. With no names, it issues `robot-link`, `ingest`, `localhost` and IP 127.0.0.1. Robots trust one chain for everything robot-facing, and check `serverAuth` and the server's hostname; ADR-0041 amends ADR-0027 to record this.
*   **`negatives`:** a certificate signed by another CA, one with no URI SAN, an expired one (backdated), one with only `serverAuth` usage (like today's `edge.crt`), a robot certificate presented as a server certificate, one with both usages, and one with two URI SANs.
*   **Output:** into a directory given as `--out`, which defaults to `deploy/compose/dev-robot-ca/` and is git-ignored. Keys are written with mode 600.
*   **Guard:** it refuses to run when `NODE_ENV=production` or `/etc/humanagi` exists (an installed stack), and prints that it is for dev and CI only.
*   **F-07** replaces it with real enrollment. The simulated robot's flags (`--cert`, `--key`, `--ca`) stay the same.

### 9. The simulated robot and the test server

`packages/robot-sim` is TypeScript, placed in the layout by ADR-0041.
*   **`SimRobot`** models these nav-stack behaviours, using the activity values of Technical Plan §3:
    *   **States.** Idle is `IDLE`. A mission is `NAVIGATING` while moving and `INSPECTING` at a waypoint. Paused is `PAUSED`, and a latched error is `ERROR`.
    *   **`stop_request`** latches an error, with a new `error_id`, that only a `reset` naming that ID clears.
    *   **`end_mission`** is refused outside a mission. Within one, it returns home after a configurable delay of up to 30 s.
    *   **A dispatch** against the inventory starts a run. The run walks its waypoints, sending `WAYPOINT_REACHED` and `CAPTURE_DONE` events, and finishes with a `MissionResult`.
    *   **The rules.** It follows every rule in Technical Plan §4, including the clock probe of §5.
    *   **Remembered command IDs** are kept in memory. `restart()` keeps them in-process, which simulates the persistence a v1 agent must provide.
*   **Offline modes:**
    *   `close()`: a clean close;
    *   `blackhole(ms)`: stops reading and writing without closing, so the server sees only silence and keepalive expiry;
    *   `restart()`: a new process and a new connection. The nav state, remembered IDs and event buffer survive; `seq` and the clock estimate reset.
*   **Position rate.** CLAUDE.md §7 gives 2–5 Hz on Wi-Fi and 5G, and 1 Hz on 4G by default, configurable per tenant.
    *   A v1 robot picks its default from its link type.
    *   The per-tenant override arrives later, on the config path; not in F-06.
    *   The simulator defaults to 2 Hz.
*   **Many robots:** one process runs N robots, each with its own certificate.
*   **`TestLinkServer`** (exported only from `@humanagi/robot-sim/testing`):
    *   a minimal `@grpc/grpc-js` server with mutual TLS, TLS 1.3 minimum (rule 13);
    *   it accepts connections, reads identity from the certificate's URI SAN, answers clock probes, records every message, and can send commands;
    *   it implements R10 and the 5 s `Hello` timeout so scenarios can test the robot side, but it is a test double: identity enforcement and load belong to F-08's `robot-link`.
*   **Conformance scenarios.** JSON files under `fixtures/synthetic/`, each with:
    *   inputs: commands, timing and offline events;
    *   the expected v1 transcript: acknowledgements, events and state changes.

    Timestamps, IDs and `age_ms` are ignored when comparing. A scenario may declare exemptions for an agent kind; for example, a legacy robot reports skipped waypoints as done. `SimRobot` must pass them in F-06, and F-41 must pass the same files through the shim and the legacy agent.
*   **CLI:** a thin wrapper that runs a scenario against a target: `pnpm --filter @humanagi/robot-sim sim -- --target <host:port> --robots <n> --certs <dir> --scenario <file>`.

### 10. Documents and decisions

*   **ADR-0041 "Robot protocol v1: clean messages and a robot-side shim"**:
    *   **It supersedes ADR-0029, and carries decision D-29,** whose text changes in CLAUDE.md §17 and the architecture document's Table 24. It keeps the fixed `Envelope` and numbers, the 30–39 range and "add, never renumber". It records the check against the inputs: Technical Plan §3's table, linked from `packages/proto/README.md`.
    *   **It replaces ADR-0029 item 7.** Compatibility for today's agent runs on the robot (F-41), not in `robot-link`. It is retired robot by robot, each when it has made no legacy connection for 30 days. On the Go2-W, which gets no edge changes, the shim stays until the robot itself is retired.
    *   **It records the rules** of Technical Plan §4–§6, and the freeze rule.
    *   **It amends ADR-0027:** the robot CA's intermediate also signs the `robot-link` and `ingest` server certificates. They are issued only by the install and upgrade tooling (F-29), never through enrollment, rotated with the intermediate, and their keys are held by those services only. ADR-0027's sentence "`robot-link` and `ingest` hold only public material" changes accordingly. The enrollment signer, which F-07 builds, ignores every requested extension: robot certificates get `clientAuth` only, exactly one URI SAN, and no DNS or IP SAN.
    *   **It places `packages/robot-sim`** in the CLAUDE.md §4 layout, for dev and CI use only.
    *   **It notes, on ADR-0006,** the default time-to-live per command type, which ADR-0006 left open.
*   **CLAUDE.md and the architecture document**, kept identical where they overlap. `pnpm check:docs` compares the two.
    *   **§4:** `packages/robot-sim`, and the local `buf breaking` command against `develop`.
    *   **§7:** the `Envelope` gains bodies 16, 17 and 25, and a note that 30–39 is reserved by convention. The `seq` comment becomes "per direction, per connection; a connection runs from one `Hello` to the next", and the `message_id` comment notes it is optional on `Pose`.
    *   **§11:** `Chunk` gains fields 7 and 8, and `ChunkAck` its states.
    *   **§17 and Table 24:** the D-29 row's new text. CLAUDE.md §5.2's first bullet and the architecture document's robot-link paragraph are rewritten to match ADR-0041 (Detailed Implementation Plan, items 9 and 10).
*   **The backlog:**
    *   **F-41, "Robot-side shim for today's agent" (Full),** is placed right after F-07.
        *   It depends on F-06 and F-07, and uses inputs 1 and 2.
        *   It enrols through F-07; translates `navigation.v1` to v1; creates `error_id`s; builds the mission inventory; deduplicates and persists command IDs; and probes the clock.
        *   It passes F-06's conformance scenarios, and runs on Python 3.8 and 3.10.
        *   It tests against `TestLinkServer` first. Acceptance item: if it makes the first connection of a v1 agent or the shim to a non-dev install, it sets the freeze tag and creates its tag ruleset.
        *   It maps the nav stack's run ID to the platform's `run_id`.
    *   **F-08 gains a line:** "`robot-link` speaks v1 only; the field robots reach it through F-41", and the same freeze-tag acceptance item. F-08 does not depend on F-41: it is tested with `robot-sim`, and its field acceptance step uses F-41 once F-41 exists.
    *   **F-06** is marked `approved`, and its acceptance text cites ADR-0041. **F-00** and **F-33** stop citing ADR-0029.
    *   **F-07** gains the signer constraint, **F-29** the server certificates, NTP slewing and the backstop freeze tag, and **F-10** `end_mission` and the reconnect prompt.

## Alternatives Considered

Decisions marked "Rejected by author (RFC)" are recorded in the RFC: [Decided after the review](RFC-F-06-robot-protocol.md#key-decisions--staging-for-next-steps). Decisions marked "Rejected in review" were made in the design review and are listed in [Review changes](#review-changes); the RFC is kept as the record of the brainstorm, so it still shows the earlier choice for those.

### A compatibility adapter inside `robot-link`

*   **Pros:** nothing new to install on the field robots; one place on the platform to change.
*   **Cons:**
    *   Today's agent has no client certificate, so rule 13 would need either a written exception or a manual certificate procedure on each robot.
    *   `robot-link` would carry two protocols until the Go2-W retires.
    *   It cannot see robot-side state, so it can't make re-offers safe for an agent that doesn't deduplicate.
*   **Reason for rejection:** Rejected by author (RFC). The shim keeps rule 13 without an exception, keeps `robot-link` to one protocol, and is retired robot by robot.

### No compatibility layer: the field robots stay on the pilot until the agent upgrade (F-33)

*   **Pros:** no shim to build or remove.
*   **Cons:** the Go2-W and the A2-W stay invisible to this platform until F-33. The Go2-W, which gets no edge changes, would never appear.
*   **Reason for rejection:** Rejected by author (RFC). Both field robots must appear from F-08's release, for status, positions and commands.

### A translator container on the platform side that connects as the robot

*   **Pros:** nothing new on the robots.
*   **Cons:** the certificate would prove the container, not the robot, so rule 13 still needs an exception.
*   **Reason for rejection:** Rejected by author (RFC), for the same identity reason.

### Import today's messages byte-compatibly into v1 and extend them (ADR-0029 as written)

*   **Pros:** an almost translation-free status path, and ADR-0029 stands unchanged.
*   **Cons:**
    *   v1 would keep the legacy shortcuts: yes-or-no acknowledgements, relative-only expiry, three position shapes, `IDLE = 0`, and an upload chunk that conflicts with CLAUDE.md §11.
    *   The old agent never speaks the `Envelope`, so the kept numbers buy nothing on the wire.
*   **Reason for rejection:** Rejected by author (RFC). ADR-0041 replaces the messages that fail the check, with a reason for each. Clean ones carry over.

### Exempt stop requests from expiry, as today's agent does

*   **Pros:** a stop always takes effect.
*   **Cons:** a stop delayed by an outage latches an error minutes after the operator moved on, and breaks rule 4.
*   **Reason for rejection:** Rejected by author (RFC). Stop expires after 10 s. The console shows "not confirmed", and prompts for a new stop if the robot reconnects still active.

### A one-way clock offset, as today's agent uses

*   **Pros:** one message type, and no answer needed from the robot.
*   **Cons:** the first one-way sample after connecting has no bound on its own delay, so a stalled link can make the robot judge a late command fresh. The round trip bounds the error from the first sample, and lets the robot discard delayed samples.
*   **Reason for rejection:** Rejected in review ([RC1](#review-changes)). The round trip of Technical Plan §5 bounds the error.

### "Never offer a reset again"

*   **Pros:** no repeated reset can ever reach the robot.
*   **Cons:** one lost answer forces the operator to confirm again, and it doesn't protect run-scoped verbs from acting on the wrong run.
*   **Reason for rejection:** Rejected in review ([RC2](#review-changes)). Revisions name the error (`error_id`) or the run (`run_id`), so a stale command is rejected and re-offers are safe.

### Freeze v1 at its first merge

*   **Pros:** the strictest reading of rule 18.
*   **Cons:** the contract freezes before F-41 or F-08 has implemented it.
*   **Reason for rejection:** Rejected in review ([RC3](#review-changes)). Technical Plan §6's freeze tag is set at the first real connection.

### Carry whole mission files on the control stream (today's mission sync)

*   **Pros:** the platform could show mission contents.
*   **Cons:** files of up to 32 MiB on the command stream act as uploads (against the intent of rule 20), delay commands, and exceed MQTT limits.
*   **Reason for rejection:** Rejected by author (RFC). v1 carries an inventory with hashes. Contents, if needed later, travel through `Ingest.Upload`.

### `reserved 30 to 39` for the config path

*   **Pros:** protobuf itself would refuse an early use.
*   **Cons:** see Technical Plan §2: it would make each later use a breaking change.
*   **Reason for rejection:** Rejected in drafting. The `oneof` comment states the convention.

### Generated code committed to the repository, or Buf's remote plugins

*   **Pros:** no generation step for consumers, and nothing to install.
*   **Cons:** committed code drifts unless CI regenerates and compares it. Remote plugins need network access and the registry in CI, and are rate-limited.
*   **Reason for rejection:** Rejected by author (RFC). Code is generated at install and build time with local, pinned plugins.

### `protobuf-es` with Connect for TypeScript

*   **Pros:** Buf's own runtime.
*   **Cons:** less direct access to the HTTP/2 settings that `robot-link` tunes for long-lived streams: keepalive time and timeout, and maximum message size. Today's agent pings every 10 s.
*   **Reason for rejection:** Rejected by author (RFC), in favour of `ts-proto` on `@grpc/grpc-js`.

### A Python simulated robot in `edge/`

*   **Pros:** it would exercise the generated Python code.
*   **Cons:** F-08's TypeScript tests could not import it.
*   **Reason for rejection:** Rejected by author (RFC). The simulated robot is TypeScript. The Python code is exercised by the `proto-python` job and by F-41, and the conformance scenarios keep both in step.

## Risks & Mitigations

| Risk | Impact | Mitigation or accepted gap | Owner |
| --- | --- | --- | --- |
| F-41 slips | The field robots stay invisible to this platform | Accepted: they keep working on the pilot platform | F-41 |
| The nav stack refuses a second `StatusStream` subscriber | The shim gets positions at about 0.2 Hz and no map identity | Fallback: a status-only view for those robots | F-41 |
| Field robots send no uploads through the shim | Their runs never reach Captured or Analysed | Accepted until F-33. Such runs show "data not collected by this platform" | F-41, F-18 |
| Rule 6 cannot hold on legacy robots: skipped waypoints are reported as done | Reports overstate coverage | Accepted, and shown as a known gap in the console | F-41, F-18 |
| The Go2-W nav build is unknown | `end_mission` and `MissionResult` may behave differently | F-41 verifies on the robot and declares effects per nav build | F-41 |
| End-of-life runtimes: Python 3.8, protobuf 4.25 | Security fixes stop | Accepted until F-33 or retirement. The shim and the agent open no listening ports | F-41, F-33 |
| CI runs the Python job on x86_64; the robots are aarch64, and the Go2-W's versions come from `requirements.txt`, not from the robot | A runtime difference shows up only on the robot | Accepted; F-41 verifies on each robot | F-41 |
| One intermediate signs robot client and server certificates | If the enrollment signer copied requested extensions, an enrollment token could yield a certificate that impersonates `robot-link` | The signer ignores requested extensions and issues `clientAuth` only (ADR-0041's ADR-0027 amendment); negative tests cover a robot certificate used as a server; a separate server intermediate is a possible later hardening | F-07 |
| 4G data cost | About 15 MB a day per robot at the 1 Hz default | The 1 Hz default, empty identity after `Hello`, and a lower per-tenant rate on the config path later | F-06, F-08 |
| A robot loses its deduplication memory | A re-offered command runs twice | Persisted by v1 agents, and bounded by the time-to-live | F-41, F-33 |
| All robots reconnect at once | Load spike on `robot-link` | F-08's 50-robot acceptance test | F-08 |
| A v1 mistake found by F-41 or F-08 | A v2 would be needed | The freeze tag (Technical Plan §6). After it, fixes are additive only | F-06, F-41, F-08 |

--------------------------------------------------------------------------------

## Non-Functional Requirements

*   **Security:**
    *   Identity comes only from the certificate's URI SAN (rule 13). `Envelope` identity, when present, must match it.
    *   The development CA is for dev and CI only. Its output is git-ignored, its keys are never committed, and it refuses to run in production.
    *   No secret appears in a message: no API key and no robot secret. `Hello` reserves the self-declared `robot_id`.
    *   A dispatch can only name a file from the robot's own inventory (R8).
*   **Safety (rules 3, 4 and 7):**
    *   `stop_request` declares its real effect, and no v1 command is called an emergency stop.
    *   Expired commands are refused on the robot, judged by a round-trip clock estimate.
    *   A reset names the error it clears and carries the confirmation.
*   **Bandwidth:**

    Estimated at the IP layer: a position with its TLS, HTTP/2, gRPC and TCP/IP headers, plus HTTP/2 keepalives every 10 s and clock probes every 30 s.

    | Position message | Bytes per position, at the IP layer | Per day at 1 Hz |
    | --- | --- | --- |
    | Identity left empty after `Hello` (Technical Plan §2) | about 150 | about 15 MB |
    | Full `Envelope` identity (three UUID strings) | about 260 | about 25 MB |

    v1 agents leave identity empty after `Hello`. No source sets a data budget; the cost is tracked in Risks & Mitigations.
*   **Compatibility:**
    *   v1 is additive-only once the freeze tag is set (rule 18), and enforced by `buf breaking` before and after the tag.
    *   The generated Python runs on the robots' fixed runtime.
*   **Transport independence (rule 19):** reliability lives in `seq`, command IDs, event IDs, expiry, revisions and snapshots, not in gRPC. Every body F-06 defines is under 64 KiB, and uploads stay on `Ingest.Upload` (rule 20).
*   **Rollout:**
    *   Nothing in the field changes in F-06.
    *   The field robots move to this platform through F-41, one at a time. Rolling a robot back means pointing today's agent back at the pilot platform's gateway.

## Additional Resources

*   [`RFC-F-06-robot-protocol.md`](RFC-F-06-robot-protocol.md): the brainstorm, its review and the decisions.
*   Inputs:
    *   [`edge-comms-agent/`](../inputs/edge-comms-agent/SOURCE.md): the protos, [`command_channel.py`](../inputs/edge-comms-agent/agent/command_channel.py), `commands.py`, `requirements.txt` and `docs/ROBOT_ONBOARDING.md`;
    *   [`edge-navigation/`](../inputs/edge-navigation/SOURCE.md): `robot_navigator.proto` and `NAV_CONTRACT_ANSWERS.md`;
    *   [`robots/versions.md`](../inputs/robots/versions.md).
*   ADRs: [ADR-0004](../adr/0004-robot-link-grpc-then-mqtt.md), [ADR-0006](../adr/0006-command-semantics-and-stop-request.md), [ADR-0027](../adr/0027-per-install-robot-ca-and-platform-keys.md), [ADR-0029](../adr/0029-robot-protocol-precedence.md) and [ADR-0030](../adr/0030-tls-on-internal-hops.md).

## Future Improvements

*   **`return_to_dock`.** A command that really goes to the dock, once the nav stack can do it. Verb numbers 17–29 are free for it.
*   **A stop request that halts without latching an error,** declared by an upgraded robot as a new `CommandEffect` value.
*   **Platform-issued pause and resume,** once the nav stack exposes those calls outside its web app.
*   **Mission contents through `Ingest.Upload`,** if the console needs to show a robot mission file's waypoints.
*   **A per-tenant position rate,** delivered on the config path.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Build order

**The phase gate.** These apply to every phase and are not repeated in the items:
*   **Before the commit, run locally:**
    *   `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm check:workspaces`;
    *   in `packages/proto`: `pnpm exec buf lint` and `pnpm exec buf format --diff --exit-code`;
    *   from Phase 2 on, in `packages/proto/python`: `uv sync --group robot --group dev`, `uv run python generate.py`, `uv run ruff check`, `uv run ruff format --check`, `uv run mypy src tests` and `uv run pytest`;
    *   `pnpm check:docs` and `uv run --no-project --with pytest pytest tools/`.
*   **Build notes:** a "Build notes" entry for the phase is appended at the end of this design.
*   **Go-ahead:** the author gives the go-ahead before the commit.
*   **After the push:** the CI jobs `proto`, `proto-python` (from Phase 2 on), `node` and `repo-checks` pass.

**One commit per phase:**
1. **The contract** (items 1–15). The `.proto` files, the Buf configuration with a pinned `buf` binary, the README, the breaking-check gate, ADR-0041, the documents and the backlog. The breaking check is on, and its exception is used once (item 13).
2. **Generated code** (items 16–21). The TypeScript and Python packages, the shared fixture, and the size test.
3. **The development robot CA, the simulated robot and the test server** (items 22–28). The scenarios and their schema, the tests, and the `done` status change.

**Status triggers:**
*   F-06 becomes `approved` when the author approves this design.
*   It becomes `building` with the Phase 1 commit.
*   It becomes `done` in a small follow-up commit after the Phase 3 commit's CI is green.

### Target Files to Create/Modify

#### Phase 1: the contract

##### 1. `packages/proto/humanagi/robot/v1/placeholder.proto` (Delete)

*   **Type / Scope:** protobuf.
*   **Proposed changes:** delete it in the Phase 1 commit. Deleting it is a breaking change, which item 13's exception covers.

##### 2. `packages/proto/humanagi/robot/v1/*.proto` (Create): `common`, `envelope`, `robot_link`, `hello`, `state`, `pose`, `events`, `commands`, `missions`, `routes`, `guide`, `ingest`

*   **Type / Scope:** protobuf, package `humanagi.robot.v1`. Each file starts with `syntax = "proto3";` and `package humanagi.robot.v1;`.
*   **Proposed changes:**
    *   Write every message, field, number, type and enum value exactly as the **Wire schema** appendix lists them.
    *   Imports follow its import graph. No other imports are allowed, because moving a type between files later is a breaking change.
    *   Comments give, at each type:
        *   the robot rules (R1–R11), clock rules and size bounds that apply to it;
        *   the identity rule on the `Envelope`;
        *   the convention for 30–39 on the `Envelope`'s `oneof`, whose comment is the single authoritative allocation table (Technical Plan §2);
        *   for each placeholder message, its owner, that fields are added and never renumbered, and that the owner states the size bound.
    *   Field names are in `snake_case`. Enum values carry their type's prefix.

##### 3. `packages/proto/buf.yaml` (Modify)

*   **Type / Scope:** Buf configuration. `breaking: use: [FILE]` is already set.
*   **Proposed changes:**
    *   The module becomes `- path: .` with `excludes: [node_modules, python, gen]`, so buf never sees the `.proto` files inside `@grpc/grpc-js` or the Python virtual environment.
    *   Lint keeps `use: [STANDARD]`, and adds `except: [RPC_REQUEST_STANDARD_NAME, RPC_RESPONSE_STANDARD_NAME, RPC_REQUEST_RESPONSE_UNIQUE, SERVICE_SUFFIX]`, with a comment giving each reason: CLAUDE.md §7 and §11 fix these names.
    *   The header comment cites ADR-0041 instead of ADR-0029.

##### 4. `packages/proto/README.md` (Create)

*   **Type / Scope:** contract documentation, the normative copy that F-08 and F-41 implement against.
*   **Proposed changes:** sections for:
    *   **Robot rules** R1–R11 (Technical Plan §4).
    *   **Time:** the clock method of Technical Plan §5, with the worked example.
    *   **Numbers:** a pointer to the `oneof` comment in `envelope.proto`.
    *   **Lineage:** the full lineage table, one row per v1 message, plus field-by-field mappings for `Hello` and `MissionResult`.
    *   **Encoding:** a SHA-256 is 32 bytes in `RobotMissionFile.sha256` and `Chunk` fields, and lowercase hex in `Command.revision`.
    *   **Size bounds:** the limits, why 64 KiB, and the inventory overflow rule.
    *   **Uploads:** the `ChunkAck` rules.
    *   **The freeze rule.**
    *   **"Do not":** never reuse a number, never put file contents on the control stream, and never trust `Envelope` identity over the certificate.

##### 5. `tools/proto_breaking_gate.py`, `tools/test_proto_breaking_gate.py` (Create)

*   **Type / Scope:** repository check (ADR-0025).
*   **Proposed changes:**
    *   **What the script does.** It takes `--event`, `--before`, `--after` and `--base-sha` (item 6 gives the invocation). For a pull request the range is `base-sha..after`. It reads:
        *   `git tag -l robot-proto-v1-frozen`;
        *   the commit messages in `before..after`;
        *   the paths changed in that range.

        It writes `mode` and `against` to `$GITHUB_OUTPUT`.
    *   **The modes:**
        *   `skip`, when the tag doesn't exist and one single commit in the range both has `[proto-breaking-approved]` in its message and changes a path matching `docs/adr/0041-*.md`;
        *   `check-previous-and-tag`, when the tag exists;
        *   otherwise `check-previous`.
    *   **What `against` is:**
        *   `.git#ref=<before>,subdir=packages/proto` for a push;
        *   `.git#ref=<merge-base with origin/develop>,subdir=packages/proto` when `before` is all zeros (a new branch);
        *   `.git#ref=<base-sha>,subdir=packages/proto` for a pull request.
    *   **The tests** run it against throwaway git repositories, one case each:
        *   marker and ADR change;
        *   marker only;
        *   ADR change only;
        *   tag present with the marker;
        *   a push of several commits with the marker in a middle commit;
        *   a new branch;
        *   a pull request;
        *   the marker and the ADR change in different commits (not skipped);
        *   no tag and no marker (`check-previous`).

##### 6. `.github/workflows/ci.yml` (Modify)

*   **Type / Scope:** CI, the `proto` job.
*   **Proposed changes:**
    *   **Checkout** gets `fetch-depth: 0`.
    *   **A gate step** (id `gate`) runs `python3 tools/proto_breaking_gate.py --event ${{ github.event_name }} --before ${{ github.event.before }} --after ${{ github.sha }} --base-sha ${{ github.event.pull_request.base.sha }}`.
    *   **First `bufbuild/buf-action@v1` step:** `input: packages/proto`, `version: 1.76.0` (the catalog's pin), `lint: true`, `format: true`, `push: false`, `breaking: ${{ steps.gate.outputs.mode != 'skip' }}`, `breaking_against: ${{ steps.gate.outputs.against }}`. It replaces `ci.yml:162`, `breaking: false # added in F-06, once main contains real protos`.
    *   **Second `buf-action` step,** run only `if: steps.gate.outputs.mode == 'check-previous-and-tag'`, with `version: 1.76.0`, `breaking: true`, `push: false`, `breaking_against: .git#tag=robot-proto-v1-frozen,subdir=packages/proto`, and lint and format off.
    *   **The `repo-checks` job** already runs `pytest tools/`, which picks up the gate's tests.

##### 7. `docs/adr/0041-robot-protocol-v1-and-robot-side-shim.md` (Create)

*   **Type / Scope:** ADR, using `docs/adr/template.md`.
*   **Proposed changes:**
    *   **Status:** Accepted. Decision log: D-29.
    *   **A recorded exception to ADR-0025:** `packages/proto/python` targets Python 3.8 and 3.10, matching the robots (today's agent's `docs/ROBOT_ONBOARDING.md` §1), not 3.12.
    *   **Content:** Technical Plan §10's points, with the rejected alternatives. It links to `packages/proto/README.md` for the lineage table.
    *   **The ADR-0027 amendment** names the sentence it replaces: "`robot-link` and `ingest` hold only public material: the CA chain and the revocation cache". That becomes "…hold the CA chain, the revocation cache and their own server key".

##### 8. `docs/adr/0029-robot-protocol-precedence.md`, `docs/adr/0027-per-install-robot-ca-and-platform-keys.md`, `docs/adr/0006-command-semantics-and-stop-request.md`, `docs/adr/README.md` (Modify)

*   **Type / Scope:** ADR notes. Accepted ADRs are not rewritten, apart from a status line or a dated note.
*   **Proposed changes:**
    *   **ADR-0029:** `Status: Superseded by ADR-0041`.
    *   **ADR-0027:** a dated "Amended by ADR-0041" note on server certificates, the signer's constraints and the replaced sentence. The header's "Amended by" line and the key-table row for the intermediate are updated to match.
    *   **ADR-0006:** a dated note giving the default time-to-live per verb: 10 s, and 30 s for dispatch.
    *   **ADR README:**
        *   ADR-0029's row status becomes "Superseded by ADR-0041".
        *   A row is added for ADR-0041: decision D-29, "Robot protocol v1: clean messages and a robot-side shim; supersedes ADR-0029, amends ADR-0027", phase 1, Accepted.
        *   Line 5's "(D-01 to D-39)" stays as it is, because no decision ID is added.

##### 9. `CLAUDE.md` (Modify)

*   **Type / Scope:** a source document.
*   **Proposed changes:**
    *   **Line 15:** "ADR-0001 … ADR-0041 (one per decision D-01 … D-39; ADR-0041 replaces ADR-0029 for D-29; …)", and ADR-0041 is added to the list of items that wrote ADRs (F-06).
    *   **§2 rule:** none changes.
    *   **§4 layout:** add `robot-sim/  Simulated robots and a test link server (dev and CI only)` under `packages/`. The `buf breaking` command becomes `buf breaking --against '.git#branch=develop'`. The tooling line notes the exception ADR-0041 records: `packages/proto/python` targets Python 3.8 and 3.10, the robots' runtime.
    *   **No counterpart in the architecture document:** §4's layout and command, §5.2, and line 15.
    *   **§5.2, first bullet,** becomes: "The robot protocol (ADR-0041) keeps the fixed `Envelope`, its field numbers and the services. Existing Edge Comms Agent messages in `docs/inputs/` are carried over where they are clean, and replaced, with a recorded reason, where they fail the check against the inputs. Missing fields get new numbers; numbers are never reused. Today's agent reaches the platform through a robot-side shim (F-41). Body fields 30–39 are reserved for the config path."
    *   **§7, the `Envelope` block:**
        *   add `MissionInventory inventory = 16;`, `ClockProbe clock_probe = 17;` and `ClockSample clock_sample = 25;`, each with a short comment, and a line comment `// 30–39: config path, reserved by convention`;
        *   the `seq` comment becomes `// per direction, per connection; a connection runs from one Hello to the next`;
        *   the `message_id` comment becomes `// UUID, used for acks and deduplication; may be empty on Pose`.
    *   **§11:** the `Chunk` block gains `bytes file_sha256 = 7;` and `uint64 file_size = 8;` (last chunk only). A sentence gives the `ChunkAck` states.
    *   **§17:** the D-29 row becomes: "Robot protocol v1: fixed Envelope and field numbers; existing messages carried over where clean, replaced with a recorded reason where they fail the inputs check; today's agent reaches the platform through a robot-side shim; fields 30–39 for the config path (ADR-0041)".

##### 10. `docs/architecture/architecture-design.md` (Modify)

*   **Type / Scope:** the source of truth. It must stay identical to CLAUDE.md where they overlap.
*   **Proposed changes**, at their locations in this file:
    *   **Line 300:** "…; the protobuf messages themselves carry over" becomes "…; today's agent is bridged by a robot-side shim (F-41), and the v1 messages are defined in F-06 (ADR-0041)".
    *   **The `Envelope` block (line 303):** the same changes as item 9's §7.
    *   **The `Chunk` block (line 800):** the same changes as item 9's §11.
    *   **Table 24, D-29 row:** the same text as item 9's §17.
    *   **The claude.ai original:** the author copies these edits into the original architecture document on claude.ai, which the repository's copy is exported from (CLAUDE.md, "Reference material").

##### 11. `docs/backlog.md` (Modify)

*   **Type / Scope:** backlog.
*   **Proposed changes:**
    *   **F-06:**
        *   its "Implements" line cites ADR-0041 instead of ADR-0029;
        *   its first bullet becomes "`packages/proto` defines `humanagi.robot.v1` (ADR-0041): Envelope incl. field 15 `RouteDeviation`, RobotLink, Ingest; existing Edge Comms Agent messages carried over where clean (see `docs/inputs/`)";
        *   its status changes on the triggers above.
    *   **F-00:** the `buf breaking` note becomes "turned on in F-06".
    *   **F-33:** "migration path agreed in ADR-0029" becomes "ADR-0041"; line 377's "ADR-0027, ADR-0029" becomes "ADR-0027, ADR-0041"; line 380's "per-robot `seq`" becomes "`seq` per direction and connection (ADR-0041)".
    *   **F-38, line 415:** "(body fields 30–39, ADR-0029)" becomes "(body fields 30–39, ADR-0041)".
    *   **F-41, "Robot-side shim for today's agent" (Full),** is inserted right after F-07, with the content of Technical Plan §10.
    *   **F-08 and F-41** each gain the acceptance item "if this item makes the first connection of a v1 agent or the shim to a non-dev install, set the tag `robot-proto-v1-frozen` and create its GitHub tag ruleset". F-08 also gains the line "`robot-link` speaks v1 only; the field robots reach it through F-41".
    *   **F-29** gains three items:
        *   issuing the `robot-link` and `ingest` server certificates from the robot CA;
        *   NTP slewing only after boot on the install host;
        *   "set the freeze tag at the first customer install release, if it isn't set yet".
    *   **F-07** gains: "the enrollment signer ignores requested extensions; robot certificates get `clientAuth` only and exactly one URI SAN".
    *   **F-10, line 179:** "Return to dock" becomes "End mission", plus the reconnect prompt from Technical Plan §4.

##### 12. `docs/designs/F-06-protobuf-contract.md`, `docs/designs/README.md` (Modify)

*   **Type / Scope:** this design.
*   **Proposed changes:**
    *   At approval: "Status: Proposed → Approved", and this design's row in `docs/designs/README.md` is updated.
    *   Per phase: a "Build notes" entry is appended.

##### 13. The Phase 1 commit message

*   **Type / Scope:** process.
*   **Proposed changes:** the commit carries `[proto-breaking-approved]`, because it deletes `placeholder.proto` and creates ADR-0041. That is the exception's only planned use.

##### 14. `pnpm-workspace.yaml`, `pnpm-lock.yaml` (Modify); `packages/proto/package.json` (Create, minimal)

*   **Type / Scope:** the pinned `buf` binary, so Phase 1's gate can run `pnpm exec buf`.
*   **Proposed changes:**
    *   **Catalog:** `"@bufbuild/buf": 1.76.0`. If its binary needs its install script, add it to `onlyBuiltDependencies`.
    *   **Minimal `package.json`:** `@humanagi/proto`, private, with the devDependency `@bufbuild/buf` (`catalog:`) and scripts `"lint": "buf lint"`, `"format": "buf format --diff --exit-code"` and `"test": "buf lint"` (for `check:workspaces`). Phase 2 completes it.

##### 15. Backlog and documents check

*   **Type / Scope:** process, part of the Phase 1 gate.
*   **Proposed changes:** besides `pnpm check:docs`, read side by side the D-29 text in CLAUDE.md §17 and Table 24, CLAUDE.md §5.2, and the architecture document's line 300. The drift check compares only decision IDs and `Envelope` fields.

#### Phase 2: generated code

##### 16. `pnpm-workspace.yaml`, `pnpm-lock.yaml` (Modify)

*   **Type / Scope:** workspace catalog.
*   **Proposed changes:** new catalog entries `ts-proto: 2.25.0`, `"@bufbuild/protobuf": 2.17.0` and `"@grpc/grpc-js": 1.14.7`.

##### 17. `packages/proto/package.json`, `tsconfig.json`, `vitest.config.ts`, `buf.gen.yaml`, `src/index.ts` (Create); `.prettierignore`, `eslint.config.js`, `.gitignore` (Modify)

*   **Type / Scope:** the TypeScript workspace `@humanagi/proto`.
*   **Proposed changes:**
    *   **`package.json`** (completing item 14's minimal file):
        *   private, `"type": "module"`, `"exports": { ".": "./src/index.ts" }`;
        *   dependencies `@bufbuild/protobuf` and `@grpc/grpc-js`;
        *   devDependencies `ts-proto`, `@bufbuild/buf`, `typescript`, `vitest` and `@types/node`, all `catalog:`;
        *   scripts:
            *   `"generate": "buf generate"`;
            *   `"prepare": "buf generate"`;
            *   `"typecheck": "buf generate && tsc -p tsconfig.json"`;
            *   `"test": "buf generate && vitest run"`.
    *   **`buf.gen.yaml`** (`version: v2`):
        *   `inputs: [{ directory: . }]`;
        *   `clean: true`;
        *   one plugin, `local: [node_modules/.bin/protoc-gen-ts_proto]`, with `out: gen/ts`, `include_imports: true` and `include_wkt: true`;
        *   options `outputServices=grpc-js`, `forceLong=bigint`, `useDate=true`, `esModuleInterop=true`, `importSuffix=.js`, `exportCommonSymbols=false`, `outputIndex=false`.
    *   **`src/index.ts`** has one `export * from "../gen/ts/humanagi/robot/v1/<file>.js";` line per generated file.
    *   **`tsconfig.json`:** `"extends": "../../tsconfig.base.json"`, `"include": ["src", "gen/ts", "vitest.config.ts"]`.
        *   Phase 2 checks that the generated code typechecks under the strict base.
        *   If it doesn't, the fallback is recorded in the build notes: a second `tsconfig.build.json` with the failing options relaxed, compiling `gen/ts` to `dist/`, with `exports` pointing to `dist/index.js` and `dist/index.d.ts`.
    *   **Ignores:**
        *   `.prettierignore` and the global ignores in `eslint.config.js` gain `packages/proto/gen/`;
        *   `.gitignore` keeps `packages/proto/gen/`, and adds `packages/proto/python/src/` (all generated), `deploy/compose/dev-robot-ca/` and `packages/robot-sim/.certs/`.

##### 18. `packages/proto/src/examples.ts`, `src/roundtrip.test.ts`, `src/size.test.ts` (Create); `packages/proto/fixtures/synthetic/hello-envelope.json`, `hello-envelope.bin`, `README.md` (Create)

*   **Type / Scope:** unit tests and the synthetic fixture.
*   **Proposed changes:**
    *   **`hello-envelope.json`** holds one whole `Envelope` carrying a `Hello`, in proto3 canonical JSON: synthetic UUIDs, `seq` 1, `sent_at` in whole milliseconds, `schema` "humanagi.robot.v1", `agent_kind` = `AGENT_KIND_SIMULATOR`, and the simulator's `supported_commands`.
    *   **`examples.ts`** builds one filled example of every message. The `Hello` example is read from that JSON. A test iterates the package's message descriptors and fails on any message without an example.
    *   **`roundtrip.test.ts`** encodes and decodes each example and checks it is unchanged.
        *   With `UPDATE_FIXTURES=1`, it writes `hello-envelope.bin`.
        *   Otherwise it checks that the committed `.bin` equals the encoding the current code produces.
    *   **`size.test.ts`** builds every `Envelope` body F-06 defines (not `Chunk` or `ChunkAck`) at the bounds of Technical Plan §2, wraps it in an `Envelope` with maximal identity fields, and checks the encoded `Envelope` is under 64 KiB. This includes a 200-file inventory with 128-byte names.
    *   **`fixtures/synthetic/README.md`** says the data is synthetic (CLAUDE.md §5.2).

##### 19. `packages/proto/python/pyproject.toml`, `uv.lock`, `.python-version`, `generate.py`, `tests/test_roundtrip.py` (Create)

*   **Type / Scope:** the Python project `humanagi-robot-proto`, managed with `uv`.
*   **Proposed changes:**
    *   **`pyproject.toml`:**
        *   **`[project]`:** `name = "humanagi-robot-proto"`, `requires-python = ">=3.8"`, and `dependencies = ["protobuf>=4.25.3,<5", "grpcio>=1.59.3,<1.60"]`.
        *   **`[tool.uv]`:** `package = false`. Code is generated into `src/` and ignored by git, so no build backend is needed.
        *   **`[dependency-groups]`:**
            *   `robot = ["protobuf==4.25.3", "grpcio==1.59.3"]`;
            *   `dev = ["grpcio-tools==1.59.3", "setuptools<70", "mypy-protobuf==3.6.0", "mypy==1.14.1", "pytest==8.3.5", "ruff==<the pin in workers/worker/pyproject.toml>"]`. `setuptools<70` is needed because `grpcio-tools` 1.59 imports `pkg_resources`.
        *   **`[tool.pytest.ini_options]`:** `pythonpath = ["src"]`.
        *   **`[tool.ruff]`:** `target-version = "py38"`, `extend-exclude = ["src/humanagi/robot/v1"]`.
        *   **`[tool.mypy]`:** `python_version = "3.8"`, `strict = true`, `mypy_path = "src"`, plus an override `ignore_missing_imports = true` for `grpc`. The generated `.pyi` stubs are checked; the generated `.py` files are excluded. If strict mypy rejects `_pb2_grpc.pyi`, that file is excluded too, and the build notes record it.
    *   **`.python-version`:** `3.10`, the default for local runs. CI sets 3.8 and 3.10 explicitly.
    *   **`uv.lock`:** created with `uv lock`, which must succeed under Python 3.8. That confirms the 3.8 pins.
    *   **`generate.py`** deletes and recreates `src/`, runs `python -m grpc_tools.protoc -I .. -I <grpc_tools package>/_proto --python_out=src --grpc_python_out=src --mypy_out=src --mypy_grpc_out=src` over `../humanagi/robot/v1/*.proto`, and writes empty `__init__.py` files under `src/humanagi`, `src/humanagi/robot` and `src/humanagi/robot/v1`. All of `src/` is ignored by git.
    *   **`tests/test_roundtrip.py`:**
        *   it parses `../fixtures/synthetic/hello-envelope.json` into a whole `Envelope` (`json_format.Parse`), decodes `hello-envelope.bin`, and checks the two are equal;
        *   it round-trips one example of every message;
        *   it checks the SHA-256 bytes-to-hex rule.

##### 20. `.github/workflows/ci.yml` (Modify)

*   **Type / Scope:** CI, a new job `proto-python`.
*   **Proposed changes:**
    *   `strategy.matrix.python: ["3.8", "3.10"]` and `defaults.run.working-directory: packages/proto/python`.
    *   Steps:
        1. checkout;
        2. `astral-sh/setup-uv@v10.4.2` with `python-version: ${{ matrix.python }}`;
        3. `uv sync --locked --group robot --group dev`;
        4. `uv run python generate.py`;
        5. `uv run ruff check`;
        6. `uv run ruff format --check`;
        7. `uv run mypy src tests`;
        8. `uv run pytest`.

##### 21. `packages/proto/README.md` (Modify)

*   **Type / Scope:** documentation.
*   **Proposed changes:** add how to regenerate the TypeScript and Python code, and the fixture update command.


#### Phase 3: the development robot CA, the simulated robot and the test server

##### 22. `deploy/compose/scripts/dev-robot-ca.sh` (Create)

*   **Type / Scope:** Bash, dev and CI only. It needs OpenSSL 3, which the CI runners have; on macOS, Homebrew's `openssl@3`. The script checks `openssl version` and stops with a message otherwise.
*   **Proposed changes:**
    *   **Options:** `--out <dir>`, resolved against the current directory, defaulting to `deploy/compose/dev-robot-ca/` under the repository root.
    *   **Subcommands:**
        *   `init`: *(Changed later; see "Drift report (2026-12-17)" at the end.)* creates `ca.pem` and `ca.key` if absent. It is idempotent.
        *   `robot <tenant-uuid> <robot-uuid>`: writes `robots/<robot-uuid>/cert.pem` and `key.pem`.
        *   `server [name…]`: writes `servers/<first-name>/cert.pem` and `key.pem`. With no names, it uses `robot-link ingest localhost` plus IP 127.0.0.1.
        *   `negatives`: writes `negatives/<case>/cert.pem` and `key.pem` for these cases:
            *   `wrong-ca`, signed by a throwaway second CA;
            *   `expired`, with `openssl ca` and a minimal config, `-startdate 20200101000000Z -enddate 20200102000000Z`;
            *   `server-only` (`serverAuth`);
            *   `no-uri-san`;
            *   `two-uri-sans`;
            *   `both-usages`.
    *   **Certificate issuing:** EC P-256, with an extension file per certificate, following `deploy/compose/scripts/dev-certs.sh`'s `issue()`. The code is copied, not shared, so the script can be deleted when F-07 lands.
    *   **Key permissions:** mode 600.
    *   **Guard:** it refuses when `NODE_ENV=production` or `/etc/humanagi` exists, and prints "dev and CI only".

##### 23. `packages/robot-sim/package.json`, `tsconfig.json`, `vitest.config.ts`, `README.md`, `src/index.ts`, `src/testing/index.ts`, `src/test/certs.setup.ts` (Create); `pnpm-workspace.yaml`, `pnpm-lock.yaml` (Modify)

*   **Type / Scope:** the TypeScript workspace `@humanagi/robot-sim`.
*   **Proposed changes:**
    *   **`package.json`:**
        *   private, ESM, with `"exports": { ".": "./src/index.ts", "./testing": "./src/testing/index.ts" }`;
        *   dependencies `@humanagi/proto` (`workspace:*`), `@grpc/grpc-js` and `ajv` (both `catalog:`);
        *   devDependencies `tsx`, `typescript`, `vitest` and `@types/node`, all `catalog:`;
        *   scripts: `"sim": "tsx src/cli.ts"`, `"test": "vitest run"`, `"typecheck": "tsc -p tsconfig.json"`.
    *   **`tsconfig.json`** extends the base and includes `src`, `fixtures` and `vitest.config.ts`.
    *   **Catalog:** `pnpm-workspace.yaml` gains `ajv: 8.20.0`, used through `ajv/dist/2020`.
    *   **`vitest.config.ts`** has a 60 s timeout for the link tests, and the global setup `src/test/certs.setup.ts`.
    *   **`src/test/certs.setup.ts`** resolves the repository root from its own location (`new URL("../../../..", import.meta.url)`). It runs `deploy/compose/scripts/dev-robot-ca.sh --out <root>/packages/robot-sim/.certs` (git-ignored) with these subcommands, in order:
        1. `init`;
        2. `robot 00000000-0000-4000-8000-0000000000a1 00000000-0000-4000-8000-0000000000b1`;
        3. `robot 00000000-0000-4000-8000-0000000000a1 00000000-0000-4000-8000-0000000000b2`;
        4. `server`;
        5. `negatives`.

        It regenerates the certificates when `.certs` is missing or the CA is older than 30 days.
    *   **The README** covers:
        *   development certificates (dev and CI only) issued with item 22's script; they mirror ADR-0027 until F-07;
        *   the CLI and the scenarios;
        *   that `TestLinkServer` is a test double.

##### 24. `packages/robot-sim/src/robot.ts`, `nav.ts`, `clock.ts`, `dedup.ts`, `events.ts`, `identity.ts`, `proxy.ts`, `scenario.ts`, `tls.ts`, `cli.ts`, `testing/server.ts` (Create)

*   **Type / Scope:** library and CLI. The API:
    ```text
    class SimRobot {
      constructor(opts: { target: string; cert: string; key: string; ca: string;
        robotId: string; tenantId: string; inventory?: { name: string; content: string }[];
        setup?: { activity?: Activity; errorId?: string }; pose?: "known" | "unknown";
        positionHz?: number; waypointMs?: number /*200*/; captureMs?: number /*100*/;
        endMissionDelayMs?: number /*500*/; reconnectMinMs?: number /*500*/;
        clock?: () => number; viaProxy?: boolean })
      start(): Promise<void>; close(): Promise<void>
      blackhole(ms: number): Promise<void>; restart(): Promise<void>
      editMission(name: string, content: string): void
      startManualRun(name: string): void; openSecondStream(): Promise<void>
      readonly transcript: Envelope[]      // everything it sent
    }
    class TestLinkServer {
      constructor(opts: { cert: string; key: string; ca: string;
        keepaliveTimeMs?: number /*10_000*/; keepaliveTimeoutMs?: number /*5_000*/ })
      listen(port?: number): Promise<number>; close(): Promise<void>
      sendCommand(robotId: string, cmd: Command): void
      delayClockSamples(ms: number): void
      readonly transcript: { robotId: string; envelope: Envelope }[]
      onConnect / onDisconnect(handler)
    }
    runScenario(file: string, opts: { robot: "sim" | { connect: (port: number, setup: Setup) => Promise<void> };
      agentKind?: AgentKind }): Promise<{ pass: boolean; diffs: string[] }>
    ```
*   **Proposed changes:**
    *   **`robot.ts`:**
        *   the connection; the order on connect (R2); `seq` per direction; the position timer; empty identity after `Hello`; no `message_id` on `Pose`; command handling in R1's order; and the event buffer (`events.ts`).
        *   **Events:** `MISSION_STARTED` on dispatch acceptance; `WAYPOINT_REACHED` then `CAPTURE_DONE` at each waypoint; `MISSION_FINISHED` at the end of a run; `ERROR_RAISED` when an error latches and `ERROR_CLEARED` on reset. It sends no `ARRIVED`, because it has no guide runs.
        *   **`StateSnapshot`:** after every state change, and every 5 s.
        *   **A stop during a run:** the dispatch completes with `MISSION_RESULT_CANCELLED`, then the error latches.
        *   **`INVALID`:** a mission name with a separator or an absolute path, or a reset without `confirmed_at`.
        *   **Unknown position:** with `pose: "unknown"` it sends `Pose.unknown`.
        *   **After `restart()`:** the nav state (a run in progress, a latched error), the remembered IDs and the event buffer survive; `seq` and the clock estimate are reset.
        *   **Reconnecting:** after `close()`, a blackhole or a restart, it reconnects after `reconnectMinMs`, with exponential backoff up to 5 s and no limit.
        *   **Client keepalive:** 10 s, with a 5 s timeout.
    *   **`nav.ts`:** a pure function from state and command to the next state, events and acknowledgement, following this table:

        | State \ verb | dispatch | pause | resume | skip POI | end mission | stop request | reset |
        | --- | --- | --- | --- | --- | --- | --- | --- |
        | IDLE | ACCEPTED → NAVIGATING | not allowed | not allowed | not allowed | not allowed | ACCEPTED → ERROR (new `error_id`) | not allowed |
        | NAVIGATING or INSPECTING | not allowed | ACCEPTED → PAUSED | not allowed | ACCEPTED, `WAYPOINT_SKIPPED` | ACCEPTED, then home, then COMPLETED → IDLE | ACCEPTED → ERROR | not allowed |
        | PAUSED | not allowed | not allowed | ACCEPTED → previous state | not allowed | ACCEPTED, then home, then COMPLETED → IDLE | ACCEPTED → ERROR | not allowed |
        | ERROR | not allowed | not allowed | not allowed | not allowed | not allowed | ACCEPTED, then COMPLETED at once (error unchanged) | matching `error_id`: ACCEPTED, then COMPLETED → IDLE; otherwise `REJECTED` / `REVISION_MISMATCH` |

        Cells give the answer and the state change. Every `ACCEPTED` command then completes as Technical Plan §3's acknowledgement sequence says. "Not allowed" is `REJECTED` / `NOT_ALLOWED_IN_STATE`. CHARGING, GUIDING and MAINTENANCE are reached only through scenario `setup`, where every verb except `stop_request` is not allowed.
        *   **Defaults:** *(Changed later; see "Drift report (2026-12-17)" at the end.)* the inventory holds `fixtures/synthetic/example-mission.json`; timing follows the constructor defaults. The robot enters ERROR only through `stop_request` or `setup`.
        *   **`Hello`** declares the seven verbs with the effects of Technical Plan §3.
    *   **`clock.ts`:** the estimator of Technical Plan §5, with an injectable monotonic clock.
    *   **`dedup.ts`:** remembered final answers, kept for `ttl_ms` + 60 s.
    *   **`identity.ts`:** parses the URI SAN with Node's `X509Certificate`, and rejects no SAN, two SANs, or a wrong scheme.
    *   **`proxy.ts`:** a local TCP proxy, which `blackhole(ms)` pauses in both directions. With `viaProxy: false`, `blackhole` throws.
    *   **`tls.ts`:** builds client credentials with `credentials.createFromSecureContext(tls.createSecureContext({ minVersion: "TLSv1.3", ca, cert, key }))`, and checks the server certificate's `serverAuth` usage and hostname.
    *   **`testing/server.ts`:**
        *   a `@grpc/grpc-js` server whose own secure context sets the TLS 1.3 minimum (not the global `tls.DEFAULT_MIN_VERSION`);
        *   it reads the peer certificate with `call.getAuthContext().sslPeerCertificate`, or, if that API is missing, from the HTTP/2 session's TLS socket; the build notes record which;
        *   it answers `ClockProbe`, and queues commands from `sendCommand` until it has answered the connection's first probe;
        *   it implements R10 (the newest stream from a certificate wins, and the old one is closed) and closes a stream that sends no `Hello` within 5 s;
        *   it keeps an unknown enum value it receives as "unknown";
        *   it records the transcript, and enforces no other identity rules.
    *   **`scenario.ts`:** loads a scenario, checks it against `fixtures/scenario.schema.json`, plays the platform side with a `TestLinkServer`, runs the steps, and compares the expected messages. It matches only the listed fields, and binds `$name` placeholders on first match.
    *   **`cli.ts`:**
        *   `--target <host:port>`, `--certs <dir>` (the CA from `<dir>/ca.pem`; robot N uses the Nth directory under `robots/` in name order; identities come from each certificate's URI SAN), `--robots <n>`, and `--cert`/`--key`/`--ca` for one robot;
        *   `--scenario <file>` runs a scenario against a local `TestLinkServer`;
        *   `--target` without `--scenario` runs robots against another platform for smoke or load, with no expectations.

##### 25. `packages/robot-sim/fixtures/scenario.schema.json`, `packages/robot-sim/fixtures/synthetic/README.md`, `example-mission.json` and the scenario files (Create)

*   **Type / Scope:** the conformance scenarios, shared with F-41.
*   **Proposed changes:**
    *   **The schema** (JSON Schema draft 2020-12):

        ```text
        { name, description,
          setup: { inventory: [{ name, content }], activity?, error_id? },
          steps: [{ id, at_ms, action: "send_command" | "edit_mission" | "close" | "blackhole"
                    | "restart" | "delay_clock_samples" | "send_unknown_body" | "wait"
                    | "start_manual_run" | "open_second_stream" | "withhold_hello",
                    command?: <a Command in proto3 canonical JSON, verb optional>,
                    issued_offset_ms?, name?, content?, field_number?, ms? }],
          expect: [{ id, kind: "message" | "absent", body: "hello" | "state" | "pose" | "event"
                    | "inventory" | "ack" | "clock_probe" | "stream_end",
                    match: { <field path>: <value or "$name"> }, within_ms?, exclusive? }],
          exempt?: { <AgentKind value name>: [<step or expect id>] } }
        ```

        **Rules:**
        *   **Time:** `at_ms` counts from the scenario's start. `issued_offset_ms` sets the command's `issued_at` relative to the step's time.
        *   **Order:** `expect` entries are matched in order. Unlisted messages are allowed between them, unless the entry has `exclusive: true`.
        *   **Absence:** an `absent` entry checks that no matching message arrives within `within_ms`.
        *   **Placeholders:** a `$name` binds on its first match and must match afterwards. It is allowed in any string of a command.
        *   **Setup:** `setup` reaches `SimRobot` through its `setup` option, and F-41's robot through `connect(port, setup)`.
        *   **Exemptions:** `exempt` keys are `AgentKind` value names, for example `AGENT_KIND_SHIM`.

        A worked example sits in the schema's `examples`.
    *   **`fixtures/synthetic/README.md`** says the files are synthetic.
    *   **`example-mission.json`** follows the robot web app's mission files in the nav stack input: `mission_id`, `mission_name`, `home_node` and `steps`, where each step is `{"action": "navigate", "node": n}` or `{"action": "measure", "sensors": [...]}`. It has 3 navigate steps and 3 measure steps.
    *   **Scenarios:**
        *   `mission-run.json`;
        *   `late-stop.json` (CUJ 3; the stop is sent with `issued_offset_ms: -40000` on a connection with a fresh clock estimate, which is what a stalled link delivers);
        *   `reconnect-reoffer.json` (CUJ 4);
        *   `revision-mismatch.json` (CUJ 2);
        *   `reset-wrong-error.json` (CUJ 5);
        *   `offline-modes.json`;
        *   `unknowns.json` (R11: an unset verb, a route-version dispatch, and an unknown body sent to the robot);
        *   `second-stream.json` (R10);
        *   `connect-order.json` (R2, and the 5 s `Hello` timeout);
        *   `event-replay-after-restart.json` (R9, `from_previous_boot`);
        *   `reject-reasons.json` (each reason, plus commands that fail two checks to show R1's order; for example, unsupported and expired gives `UNSUPPORTED`);
        *   `ack-sequences.json` (the acknowledgement sequence per verb);
        *   `clock-unknown-reoffer.json` (R5);
        *   `manual-run.json` (R8, a run started on the robot).

##### 26. `packages/robot-sim/src/nav.test.ts`, `clock.test.ts`, `dedup.test.ts`, `identity.test.ts`, `tls.test.ts`, `offline.test.ts`, `conformance.test.ts`, `cli.test.ts`, `server.test.ts` (Create)

*   **Type / Scope:** unit, loopback and conformance tests.
*   **Proposed changes:**
    *   **`nav.test.ts`:** every cell of the state × verb table.
    *   **`clock.test.ts`:**
        *   the worked example;
        *   acceptance when `rtt / 2` is under 10 s;
        *   ageing out after 5 minutes;
        *   probing every 1 s, then every 5 s after 20 failures, then every 30 s;
        *   `CLOCK_UNKNOWN` before the first sample.
    *   **`dedup.test.ts`:** a repeat answered from memory, `CLOCK_UNKNOWN` not remembered, and the retention period.
    *   **`identity.test.ts`:** the URI SAN parser against `no-uri-san`, `two-uri-sans` and a good certificate.
    *   **`tls.test.ts`**, over mutual TLS:

        | Certificate | Refused by | Expected result |
        | --- | --- | --- |
        | `wrong-ca` | server TLS | handshake failure |
        | `expired` | server TLS | handshake failure |
        | `server-only` | server TLS | handshake failure |
        | A robot certificate presented as the server's | client TLS (`tls.ts`) | handshake failure |
        | A TLS 1.2 client (`minVersion` and `maxVersion` both `TLSv1.2`) | server | handshake failure |
        | `both-usages` | not refused by TLS | listed for F-07 and F-08 |
        | `no-uri-san`, `two-uri-sans` | not refused by TLS; covered by `identity.test.ts` | listed for F-07 and F-08 |

    *   **`offline.test.ts`:**
        *   `close`: the server sees the stream end within 1 s;
        *   `blackhole(30 s)` through the proxy: the server's keepalive expires within 20 s;
        *   `restart`: a new stream starts with `Hello` and `seq` 1, a remembered ID is answered from memory, and buffered events are replayed with `from_previous_boot`.
    *   **`conformance.test.ts`:** runs every scenario with `SimRobot`. Every scenario must pass.
    *   **`cli.test.ts`:** runs the CLI with `--scenario fixtures/synthetic/mission-run.json`, and runs `--robots 2 --certs <.certs>` against a `TestLinkServer`, checking two distinct robot IDs connect.
    *   **`server.test.ts`:** R10 (a second stream replaces the first), the 5 s `Hello` timeout, queued commands before the first probe, and an unknown `Activity` value kept as unknown.

##### 27. `docs/backlog.md` (Modify)

*   **Type / Scope:** backlog.
*   **Proposed changes:** item 11's backlog changes are made in the Phase 1 commit. This item is the `done` status change, in the follow-up commit after Phase 3's CI is green.

##### 28. `docs/designs/F-06-protobuf-contract.md` (Modify)

*   **Type / Scope:** this design.
*   **Proposed changes:** Phase 3's build notes, and the record of anything the phase confirmed (the `getAuthContext()` API, the strict-mypy result for `_pb2_grpc.pyi`).

### Verification Plan

*   **Build:** `pnpm install` (which runs `prepare`, so `buf generate`), then `pnpm typecheck`.
*   **Contract:** `buf lint` and `buf format --diff --exit-code` in `packages/proto`, and the CI `proto` job with its gate.
*   **Unit tests:** `pnpm test`, which covers `@humanagi/proto`'s round trips, fixture and sizes, and `@humanagi/robot-sim`'s tests, including every conformance scenario.
*   **Python:** the `proto-python` job on Python 3.8 and 3.10.
*   **Repository checks:** `pnpm check:docs` (decision IDs and `Envelope` fields), `uv run --no-project --with pytest pytest tools/` (including the breaking gate), and `pnpm check:workspaces`.
*   **Manual read:** the D-29 text in CLAUDE.md §17 and Table 24, CLAUDE.md §5.2, and the architecture document's line 300 (item 15).
*   **The CLI:** `cli.test.ts` covers the scenario mode and two robots in one process.

## Appendix: Wire schema

Every field of v1, as Phase 1 writes it. In the "Type" column, `rep` means repeated and `oneof x` means the field belongs to `oneof x`. `Timestamp` is `google.protobuf.Timestamp`.

**Import graph:**
*   no imports: `common`, `missions`, `routes`, `guide`, `pose`, `events`, `ingest`;
*   `hello` imports `common`;
*   `state` imports `common`, `missions`, `routes` and `pose`;
*   `commands` imports `common`, `routes` and `google/protobuf/timestamp.proto`;
*   `envelope` imports every body file and `timestamp`;
*   `robot_link` imports `envelope`.

Imports are written `import "humanagi/robot/v1/<file>.proto";`, relative to the module root `packages/proto`.

### `common.proto`

| Enum | Values |
| --- | --- |
| `AgentKind` | `AGENT_KIND_UNSPECIFIED` 0, `AGENT_KIND_V1_AGENT` 1, `AGENT_KIND_SHIM` 2, `AGENT_KIND_SIMULATOR` 3 |
| `CommandVerb` | `COMMAND_VERB_UNSPECIFIED` 0, `COMMAND_VERB_DISPATCH` 1, `COMMAND_VERB_PAUSE` 2, `COMMAND_VERB_RESUME` 3, `COMMAND_VERB_SKIP_POI` 4, `COMMAND_VERB_END_MISSION` 5, `COMMAND_VERB_STOP_REQUEST` 6, `COMMAND_VERB_RESET` 7. These map one-to-one, in order, to `Command.verb` fields 10–16 |
| `CommandEffect` | `COMMAND_EFFECT_UNSPECIFIED` 0, `COMMAND_EFFECT_HALTS_AND_LATCHES_ERROR` 1, `COMMAND_EFFECT_RETURNS_TO_MISSION_HOME` 2, `COMMAND_EFFECT_STARTS_RUN` 3, `COMMAND_EFFECT_PAUSES_RUN` 4, `COMMAND_EFFECT_RESUMES_RUN` 5, `COMMAND_EFFECT_SKIPS_POI` 6, `COMMAND_EFFECT_CLEARS_ERROR` 7 |
| `MissionResult` | `MISSION_RESULT_UNSPECIFIED` 0, `_DONE` 1, `_DONE_CHARGING` 2, `_DONE_CHARGE_FAILED` 3, `_CANCELLED` 4, `_FAILED_PREPARE` 5, `_FAILED_RELOCATE` 6, `_FAILED_NAVIGATION` 7, `_FAILED_FINISH` 8. Copied from `docs/inputs/edge-navigation/proto/robot_navigator.proto`; each value is written in full with the `MISSION_RESULT` prefix |

### `envelope.proto` — `Envelope`

| Field | No. | Type |
| --- | --- | --- |
| `message_id` | 1 | string |
| `robot_id` | 2 | string |
| `tenant_id` | 3 | string |
| `seq` | 4 | uint64 |
| `sent_at` | 5 | Timestamp |
| `schema` | 6 | string |
| `hello` | 10 | `Hello`, oneof body |
| `state` | 11 | `StateSnapshot`, oneof body |
| `pose` | 12 | `Pose`, oneof body |
| `event` | 13 | `Event`, oneof body |
| `resolve` | 14 | `ResolveRequest`, oneof body |
| `deviation` | 15 | `RouteDeviation`, oneof body |
| `inventory` | 16 | `MissionInventory`, oneof body |
| `clock_probe` | 17 | `ClockProbe`, oneof body |
| `command` | 20 | `Command`, oneof body |
| `ack` | 21 | `CommandAck`, oneof body |
| `route_patch` | 22 | `RoutePatch`, oneof body |
| `route` | 23 | `Route`, oneof body |
| `resolved` | 24 | `ResolveResult`, oneof body |
| `clock_sample` | 25 | `ClockSample`, oneof body |

### `robot_link.proto`

`service RobotLink { rpc Connect(stream Envelope) returns (stream Envelope); }`

### `hello.proto`

| Message | Field | No. | Type |
| --- | --- | --- | --- |
| `Hello` | (reserved) | 1 | `reserved 1; reserved "robot_id";` |
| | `agent_version` | 2 | string (≤ 64 B) |
| | `agent_kind` | 3 | `AgentKind` |
| | `nav_build` | 4 | string (≤ 64 B) |
| | `robot_model_code` | 5 | string (≤ 64 B) |
| | `supported_commands` | 6 | rep `CommandCapability` (≤ 32) |
| `CommandCapability` | `verb` | 1 | `CommandVerb` |
| | `effect` | 2 | `CommandEffect` |

### `state.proto`

| Message | Field | No. | Type |
| --- | --- | --- | --- |
| `StateSnapshot` | `activity` | 1 | `Activity` |
| | `run_id` | 2 | string |
| | `mission` | 3 | `MissionRef` |
| | `mission_result` | 4 | `MissionResult` |
| | `progress` | 5 | `MissionProgress` |
| | `error` | 6 | `ErrorInfo` |
| | `battery` | 7 | `Battery` |
| | `pose` | 8 | `Pose` |
| | `allowed_commands` | 9 | rep `CommandVerb` |
| | `paused` | 10 | bool |
| | `maintenance_active` | 11 | bool |
| | `maintenance_reason` | 12 | string (≤ 256 B) |
| | `manual_run` | 13 | bool |
| | `age_ms` | 14 | uint32 |
| `MissionRef` | `robot_mission` | 1 | `RobotMissionFile`, oneof ref |
| | `route_version` | 2 | `RouteVersionRef`, oneof ref |
| `MissionProgress` | `reached_waypoints` | 1 | uint32 |
| | `total_waypoints` | 2 | uint32 |
| | `current_node` | 3 | int32 (−1 when unknown) |
| | `target_node` | 4 | int32 (−1 when none) |
| | `graph_id` | 5 | string (≤ 64 B) |
| | `map_version` | 6 | uint32 |
| `ErrorInfo` | `error_id` | 1 | string |
| | `reason` | 2 | `ErrorReason` |
| | `message` | 3 | string (≤ 512 B) |
| | `reset_required` | 4 | bool |
| `Battery` | `soc_percent` | 1 | uint32 |
| | `charging` | 2 | bool |
| | `current_ma` | 3 | int32 (positive while charging) |

| Enum | Values |
| --- | --- |
| `Activity` | `ACTIVITY_UNSPECIFIED` 0, `ACTIVITY_IDLE` 1, `ACTIVITY_CHARGING` 2, `ACTIVITY_INSPECTING` 3, `ACTIVITY_GUIDING` 4, `ACTIVITY_NAVIGATING` 5, `ACTIVITY_PAUSED` 6, `ACTIVITY_ERROR` 7, `ACTIVITY_MAINTENANCE` 8 |
| `ErrorReason` | `ERROR_REASON_UNSPECIFIED` 0, `ERROR_REASON_STOP_REQUEST` 1, `ERROR_REASON_POSITION_LOST` 2, `ERROR_REASON_RECOVERY_FAILED` 3, `ERROR_REASON_NAV_LINK_FAILURE` 4, `ERROR_REASON_INTERNAL_CHECK_FAILED` 5, `ERROR_REASON_OTHER` 6 |

### `pose.proto`

| Message | Field | No. | Type |
| --- | --- | --- | --- |
| `Pose` | `map_frame` | 1 | `MapFramePosition`, oneof position |
| | `geographic` | 2 | `GeoPosition`, oneof position |
| | `unknown` | 3 | `UnknownPosition`, oneof position |
| | `age_ms` | 4 | uint32 |
| `MapFramePosition` | `x_m` | 1 | float |
| | `y_m` | 2 | float |
| | `heading_rad` | 3 | float |
| | `map_version` | 4 | uint32 |
| | `confidence` | 5 | float (0–1) |
| `GeoPosition` | `latitude_deg` | 1 | double |
| | `longitude_deg` | 2 | double |
| | `heading_rad` | 3 | float |
| | `accuracy_m` | 4 | float |
| `UnknownPosition` | — | — | empty |

### `events.proto`

| Message | Field | No. | Type |
| --- | --- | --- | --- |
| `Event` | `event_id` | 1 | string |
| | `type` | 2 | `EventType` |
| | `run_id` | 3 | string |
| | `node_id` | 4 | int32 |
| | `node_name` | 5 | string (≤ 256 B) |
| | `capture_id` | 6 | string |
| | `reason` | 7 | string (≤ 256 B) |
| | `age_ms` | 8 | uint32 |
| | `from_previous_boot` | 9 | bool |

`EventType`: `EVENT_TYPE_UNSPECIFIED` 0, `EVENT_TYPE_MISSION_STARTED` 1, `EVENT_TYPE_WAYPOINT_REACHED` 2, `EVENT_TYPE_WAYPOINT_SKIPPED` 3, `EVENT_TYPE_CAPTURE_DONE` 4, `EVENT_TYPE_MISSION_FINISHED` 5, `EVENT_TYPE_ERROR_RAISED` 6, `EVENT_TYPE_ERROR_CLEARED` 7, `EVENT_TYPE_ARRIVED` 8.

### `missions.proto`

| Message | Field | No. | Type |
| --- | --- | --- | --- |
| `MissionInventory` | `files` | 1 | rep `RobotMissionFile` (≤ 200) |
| | `truncated` | 2 | bool |
| `RobotMissionFile` | `name` | 1 | string (a basename, ≤ 128 B) |
| | `size_bytes` | 2 | uint64 |
| | `sha256` | 3 | bytes (32) |

### `commands.proto`

| Message | Field | No. | Type |
| --- | --- | --- | --- |
| `Command` | `command_id` | 1 | string |
| | `issued_at` | 2 | Timestamp |
| | `ttl_ms` | 3 | uint32 |
| | `revision` | 4 | string |
| | `dispatch` | 10 | `DispatchCommand`, oneof verb |
| | `pause` | 11 | `PauseCommand`, oneof verb |
| | `resume` | 12 | `ResumeCommand`, oneof verb |
| | `skip_poi` | 13 | `SkipPoiCommand`, oneof verb |
| | `end_mission` | 14 | `EndMissionCommand`, oneof verb |
| | `stop_request` | 15 | `StopRequestCommand`, oneof verb |
| | `reset` | 16 | `ResetCommand`, oneof verb |
| `DispatchCommand` | `run_id` | 1 | string |
| | `robot_mission_name` | 2 | string, oneof target |
| | `route_version` | 3 | `RouteVersionRef`, oneof target |
| `PauseCommand`, `ResumeCommand`, `EndMissionCommand` | — | — | empty |
| `SkipPoiCommand` | `poi_id` | 1 | string (POI: point of interest) |
| | `reason` | 2 | string (≤ 256 B) |
| `StopRequestCommand` | `reason` | 1 | string (≤ 256 B) |
| `ResetCommand` | `confirmed_by_person_id` | 1 | string |
| | `confirmed_at` | 2 | Timestamp |
| `CommandAck` | `command_id` | 1 | string |
| | `state` | 2 | `AckState` |
| | `reject_reason` | 3 | `RejectReason` |
| | `detail` | 4 | string (≤ 512 B) |
| | `run_id` | 5 | string |
| | `mission_result` | 6 | `MissionResult`, oneof outcome |
| `ClockProbe` | `probe_t0_ms` | 1 | uint64 |
| `ClockSample` | `echo_t0_ms` | 1 | uint64 |
| | `issued_at` | 2 | Timestamp |

Verb numbers 17–29 in `Command` are free; `return_to_dock` is expected there.

| Enum | Values |
| --- | --- |
| `AckState` | `ACK_STATE_UNSPECIFIED` 0, `ACK_STATE_ACCEPTED` 1, `ACK_STATE_REJECTED` 2, `ACK_STATE_COMPLETED` 3 |
| `RejectReason` | `REJECT_REASON_UNSPECIFIED` 0, `REJECT_REASON_EXPIRED` 1, `REJECT_REASON_CLOCK_UNKNOWN` 2, `REJECT_REASON_UNSUPPORTED` 3, `REJECT_REASON_NOT_ALLOWED_IN_STATE` 4, `REJECT_REASON_REVISION_MISMATCH` 5, `REJECT_REASON_UNKNOWN_MISSION` 6, `REJECT_REASON_INVALID` 7, `REJECT_REASON_ROBOT_ERROR` 8 |

### `routes.proto` and `guide.proto`

Empty placeholder messages, with their owners:
*   `Route` and `RouteVersionRef`: F-18;
*   `RoutePatch` and `RouteDeviation`: F-19;
*   `ResolveRequest` and `ResolveResult`: F-27.

### `ingest.proto`

`service Ingest { rpc Upload(stream Chunk) returns (stream ChunkAck); }`

| Message | Field | No. | Type |
| --- | --- | --- | --- |
| `Chunk` | `run_id` | 1 | string |
| | `file_id` | 2 | string |
| | `index` | 3 | uint32 |
| | `data` | 4 | bytes (1 MB by default) |
| | `sha256` | 5 | bytes (32) |
| | `last` | 6 | bool |
| | `file_sha256` | 7 | bytes (32, last chunk only) |
| | `file_size` | 8 | uint64 (last chunk only) |
| `ChunkAck` | `file_id` | 1 | string |
| | `index` | 2 | uint32 |
| | `state` | 3 | `ChunkState` |
| | `reject_reason` | 4 | `ChunkRejectReason` |

| Enum | Values |
| --- | --- |
| `ChunkState` | `CHUNK_STATE_UNSPECIFIED` 0, `CHUNK_STATE_RECEIVED` 1, `CHUNK_STATE_VERIFIED` 2, `CHUNK_STATE_REJECTED` 3 |
| `ChunkRejectReason` | `CHUNK_REJECT_REASON_UNSPECIFIED` 0, `_CHUNK_SHA256_MISMATCH` 1, `_FILE_SHA256_MISMATCH` 2, `_FILE_SHA256_CONFLICT` 3, `_OUT_OF_ORDER` 4, `_TOO_LARGE` 5, `_UNKNOWN_RUN` 6, `_STORAGE_ERROR` 7. Each value is written in full with the `CHUNK_REJECT_REASON` prefix |

## Review changes

The design review (`/egm:egm-review`, Stages 5–7, 2026-12-16) changed five decisions from the RFC. The author accepted all of them:
1. **RC1: the clock offset is measured by round trip** (`ClockProbe`, body 17), not one way.
2. **RC2: revisions name the run (`run_id`) or the error (`error_id`),** and a reset may be offered again within its time-to-live.
3. **RC3: v1 freezes at the tag `robot-proto-v1-frozen`,** set at the first real connection, not at the first merge. Before the freeze, a breaking commit needs `[proto-breaking-approved]` in its message and an ADR-0041 change in the same commit.
4. **RC4: after `Hello`, `Envelope` identity may be left empty on gRPC,** and `Pose` may omit `message_id`.
5. **RC5: the platform creates the `run_id`** and sends it in `DispatchCommand`.

The review also:
*   moved the mission inventory into body 16 only;
*   removed `Command.expires_at`, `capabilities_version`, and the z value and quaternion from `Pose`;
*   folded ADR-0042 into ADR-0041;
*   dropped the allocation checker;
*   merged the last two phases;
*   capped message sizes and set the order of the robot's checks (R1);
*   required events to survive reboots (R9), added the enrollment signer's constraints and NTP slewing, expanded the negative certificate set, and added the reconnect prompt;
*   defined the freeze trigger, with the first customer install release as a backstop;
*   chose the 64 KiB bound, below AWS IoT Core's 128 KB MQTT message limit, and added `MissionInventory.truncated` for more than 200 files;
*   added the Wire schema appendix and `common.proto`, which breaks an import cycle;
*   made ADR-0041 carry decision D-29, and rewrote CLAUDE.md §5.2's first bullet to match.

## Build notes

### Phase 1: the contract (2026-12-16)

*   **Built:** items 1–15.
    *   The twelve `.proto` files match the Wire schema field for field. This was checked by dumping the compiled image (`buf build --exclude-imports`) and comparing every message, field number, type and enum value.
    *   `envelope.proto` imports every body file except `common.proto`, which no `Envelope` field uses directly. buf lint reports unused imports, and the import graph allows it.
*   **`@bufbuild/buf` 1.76.0** runs without its install script: the binary comes from its platform package. `onlyBuiltDependencies` is therefore unchanged, and `pnpm install` warns that the script was ignored.
*   **The CI gate:**
    *   **Quoted arguments.** The workflow quotes the gate's arguments, because GitHub expands a missing value (`event.before` on a pull request, `pull_request.base.sha` on a push) to an empty string. The script also accepts an empty value.
    *   **`--repo`.** The script takes a `--repo` option, defaulting to `.`, so the tests can run it against throwaway repositories.
    *   **Tests.** There are 11 cases: the nine the plan lists, plus an empty `--before` on a new branch, and the `$GITHUB_OUTPUT` file.
*   **A local dry run** of `buf breaking` against `.git#ref=3ee1b3d,subdir=packages/proto` reports the deleted `placeholder.proto`. That is the one change the Phase 1 commit's `[proto-breaking-approved]` exception covers, and it confirms the `.git#ref=…,subdir=…` input form.
*   **Documents, beyond the plan's wording:**
    *   ADR-0006 gets a dated note, and ADR-0027 a dated "Amended by ADR-0041" section, each placed before its References, as earlier amendments are.
    *   The architecture document gets the same `ChunkAck` sentence as CLAUDE.md §11, after its `Chunk` block.
    *   The backlog's ordering note adds "F-41 follows F-07".
    *   F-41's entry lists the 30-day retirement rule from Technical Plan §10.
*   **Item 15, the read:**
    *   The D-29 text is identical in CLAUDE.md §17 and Table 24.
    *   CLAUDE.md §5.2 and the architecture document's robot-link paragraph agree with ADR-0041.
    *   `pnpm check:docs` reports no differences.
*   **Gate passed:**
    *   lint (ESLint, Stylelint, Prettier), typecheck, and `pnpm test`, which includes `buf lint` for `@humanagi/proto` (405 API tests);
    *   `check:workspaces` (8 workspaces) and `check:docs`;
    *   `pytest tools/` (32 tests);
    *   `buf lint` and `buf format --diff --exit-code` in `packages/proto`.
*   **Still to check after the push:** CI's `proto` job takes the `skip` path for this commit, and the `node` and `repo-checks` jobs pass.
*   **For the author:** copy the architecture document edits (line 300, the `Envelope` and `Chunk` blocks, the `ChunkAck` sentence, and the D-29 row) into the claude.ai original.

### Phase 2: generated code (2026-12-16)

*   **Built:** items 16–21.
    *   The catalog gains `ts-proto` 2.25.0, `@bufbuild/protobuf` 2.17.0 and `@grpc/grpc-js` 1.14.7.
    *   `@humanagi/proto` generates into `gen/ts` on `pnpm install` and before `typecheck` and `test`.
*   **Strict TypeScript.** The generated code typechecks under the strict base config, including `exactOptionalPropertyTypes` and `verbatimModuleSyntax`. The `tsconfig.build.json` fallback is not needed.
*   **"Every message has an example."** ts-proto, without its schema option, exports no message descriptors. The TypeScript test therefore reads the message names from the `.proto` files and compares them with the examples. The Python test does the same from the generated descriptors.
*   **Extra TypeScript test.** `roundtrip.test.ts` also round-trips every example through canonical JSON. This is the form the shared fixture uses, and the form Python reads.
*   **The fixture.** `hello-envelope.json` uses canonical JSON field names (camelCase), which both ts-proto and Python's `json_format` read.
*   **Size test.** It covers the dispatch, skip POI, stop request and reset commands separately, and checks that the 200-file inventory, the largest body, is over 30 KB and under 64 KiB.
*   **Python, beyond the plan's wording:**
    *   **`ruff`.** Pinned to 0.17.7, the pin in `workers/worker`, with `line-length = 100`.
    *   **mypy and `python_version`.** The mypy config sets no `python_version`, so mypy checks against the interpreter it runs under. With `python_version = "3.8"` on Python 3.10, mypy parsed the newer `packaging` (pulled in through pytest) with 3.8 syntax and failed. The CI matrix still checks 3.8 on 3.8.
    *   **`_pb2_grpc.pyi` excluded.** These stubs are excluded from mypy, as the plan allows: `grpc` has no type information, so their `type: ignore` comments are unused under strict mode. The `_pb2.pyi` stubs are checked.
    *   **`explicit_package_bases`.** Set, so mypy resolves `src/humanagi` as a package.
    *   **`uv lock`.** It resolves under Python 3.8, which confirms the pins. The whole Python check also ran locally under 3.8 (protobuf 4.25.3), in a separate environment.
    *   **A local quirk.** On Apple Silicon, `uv run` reinstalls `grpcio` and `grpcio-tools` on each call, because their 1.59.3 macOS wheels carry an x86_64 tag. Generation and the tests still work, and Linux CI is not affected.
*   **Ignores:** `.dockerignore` gains `**/.venv`, `packages/proto/gen` and `packages/proto/python/src`, so the Python environment and generated code stay out of image build contexts. The service images install only `@humanagi/api...` or `@humanagi/console...`, so the proto package's `prepare` script does not run there.
*   **Gate passed:**
    *   lint, typecheck, and `pnpm test` (84 proto tests, 405 API tests);
    *   `check:workspaces`, `check:docs`, `pytest tools/` (32), `buf lint` and `buf format`;
    *   in `packages/proto/python`, on Python 3.10 and 3.8: generate, `ruff check`, `ruff format --check`, `mypy src tests` and `pytest` (37 tests).
*   **Still to check after the push:** CI's `proto`, `proto-python`, `node` and `repo-checks` jobs. The `proto` job's breaking check now compares against Phase 1.

### Phase 3: the development robot CA, the simulated robot and the test server (2026-12-16)

*   **Built:** items 22–26 and 28. Item 27 (the `done` status) follows in a small commit once this phase's CI is green.
*   **Confirmed:**
    *   **Peer certificate.** `TestLinkServer` reads the peer certificate with `call.getAuthContext().sslPeerCertificate` (grpc-js 1.14.7). The socket fallback was not needed, so it isn't built.
    *   **`_pb2_grpc.pyi`.** As recorded in Phase 2, strict mypy rejects these stubs, so they are excluded.
    *   **TLS refusals.** Node's TLS refuses the `wrong-ca`, `expired` and `server-only` client certificates, and a TLS 1.2 client. The robot refuses a robot certificate presented as the server's.
    *   **Not refused by TLS.** `both-usages`, `no-uri-san` and `two-uri-sans` pass TLS, as the plan expected. `identity.test.ts` covers the URI SAN rule; F-07 and F-08 decide the rest.
*   **`dev-robot-ca.sh`:**
    *   **OpenSSL version.** It accepts OpenSSL 3 or later: this machine has 4.0, and the CI runners have 3.0.
    *   **Negative identities.** The negative certificates use a fixed synthetic tenant and robot.
    *   **Leaf extensions.** Leaf certificates also carry `basicConstraints=CA:FALSE` and a critical `keyUsage=digitalSignature`.
*   **Server TLS.** `TestLinkServer`'s credentials subclass grpc-js `ServerCredentials`, so the server's own options set `minVersion: "TLSv1.3"` and require a client certificate. The process-wide default is left alone.
*   **`SimRobot` API, beyond the plan's sketch:**
    *   `stop()` shuts a robot down for good; `close()` is an offline period after which the robot reconnects, as the plan says.
    *   `withholdHello()` drives the `withhold_hello` step.
    *   `serverName` overrides the TLS name, and `log` replaces the default warning output.
*   **`TestLinkServer`, beyond the plan's sketch:**
    *   `sendRaw()` sends an unknown body, and `sendCommandNow()` sends a command before the first clock answer. Only the CLOCK_UNKNOWN scenario uses `sendCommandNow()`; robot-link never does this.
    *   `onMessage()` streams transcript entries.
    *   `helloTimeoutMs` lets a test shorten the Hello timeout.
    *   Transcript entries also record stream ends, the robot's stream number and a time.
*   **The scenario format, additions beyond the plan** (all in the schema):
    *   **`content_file`** for mission files, relative to the scenario.
    *   **`reoffer`** sends an earlier step's command again unchanged (CUJ 4 and R5).
    *   **`before_clock`** sends a command before the first clock answer.
    *   **`$sha256(<file>)` and `$sha256_first(<file>)`** give a mission file's hash from the latest or the first `MissionInventory`, as the platform learns it.
    *   **`_stream`** matches the robot's stream number.
    *   **`settle_ms`** sets how long checking continues after the last step.
    *   **Meanings.** `exclusive` means no other message with the same body may arrive first. An `absent` window starts at the previous match.
*   **Event replay (R9).** The contract has no event acknowledgement. The simulator marks events sent when written; on losing a connection it un-marks those written in the last 30 s, then replays everything unsent from the last 24 h after each reconnect. The robot-sim README records this choice for F-41 and F-33.
*   **`ROBOT_ERROR`** is not produced by the simulator; `reject-reasons.json` says so. `CLOCK_UNKNOWN` has its own scenario.
*   **A flaky teardown, fixed.** The 30 s black-hole test passed, but its teardown sometimes hung: grpc-js `tryShutdown` waited on a session the keepalive had left behind, and the proxy's `server.close()` waited on untracked sockets. `TestLinkServer.close()` now forces the shutdown, and the proxy destroys every socket it accepted. Before the commit, the whole suite passed three runs in a row.
*   **Conformance tests.** They run the 14 scenarios concurrently, each with its own server on its own port, so the suite takes about 16 s.
*   **Gate passed:**
    *   lint, typecheck, and `pnpm test` (proto 84, robot-sim 125, API 405 tests);
    *   `check:workspaces` (9 workspaces), `check:docs`, `pytest tools/` (32), `buf lint` and `buf format`.
    *   The Python project is unchanged since Phase 2.
    *   `shellcheck` is not installed here; `bash -n` passes.
*   **After the push:** CI run 49842439098 passed every job, including `proto`, `proto-python` (3.8 and 3.10), `node` and `repo-checks`. F-06 is set to `done` (item 27).

*Drafted with EGM*

## Drift report (2026-12-17)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `fabee5f`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Fixed in code:**
  - **Hostname check.** The simulated robot's TLS client now checks the server's hostname (§8, item 24). A `checkServerIdentity` callback replaces Node's default check rather than adding to it, because grpc-js hands it to `tls.connect`. So `robotCredentials` runs `tls.checkServerIdentity` first and then the `serverAuth` check. The old comment said otherwise. A new test in `tls.test.ts` dials a name the robot-link certificate does not carry, and is refused; it fails without the fix.
  - **Inventory over 200 files.** The robot lists the first 200 mission files by name (`listedMissions` in `nav.ts`) and sets `truncated`. A dispatch naming a file beyond them is answered `UNKNOWN_MISSION` (§2). A test in `nav.test.ts` covers this.
  - **Battery current.** `current_ma` is positive while charging and negative otherwise, as the wire schema says.
- **Corrected:**
  - **Default inventory:** `SimRobot` starts with an empty inventory when none is given. The CLI supplies `fixtures/synthetic/example-mission.json`.
  - **`runScenario` for an external robot:** `connect` returns a `RobotUnderTest` handle: `stop()`, plus the optional `close`, `blackhole`, `restart`, `editMission`, `startManualRun`, `openSecondStream` and `withholdHello`. It does not return `Promise<void>`. A step the handle cannot perform throws "the robot under test cannot …". There is also a `certs` option (`packages/robot-sim/src/scenario.ts`).
  - **Local `buf breaking` command:** in `packages/proto`, `buf breaking --against '../../.git#branch=develop,subdir=packages/proto'`. The forms with `.git#branch=develop` cannot find the repository from that folder. CLAUDE.md §4 and the proto README now use the working form. CI is unaffected, because it runs `tools/proto_breaking_gate.py`.
- **Accepted (F-07, recorded in its §12 and change targets 31 and 33, ADR-0042 and ADR-0043):**
  - **`dev-robot-ca.sh` was rebuilt in F-07, not deleted:**
    - `init` writes `root.pem`, `root.key`, `intermediate.pem`, `intermediate.key` and `chain.pem`, and replaces an F-06 `ca.pem` layout;
    - the CAs are named "HumanAGI Fleet DEV robot root, not for production" and "… intermediate";
    - every leaf certificate carries the intermediate;
    - the `robot` subcommand is gone;
    - `nginx <name>` and `api` are new.
  - **The simulated robot's certificates come from F-07's signer core** (`packages/robot-sim/src/issue.ts`). `certs.setup.ts` runs `init`, `server` and `negatives`, then issues `…b1` and `…b2`. The CLI (`--certs --robots n`) and `runScenario` issue missing robot certificates on demand. Every path trusts `root.pem`.
  - **The identity parser moved to `packages/robot-identity`.** `robot-sim/src/identity.ts` re-exports it. Its tests use the in-memory `makeTestCa()` negatives, and `robot-sim/src/identity.test.ts` was removed.

## Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. Later items changed some of what is described above on purpose. The text above is kept as approved.

- **Corrected: GUIDING in `robot-sim`.** Since F-10 phase 2, a guide robot's dispatch starts a real guided run in `GUIDING`, which is a running state like `NAVIGATING` and `INSPECTING`: pause, skip POI, end mission and stop request are allowed there (`packages/robot-sim/src/nav.ts`). Only CHARGING and MAINTENANCE are still reached through scenario `setup` alone.
- **Corrected: `packages/proto/python`.** Since F-41 phase 2 it is a hatchling-built package (the `humanagi-robot-proto` wheel, editable through `dev-mode-dirs`), not a `package = false` uv project.

### Drift report (2027-01-01)

F-18a extended the contract additively; `envelope.proto`'s allocation comment stays the authoritative table, and this note updates the copies above.
- **Body allocation (§2 table, the `Envelope` field table).** Body 18 is `MapRegistry` (robot → platform); 30 is `DeliveryOffer` and 31 `DeliveryAck` (config path, F-18a); 32–39 stay reserved for F-15c, F-29 and F-36.
- **`service Ingest`.** A second RPC, `rpc Fetch(FetchRequest) returns (stream FetchChunk)`, carries delivered files from the platform to the robot; "contents travel through `Ingest.Upload`" now holds for uploads only.
- **Rules.** R2: a robot announcing `FEATURE_DELIVERY_V1` sends `MapRegistry` after `MissionInventory`. New R12 (deliveries): an offer is answered once per delivery, a repeated offer gets the same answer. The rules are R1–R12 (`packages/proto/README.md`).
- **`Hello`.** Field 7 `features` (repeated enum `Feature`: `FEATURE_UNSPECIFIED` 0, `FEATURE_DELIVERY_V1` 1) and field 8 `signing_key_ids`.
- **Package layout.** `delivery.proto` (`MapRegistry`, `MapRegistryEntry`, `DeliveryOffer`, `DeliveryManifest`, `DeliveryFile`, `DeliveryAck` and their enums) and the fixtures `delivery-offer.bin`, `delivery-ack.bin`, `map-registry.bin`.

## Note (2027-01-02, F-18b)

- **`MissionProgress` gains fields 7 and 8.** `optional uint32 completed_steps = 7` and `optional uint32 total_steps = 8` count every mission step; `reached_waypoints` / `total_waypoints` count navigate steps. A robot that counts steps, not waypoints (today's agent behind the shim), sends the step fields and leaves the waypoint fields at 0; set means present. The proto (`packages/proto/humanagi/robot/v1/state.proto`) and `packages/proto/README.md` (R13) are the authority; the field table above predates them.
- **The simulator's events for legacy missions.** For a delivered legacy mission with `measure` steps, the simulated robot captures only at stop `measure` steps: an anchor navigate, or a stop with no capturing measure, sends `WAYPOINT_REACHED` alone (no `INSPECTING`, no `CAPTURE_DONE`), and a stop on the relocate node sends `CAPTURE_DONE` with no navigate of its own. Missions without `measure` steps behave as described above (F-18b §8).
