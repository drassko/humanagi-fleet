# F-06 Protobuf contract and simulated robot

* **Author:** Dragan Stankovski
* **Date:** 2026-12-16

## Overview

F-06 defines the robot protocol `humanagi.robot.v1` in `packages/proto`:
- the `Envelope`, `RobotLink.Connect` and `Ingest.Upload`;
- `buf lint` and `buf breaking` in CI;
- TypeScript and Python code generated from it;
- a development CA that issues test robot certificates;
- a simulated robot that connects over mutual TLS.

It must follow ADR-0029: the existing Edge Comms Agent's messages fill the `Envelope` body.

The inputs now show that the existing agent runs on two field robots, the Go2-W (`HGI-Go2W`) and the A2-W (`HGI-A2W`), against a pilot platform. It already dials out over one stream, with `Hello`, `request_id` correlation, a TTL guard and replay of journaled status.

Decisions the author took in the brainstorm:
1. **The adapter.** At launch the field robots keep today's agent, so `robot-link` needs a compatibility adapter (ADR-0029 rule 7). The agent is upgraded later.
2. **What the adapter carries.** Status, positions and commands. Mission sync only if it stays cheap. No uploads.
3. **Identity.** Today's agent gets a small change so that it presents a client certificate. The robot ID is mapped to a tenant and site at registration (F-07).
4. **Commands.**
   - Every phase 1 command is in the contract, and each robot declares the commands it supports in `Hello`.
   - `stop_request` maps to the navigation stack's `EmergencyStop`.
   - "Return home" maps to `CancelMission`.
   - Reset maps to `ClearError`, after an audited confirmation that the area is safe.
   - Old robots get no pause or resume.
5. **Missions for now.** The platform dispatches the robot's own mission files by name.
6. **Where the agent lives.** The upgraded agent moves into this monorepo under `edge/agent/`; F-06 generates Python and TypeScript.
7. **The simulated robot** speaks both the new protocol and today's agent protocol.

## Analysis

Seven Goldfish lenses reviewed the hypothesis against the inputs and the code: design, codebase details, zoom-out, comprehension, implementation readiness, structure, and inventive catalyst. They agree that the contract itself is workable. The difficulty is the legacy adapter, for three reasons:
- **It contradicts the inputs in one place.** Decision 3 is not a small change: see "Identity" below.
- **It pushes compromises into v1.** Legacy shortcuts would become permanent under rule 18.
- **It does less than decisions 1–5 assume.** On the adapter, a robot can be watched and stopped, but does no inspection work.

### Strongest objections

- **Identity: the "small change" is a manual certificate procedure.** Today's agent uses one-way TLS: it checks the server's certificate, with no client key. It proves who it is with a shared `x-api-key`, a self-declared `x-robot-id` and a robot secret pinned on first contact. Its `edge.crt` is shared by all robots and is a server certificate.
  - ADR-0027 requires the key to be generated on the robot and enrolled by CSR, with a URI SAN naming tenant and robot. The old agent has no enrollment client; that comes with F-33.
  - "Present a client certificate" therefore means a manual CSR procedure on each robot, plus a manual yearly renewal.
  - The options are:
    1. a written, time-limited exception to rule 13 for the legacy path: the pinned secret plus an allow-list of robot IDs set at registration;
    2. the agent change plus a manual CSR path in F-07;
    3. a shim on the robot (see "Patterns");
    4. no adapter at all.
- **Is the adapter worth building?** Decision 3 already means rebuilding and redeploying the agent. Once that happens, making it speak `RobotLink.Connect` is a modest extra step, and that upgrade is already its own backlog item (F-33).
  - On the adapter, old robots can be watched and stopped, but produce no inspection data here, because uploads aren't carried. Their runs never reach Captured or Analysed, and no report is generated.
  - The deciding fact is missing: when must this platform operate these two robots in production, compared with when F-33 can land?
  - **The zoom-out lens's alternative:** keep the pilot platform as their home until F-33, then move each robot over. Build an adapter only if a dated production need comes first.
- **The adapter may never be removable.** The Go2-W is frozen on its own branch and called "retired" in the onboarding guide. Its navigation build and versions are unknown, and it has no RobotModel entry. The design needs a decision per robot (upgrade, retire or exclude) and a removal gate, such as "zero legacy connections for N days".
- **ADR-0029's check against the inputs fails in places**, and the check must be recorded before the design starts:
  - **Pose comes in three shapes that can't all be imported unchanged** (`float` vs `double`, `q_x` vs `qx`). None of them carries map version, frame, time or confidence. Uploads write `(0,0,0)` when the pose is unknown.
  - **`CommandResult`** has a single `success` flag, while rule 4 needs accepted, rejected and completed.
  - **`PlatformCommand`** has a relative `ttl_ms` and no deduplication, and uses `Tick` as a command.
  - **`NavigationStatus`** is a lossy summary: it drops `graph_id`, pause, maintenance and `error_reason`, and its `State` enum (with `IDLE = 0`) differs from our activity set.
  - **`ingest.v1.SensorDataChunk`** contradicts CLAUDE.md §11's `Chunk` field numbers: 5 MiB chunks, a hex checksum string, and no "verified" answer.
  - Keeping the old field numbers buys nothing on the wire, because the old agent never speaks the `Envelope`. Expect written replacements (ADR-0029 rule 4), or a superseding ADR, for Pose, StateSnapshot, Command, CommandAck and the Ingest chunk.
  - **The counter-view:** importing `NavigationStatus`, `Hello` and `CommandResult` byte-compatibly, then extending them, would make the status path almost translation-free. The cost is carrying legacy shapes in v1 forever.
- **The old services can't move into `humanagi.robot.v1`.** A gRPC method path includes the package name, and field robots dial `/navigation.v1.NavigationService/...`. Any adapter, and any simulator in legacy mode, needs a frozen, unchanged copy in `packages/proto/legacy/`: a separate buf module with lint off and breaking checks on.
- **`buf lint` and `buf breaking` fail on the first real PR.**
  - STANDARD lint rejects `rpc Connect(stream Envelope) returns (stream Envelope)`, the service names `RobotLink` and `Ingest`, and enum values without a type prefix.
  - CI has `breaking: false`. Deleting `placeholder.proto` is itself a breaking change.
  - The baseline is unclear: CI runs on `develop`, but CLAUDE.md compares against `main`.
  - `reserved 30 to 39` would make every later use of those numbers a breaking change. A comment and an allocation table plus a check would avoid that.
- **Dispatch by file name doesn't work with today's agent.**
  - A bare name resolves into the wrong directory and gets a second `.json` (`commands.py`). The pilot console works around this by hard-coding the path.
  - An absolute path passes through unchecked, so anyone who can send a command can make the navigation stack load any file on the robot.
  - A file name carries no revision (rule 4). The synced file's SHA-256 could serve as one.
- **The F-06 simulator has nothing to connect to.** `robot-link` arrives in F-08, so F-06 needs a minimal test server.

### Major risks

- **Stop, expiry and reset (rules 3, 4 and 7).**
  - **Stop and expiry.** Today's agent always executes an emergency stop, even late. Rule 4 says expired commands are never applied. Either Stop is exempt from expiry (an ADR-0006 amendment), or it gets a long TTL.
  - **Re-offering commands.** The old agent doesn't deduplicate commands. A re-offered `clear_error` whose answer was lost could clear a new `CRITICAL_ERROR` without a new safety confirmation. So the legacy path never re-offers, and reset is never retried.
  - **What Stop does to the robot.** Stop latches `CRITICAL_ERROR` and always needs a reset: a Stop on an idle robot locks it. The robot doesn't check the safety confirmation or record the stop reason (both were removed from the navigation proto), so the platform's audit is the only control. The console must warn first ("Stop Q-07 will require a reset") and must never show the legacy status as "Emergency stop".
- **"Return home" promises more than `CancelMission` does.**
  - It is allowed only during a mission, and may take up to 30 s to start.
  - It docks only if the mission declared `park_to_charge`, and is skipped when the position is unknown.
  - On the agent's older proto copy it just stops the robot. The Go2-W's build is unknown, so on that robot it may only stop.
  - CLAUDE.md says "Return to dock". The name should say what actually happens.
- **Supported commands and allowed actions are two layers.** `Hello` declares the static set; `StateSnapshot` carries the current `allowed_actions`. Old `Hello` has only an ID and a constant version string, so the adapter fills in a fixed set per agent version and navigation build. The robot's own refusal is the real guard.
  - Pause and resume are "web app only" for every client.
  - Skip POI has no source, and old robots report DONE even after skipping waypoints. Rule 6 can't hold for them, which is a known gap.
- **Clocks and reconnects.** Robot clocks are not synchronised; today's agent deliberately uses relative time (an offset estimator, `age_ms`). Commands should carry `issued_at` plus a TTL enforced on the robot, and an absolute expiry for records, with one rule for which wins. Snapshots and positions should carry their age.
  - The legacy path has no `seq` and no snapshot on reconnect. The adapter assigns them, and replayed pilot history must not create runs this platform never dispatched.
  - Offline simulation needs named modes: a clean close, a silent blackhole, and a process restart.
- **Position rate and map identity on old robots.** Position arrives at about 0.2 Hz (5 s heartbeats), against the 2–5 Hz in §7, and `graph_id` is dropped. Either widen the agent change, or give legacy robots a status-only view: no trail and no live-map placement.
- **No uploads means split data.** Captures either keep going to the pilot, or pile up on the Jetson until its disk fills. Rule 9 means this must be stated, with a disk budget and a "data not collected by this platform" status for such runs.
- **Mission sync contradicts the "only if cheap" decision,** because dispatch by name needs the names, and only sync gives them. Whole files of up to 32 MiB on the control stream act like an upload (rule 20's spirit) and break MQTT size limits later. They can be kept in the adapter only, or offered in v1 as an inventory of names plus SHA-256. Signed mission packages are F-18 (with robot-side checks in F-36), not F-16.
- **"Robot ID" has five meanings:** the legacy name `HGI-A2W`, the old platform's robot name, our platform ID (in the `Envelope` and the certificate), the hardware serial, and the certificate serial. The certificate must always win, and any mismatch closes the stream. Legacy keys must never be used for authentication or logged.
- **The robots' Python and protobuf versions.** The A2-W runs Python 3.10 with protobuf 4.25; the Go2-W runs Python 3.8. Code from a recent `protoc` refuses protobuf 4.25. The moved agent would also crash: `nav_client.py` uses fields the current navigation proto deleted. The generators and pins must match the robots.
- **Scope creep.**
  - Moving the agent is F-32 ("unchanged first commit").
  - The agent upgrade is F-33.
  - The adapter's runtime behaviour belongs to F-08.
  - F-06 owes only the lineage table, from old message to new body type.

### Suggested patterns

- **An adapter on the robot instead of in `robot-link`.** A small shim on each Jetson speaks `navigation.v1` to today's agent; the agent only needs its gateway address set to localhost. The shim dials `RobotLink.Connect` with the robot's certificate.
  - **What it buys:** rule 13 holds with no exception, `robot-link` speaks one protocol, and the shim is retired robot by robot. It can also deduplicate, never retry a reset, rewrite expiries, and read the navigation status stream to send positions at 1 Hz.
  - **What it costs:** a new process on two field robots, plus deduplication state on disk.
- **Simulate below the agent.** One simulated navigation stack plays the `robot.navigator.v1` behaviour. A thin v1 client speaks `RobotLink.Connect` over it, and the real legacy agent (pinned at `9ab8e6f`) runs against the same fake to test any adapter. The same scenario run through both must produce identical events.
- **Three mapping tables in three places:**
  - the schema lineage, in `packages/proto/README.md`;
  - the legacy wire translation, deleted with the adapter;
  - v1 commands to navigation-stack calls, in `edge/agent/`, so the platform contract stays free of one robot's navigation stack.
- **Capabilities as data.** `Hello` declares each command's effect, for example `stop_request` = "latches an error, needs a reset". The console words its warnings from that, and upgraded robots can later declare "halts and resumes" without a contract change.
- **The development CA follows ADR-0027 exactly.** It uses the URI SAN and client-authentication usage, is separate from the internal service CA, and issues a negative test set (wrong CA, no SAN, expired). F-07 then replaces it without changing the simulator.
- **A vocabulary table at the top of the design.** It fixes the terms: Stop, return home or dock, reset, legacy vs v1 agent, the robot-ID kinds, mission file vs run vs route version, and supported commands vs allowed actions.

### Ideal Final Result

- **One protocol and one way to authenticate:** any legacy difference lives on the robot or nowhere, and is retired robot by robot behind a visible zero-legacy-connections gate.
- **v1 carries no legacy shortcuts:** no relative-only expiry, no yes/no acknowledgements, no "emergency" naming, no file-name dispatch. Rule 18 would otherwise keep them forever.
- **Time is relative,** so robot clock drift doesn't matter, and robots deduplicate commands, so re-offering is safe.
- **One simulated navigation stack tests every agent generation.**

## Goals vs. Non-Goals

* **In-Scope Goals (the smallest F-06 that unblocks F-07 and F-08, as the reviewers propose):**
  - `humanagi.robot.v1`:
    - the `Envelope` (fields 1–6, bodies 10–15 and 20–24, and the 30–39 rule) with `RobotLink.Connect` and `Ingest.Upload`;
    - written replacements where the inputs fail ADR-0029;
    - placeholder bodies, each with its owning item;
    - the lineage table.
  - `buf lint` and `buf breaking` in CI, including the move away from the placeholder.
  - Generated TypeScript and Python, pinned to what the robots run.
  - A development robot CA that mirrors ADR-0027.
  - A simulated robot speaking v1, with named offline modes, plus a minimal test server.
* **Out-of-Scope Non-Goals (proposed):**
  - the adapter's runtime behaviour (F-08, if kept);
  - moving the agent (F-32) and upgrading it (F-33);
  - mission sync, unless the author keeps it;
  - signed mission packages (F-18).

## Alternatives Weighed

- **Compatibility adapter inside `robot-link`.** Rejected by the author.
  - Rule 13 would need an exception, or a manual certificate procedure on each robot, because today's agent has no client certificate.
  - `robot-link` would carry two protocols until the Go2-W retires.
- **No compatibility layer; robots stay on the pilot until the agent upgrade (F-33).** Rejected by the author: the field robots must appear on this platform from the start, for status, positions and commands.
- **A translator container on the platform side.** Rejected by the author: the certificate would prove only the container, not the robot, so rule 13 would still need an exception.
- **Importing the legacy messages byte-compatibly into v1 and extending them.** Rejected by the author: rule 18 would keep the legacy shortcuts forever (relative-only expiry, yes/no acknowledgements, three position shapes, the conflicting upload chunk). Only clean old messages carry over unchanged.
- **Exempting Stop from expiry, as today's agent does.** Rejected by the author: a late Stop would latch an error minutes after the operator moved on. Rule 4 stays absolute, with a 10 s expiry and a clear "not delivered" message.
- **Carrying whole mission files on the control stream (today's sync).** Rejected by the author: up to 32 MiB per file acts as an upload (rule 20) and breaks MQTT size limits later. v1 carries an inventory with hashes instead.
- **Committed generated code, and Buf's remote plugins.** Rejected by the author in favour of local generation at build time.
- **`protobuf-es` with Connect.** Rejected by the author in favour of `@grpc/grpc-js`, for control of long-lived streams.
- **A Python simulator in `edge/`.** Rejected by the author in favour of TypeScript in `packages/robot-sim`, which F-08's tests import directly. Python is covered by the shim's tests.

## Key Decisions & Staging for Next Steps

Taken: decisions 4–7 in the Overview, subject to the corrections below.

**Decided after the review (2026-12-16):**
- **A shim on the robot replaces the server-side adapter.**
  - Today's agent keeps its code. Only its gateway address changes, pointing to the shim on `localhost`.
  - A separate shim process on the robot holds the robot's own key and certificate. It enrols and renews through F-07, and translates `navigation.v1` to `RobotLink.Connect`. Rule 13 holds with no exception.
  - `robot-link` speaks only v1.
  - Supersedes decisions 1 and 3, and ADR-0029 rule 7 (a new ADR).
- **The Go2-W is retired but in use,** with no edge changes. It gets the shim (Ubuntu 20.04, Python 3.8), which stays until the robot is retired.
- **v1 gets clean messages** for position, status, command, acknowledgement and the upload chunk, with a written reason per message (ADR-0029 rule 4). Clean old messages carry over unchanged.
- **The superseding ADR records the result of the check against the inputs.**
- **The shim may read the navigation stack's status stream** for 1 Hz positions and map identity, and deduplicates commands. Whether the navigation stack accepts a second subscriber is to confirm.
- **Command expiry** (rule 4 stays absolute; Stop is not exempt):

  | Command | Expiry | Re-offered after a reconnect? |
  | --- | --- | --- |
  | `stop_request`, return home, pause, resume, skip POI | 10 s | Yes, until it expires |
  | Dispatch | 30 s | Yes, until it expires |
  | Reset | 10 s from the operator's safe-area confirmation | Never |

  - A Stop that arrives late is refused. The console then says it wasn't delivered and points to the robot's E-stop.
  - The robot enforces the sent time plus a time-to-live, using a clock offset measured from ticks. The platform records an absolute expiry.
  - v1 robots and the shim deduplicate commands by ID.
  - The console warns before Stop that a reset will be needed.
- **Missions:**
  - v1 carries the robot's mission inventory (name, size and SHA-256 of each file) in `Hello` and on change. It never carries file contents; contents, if needed, go through `Ingest.Upload` (rule 20).
  - Dispatch names a robot mission file and its SHA-256, which is the revision (rule 4). The robot refuses a changed file, and any name not in its inventory: no absolute paths, no separators.
  - The dispatch body has a second form, reserved for F-18's route versions.
  - The shim builds the inventory from today's sync and sends only the inventory up.
- **Naming.** `CancelMission` becomes `end_mission`, "End mission", with its effect declared: returns to the mission's home node, docks only if the mission parks, not available outside a mission. "Return to dock" is reserved for a later command that really goes to the dock.
- **Tooling:**
  - **TypeScript:** `ts-proto` on `@grpc/grpc-js`.
  - **Python:** `grpcio-tools` 1.59.x and `mypy-protobuf`, matching the robots (protobuf 4.25, grpcio 1.59, Python 3.10 and 3.8), with CI importing the generated code under those versions.
  - **Build:** generated at build time with local plugins, not committed.
  - **`buf breaking`:** on, from the PR that replaces the placeholder, against `develop`. CLAUDE.md's `main` gets corrected.
  - **Lint:** STANDARD, with named exceptions and a reason for each.
  - **The 30–39 range:** a comment and an allocation table with a check, not `reserved`.
- **The simulated robot** goes in `packages/robot-sim`, in TypeScript: many robots per process, each with its own certificate, imported by F-08's tests. A new ADR places it in the CLAUDE.md §4 layout.
- **Certificates:**
  - The robot CA (ADR-0027) signs the robots' client certificates and the server certificates of `robot-link` and `ingest`.
  - Robots dial those two services directly, on their own published ports, where mutual TLS ends. Nginx stays for browsers only.
  - F-06's development CA mirrors this: client certificates with the URI SAN, a test server certificate, and a negative test set (wrong CA, no SAN, expired). It stays separate from the internal service CA, and F-07 replaces it.
- **Scope:**
  - F-06 covers v1, the lineage table, generated code, the development CA, and a simulated robot speaking v1.
  - The shim is its own item before F-08.
  - F-08 is single-protocol.

All eight questions from the review are answered above, so none is open.

New backlog item needed: **the robot-side shim** (before F-08). It covers today's agent on the Go2-W and the A2-W: enrollment and renewal through F-07, translation between `navigation.v1` and `RobotLink.Connect`, the mission inventory from today's sync, command deduplication, and never retrying a reset. It is tested with the real legacy agent against a simulated navigation stack.

New ADRs from the F-06 design:
- one superseding ADR-0029: the result of the check against the inputs, the clean v1 messages, and the shim instead of the server-side adapter;
- one placing `packages/robot-sim` in the layout.
