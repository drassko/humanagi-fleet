# ADR-0041: Robot protocol v1: clean messages and a robot-side shim

- **Status:** Accepted
- **Date:** 2026-12-16
- **Decision log:** D-29 (Architecture Design Document); supersedes ADR-0029
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amends:** ADR-0027 (server certificates from the robot CA; the enrollment signer's constraints), ADR-0006 (default time-to-live per command type)
- **Amended by:** F-41 (2026-12-17; see the amendment below)

## Context

ADR-0029 fixed the `Envelope`, its field numbers and the services, and said the existing Edge Comms Agent messages would fill the body, imported unchanged and extended. It required a check against the existing protos when team inputs 1–3 arrived, and a new ADR if the check failed.

The inputs are now in `docs/inputs/` (`edge-comms-agent/`, `edge-navigation/`, `robots/`). The check shows:

- **Most existing messages fail the architecture's rules.** `navigation.v1.PlatformCommand` has no command ID the robot deduplicates, no revision, only a relative time-to-live, and an emergency-stop command that runs even when late (CLAUDE.md §2 rule 4). `CommandResult` is a single `success` flag. `NavigationStatus` lacks the map identity, error reason, pause and maintenance. The three `Pose` shapes differ from each other and carry no map version, time or confidence. `mission.sync.v1.SyncedFile` sends whole files of up to 32 MiB on the control stream (rules 19 and 20). `ingest.v1` uses chunk numbers that conflict with CLAUDE.md §11, hex checksums, 5 MiB chunks and no "verified" answer (rule 9).
- **Two definitions are clean:** `navigation.v1.Hello` (extended) and `robot.navigator.v1.MissionResult` (kept unchanged).
- **Field robots run today's agent.** Both field robots (`HGI-Go2W`, `HGI-A2W`) run it against the pilot platform. Its `NavigationService` is a gRPC server that the platform dials, and it uses a server certificate (`edge.crt`) rather than a client certificate. The Go2-W gets no further edge changes. The robots run Python 3.8 (Go2-W) and 3.10 (A2-W, JetPack 6, Ubuntu 22.04), with protobuf 4.25.3 and grpcio 1.59.3.
- ADR-0029 item 7 put a compatibility adapter inside `robot-link` for deployed agents. That would make `robot-link` dial robots or speak a second protocol (rules 1 and 19).

The design of F-06 ([`docs/designs/F-06-protobuf-contract.md`](../designs/F-06-protobuf-contract.md)) works through these findings; this record keeps the decision.

## Decision

**v1 keeps the fixed wrapper and replaces the existing messages that fail the check. Today's agent reaches the platform through a shim on the robot.**

1. **Fixed, as in ADR-0029.** The `humanagi.robot.v1` package, `Envelope` fields 1–6, the body numbers 10–15 and 20–24, `RobotLink.Connect` and `Ingest.Upload`. Numbers are added, never renumbered or reused (rule 18).
2. **Clean messages are carried over; others are replaced with a recorded reason.** `Hello` is extended (its field 1, `robot_id`, is reserved because identity comes from the certificate). `MissionResult` is imported with its names and numbers. Every other body is new or replaced. The lineage table, one row per v1 message with its source and reason, is in [`packages/proto/README.md`](../../packages/proto/README.md#lineage).
3. **New bodies.** 16 `MissionInventory` (mission files by name, size and SHA-256), 17 `ClockProbe` and 25 `ClockSample` (the clock round trip). The comment on `oneof body` in `envelope.proto` is the single allocation table.
4. **30–39 stay reserved for the config path, by convention.** Protobuf cannot reserve numbers inside a `oneof`, and a message-level `reserved` would make each later item's first use a breaking change. The `oneof` comment states the convention.
5. **Robot rules R1–R11** (order of checks, connect order, `seq`, expiry, deduplication, reset, capabilities, missions, replay, one stream per robot, unknowns) are normative in `packages/proto/README.md`. F-08, F-41 and every v1 agent implement against them; `packages/robot-sim` follows them.
6. **Time without synchronised clocks.** The robot never compares the platform's time with its own. It estimates the offset by round trip (`ClockProbe`, `ClockSample`) and judges a command's age in its favour by subtracting half the round trip. With no estimate, a command is rejected as `CLOCK_UNKNOWN`, which is never remembered.
7. **Revisions.** A dispatch names the mission file's SHA-256 in lowercase hex; pause, resume, skip POI and end mission name the `run_id`; a reset names the latched `error_id`; a stop request has none. The platform creates the `run_id` in `DispatchCommand`; for a run started on the robot, the robot creates it.
8. **Identity.** After `Hello`, `Envelope.robot_id` and `tenant_id` may be empty on gRPC, meaning the certificate's identity; if present they must match it. On MQTT (phase 2) they are required on every message. `Pose` may omit `message_id`.
9. **Size bounds.** Every body F-06 defines stays under 64 KiB, below the smallest common MQTT broker limit (AWS IoT Core, 128 KB). Bodies owned by later items state their own bound.
10. **Replaces ADR-0029 item 7: compatibility runs on the robot.** The shim (backlog item F-41) runs on the robot beside today's agent, enrols with its own client certificate through F-07, translates `navigation.v1` to v1, and dials `robot-link`. `robot-link` speaks v1 only. The shim is retired robot by robot, each when it has made no legacy connection for 30 days; on the Go2-W it stays until the robot is retired.
11. **The freeze.** v1 freezes at the tag `robot-proto-v1-frozen`, set at the first connection of a v1 agent or the shim to a non-dev install (F-08 or F-41), or at the first customer install release (F-29), whichever comes first; a GitHub tag ruleset protects it. Until then, a breaking change passes CI only when one commit both carries `[proto-breaking-approved]` and changes this record. After it, CI checks against the previous commit and the tag, with no exceptions.
12. **`packages/robot-sim`** joins the CLAUDE.md §4 layout: simulated robots and a test link server, for dev and CI only.
13. **An exception to ADR-0025.** `packages/proto/python` targets Python 3.8 and 3.10, the robots' runtimes, with protobuf 4.25.3 and grpcio 1.59.3 (`docs/inputs/edge-comms-agent/docs/ROBOT_ONBOARDING.md` §1), not Python 3.12.

## Options considered

### Option A — Clean v1 messages and a robot-side shim (chosen)

- Pros: v1 meets every rule from its first version; `robot-link` keeps one protocol and never dials a robot; the shim is retired robot by robot without a platform change.
- Cons: a second piece of software on each field robot until the agent upgrade (F-33); most existing message definitions are not reused.

### Option B — A compatibility adapter inside `robot-link` (ADR-0029 item 7)

- Pros: no software change on the robots.
- Cons: today's agent is a gRPC server, so the adapter would dial robots (rule 1) and carry a second protocol in the only component that talks to robots.
- Rejected by author: it breaks rule 1 and keeps legacy code in the platform's most sensitive service.

### Option C — No compatibility layer; field robots stay on the pilot until F-33

- Pros: no shim to build.
- Cons: the field robots cannot use the platform until the agent upgrade, and the Go2-W never gets one.
- Rejected by author: the platform must work with the robots in the field from the start.

### Option D — A translator container on the platform that connects as the robot

- Pros: no robot change.
- Cons: the platform would hold a robot's identity and dial the robot; certificate identity would no longer prove where a message came from.
- Rejected by author: it breaks rules 1 and 13.

### Option E — Import today's messages byte-compatibly and extend them (ADR-0029 as written)

- Pros: reuses definitions as CLAUDE.md §5.2 asked.
- Cons: today's agent never sends the `Envelope`, so byte compatibility buys nothing on the wire, while the gaps (no command ID, a single success flag, whole files on the stream) would become part of v1.
- Rejected by author: the check against the inputs failed for most messages.

### Option F — Exempt stop requests from expiry, as today's agent does

- Rejected by author: rule 4 has no exception; a late stop can halt a robot an operator has since restarted. A stop that expired unconfirmed is handled by a reconnect prompt to send a new one (F-08, F-10).

### Option G — A one-way clock offset, as today's agent uses

- Rejected by author: it cannot detect a delay shared by a sample and a command, so a late command can look fresh.

### Option H — `reserved 30 to 39` for the config path

- Rejected by author: each later item's first use would delete the reservation, which `buf breaking` reports as breaking.

### Option I — Freeze v1 at its first merge

- Rejected by author: no robot speaks v1 yet; the first real connection shows what is wrong, and changing v1 before then costs nothing.

### Option J — Carry whole mission files on the control stream (today's mission sync)

- Rejected by author: files belong on `Ingest.Upload` (rule 20) and would exceed MQTT message limits (rule 19).

## Consequences

**Positive**

- One contract, checked by lint and breaking-change tests, that F-08, F-12, F-41 and F-33 build against.
- `robot-link` stays simple: v1 only, robots always dial in.
- Field robots join the platform before the agent upgrade, through the shim.

**Negative / costs we accept**

- The shim is extra software on each field robot, written for Python 3.8 and 3.10.
- The robot CA's intermediate also signs two server certificates, so it now protects the robot-facing services too (see the ADR-0027 amendment below).
- String size limits are documented and tested, not enforced by protobuf.

**Follow-up work**

- F-06: the contract, generated code for TypeScript and Python, the development robot CA, `packages/robot-sim` and its conformance scenarios.
- F-07: the enrollment signer ignores every requested extension; robot certificates get `clientAuth` only, exactly one URI SAN, and no DNS or IP SAN.
- F-08: `robot-link` speaks v1 only; default time-to-live 10 s, 30 s for dispatch; commands only after the first clock answer; the freeze tag if it makes the first real connection.
- F-41: the shim, passing F-06's conformance scenarios; the freeze tag if it makes the first real connection.
- F-29: issuing the `robot-link` and `ingest` server certificates; NTP slewing only after boot; the freeze tag at the first customer install release, if not set yet.
- F-10: "End mission" and the reconnect prompt for an unconfirmed stop.

## Amends ADR-0027

The robot CA's intermediate also signs the `robot-link` and `ingest` server certificates. They are issued only by the install and upgrade tooling (F-29), never through enrollment, rotated with the intermediate, and their private keys are held by those services only. Robots trust one chain for everything robot-facing and check `serverAuth` and the server's hostname.

ADR-0027's sentence "`robot-link` and `ingest` hold only public material: the CA chain and the revocation cache" becomes "`robot-link` and `ingest` hold the CA chain, the revocation cache and their own server key".

The enrollment signer (F-07) ignores every extension a CSR requests: robot certificates get extended key usage `clientAuth` only, exactly one URI SAN, and no DNS or IP SAN.

## Amends ADR-0006

The default time-to-live per command type, which ADR-0006 left as follow-up work: 10 s, and 30 s for dispatch.

## Amendment from F-41 (2026-12-17)

The design of F-41 ([`docs/designs/F-41-robot-shim.md`](../designs/F-41-robot-shim.md)) amends this record. Nothing above is rewritten.

1. **The premise about today's agent is corrected.**
   - The Context says the agent's `NavigationService` "is a gRPC server that the platform dials". In fact the agent dials the gateway (`API_GATEWAY_ADDR`), and its inbound server is off by default (`PLATFORM_SERVER_ENABLED=false`, `docs/inputs/edge-comms-agent/SOURCE.md`).
   - Option B (an adapter inside `robot-link`) stays rejected. It would put a second protocol into `robot-link`, the service that terminates robot connections and issues commands.
2. **Item 10 is made concrete.**
   - The shim stands in for the pilot's gateway on `127.0.0.1:50060`. Only two lines of the agent's `agent.env` change: `API_GATEWAY_ADDR` and `TLS_CA_CERT`.
   - The shim serves the agent's `CommandChannel` and `UpdateStatus`, and dials `robot-link` in v1.
   - It accepts dispatch, end mission, stop request and reset, mapped to `start_mission`, `cancel_mission`, `emergency_stop` and `clear_error`. Pause, resume, skip POI, maintenance and manual runs are not offered, because the agent's protocol cannot carry them.
3. **Item 10's exception for the Go2-W no longer applies.** The Go2-W will get the reworked agent (F-32, F-33). So the shim's translation layer is retired robot by robot, on both robots, when the rework reaches each robot. Its v1 modules move into the reworked agent.
4. **Item 13's exception extends to `edge/shim`.** The shim targets Python 3.8 and 3.10, the robots' runtimes, with protobuf 4.25.3 and grpcio 1.59.3.
5. **The work is split.**
   - F-41 builds the shim and proves it in CI.
   - A new item, F-42, moves the field robots over:
     - installation;
     - enrollment with F-33's client;
     - the cutover runbook.
   - F-42, not F-41, sets the freeze tag `robot-proto-v1-frozen` at the first real connection, if F-08 or F-29 has not set it already.
6. **TLS 1.3 on the loopback hop.** A spike on 2026-12-17 found that a grpcio 1.59.3 server for Python cannot refuse a TLS 1.2 client, while the agent's grpcio 1.59.3 client negotiates TLS 1.3 with it. The shim listens on `127.0.0.1` only, and a CI test proves that the agent's real client negotiates TLS 1.3.

## Revisit when

- The first v1 agent or shim connects to a non-dev install (the freeze).
- Phase 2 MQTT work finds a body that cannot travel unchanged over MQTT.
- A robot gains a reliable synchronised clock, making the round trip unnecessary.

## Note from F-12 (2026-12-19)

F-12 ([`docs/designs/F-12-upload-integrity.md`](../designs/F-12-upload-integrity.md), §4.6) adds `ChunkRejectReason` values 8 `MANIFEST_INVALID`, 9 `MANIFEST_CONFLICT`, 10 `NOT_LISTED` and 11 `SENSOR_NOT_ATTACHED`, additively, before the `robot-proto-v1-frozen` tag, and changes comments on `Chunk` and `ChunkAck` (no field changes). The run manifest schema `humanagi.run-manifest.v1` (`packages/shared/src/manifest/`) joins the freeze: once the tag exists, its v1 changes are additive only.

## Amendment from F-18a (2027-01-01)

F-18a adds, additively: Envelope fields 18 (`MapRegistry`, robot → platform), 30 (`DeliveryOffer`) and 31 (`DeliveryAck`) on the config path; `Hello` fields 7 (`features`, `FEATURE_DELIVERY_V1`) and 8 (`signing_key_ids`); and the `Ingest.Fetch` RPC ([ADR-0062](0062-mission-delivery-behind-the-shim.md); `packages/proto/README.md`, rules R2 and R12). The shim gains its delivery modules (`keys.py`, `registry.py`, `delivery.py`, `dispatch.py`) and `scripts/grant-dispatch-folders.sh`. Nothing above is rewritten.

## References

- CLAUDE.md §2 rules 1, 4, 9, 13, 18, 19, 20; §5.2; §7; §11
- ADR-0004 (gRPC then MQTT, same Envelope), ADR-0006 (command semantics), ADR-0025 (tooling), ADR-0027 (robot CA), ADR-0029 (superseded)
- [`docs/designs/F-06-protobuf-contract.md`](../designs/F-06-protobuf-contract.md), Technical Plan §2–§10
- [`packages/proto/README.md`](../../packages/proto/README.md): robot rules, time, lineage, size bounds, freeze rule
- `docs/inputs/edge-comms-agent/`, `docs/inputs/edge-navigation/`, `docs/inputs/robots/versions.md`
