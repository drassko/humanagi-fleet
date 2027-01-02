# F-41 Robot-side shim for today's agent

*   **Author:** Dragan Stankovski
*   **Status:** Done (2026-12-17; built in three phases, drift check clean). Approved (2026-12-17), after the brainstorm, the draft and `/egm:egm-review` (round 1, Stages 5–9, and a Stage 9 re-audit, all findings resolved)
*   **Date:** 2026-12-17
*   **Amended by F-10 (2026-12-18):** the shim decides an `EMERGENCY_STOP` latch's reason once: `ERROR_REASON_STOP_REQUEST` if it handed the agent a stop request within the 30 s before the latch, otherwise `ERROR_REASON_OTHER`; the reason is stored with the `error_id` and carried across a restart or agent reconnect ([F-10](F-10-fleet-dashboard.md), Technical Plan §12).
*   **Backlog item:** F-41 (Full), [`docs/backlog.md`](../backlog.md)
*   **Implements:** Robot edge agent and Robot Link (CLAUDE.md §7); D-03, D-04, D-06, D-29 ([ADR-0041](../adr/0041-robot-protocol-v1-and-robot-side-shim.md), amended here); the layout part of D-25 ([ADR-0025](../adr/0025-monorepo-layout-and-tooling.md), amended here)
*   **Rules:** "rule N" means the numbered non-negotiable rules in [CLAUDE.md §2](../../CLAUDE.md):
    *   1: the robot always opens the connection (Technical Plan §3, §4);
    *   3: Stop is a software stop request (§5);
    *   4: commands carry an ID, an expiry and a revision (§5);
    *   7: resetting after an error needs an operator to confirm the area is safe (§5, §6);
    *   9: no silent data loss (§6, §8);
    *   13: TLS 1.3, and mutual TLS for robots (§3, §4);
    *   15: no secrets in logs (§9);
    *   19: reliability at the application level (§4–§8).

--------------------------------------------------------------------------------

## Overview

Two robots in the field run today's Edge Comms Agent, "the agent" from here on:
- the Unitree Go2-W, `HGI-Go2W`, on Python 3.8 and Ubuntu 20.04;
- the Unitree A2-W, `HGI-A2W`, on Python 3.10 and JetPack 6.

The agent speaks the pilot platform's protocol, `navigation.v1`. The new platform speaks only `humanagi.robot.v1` (v1), and only through `robot-link` ([ADR-0041](../adr/0041-robot-protocol-v1-and-robot-side-shim.md)).

F-41 builds a **shim**: a Python service on each robot. To the agent it looks like the pilot's gateway. To `robot-link` it looks like a v1 robot.

**What changes on the robot:**
- The agent's code, its systemd unit and the nav stack do not change. A shim service is added beside them.
- Two lines of the agent's configuration change: `API_GATEWAY_ADDR` points at the shim on `127.0.0.1`, and `TLS_CA_CERT` names the shim's loopback CA.

**How F-41 is accepted:** F-41 is accepted when CI passes with the shim between the agent's real code, copied into test fixtures, and F-06's `TestLinkServer`, with a fake nav stack beneath the agent.

**What comes later:**
- **Installation on the robots,** and moving them over, are a separate item, F-42. It needs `robot-link` (F-08), the console's robot pages (F-10), the install tooling (F-29) and the field enrollment client (F-33).
- **The robot software rework** (F-32, F-33) replaces the shim's translation layer, robot by robot, on both robots. The shim's v1 modules move into the reworked agent.

The aim is to connect the field robots to the new platform without first rewriting their software.

## Terms

- **F-06:** the item that defined the v1 contract and built `packages/robot-sim`, which contains:
  - `SimRobot`, the reference v1 robot;
  - `TestLinkServer`, a test stand-in for `robot-link`;
  - `runScenario`, which plays a conformance scenario against a robot, with its `RobotUnderTest` adapter interface;
  - the 14 synthetic conformance scenarios in `packages/robot-sim/fixtures/synthetic/`.
- **R1–R11:** the robot rules in [`packages/proto/README.md`, "Robot rules"](../../packages/proto/README.md#robot-rules). For example, R1 is the order of checks for a command, R2 the order on connect, and R5 deduplication.
- **The Time rules:** [`packages/proto/README.md`, "Time"](../../packages/proto/README.md#time). They define the clock round trip (`ClockProbe`, `ClockSample`), how a command's age is judged, and `CLOCK_UNKNOWN`: the rejection a robot gives when it has no accepted clock estimate yet.
- **The heartbeat:** the agent repeats its last `UpdateStatus` every few seconds when nothing changes (`status_bridge.py`, `_HEARTBEAT_S`).
- **The TLS spike** (2026-12-17, run in a scratch folder, not committed). It ran grpcio 1.59.3 for Python as a server, with a self-signed P-256 certificate for `localhost` and `127.0.0.1`, and found:
  - `openssl s_client -tls1_2` completed a TLS 1.2 handshake against it, so the server cannot refuse TLS 1.2;
  - a grpcio 1.59.3 client on Python 3.8 agreed on TLS 1.3 with it, read from the server's handshake reply through a relay;
  - a grpcio client did not complete TLS over a Unix socket without client options the agent does not set.
- **Until the robot software rework:** the period during which the field robots run the agent behind the shim. It ends robot by robot, when F-32 and F-33 put the reworked agent on a robot.

## The Problem

The pilot platform is being retired, and the field robots must move to the new platform. Three things stand in the way.

1.  **`navigation.v1` lacks what v1's safety rules depend on.** Its commands have:
    - no ID that the robot deduplicates;
    - no revision;
    - only a relative time-to-live;
    - an emergency stop that runs even when it arrives late.

    Its command result is one `success` flag. Rule 4 (expiry, deduplication, revisions) and rule 7 (a reset names the error the operator confirmed) need each of these. ADR-0041 replaced every message that could not support them, so the agent cannot talk to `robot-link` as it is.
2.  **The robots' software stays as it is for now.**
    - A reworked agent (F-32, F-33) is planned but not built.
    - Rewriting the edge software before the platform works would hold up everything else.
3.  **The platform must never dial a robot** (rule 1), and `robot-link` speaks v1 only. So a translator cannot live on the platform side (ADR-0041, options B and D). It has to run on the robot.

So the shim makes up, on the robot, for what the agent's protocol cannot carry:
- command IDs, expiry and deduplication across restarts;
- the clock round trip;
- error IDs;
- run IDs;
- the mission inventory;
- a 24-hour event buffer.

It also says plainly what it cannot provide: the agent passes on less status than v1 carries, and only four commands.

ADR-0041's context is wrong about how the agent connects. §12 corrects it through an amendment.

## Goals

Each goal names the test or scenario that measures it (Technical Plan §11).

*   **G1. The agent connects through the shim with no change to its code.**
    - The agent, with only `API_GATEWAY_ADDR` and `TLS_CA_CERT` changed, opens its command channel and status calls to the shim on `127.0.0.1`.
    - The agent's client negotiates TLS 1.3. The shim's server cannot refuse TLS 1.2 (§3).
    - The shim listens on no other address.
    - **Measure:** `test_gateway_link_up` (the agent logs "gateway link up"), `test_tls13` and `test_loopback_only`.
*   **G2. The shim speaks v1 to `robot-link` and follows R1 to R11.**
    - It dials `RobotLink.Connect` with its own client certificate.
    - It sends `Hello`, `ClockProbe`, `StateSnapshot` and `MissionInventory` in that order on every connection.
    - It numbers messages with `seq` per direction and connection.
    - It probes the clock by round trip.
    - It applies no expired command, and ignores repeated command IDs, including across its own restarts.
    - It answers each command accepted or rejected with a reason, then completed.
    - **Measure:** every scenario in `packages/robot-sim/fixtures/synthetic/` passes for `AGENT_KIND_SHIM` through the shim, the agent and the fake nav stack, apart from the exemptions listed in §11. Any further exemption requires amending this design.
*   **G3. Four commands, and only those.**
    - Dispatch, end mission, stop request and reset are mapped as in §5.
    - `allowed_commands` lists, for the current state, only these four.
    - Any other command is rejected `UNSUPPORTED`.
    - A command that expires between arriving and reaching the agent is rejected `EXPIRED`, never run.
    - **Measure:** `test_gate.py` (each step of R1, each rejection, expiry at hand-off) and the `reject-reasons`, `unknowns` and `late-stop` scenarios.
*   **G4. A reset can only clear the error the operator confirmed (rule 7).**
    - Each latched error gets an `error_id`.
    - After a gap (a restart of the shim, or the agent's command channel dropping), a latched error gets a new `error_id`, announced to the platform (§6). A reset naming the old one is refused as a revision mismatch.
    - **Measure:** `test_new_error_id_after_restart` (a shim restart) and `test_new_error_id_after_agent_drop` (the agent's channel dropped). A Wi-Fi drop alone does not change the `error_id` (`reconnect-reoffer`).
*   **G5. No event is lost while `robot-link` is unreachable.**
    - The shim keeps every event it derives for 24 hours, and replays the unsent ones after a reconnect (R9). Events sent in the 30 s before a link drop are sent again, because v1 events are never acknowledged.
    - While the shim itself is down, the agent's own journal holds the status changes. It is bounded at 10,000 entries, and written with SQLite `synchronous=NORMAL`, so a power cut can lose its last entries (`status_journal.py`).
    - **Measure:** `offline-modes`, `event-replay-after-restart` and `test_events.py` (a drop during a mission; events resent and dated by their age).
*   **G6. The mission inventory names the exact mission file the nav stack will load.**
    - The shim lists the mission folder's files by name, size and SHA-256, and checks the hash again at dispatch.
    - A file edited since the platform saw it is refused as a revision mismatch.
    - The pose graph a mission references is not covered by the revision (Risks).
    - **Measure:** `revision-mismatch`, `test_inventory.py` (order, the 200-file limit, path separators) and `test_dispatch_after_edit`.
*   **G7. The robot's limits are visible.**
    - The capability matrix (§10) says what works and what does not.
    - The shim logs `shim.disk_low` when free space below the agent's upload queue falls under a configurable floor, because captures are not uploaded until the robot software rework.
    - **Measure:** the matrix in this design, and `test_disk_low`.
*   **G8. The shim runs on the robots' Python.**
    - It supports Python 3.8 and 3.10, with protobuf 4.25.3 and grpcio 1.59.3, the versions in [ADR-0041](../adr/0041-robot-protocol-v1-and-robot-side-shim.md)'s context.
    - It uses the `humanagi-robot-proto` wheel built from `packages/proto/python`.
    - **Measure:** the `edge-shim` CI job runs every check on Python 3.8 and 3.10.

## Non-Goals

*   **No change to the agent's code, its systemd unit or the nav stack.** Only two `agent.env` lines change, and F-42 makes that change.
*   **No pause, resume, skip POI, maintenance or manual runs** from the platform. The agent's protocol cannot carry them. They come with the robot software rework.
*   **No uploads to the new platform from these robots** until the robot software rework.
    - Captures stay queued on the robot's disk. The agent never deletes a file it has not uploaded (`queue_monitor.py`: `failed/` is requeued on every scan).
    - `INGEST_GRPC_ADDR` is left as it is (§2).
*   **No installation on the robots.** F-42 owns:
    - `install.sh`, the systemd unit and offline packaging;
    - the `status` and `reset-pin` commands;
    - pinning the robot secret at install;
    - the disk runbook;
    - the inventory of each robot's agent and nav build;
    - enrollment with F-33's client;
    - the cutover runbook;
    - the freeze tag `robot-proto-v1-frozen`;
    - retiring the shim.
*   **No enrollment client.** In CI the shim's client certificate comes from `robot-sim`'s test setup (§11).
*   **No full status.** These stay out until the robot software rework:
    - pose faster than the agent sends it, about every 5 s;
    - the paused, maintenance and manual-run states;
    - the map's graph identity;
    - the nav stack's error reason.
*   **No dual connection** to the pilot platform, and no fallback to it.
*   **No change to `robot-link`, the console or the v1 contract.** `packages/robot-sim` changes only in test code: the shim adapter, the conformance test, the scenario exemptions and the start time in `runScenario` (§11).

## Open Questions

*   **A robot-health field in v1.** The shim's disk warning, and later the reworked agent's warnings, have no v1 field. Adding one is an additive change to `StateSnapshot` for a later item (F-08 or F-10). Until then the warning is in the shim's log only.
*   **Does the agent copied in `docs/inputs/` match what the robots run?** F-41 builds and tests against that copy. F-42's inventory checks each robot, and any difference becomes a change to the shim's mapping, not to the robot.

## Critical User Journeys (CUJs)

### CUJ 1: The agent connects through the shim

*   **Given**:
    - the agent with `API_GATEWAY_ADDR=127.0.0.1:50060` and `TLS_CA_CERT` set to the shim's loopback CA;
    - the shim running with its robot client certificate;
    - `robot-link` reachable (in CI, `TestLinkServer`).
*   **When**: the agent starts, opens `CommandChannel` to the shim, and calls `UpdateStatus` with a fresh status.
*   **Then**:
    - the agent's client and the shim agree on TLS 1.3;
    - the shim pins the robot secret the agent sends, on first contact;
    - once the agent's channel is open and a status less than 10 s old has arrived, the shim dials `robot-link` and sends `Hello` (`agent_kind = AGENT_KIND_SHIM`), `ClockProbe`, `StateSnapshot` and `MissionInventory`, in that order;
    - the platform shows the robot online, with the commands its current state allows.

### CUJ 2: An operator dispatches a mission and it runs to the end

*   **Given**: the robot is idle and online, and the platform has seen `inspection-a.json` in the inventory with hash `h`.
*   **When**: the platform sends `dispatch` with `robot_mission_name = "inspection-a.json"`, `revision = h`, a new `run_id` and a 30 s time-to-live.
*   **Then**:
    - the shim runs R1's checks, hashes the file again, and checks expiry once more at hand-off;
    - it sends `start_mission` with the file's absolute path;
    - the agent's `CommandResult` gives `ACCEPTED`, with the platform's `run_id`, and names the nav stack's run, which the shim maps to the platform's `run_id`;
    - status changes become `MISSION_STARTED` and `WAYPOINT_REACHED` events;
    - when the result is set, the shim sends `MISSION_FINISHED`, then `COMPLETED` with the result, then the idle state.

### CUJ 3: A stop request, then a reset the operator confirms

*   **Given**: a mission is running.
*   **When**: the platform sends `stop_request`, and later, after an operator confirms the area is safe, `reset` naming the error.
*   **Then**:
    - the stop request bypasses the command slot, goes to the agent as `emergency_stop`, and is answered `ACCEPTED`;
    - the nav stack latches `CRITICAL_ERROR`, and the shim sends `ERROR_RAISED`, then `COMPLETED`, then a state with `ACTIVITY_ERROR`, reason `STOP_REQUEST` and `error_id` `e1`;
    - the reset naming `e1` goes to the agent as `clear_error` and is answered `ACCEPTED`;
    - when the robot is idle, the shim sends `ERROR_CLEARED`, then `COMPLETED`, then the idle state.

### CUJ 4: The shim restarts while the robot is latched

*   **Given**: the robot is latched with `error_id` `e1`, and the platform holds a confirmed reset naming `e1`.
*   **When**: the shim restarts, the agent reconnects, and the platform sends that reset.
*   **Then**:
    - the shim sends `ERROR_CLEARED` for `e1` (it kept `e1` only for this purpose), then `ERROR_RAISED` with a new `e2`;
    - the reset naming `e1` is rejected `REVISION_MISMATCH`;
    - the operator sees the current error and confirms again.

### CUJ 5: The robot leaves Wi-Fi range during a mission

*   **Given**: a mission is running.
*   **When**: the link to `robot-link` goes half-open, and the shim notices only when keepalives fail, 10 to 30 s later.
*   **Then**:
    - the shim keeps accepting the agent's statuses, so its state stays current, and logs each derived event in its `events` table;
    - when it notices the drop, it marks the events written in the last 30 s as unsent;
    - the mission finishes out of range, and its events are logged;
    - when the link returns, the shim sends `Hello`, `ClockProbe`, a current `StateSnapshot` and `MissionInventory`, then replays the unsent events, oldest first, with their ages;
    - the platform deduplicates any event it already had by `event_id`, and records the run's start and end at the times they happened.

### CUJ 6: A command that is malformed, repeated or not supported

*   **Given**: the robot is online.
*   **When**: the platform sends:
    - a dispatch naming `../x.json`;
    - a `pause`;
    - a dispatch whose age is beyond its time-to-live;
    - a re-offer of a command already accepted.
*   **Then**:
    - the path is rejected `INVALID`, pause `UNSUPPORTED`, and the late dispatch `EXPIRED`;
    - the re-offer gets the stored latest answer, and is not run again, even after a shim restart.

### CUJ 7: The agent disconnects

*   **Given**: the robot is online, and a command was handed to the agent with no answer yet.
*   **When**: the agent's command channel drops.
*   **Then**:
    - the pending command is answered `ROBOT_ERROR`, detail "agent disconnected; effect unknown";
    - the shim closes its stream to `robot-link`, and the platform shows the robot offline;
    - commands are not delivered until the agent reconnects and the shim dials again.

## Technical Plan (Architecture)

### 1. Shape

```text
  ┌──────────── robot (NX dock or Go2 dock) ─────────────────────────────────────┐
  │                                                                              │
  │  nav stack  ◀── RobotNavigator (loopback :50052, unchanged) ──  the agent    │
  │  (unchanged)                                                    (unchanged)  │
  │                                       navigation.v1 over TLS     │           │
  │                                       127.0.0.1:50060            ▼           │
  │                                              ┌─────────────────────────────┐ │
  │   mission folder (read) ───────────────────▶ │ humanagi-shim               │ │
  │   upload queue (free space) ───────────────▶ │ translation: loopback,      │ │
  │                                              │   mapper                    │ │
  │                                              │ v1: link, gate, clock,      │ │
  │                                              │   events, inventory, store  │ │
  │                                              └──────────────┬──────────────┘ │
  └─────────────────────────────────────────────────────────────┼────────────────┘
                                   humanagi.robot.v1, mTLS 1.3, │ robot dials out
                                                                ▼
                                                   robot-link (F-08); in CI: TestLinkServer
```

The shim is one Python process, `humanagi-shim`. Its modules fall in two groups.

**The translation layer** knows `navigation.v1`:
- **`loopback`** stands in for the pilot's gateway. It serves `CommandChannel` (one stream at a time) and `UpdateStatus`.
- **`mapper`** turns the agent's `NavigationStatus` into v1 state, pose and events.

**The v1 modules** never import `navigation.v1` types, and a unit test checks this:
- **`link`:** one `RobotLink.Connect` stream to `robot-link`;
- **`gate`:** the R1 and R5 checks for every command;
- **`clock`:** the Time rules;
- **`events`:** the 24-hour event buffer;
- **`inventory`:** the mission folder;
- **`store`:** SQLite for what survives a restart;
- **`health`:** the free-space check.

F-33 starts from the v1 modules. The translation layer is retired with the shim.

**Threads and interfaces.** The shim uses synchronous grpcio with threads, as the agent does.
- One `Core` object, behind one `threading.Lock`, holds the gate, the status tracker, the store and the event buffer.
- Every state change goes through a `Core` method:
  - `on_status(ns)`;
  - `on_command(cmd) -> Ack | None`;
  - `on_command_result(res)`;
  - `on_agent(connected)`;
  - `on_link(connected)`.
- **Two queues:**
  - `Core.outbox()` returns the envelopes to send upstream, in order;
  - `Core.to_agent()` returns the commands and `Tick`s for the agent.
- **The link** runs a receiver loop on the bidirectional call, and one sender thread that drains `outbox()`. One sender keeps the order of event, ack, then state (§6).
- **The loopback server's handlers** call `Core`. The `CommandChannel` writer drains `to_agent()`.

### 2. What changes on the robot

F-42 installs the shim. F-41 defines what is installed:
- **Two lines in the agent's `agent.env`** (`/home/unitree/edge/edge_comms_agent/agent.env`, the unit's `EnvironmentFile`):
  - `API_GATEWAY_ADDR=127.0.0.1:50060`;
  - `TLS_CA_CERT=<the shim's loopback-ca.pem>`.

  Restoring the two old lines undoes the change.
- **The shim:**
  - its code and virtual environment;
  - its configuration and certificates;
  - its state, in a folder with mode 700;
  - a system user, `humanagi-shim`, with read access to the mission folder and the agent's upload queue (for the free-space check), and nothing else of the agent's.
- **Folders the installer reads from `agent.env`:**
  - the mission folder: `SYNC_MISSIONS_DIR`, `/home/unitree/missions` by default, the folder the pilot dispatched from (`docs/inputs/edge-navigation/NAV_CONTRACT_ANSWERS.md`, D1);
  - the upload queue: `UPLOAD_QUEUE_DIR`, `/home/unitree/edge/edge_comms_agent/queue` on the A2-W (`ROBOT_ONBOARDING.md` §3).
- **Uploads:** `INGEST_GRPC_ADDR` is unchanged. The agent uses one `TLS_CA_CERT` for its gateway and ingest channels (`upload_worker.py`, `_make_channel`). The pilot's ingest certificate does not chain to the loopback CA, so the agent's upload attempts fail at the TLS handshake. The robot secret is sent only after a handshake, so it is never sent, and files stay queued.

### 3. The loopback server

- **Address:** `127.0.0.1:50060`, the agent's default gateway port. Configuration naming any other host is refused at start. Nothing off the robot can reach it (rule 1). This narrows F-06's accepted risk "open no listening ports": the port exists, for processes on the robot only (Risks).
- **TLS** (decided in this design; see Alternatives, "A Python TLS front end, or plaintext"):
  - A function in the shim, `make_loopback_certs`, uses `cryptography` to create a P-256 loopback CA and a server certificate for `DNS:localhost` and `IP:127.0.0.1`, valid 10 years, then deletes the CA's private key. It writes three files:
    - `loopback-ca.pem`: the only CA file kept;
    - `loopback-server.pem`;
    - `loopback-server.key`: mode 600, owned by the shim's user.
  - The tests call this function, and F-42's installer calls it too.
  - grpcio 1.59.3 for Python cannot refuse a TLS 1.2 client. The agent's client negotiates TLS 1.3 (the TLS spike), and `test_tls13` proves it for the agent's real code.
- **Who may connect:**
  - The first `CommandChannel` or `UpdateStatus` call stores the SHA-256 of its `x-robot-secret` value (the pinned secret). Later calls must match it, or get `UNAUTHENTICATED` and a log line, never the secret.
  - `x-api-key` is ignored: it is a shared pilot key and proves nothing.
  - The pilot authenticated the agent the same way, pinning the secret at first contact (`ROBOT_ONBOARDING.md` §1). F-42 replaces this first-use pin with a pin taken at install (Risks).
- **One agent at a time:** a second `CommandChannel` replaces the first, which is closed. The replacement is handled as a drop of the first channel: its pending commands are answered `ROBOT_ERROR`, the command slot is freed, and it is a gap.
- **Headers:** the `CommandChannel` handler sends its response headers as soon as it has read the agent's `Hello`, before any upstream connection, because the agent waits for them (`command_channel.py`, `initial_metadata()`).

### 4. The link to `robot-link`

- **Certificates:** `ROBOT_CERT_DIR` holds three files:
  - `cert.pem`: the robot's certificate followed by the intermediate, as F-07's enrollment answer and `packages/robot-sim/src/issue.ts` produce it;
  - `key.pem`;
  - `root.pem`: the robot CA root, which the shim trusts for `robot-link`'s certificate.
- **Identity:** the v1 robot ID and tenant ID are read from the single URI SAN of the first certificate in `cert.pem`, with the UUID checks of `robotIdentity` in `@humanagi/robot-identity`. They fill `Envelope.robot_id` and `tenant_id`, and the event IDs.
- **The server's certificate:** the shim relies on the robot CA root and on gRPC's hostname check against `ROBOT_LINK_SERVER_NAME`. grpcio for Python offers no callback to check extended key usage, so there is no separate `serverAuth` check. Robot client certificates carry no DNS or IP name (F-07's profile, ADR-0041), so none can pass the hostname check as a server (Risks).
- **When it connects:**
  - It dials only while the agent's command channel is open, and only after a status less than 10 s old has arrived.
  - When the agent's channel drops, the shim closes its stream (CUJ 7).
  - "Online" therefore means the agent's command channel to the shim is open.
- **Connect order (R2):** `Hello`, then `ClockProbe`, `StateSnapshot`, `MissionInventory`, then the unsent events (§6), then live updates. The `Hello` carries:

  | Field | Value |
  | --- | --- |
  | `agent_kind` | `AGENT_KIND_SHIM` |
  | `agent_version` | `shim/<version> agent/<agent_version from the agent's Hello>` |
  | `nav_build` | empty: the agent does not report it |
  | `robot_model_code` | from configuration: `GO2-W` or `A2-W` |
  | `supported_commands` | dispatch (`STARTS_RUN`), end mission (`RETURNS_TO_MISSION_HOME`), stop request (`HALTS_AND_LATCHES_ERROR`), reset (`CLEARS_ERROR`) |

  End mission maps to the nav stack's `CancelMission`, which "abandons the remaining waypoints, returns to the mission's home" (`robot_navigator.proto`).
- **`seq`:** counts from 1 in each direction on each connection (R3).
- **Reconnect:** backoff from 1 s, doubling to 30 s, with jitter. Keepalives every 10 s.
- **Clock:** the Time rules, mirroring `packages/robot-sim/src/clock.ts`:
  - probe every 1 s for up to 20 tries, then every 5 s until a sample is accepted, then every 30 s;
  - back to every 1 s after any `CLOCK_UNKNOWN`;
  - estimates are discarded on reconnect.
- **Test hooks**, test-only:
  - With `HUMANAGI_SHIM_HOOKS_FILE` set, the shim reads hook commands from that file, one JSON object per line, polling every 100 ms:
    - `{"op": "withhold_hello"}`: close the current upstream stream, and send no `Hello` on the next connection, as `SimRobot`'s `withholdHello` does;
    - `{"op": "second_stream"}`: open a second stream and keep the first. When the server closes the first stream (R10), that is not a link drop.
  - `HUMANAGI_SHIM_BOOT_ID` overrides the kernel's `boot_id`. Tests use it, and it also lets the shim run on macOS, which has no `/proc`.
  - The shim refuses to start with either variable set when `ROBOT_CERT_DIR` is the production default.

### 5. The command gate

**Checks**, in R1's order. The first that applies answers:
1. **Remembered answer:** a remembered `command_id` gets its stored latest answer (R5).
2. **`INVALID`:** a malformed command, or a mission name containing a path separator or an absolute path.
3. **`UNSUPPORTED`:** any verb other than dispatch, end mission, stop request and reset, an unset verb, or a `RouteVersionRef` target (R11).
4. **Expiry:** `EXPIRED` or `CLOCK_UNKNOWN`, by the Time rules.
5. **State:** `NOT_ALLOWED_IN_STATE`, from the current status (§6). The current status is always live, never a replayed entry.
   - dispatch: when idle;
   - end mission: while a run is active;
   - stop request: always;
   - reset: only while latched.
6. **Inventory:** `UNKNOWN_MISSION`, for a dispatch naming a file not among the listed files (§7).
7. **Revision:** `REVISION_MISMATCH`:
   - dispatch: the SHA-256 of the file read now;
   - end mission: the platform `run_id` of the current run;
   - reset: the current `error_id`.

**Deduplication (R5):**
- Every final answer is stored. The stored answer is updated to the latest one (`ACCEPTED`, then `COMPLETED`).
- It is kept for the command's `ttl_ms` + 60 s, counted on the robot's monotonic clock within the boot it was received in. A row from an earlier boot starts a full new period at start-up (§8).
- `CLOCK_UNKNOWN` is never stored.

**Hand-off to the agent:**
- **The command slot.** At most one command is with the agent at a time. The slot is held until the agent's `CommandResult` for it arrives, never until `COMPLETED`. A stop request bypasses the slot.
- **Expiry again.** Expiry is checked once more just before writing to the agent's stream.
- **The message.** The shim writes `PlatformCommand` with:
  - `request_id = command_id`;
  - `issued_at_ms` from the shim's monotonic clock, in ms;
  - `ttl_ms` = max(1, the time left), because `0` means "no limit" to the agent.

  A `Tick` goes every 2 s on the same stream with the same clock, so the agent's own lateness check (`command_channel.py`, `CommandClock`) agrees with the shim's.
- **The mapping:**

  | v1 command | Agent command |
  | --- | --- |
  | dispatch | `start_mission`, with the absolute path `<missions_dir>/<name>` (absolute paths pass through unchanged: `commands.py`) |
  | end mission | `cancel_mission` |
  | stop request | `emergency_stop`, with the stop's reason |
  | reset | `clear_error`, with `safety_acknowledged = true` |

  The operator's confirmation is carried in the v1 `ResetCommand` and audited by the platform (rule 7). The current nav stack no longer reads `safety_acknowledged` (`robot_navigator.proto`, `ClearErrorRequest`), so rule 7 rests on the platform's confirmation step.

**Answers:**
- **Accepted or rejected.** Until the agent answers, a command is pending, with no answer stored, in memory only.
  - The agent's `CommandResult` with `success = true` gives `ACCEPTED`.
  - With `success = false`:
    - a message starting `expired:` (the agent's own lateness refusal) gives `EXPIRED`;
    - anything else gives `ROBOT_ERROR`, with the message cut to 512 bytes.
  - If the agent's channel drops while a command is pending, the answer is `ROBOT_ERROR`, detail "agent disconnected; effect unknown".

  The console shows "not confirmed" when no answer arrives within the time-to-live plus 5 s (`packages/proto/README.md`, platform side).
- **Dispatch acks** carry the platform's `run_id`.
- **Completed**, judged from the status changes:

  | Command | `COMPLETED` when |
  | --- | --- |
  | dispatch | the result changes to set, after the dispatch's run appeared (§6); `outcome` carries the result |
  | end mission | the robot is idle |
  | stop request | the error is latched |
  | reset | the error is cleared |

- **Inside the agent, a stop request can still wait behind a slow nav call.** The agent runs commands on a pool of four workers (`command_channel.py`, `max_workers`), and EmergencyStop and ClearError can block for up to 10 s (`docs/inputs/edge-navigation/docs/ARCHITECTURE.md`). The robot software rework removes this delay.
- **A mission file can change between the hash check and the load.** The window is the time between the shim's hash and the nav stack reading the file, which the nav stack already does twice without locking (`ARCHITECTURE.md`, mission thread). It is accepted (Risks).

### 6. The status mapper and the events

`UpdateStatus` calls, including the heartbeat, carry the agent's `NavigationStatus` (`navigation_service.proto`). The shim always accepts them while the pin matches.

**Live and replayed statuses:**
- A status whose `age_ms` is under 10 s is live. It updates the current state that the gate and `StateSnapshot` use.
- A status whose `age_ms` is 10 s or more is replayed: the agent replaying its journal after the shim was down. It produces events, but never changes the current state. This is the pilot gateway's rule ("A status older than the gateway's live threshold updates run records only", `navigation_service.proto`, `age_ms`).
- The newest live status is also kept in the store, with its wall-clock receive time. After a restart, the shim uses it as the current state while it is under 10 s old, so it can connect without waiting for the agent's next status. A gap that no fresh status has settled yet is settled on this stored status when the link opens, before the `StateSnapshot`: if the robot was latched, the old error is cleared and a new `error_id` raised. So the `error_id` from before a gap is never reported or accepted.

**Run IDs:**
- The nav stack's run ID comes from `CommandResult.run_id` ("StartMission only: the run the nav stack created").
- A new nav run that appears in status while a dispatch is pending belongs to that dispatch.
- A run the shim did not dispatch, such as one started from the robot's web app, gets a new UUID (R8).
- The nav stack clears `run_id` at the moment it sets `mission_result` (`navigation_service.proto`, `mission_result`). So a result with no run ID is attributed to the last nav run tracked, the newest row in `runs`, as the pilot gateway did. A result held over from an earlier run is never reported again.

**Field mapping, for live statuses:**

| v1 field | From `NavigationStatus` |
| --- | --- |
| `activity` | `state`: IDLE becomes `IDLE`, or `CHARGING` when `is_charging`; PREPARING, RELOCALIZING, NAVIGATING and FINISHING become `NAVIGATING`; MEASURING becomes `INSPECTING`; ERROR and EMERGENCY_STOP become `ERROR` |
| `run_id` | the platform `run_id` mapped from the nav run |
| `mission` | `RobotMissionFile` from the `runs` row's file name, with the size and hash from the inventory; unset for a run the shim did not dispatch |
| `mission_result` | copied, for the run it is attributed to |
| `progress` | `mission_completed_nodes`, `mission_total_nodes`, `current_node`, `target_node`; `graph_id` and `map_version` empty |
| `error` | while latched: the current `error_id`; reason `STOP_REQUEST` for EMERGENCY_STOP, `OTHER` for ERROR; `message` from `error_message`, cut to 512 bytes; `reset_required = true` |
| `battery` | `battery_soc`, `is_charging`, `battery_current_ma` |
| `pose` | `current_pose`: x, y, and the heading from the quaternion's yaw; `map_version = 0`, `confidence = 0`; `UnknownPosition` when there is no pose |
| `allowed_commands` | the gate's state rules (§5), never the agent's `allowed_actions` |
| `manual_run`, `paused`, `maintenance_active`, `maintenance_reason` | false or empty: the agent does not report them (§10) |
| `age_ms` | the status's `age_ms` |

**When the shim sends state:**
- `StateSnapshot` on every connection (R2), and whenever a mapped field other than pose changes;
- `Pose` with every live status, about every 5 s.

**Events** come from changes between successive statuses, live or replayed:

| Change | Event |
| --- | --- |
| a nav run appears | `MISSION_STARTED` |
| `mission_completed_nodes` goes up | `WAYPOINT_REACHED` for `current_node` |
| the result changes to set | `MISSION_FINISHED`, with the result |
| entering ERROR or EMERGENCY_STOP | `ERROR_RAISED` |
| leaving ERROR or EMERGENCY_STOP | `ERROR_CLEARED` |

`CAPTURE_DONE`, `WAYPOINT_SKIPPED` and `ARRIVED` are not produced.

**Order on a transition:** the event first, then the ack the transition completes, then the new `StateSnapshot`, as `SimRobot` does (the `reset-wrong-error` and `ack-sequences` scenarios).

**Event IDs:** `event_id` is a UUID version 5 in the namespace `humanagi-shim-events` (a fixed UUID in the code), over:
- the v1 robot ID;
- the event type;
- the status's `timestamp` (the nav stack's Unix ms, which stays the same when the agent sends the same entry twice);
- the `error_id`, for error events.

Two errors, or a node visited twice, therefore get different IDs. A repeat of the same entry gets the same ID, which the platform deduplicates (R9).

**`error_id`:**
- A new UUID on entering ERROR or EMERGENCY_STOP.
- A gap is a restart of the shim, or the agent's command channel dropping. A Wi-Fi drop is not a gap.
- After a gap, while the robot is still latched, the shim sends `ERROR_CLEARED` for the previous `error_id`, kept in the store for this purpose only. It then sends `ERROR_RAISED` with a new `error_id`.
- This departs from `state.proto` ("kept until it is cleared"). F-08 and F-10 treat the pair as a new error, which needs a new confirmation.

**The event buffer** (`events`, mirroring `packages/robot-sim/src/events.ts`):
- every event is stored with the robot's `boot_id` and monotonic time, and kept 24 hours;
- it is marked sent with the wall-clock time it was written upstream (`sent`, in ms, as `events.ts` keeps a sent time);
- events sent in the last 30 s are marked unsent again when the link drops, and at every start-up, because v1 events are never acknowledged and a killed process runs no drop handler;
- unsent events are replayed oldest first after `MissionInventory`.

**`age_ms` and `from_previous_boot`:**
- For an event whose stored `boot_id` is not the current one, `age_ms` is 0 and `from_previous_boot` is true.
- For an event from a status the agent replays after a robot reboot, from while the shim was down, `from_previous_boot` is set when the status's `age_ms` exceeds the uptime or equals the agent's 7-day clamp (`status_journal.py`). Otherwise the age is passed on. Across a reboot, the agent's age rests on the wall clock, so it may be wrong.

### 7. The mission inventory

- **What is listed:** the shim lists `*.json` in `MISSIONS_DIR`, without `index.json`, sorted by name. It lists the first 200, and sets `truncated` when there are more. It records each file's size and SHA-256.
- **When:** it rescans every 10 s and before every dispatch, and sends `MissionInventory` on every connection and whenever the list changes.
- **Pose graphs** are not missions and are not listed.

### 8. What survives a restart

SQLite at `STATE_DB`, written with `synchronous=FULL`. The kernel's `boot_id` is read from `/proc/sys/kernel/random/boot_id`, unless `HUMANAGI_SHIM_BOOT_ID` overrides it (§4).

| Table | Columns | Purpose |
| --- | --- | --- |
| `commands` | `command_id` (key), `ttl_ms`, `answer` (the latest ack), `boot_id`, `received_mono_ms`, `created_at` | R5 across restarts |
| `runs` | `nav_run_id` (key), `run_id`, `file_name`, `command_id`, `ttl_ms` (the dispatch's own), `created_at` | run attribution; `COMPLETED` for a dispatch after a restart, remembered for the dispatch's own time-to-live |
| `events` | `event_id` (key), `body`, `boot_id`, `mono_ms`, `sent` (wall-clock ms, or null), `created_at` | the 24-hour buffer (R9); rows older than 7 days go at start-up, as for `commands` and `runs` |
| `meta` | `key`, `value`: the pinned secret's SHA-256; the last `error_id`; the newest live status with its receive time | the pin; `ERROR_CLEARED` after a gap; current state right after a restart |

**Rules:**
- A `commands` row is remembered until `received_mono_ms + ttl_ms + 60 s`, on its own boot. At start-up, rows from an earlier boot are given the current boot and a new `received_mono_ms`, so they start a full period again (R5).
- After a restart, when the result for a `runs` row with an open dispatch arrives, the shim sends `COMPLETED` for that `command_id` and stores it as the latest answer.
- Events are deleted after 24 hours. Any row whose wall-clock `created_at` is more than 7 days old is deleted at start-up, as a backstop.
- The same logic as `packages/robot-sim/src/dedup.ts` and `events.ts`.

### 9. Logs and free space

- **Logs:** JSON lines on stdout, which the journal collects. The format is a Python 3.8 port of `workers/worker/src/humanagi_worker/logging.py`: the same field names (`service`, `robot_id`, …) and the same secret redaction (ADR-0025).

  | Event | Fields beyond `service` and `robot_id` |
  | --- | --- |
  | `shim.started` | `version`, `boot_id` |
  | `shim.pin_set`, `shim.pin_mismatch` | none |
  | `agent.connected`, `agent.disconnected` | `agent_version` |
  | `link.connected`, `link.dropped` | `reason` |
  | `command.answered` | `command_id`, `verb`, `state`, `reject_reason`, `run_id` |
  | `shim.disk_low` | `free_bytes`, `pending_bytes` |

  No log line contains the robot secret, a private key or the agent's API key (rule 15). `test_logs.py` checks that the test secret appears in no log output.
- **Free space:** every 60 s the shim reads, with `statvfs`, the free space of the filesystem holding `QUEUE_DIR`, and the size of `QUEUE_DIR/pending`. Below `DISK_FLOOR_BYTES` it logs `shim.disk_low` with both numbers, and repeats it at most once an hour while space stays low.

### 10. Capability matrix

This applies to both robots. The Go2-W rows hold if its agent matches the copy in `docs/inputs/`, which F-42 checks.

| | Behind the shim |
| --- | --- |
| Dispatch, end mission, stop request, reset | Yes |
| Pause, resume, skip POI, maintenance, manual runs from the platform | No: the agent cannot carry them |
| Paused, maintenance or a manual run started from the robot's own web app | Shown as navigating and not as a manual run. A dispatch during maintenance is refused by the nav stack and answered `ROBOT_ERROR` |
| Pose | About every 5 s; map frame; map version unknown |
| Map identity (`graph_id`), the nav stack's error reason | No |
| Events | Mission started and finished, waypoint reached, error raised and cleared |
| Capture events | No |
| Uploads | No: queued on the robot's disk |
| Replay after an outage | Yes, from the shim's event buffer; from the agent's journal while the shim was down |
| Revision covers the pose graph | No: only the mission file |

### 11. Tests

**Certificates** come from one folder, `packages/robot-sim/.certs`, filled by `robot-sim`'s global test setup (`src/test/certs.setup.ts`). That setup issues the scenario robot's certificate (`SCENARIO_ROBOT_ID`), the `robot-link` server certificate and the negative certificates.
- The harness builds the shim's `ROBOT_CERT_DIR` in a temporary folder, from `robots/<SCENARIO_ROBOT_ID>/cert.pem`, `key.pem` and `.certs/root.pem`.
- The loopback certificates come from `make_loopback_certs` (§3).

**Unit tests** (`edge/shim/tests/unit/`, Python 3.8 and 3.10):
- the gate: R1 order, each rejection, expiry at hand-off, the slot with a stop request bypassing it, the answer mapping;
- deduplication across a reopen and a new `boot_id`;
- the clock: the README's worked example, `CLOCK_UNKNOWN`, the schedule;
- the inventory;
- the mapper: every row of the mapping table, yaw, run attribution, held-over results, live against replayed statuses;
- events: IDs, the buffer, the 30 s resend, `from_previous_boot`;
- the pin;
- logs;
- the v1 modules' imports.

**Conformance** (`packages/robot-sim/src/shim-conformance.test.ts`):
- It runs every scenario with `agentKind: AGENT_KIND_SHIM` through `ShimRobot` (`packages/robot-sim/src/testing/shim.ts`). That adapter drives `edge/shim/tests/harness/robot.py`, which runs:
  - the fake nav stack;
  - the agent's real code;
  - the shim.
- It is skipped unless `SHIM_PYTHON` names the shim's Python, so `pnpm test` stays Node-only.
- **Step timing.** `runScenario` keeps `start`, the Matcher and `onMessage` where they are. After `await robot.connect()` (or `sim.start()`), it takes `stepsStart = Date.now()`, and the step timers and the deadline count from `stepsStart`.
  - The reason: starting three processes must not eat into the scenarios' step times.
  - `SimRobot` connects within milliseconds, so its timings shift by that much, and every scenario still passes in full.
- **Ready signal.** `ShimRobot.connect` resolves when `robot.py` prints `{"event": "ready"}`, which it does when the shim logs `link.connected`.
- **One at a time.** Scenarios run one after another, never concurrently.
- The adapter's operations:

  | Operation | What the harness does |
  | --- | --- |
  | `restart` | SIGTERM to the shim; once it has exited, a new shim starts at once on the same loopback port, with a new `HUMANAGI_SHIM_BOOT_ID`, modelling a robot reboot as `SimRobot`'s `restart` does |
  | `close` | `robot.py` runs the agent's `CommandChannel` through a small TCP relay and cuts it; the shim closes upstream (§4); the agent reconnects by itself |
  | `blackhole` | `ShimRobot` puts `packages/robot-sim/src/proxy.ts` `BlackholeProxy` between the shim and `TestLinkServer`, and pauses it for the given time, as `SimRobot` does |
  | `editMission` | rewrites the file in the test's missions folder |
  | `withholdHello`, `openSecondStream` | hook commands written to the shim's hooks file (§4) |
  | `setup.inventory` | the files are written into the test's missions folder |

**Timing in two scenarios:**
- **`event-replay-after-restart`** has 4.25 s from the start for the restart, the reconnect and the replay. The shim is back within about 300 ms. The agent's first retry (1 s ± 50 %) finds it. The shim connects using its stored live status (§6), without waiting for the agent's next status.
- **`reconnect-reoffer`** cuts the agent's channel 100 ms after the dispatch. The fake nav answers `StartMission` at once, so the `CommandResult` normally arrives first. If it does not, the dispatch is answered `ROBOT_ERROR`. Its run is still attributed when it appears (§6), and the stored answer becomes `COMPLETED` when the run ends, so the re-offer still gets `COMPLETED`.
- If either still fails in CI, it gets an exemption with its reason, and this design is amended.

**Verdict per scenario:**

| Scenario | Verdict for `AGENT_KIND_SHIM` |
| --- | --- |
| `ack-sequences` | Exempt: steps `pause`, `resume`, `skip`; expectations `pause-accepted`, `pause-completed`, `paused`, `resume-accepted`, `resume-completed`, `skip-accepted`, `skipped`, `skip-completed`. Reason: the agent cannot carry pause, resume or skip |
| `clock-unknown-reoffer` | Passes |
| `connect-order` | Passes, with `withholdHello` |
| `event-replay-after-restart` | Passes: the event buffer replays, and `restart` gives a new `boot_id` |
| `late-stop` | Passes |
| `manual-run` | Exempt: steps `manual`, `pause`, `resume`; expectations `started`, `manual`, `pause`, `resume`, `finished`, `idle`. Reason: manual runs cannot be started or seen through the agent |
| `mission-run` | Exempt: expectations `captured-1`, `captured-2`, `captured-3`. Reason: the agent reports no capture events |
| `offline-modes` | Exempt: expectation `hello-3`. Reason: it expects `AGENT_KIND_SIMULATOR` |
| `reconnect-reoffer` | Passes |
| `reject-reasons` | Exempt: steps and expectations `expired` and `not-allowed`. Reason: both send `pause`, which the shim rejects `UNSUPPORTED` first; `unsupported` already proves that answer |
| `reset-wrong-error` | Passes |
| `revision-mismatch` | Passes |
| `second-stream` | Passes, with `openSecondStream` |
| `unknowns` | Passes |

Each exemption's reason is added to its scenario's `description`. `SimRobot` still passes every scenario in full.

**The fake nav stack** (`edge/shim/tests/harness/fake_nav.py`):
- It serves the `RobotNavigator` contract from the agent fixture's own `robot_navigator.proto`, the agent's copy, which is older than the nav stack's copy in `docs/inputs/edge-navigation/`.
- It follows a mission file's `navigate` steps, nodes 1–3 in `example-mission.json`, with `SimRobot`'s timings: 200 ms per waypoint, 100 ms measuring at each node, 500 ms to finish after a cancel.
- Its states:
  - IDLE or MISSION;
  - CRITICAL_ERROR after EmergencyStop, with `error_reason = 1`;
  - IDLE after ClearError.
- Its results: `MISSION_RESULT_DONE` at the end, `MISSION_RESULT_CANCELLED` on cancel, and `run_id` cleared when the result is set, as the real nav stack does.
- Each run gets a new UUID as its run ID.

**Python integration tests** (`edge/shim/tests/integration/`) cover only what no scenario covers. They run against `fake_link.py`, a Python stand-in for `robot-link` built on the generated v1 stubs. It records messages, sends commands or clock samples on request, and uses `.certs/servers/robot-link/cert.pem`, `key.pem` and `.certs/root.pem`, as `TestLinkServer` does in `scenario.ts`:
- `test_tls13`: a relay between the agent and the shim reads the first record from the shim. That record must be a handshake (type `0x16`) holding a ServerHello (handshake type `0x02`) whose extensions contain `00 2b 00 02 03 04` (`supported_versions`: TLS 1.3); otherwise the test fails;
- `test_identity`: no URI SAN and two URI SANs are refused, and a URI SAN with a robot ID that is not a UUID is refused (built as unit tests in `test_certs.py`; see Build notes);
- `test_link_tls`: the link refuses a server certificate from another CA, an expired one, and one whose name does not match, each otherwise identical to a good certificate that it accepts (`test_link_tls.py`, with throwaway CAs; see Build notes);
- `test_loopback_only`: the shim's listening sockets are all on `127.0.0.1` (read from `/proc/net/tcp` on Linux, `lsof` on macOS);
- `test_gateway_link_up`: the agent logs "gateway link up";
- `test_new_error_id_after_restart` and `test_new_error_id_after_agent_drop` (G4);
- `test_agent_gone` (CUJ 7);
- `test_dispatch_after_edit` (G6);
- `test_disk_low` (G7, on a small temporary filesystem or a mocked `statvfs`);
- `test_events.py` (G5).

**CI:** a job, `edge-shim`, with a matrix of Python 3.8 and 3.10 (Detailed Implementation Plan, target 26).

### 12. Records: ADR-0041, ADR-0025, the backlog and CLAUDE.md

- **ADR-0041 gets a dated amendment** (target 1). It records:
  - **The corrected premise.** Its context says today's agent "is a gRPC server that the platform dials". In fact the agent dials the gateway (`API_GATEWAY_ADDR`), and its inbound server is off by default (`PLATFORM_SERVER_ENABLED=false`). Option B (an adapter inside `robot-link`) is still rejected: it would put a second protocol into `robot-link`, the service that terminates robot connections and issues commands.
  - **Item 10 made concrete:** the shim stands in for the gateway on loopback, with the reduced command set.
  - **Item 10's exception for the Go2-W no longer applies:** the Go2-W will get the reworked agent, so the shim is retired on both robots.
  - **Item 13's exception** (Python 3.8 and 3.10) is extended to `edge/shim`.
  - **The split into F-41 and F-42,** with the freeze tag in F-42.
  - **The TLS spike's finding.**
- **ADR-0025 gets an amendment note** for the layout (`edge/shim/`), as ADR-0043 did for `packages/robot-identity`.
- **The backlog:** item IDs are permanent, so F-41 keeps its ID, and a new item, F-42, takes the field work. Target 3 gives the exact text. F-41's current acceptance criteria map as follows:

  | Current F-41 criterion | Goes to |
  | --- | --- |
  | A shim beside today's agent that enrols through F-07 with its own client certificate and dials `RobotLink.Connect`, translating `navigation.v1` | F-41 builds the shim and the link. Enrollment moves to F-42 (with F-33's client) |
  | Creates `error_id`s, builds the mission inventory, deduplicates and persists command IDs (R5), probes the clock, maps the run ID | F-41 |
  | Passes F-06's conformance scenarios through the shim and the legacy agent against `TestLinkServer` | F-41, with the exemptions in §11 |
  | Runs on Python 3.8 and 3.10 with protobuf 4.25.3 and grpcio 1.59.3 | F-41 |
  | Retired robot by robot after 30 days with no legacy connection; stays on the Go2-W | F-42, on both robots (the Go2-W gets the reworked agent) |
  | Enrolls with F-33's client, or carries a minimal one | F-42, with F-33's client; the minimal client is dropped |
  | Sets the freeze tag if it makes the first non-dev connection | F-42 |

- **CLAUDE.md:**
  - the §4 layout gains `edge/shim/`;
  - the tooling line extends the Python 3.8 and 3.10 exception to `edge/shim`.

## Risks & Mitigations

| Risk | Impact | Mitigation | Residual |
| --- | --- | --- | --- |
| The loopback server cannot refuse TLS 1.2 | A process on the robot could connect with TLS 1.2 | `127.0.0.1` only; the pinned secret; `test_tls13` proves the agent's client negotiates TLS 1.3 | Accepted until the robot software rework |
| The agent's worker pool delays a stop request | A stop request reaches the nav stack late | The shim never holds back a stop request | Ends with the robot software rework |
| A mission file changes between the hash check and the load | The run uses a different file than the revision named | A fresh hash at dispatch | The window between the hash and the load; the nav stack already reads the file twice without locking |
| No separate `serverAuth` check on `robot-link`'s certificate | A certificate from the robot CA without `serverAuth` could serve if it carried `robot-link`'s name | The hostname check, and only server certificates issued by the install tooling (F-29) carry DNS names; robot certificates carry none | Accepted |
| The pose graph is not covered by the revision | A changed pose graph changes the route without a revision mismatch | Stated in G6 and §10 | Accepted |
| The secret is pinned on first use | The first local caller is pinned; a rotated secret locks the agent out until the pin is reset | F-42 pins the secret at install and owns `reset-pin` | Until F-42 |
| A listening port on the robot | It narrows F-06's accepted risk "open no listening ports" | `127.0.0.1` only | Accepted until the robot software rework |
| State changed in the robot's own web app is misreported | The platform shows the robot navigating while it is paused, in maintenance or in a manual run | Stated in §10 | Until the robot software rework |
| Captures pile up with no signal to the platform | The robot's disk fills | `shim.disk_low` in the log; F-42's runbook | Until the robot software rework, or a v1 health field (Open Questions) |
| A new `error_id` after a gap departs from `state.proto` | F-08 and F-10 must treat the clear-and-raise pair as a new error | Stated in §6; the pair is announced, never silent | Accepted |
| The agent's journal is bounded and not fully durable | A very long shim outage, or a power cut, can lose status changes | The shim's own buffer covers link outages; the journal only covers shim downtime | Accepted |
| Field risks: client certificate renewal, Python 3.8 past end of life, the client key's file mode, a full disk | — | Owned by F-42 | — |

## Alternatives Considered

### Event replay: refuse updates and rely on the agent's journal

- **How it works:** while `robot-link` is down, the shim refuses `UpdateStatus`, so the agent's on-disk journal holds the backlog and replays it oldest first. The shim keeps no events.
- **Rejected** (this design first chose it, then reversed it in review):
  - **Events are lost.** v1 events are never acknowledged. While a half-open link goes unnoticed (10 to 30 s), the shim accepts statuses and writes their events into a dead stream, and the agent then deletes those journal entries (`status_bridge.py` removes an entry once `UpdateStatus` succeeds). That breaks rule 9.
  - **History becomes current state.** On replay, each old entry would become the shim's current state, driving the gate and the snapshots, which R9 makes the authority.
- **Chosen instead:** the shim's own 24-hour event buffer (§6).

### The shim talks to the nav stack's `RobotNavigator` directly

- **How it works:** the agent's command channel is turned off by configuration (`COMMAND_CHANNEL_ENABLED=false`). The shim becomes a second client of the nav stack on `127.0.0.1:50052`.
- **What it would give:**
  - status at about 1 Hz, with map identity and the error reason;
  - direct commands with deadlines;
  - pause and resume where the nav stack has them;
  - no loopback CA, listener or pinned secret.
- **Rejected:**
  - It needs a nav client for each nav contract, one of them older on the Go2-W.
  - It needs an answer from the nav team on whether a second `StatusStream` subscriber is allowed.
  - It amends ADR-0041 item 10 further.

  The shim's costs (the loopback CA, the pinned secret, reduced status) are smaller than writing and proving two nav clients before the robots connect at all. The robot software rework (F-32, F-33) decides its own approach.

### Build the mission inventory through the agent's `sync_missions` command

- **How it works:** the shim sends `sync_missions` and hashes the files the agent streams back.
- **Rejected:**
  - a bare mission name resolves to `MISSIONS_DIR/<name>.json.json` in the agent (`mission_store.py`, `_path_for`), so the shim must know the folder anyway;
  - the sync also streams pose graphs and files of up to 32 MiB;
  - it never notices edits;
  - nothing ties the streamed bytes to the file the nav stack will load.

  Reading the folder needs no stream handling, detects edits, and checks the file that is loaded.

### Uploads: a legacy upload bridge on the robot, or keep uploading to the pilot

- **How it works:**
  - **a bridge:** `INGEST_GRPC_ADDR` points at a shim port that converts `ingest.v1` to `Ingest.Upload`;
  - **or the pilot:** uploads keep going to the pilot.
- **Rejected:**
  - a bridge means another protocol conversion to build and prove before any robot connects, while until the robot software rework the field robots are status-and-command robots;
  - uploading to the pilot keeps a dual connection, which contradicts moving each robot over completely.

### Keep `error_id` across a shim restart

- **How it works:** the shim keeps the latched error's ID, so a reset already confirmed still works after a restart.
- **Rejected:** if the robot was cleared and latched again while the shim was down, the shim would report the old ID for a new error, and a reset meant for the old error could clear the new one. A new ID after a gap, announced as a clear-and-raise pair, makes the operator confirm again (rule 7).

### A minimal enrollment client in F-41

- **How it works:** a small Python command using `cryptography` checks the pin, makes the key and CSR, and enrolls.
- **Rejected:** the F-07 design gives the field enrollment client to F-33, and a second client would be duplicate code. F-41 needs none: in CI its certificate comes from `robot-sim`'s test setup.
- **Cost accepted:**
  - F-42, and so the first real connection of a field robot, waits for F-33, which depends on F-32 and F-08;
  - F-33's client must support the shim's file layout and user.

### A Python TLS front end, or plaintext, on the loopback hop

- **How it works:**
  - **a front end:** written on Python's `ssl` module, which can set TLS 1.3 as the minimum, forwarding to the shim's gRPC server;
  - **plaintext:** `TLS_ENABLED=false`.
- **Rejected:**
  - The TLS spike showed that the agent's grpcio 1.59.3 client negotiates TLS 1.3 with the shim's grpcio 1.59.3 server. A front end adds a second hop and more code, only to refuse TLS 1.2 connections that a process on the robot could open.
  - Plaintext would also make the agent's uploads plaintext, robot secret included, toward the pilot's old address.
- **Chosen:** TLS as negotiated, with `test_tls13` (§3).

### A Unix socket instead of a loopback TCP port

- **How it works:** `API_GATEWAY_ADDR=unix:/run/humanagi-shim/gateway.sock`, protected by file permissions, with no TCP listener.
- **Rejected:** in the TLS spike, a grpcio client did not complete TLS over a Unix socket without client options the agent does not set.

### F-41 covering the field cutover too, instead of a new F-42

- **Rejected:** a field cutover needs F-08, F-10, F-29 and F-33, which are not built. One item would stay open, or look done before any robot moved. F-41 can be accepted in CI now. F-42 moves the robots, checks each robot's agent and nav build, and sets the freeze tag.

### Read the robot secret from the agent's file at run time

- **How it works:** the running shim reads the agent's secret file and compares it with the value sent.
- **Rejected:** the file is mode 600 and owned by the agent's user, so reading it at run time means changing its permissions or running the shim as the agent's user. F-42's installer, which runs as root, pins the secret at install instead.

### Keep the upstream link open while the agent is not connected

- **How it works:** the shim stays connected to `robot-link` and reports the last known state.
- **Rejected:** the platform would show the robot online while no command can reach the agent. Closing the link makes "Offline" true (CUJ 7).

### Dispatch a content-addressed copy of the mission file

- **How it works:** at dispatch the shim writes a copy, named by its SHA-256, and sends that path. The copy goes either in its own folder, or in the mission folder (`.humanagi-<sha256>.json`, which keeps relative `graph_file` paths valid).
- **Rejected:**
  - a copy in another folder can break a mission whose `graph_file` is relative;
  - a copy in the mission folder needs write access to it, a permission change on the robot, which the Non-Goals rule out.

  The race left open is accepted (Risks).

## Detailed Implementation Plan

The work is done in three phases. Each phase is committed separately after the author's go-ahead.

**The gate for each phase:**
- **Phase 1:** `pnpm lint`, `pnpm typecheck` and `pnpm test`.
- **Phase 2:** the same, plus, in `edge/shim`, `ruff check`, `ruff format --check`, `mypy src tests` and `pytest tests/unit`. They run locally on both Pythons: `uv run --python 3.8 …` and `uv run --python 3.10 …`.
- **Phase 3:** the same, plus a passing CI run that includes the `edge-shim` job.

**Names used throughout:**
- the shim's project folder: `edge/shim/`;
- its Python package: `humanagi_shim`;
- its generated legacy code: `edge/shim/src/humanagi_shim/_gen/` (git-ignored);
- the agent's code in test fixtures: `edge/shim/tests/fixtures/edge-comms-agent/`.

**Versions pinned:** `hatchling==1.27.0` and `cryptography==47.0.0`. These are the newest releases that install on Python 3.8 (`uv pip compile` for Python 3.8 and 3.10 on aarch64, 2026-12-17), and they are used on both Pythons.

### Phase 1: records, backlog and scenario exemptions

##### 1. `docs/adr/0041-robot-protocol-v1-and-robot-side-shim.md` (Modify)

*   **Proposed Changes:**
    - A header line: `- **Amended by:** F-41 (2026-12-17; see the amendment below)`.
    - A section, "Amendment from F-41 (2026-12-17)", placed before "Revisit when", with the contents listed in Technical Plan §12.
    - Nothing above it is rewritten.
*   **Rationale:** an accepted ADR is amended, never rewritten. ADR-0034 and ADR-0027 are the precedent for the header line.

##### 2. `docs/adr/0025-monorepo-layout-and-tooling.md` (Modify)

*   **Proposed Changes:**
    - The header line "Amended by: ADR-0043" becomes "Amended by: ADR-0043, F-41".
    - A short "Note from F-41 (2026-12-17)":
      - the layout gains `edge/shim/`;
      - the Python 3.8 and 3.10 exception of ADR-0041 item 13 also covers `edge/shim`.
*   **Rationale:** ADR-0025 owns the layout (CLAUDE.md §4: "change it only through an ADR").

##### 3. `docs/backlog.md` (Modify)

*   **Proposed Changes**, exact text:
    - **F-41's heading:** "### F-41 Robot-side shim for today's agent — Full — approved".
    - **F-41's body** is replaced by:
      - "Implements: Robot edge agent and robot link; D-03, D-04, D-06, D-29; ADR-0041 (amended by F-41). Design: [`docs/designs/F-41-robot-shim.md`](designs/F-41-robot-shim.md)."
      - "Depends on: F-06, F-07. Inputs: 1, 2."
      - "- A shim on the robot, beside today's agent, that stands in for the pilot's gateway on loopback and dials `RobotLink.Connect` in v1; it translates `navigation.v1` to `humanagi.robot.v1` for dispatch, end mission, stop request and reset."
      - "- Creates `error_id`s; builds the mission inventory (names, sizes, SHA-256); deduplicates command IDs and persists them across restarts (R5); probes the clock by round trip; maps the nav stack's run ID to the platform's `run_id`; keeps a 24-hour event buffer (R9)."
      - "- Passes F-06's conformance scenarios through the shim and the agent's real code, against `TestLinkServer`, apart from the exemptions in the design."
      - "- Runs on Python 3.8 (Go2-W) and 3.10 (A2-W) with protobuf 4.25.3 and grpcio 1.59.3."
    - **A new entry after F-33:** "### F-42 Field cutover of the shim — Full — todo"
      - "Implements: Robot edge agent and robot link; ADR-0041 (amended by F-41)."
      - "Depends on: F-08, F-10, F-29, F-33, F-41. Inputs: 1, 3, 13."
      - "- An inventory of each robot's agent build, nav build and Python, checked against the copy the shim was built for."
      - "- The shim's `install.sh`, systemd unit, offline packaging, `status` and `reset-pin` commands; the robot secret pinned at install; the disk runbook."
      - "- Enrollment of each robot with F-33's client, into the shim's certificate folder (`cert.pem`, `key.pem`, `root.pem`)."
      - "- The cutover runbook: the two `agent.env` lines, the data on the robot at cutover (the journal, queued captures, run lineage) and the rollback."
      - "- The first real connection; the tag `robot-proto-v1-frozen` and its GitHub tag ruleset, if not yet set (ADR-0041)."
      - "- Out of scope: retiring the shim's translation layer, which happens on each robot when the robot software rework (F-32, F-33) reaches it."
    - **F-33:**
      - "F-41 uses this client" becomes "F-42 uses this client, for the shim".
      - It gains the line: "- Starts from the shim's v1 modules (`edge/shim/src/humanagi_shim/`: clock, store, inventory, link, events, gate, health, identity), which pass F-06's conformance scenarios in F-41."
    - **The build-order note at the top of the file:** "F-41 follows F-07" stays, and "F-42 follows F-33" is added.
*   **Rationale:** item IDs are permanent, so the field work gets a new ID.

##### 4. `CLAUDE.md` (Modify)

*   **Proposed Changes:**
    - **§4 layout, under `edge/`:** `shim/                 Robot-side shim for today's Edge Comms Agent (F-41); its translation layer is retired robot by robot after the robot software rework, and its v1 modules move into the agent (F-33)`.
    - **§4 tooling line:** "(exception, ADR-0041: `packages/proto/python` and `edge/shim` target Python 3.8 and 3.10, the robots' runtime)".
    - **The reference-material line** (`docs/adr/` …) gains: "ADR-0041 was amended, and ADR-0025 noted, in F-41".
*   **Rationale:** Technical Plan §12. `pnpm check:docs` does not compare the layout or the tooling line, so they are edited by hand.

##### 5. `packages/robot-sim/fixtures/synthetic/ack-sequences.json`, `manual-run.json`, `mission-run.json`, `offline-modes.json`, `reject-reasons.json` (Modify)

*   **Proposed Changes:**
    - Each gets `"exempt": { "AGENT_KIND_SHIM": [ … ] }`, with exactly the IDs in Technical Plan §11's verdict table.
    - Each scenario's `description` gains this sentence:
      - `ack-sequences`: "The shim exempts pause, resume and skip: today's agent cannot carry them."
      - `manual-run`: "The shim exempts this scenario: manual runs cannot be started or seen through today's agent."
      - `mission-run`: "The shim exempts the capture events: today's agent reports none."
      - `offline-modes`: "The shim exempts hello-3, which expects the simulator's agent kind."
      - `reject-reasons`: "The shim exempts expired and not-allowed: both send pause, which the shim rejects as unsupported first."
*   **Rationale:** the exemption mechanism F-06 designed. `SimRobot` runs as `AGENT_KIND_SIMULATOR`, so nothing changes for it.

##### 6. `packages/robot-sim/fixtures/synthetic/README.md` (Modify)

*   **Proposed Changes:** an "Exemptions" paragraph: "`AGENT_KIND_SHIM` exemptions, and their reasons, are listed in each scenario's description and in `docs/designs/F-41-robot-shim.md` (Technical Plan §11)."

##### 7. `docs/designs/F-41-robot-shim.md` and `docs/designs/README.md` (Modify)

*   **Proposed Changes:** the design's status, and its index row, set to approved.
*   **Rationale:** CLAUDE.md §5.1 step 4 (save the approved design, set the item to `approved`). The index keeps every saved design.

### Phase 2: the agent fixture, the shim and its unit tests

##### 8. `edge/shim/tests/fixtures/edge-comms-agent/` (Create)

*   **Proposed Changes:**
    - A copy, unchanged, of `docs/inputs/edge-comms-agent/`: `agent/`, `main.py`, `proto/`, `generate_proto.sh` and `requirements.txt`.
    - A `FIXTURE.md` that:
      - names the source commit from `SOURCE.md`;
      - says the copy is never edited, and is copied again if it must change;
      - says it is replaced by `edge/agent/` when F-32 imports the agent.
*   **Rationale:** the agent's real code runs in CI. The copy comes first because target 11 generates the legacy stubs from its protos. It is the only copy of those protos outside `docs/inputs/`.

##### 9. `packages/proto/python/pyproject.toml` and `packages/proto/python/generate.py` (Modify)

*   **Proposed Changes:**
    - **`pyproject.toml`:**
      - `package = false` is removed;
      - the build backend is `hatchling==1.27.0`;
      - `[tool.hatch.build.targets.wheel]` gets `packages = ["src/humanagi"]` and `artifacts = ["src/humanagi/**"]`, because the generated code is git-ignored;
      - `uv.lock` is updated.
    - **`generate.py`** also writes empty `src/humanagi/py.typed` and `src/humanagi/robot/v1/py.typed` files, so mypy accepts the package when it is imported from elsewhere.
    - The `proto-python` CI job keeps its order, `uv sync` then `generate.py`. Its project installs in editable mode, which needs no generated files at sync time.
*   **Rationale:** building one wheel means v1 is generated once (G8), and F-33 installs the same package.

##### 10. `edge/shim/pyproject.toml` and `edge/shim/uv.lock` (Create)

*   **Proposed Changes:**
    - **Project:** `humanagi-shim`, `requires-python = ">=3.8"`.
    - **Dependencies:**
      - `protobuf==4.25.3`, `grpcio==1.59.3`, `cryptography==47.0.0`;
      - `humanagi-robot-proto`, as `{ path = "../../packages/proto/python", editable = true }`. Editable, so the installed package sees code generated after `uv sync`.
    - **Dev group:** the same pins as `packages/proto/python`'s: `grpcio-tools==1.59.3`, `setuptools<70`, `mypy-protobuf==3.6.0`, `mypy==1.14.1`, `pytest==8.3.5`, `ruff==0.17.7`.
    - **Tool settings:**
      - ruff and mypy copy `packages/proto/python/pyproject.toml`'s blocks, with its mypy `_pb2` excludes and its `grpc` override;
      - both exclude `tests/fixtures/edge-comms-agent` and `src/humanagi_shim/_gen`;
      - a mypy override sets `ignore_missing_imports = true` for `robot_navigator_pb2`, `robot_navigator_pb2_grpc`, `navigation_service_pb2*` and `mission_sync_pb2*`, the fixture's untyped modules that `tests/harness/fake_nav.py` imports;
      - pytest uses `pythonpath = ["src"]`.
    - **Build:** `hatchling==1.27.0`, with `packages = ["src/humanagi_shim"]` and `artifacts = ["src/humanagi_shim/_gen/**"]`.
*   **Rationale:** G8. The shim's own wheel is what F-42 installs.

##### 11. `edge/shim/generate.py` (Create)

*   **Proposed Changes:**
    1. Run `packages/proto/python/generate.py`, so the v1 code exists for the editable dependency.
    2. Run `grpc_tools.protoc` on the fixture's `proto/navigation_service.proto` and `proto/mission_sync.proto`, with `--python_out`, `--grpc_python_out`, `--mypy_out` and `--mypy_grpc_out`, all into `src/humanagi_shim/_gen/`.
    3. In every `.py` and `.pyi` file under `_gen/`, rewrite each line matching `^import (\w+_pb2)( as \w+)?$` to `from . import \1\2`.
    4. Write `_gen/__init__.py`.
*   **Rationale:** the legacy contract is generated from the fixture copy (target 8), the only copy outside `docs/inputs/`.

##### 12. `edge/shim/src/humanagi_shim/config.py` (Create)

*   **Proposed Changes:** reads `KEY=VALUE` lines from the file named by `HUMANAGI_SHIM_CONFIG` (default `/etc/humanagi-shim/shim.env`), with environment variables overriding them.

    | Key | Default | Notes |
    | --- | --- | --- |
    | `ROBOT_LINK_ADDR` | required | `host:port` of `robot-link` |
    | `ROBOT_LINK_SERVER_NAME` | the host of `ROBOT_LINK_ADDR` | TLS name to check |
    | `ROBOT_CERT_DIR` | `/etc/humanagi-shim/robot` | `cert.pem`, `key.pem`, `root.pem` (Technical Plan §4) |
    | `ROBOT_MODEL_CODE` | required | `GO2-W` or `A2-W` |
    | `LOOPBACK_ADDR` | `127.0.0.1:50060` | a host other than `127.0.0.1` makes the service exit with an error at start |
    | `LOOPBACK_CERT_DIR` | `/etc/humanagi-shim` | the loopback certificate files |
    | `MISSIONS_DIR` | `/home/unitree/missions` | the agent's `SYNC_MISSIONS_DIR` |
    | `QUEUE_DIR` | `/var/edge-comms/queue` | the agent's `UPLOAD_QUEUE_DIR`; F-42 sets the robot's value |
    | `DISK_FLOOR_BYTES` | `5368709120` (5 GiB) | |
    | `STATE_DB` | `/var/lib/humanagi-shim/state.db` | |
    | `LOG_LEVEL` | `INFO` | |
    | `HUMANAGI_SHIM_HOOKS_FILE` | unset | test only (Technical Plan §4) |
    | `HUMANAGI_SHIM_BOOT_ID` | unset | test only (Technical Plan §4) |

    Either test-only key with the default `ROBOT_CERT_DIR` makes the service exit with an error at start.
*   **Rationale:** Python 3.8 has no `tomllib`, and the agent's operators already use env files.

##### 13. `edge/shim/src/humanagi_shim/store.py` (Create)

*   **Proposed Changes:**
    - the four tables and rules of Technical Plan §8, in WAL mode with `synchronous=FULL`;
    - `boot_id` from `HUMANAGI_SHIM_BOOT_ID`, else `/proc/sys/kernel/random/boot_id`;
    - monotonic time from `time.monotonic_ns()`;
    - command memory shaped like `packages/robot-sim/src/dedup.ts` `CommandMemory`: `is_remembered`, `remember`, `rebooted`.

##### 14. `edge/shim/src/humanagi_shim/clock.py` (Create)

*   **Proposed Changes:** the clock of Technical Plan §4, with the methods of `packages/robot-sim/src/clock.ts`:
    - accept a sample only if its `rtt / 2` is under 10 s;
    - estimate the offset from the accepted sample with the smallest `rtt` in the last 5 minutes;
    - judge a command's age as `(receive + offset) − issued_at − rtt / 2`;
    - drop estimates on reconnect;
    - follow the probe schedule of Technical Plan §4, returning to every 1 s after `CLOCK_UNKNOWN`.

##### 15. `edge/shim/src/humanagi_shim/inventory.py` (Create)

*   **Proposed Changes:**
    - `scan()` lists `MISSIONS_DIR/*.json` except `index.json`, sorted by name, with each file's size and SHA-256.
    - It returns at most 200 entries, and sets `truncated` if there are more.
    - It also returns whether the list changed since the previous scan.
    - `hash_now(name)` hashes one file at dispatch time.
    - A name containing a path separator never reaches this module, because the gate rejects it `INVALID`.

##### 16. `edge/shim/src/humanagi_shim/events.py` (Create)

*   **Proposed Changes:** the event buffer of Technical Plan §6, mirroring `packages/robot-sim/src/events.ts`:
    - add an event;
    - mark it sent with the wall-clock time;
    - mark events sent in the last 30 s unsent again, on a link drop and at start-up;
    - list the unsent, oldest first;
    - prune after 24 h.

    It also derives `age_ms` and `from_previous_boot`, and builds `event_id`.

##### 17. `edge/shim/src/humanagi_shim/mapper.py` (Create)

*   **Proposed Changes:**
    - pure functions from `NavigationStatus` to v1 state and pose: the mapping table of Technical Plan §6, with yaw from the quaternion;
    - a tracker that keeps the previous status and does the following:
      - treats a status as replayed when its `age_ms` is 10 s or more (Technical Plan §6);
      - stores the newest live status with its receive time;
      - attributes runs and results;
      - derives events;
      - keeps the current `error_id`, minting a new one when the nav stack enters ERROR or EMERGENCY_STOP, and after a gap (the agent's channel dropping, or start-up).

##### 18. `edge/shim/src/humanagi_shim/core.py` and `gate.py` (Create)

*   **Proposed Changes:**
    - **`core.py`:** the `Core` object of Technical Plan §1. It has one lock, the `on_*` methods, and the `outbox()` and `to_agent()` queues. It owns the tracker, the gate, the store and the event buffer, and emits event, ack, then state, in that order.
    - **`gate.py`:**
      - the seven checks of Technical Plan §5, in order;
      - deduplication through the store;
      - the command slot, which a stop request bypasses, with expiry checked again at hand-off;
      - `PlatformCommand` construction, and a `Tick` every 2 s from the monotonic clock;
      - pending commands in memory;
      - the mapping from the agent's answers to acks, including the `expired:` prefix, and `COMPLETED` from the tracker.

##### 19. `edge/shim/src/humanagi_shim/loopback.py` (Create)

*   **Proposed Changes:**
    - **The server:** grpcio on `LOOPBACK_ADDR`, with `grpc.ssl_server_credentials` from the loopback server certificate and key.
    - **`CommandChannel`:**
      - checks the pinned secret, and sends headers after reading the agent's `Hello`;
      - replaces an earlier stream;
      - passes `CommandResult` to `Core`;
      - logs and ignores `SyncFile` and `SyncDone`, the agent's mission-sync replies;
      - its writer drains `Core.to_agent()`;
      - calls `Core.on_agent()` when the agent connects or disconnects.
    - **`UpdateStatus`:** checks the pinned secret, calls `Core.on_status()`, and answers `StatusResponse(success = true)`.
    - **`make_loopback_certs(dir)`:** creates the loopback CA and server certificate with `cryptography` (CA: `basicConstraints CA:TRUE`; server: `CA:FALSE`, extended key usage `serverAuth`, subject alternative names `DNS:localhost` and `IP:127.0.0.1`), writes the three files of Technical Plan §3, and does not keep the CA key.

##### 20. `edge/shim/src/humanagi_shim/link.py`, `identity.py`, `health.py`, `logs.py` and `__main__.py` (Create)

*   **Proposed Changes:**
    - **`link.py`:** the client of Technical Plan §4:
      - mutual TLS from `ROBOT_CERT_DIR` (`cert.pem` with the intermediate, `key.pem`; trusting `root.pem`), with the server name `ROBOT_LINK_SERVER_NAME`;
      - connects only when the start condition of §4 holds;
      - sends R2's opening messages in order, then numbers messages with `seq` separately in each direction;
      - backoff and keepalive;
      - a receiver loop that passes commands to `Core` and `ClockSample`s to the clock;
      - one sender thread that drains `Core.outbox()`;
      - ignores and logs unknown bodies (R11);
      - reads the hooks file when `HUMANAGI_SHIM_HOOKS_FILE` is set (Technical Plan §4).
    - **`identity.py`:** reads the robot ID and tenant ID from the single URI SAN of the first certificate in `cert.pem`, with `cryptography`. It refuses none or several, and a robot or tenant ID that is not a UUID, as `robotIdentity` does.
    - **`health.py`:** the free-space check of Technical Plan §9.
    - **`logs.py`:** a Python 3.8 port of `workers/worker/src/humanagi_worker/logging.py`, with the event catalogue of Technical Plan §9.
    - **`__main__.py`:** `python -m humanagi_shim run`.

##### 21. `edge/shim/tests/unit/`, `edge/shim/README.md` (Create); `.gitignore` (Modify)

*   **Proposed Changes:**
    - **Unit tests:** the modules listed in Technical Plan §11, including:
      - `test_imports.py`: the v1 modules import no `navigation.v1` types;
      - `test_identity.py`;
      - `test_logs.py`;
      - `test_core_order.py`: the order of event, ack, then state.
    - **README:**
      - what the shim is;
      - the capability matrix;
      - configuration;
      - the two `agent.env` lines and how to undo them;
      - the log events.

      F-42 adds the install and runbook sections.
    - **`.gitignore`:** `edge/shim/src/humanagi_shim/_gen/` and `edge/shim/tests/fixtures/edge-comms-agent/generated/`.

### Phase 3: the harness, conformance and CI

##### 22. `edge/shim/tests/harness/fake_nav.py` and `fake_link.py` (Create)

*   **Proposed Changes:**
    - **`fake_nav.py`:** the fake nav stack of Technical Plan §11.
      - It is a `RobotNavigator` server on a free loopback port, importing the fixture's `generated/`.
      - It answers `StartMission` at once.
      - It takes JSON control lines on stdin, such as `{"op": "set", "state": "CRITICAL_ERROR"}`, to set a starting state.
    - **`fake_link.py`:** the Python stand-in for `robot-link`, with the certificates of Technical Plan §11.
      - It records every received `Envelope`.
      - It sends a `ClockSample` or a command on request.

##### 23. `edge/shim/tests/harness/robot.py` (Create)

*   **Proposed Changes:**
    - **Processes:** it starts the fake nav, the agent and the shim as its own subprocesses, all with the shim's venv interpreter. The agent runs `main.py` from the fixture.
    - **The agent's environment:**
      - `ROBOT_ID=HGI-TEST`, `ROBOT_API_KEY=test`, `GATEWAY_API_KEY=test`;
      - `ROBOT_SECRET_FILE` pointing to a file of 40 random characters;
      - `API_GATEWAY_ADDR=127.0.0.1:<the close relay's port>`;
      - `TLS_CA_CERT=<test loopback-ca.pem>`;
      - `NAV_GRPC_ADDR=127.0.0.1:<fake nav port>`;
      - `UPLOAD_QUEUE_DIR`, `MISSIONS_DIR` and `SYNC_MISSIONS_DIR` in temporary folders, the last two being the test's missions folder.
    - **The shim's configuration:**
      - `ROBOT_LINK_ADDR=127.0.0.1:<the port given by ShimRobot>`, `ROBOT_LINK_SERVER_NAME=robot-link`, `ROBOT_MODEL_CODE=A2-W`;
      - `LOOPBACK_ADDR=127.0.0.1:<free port>`, `LOOPBACK_CERT_DIR` (from `make_loopback_certs`);
      - `ROBOT_CERT_DIR` (built as in Technical Plan §11);
      - `MISSIONS_DIR` (the test's missions folder), and `QUEUE_DIR` and `STATE_DB` in temporary folders;
      - `HUMANAGI_SHIM_HOOKS_FILE`, and `HUMANAGI_SHIM_BOOT_ID` (a new UUID at each start).
    - **Control:** one JSON object per line on stdin:

      ```text
      {"op": "start", "link_port": <int>}
      {"op": "restart"}
      {"op": "close"}
      {"op": "edit", "name": "<file>", "content": "<text>"}
      {"op": "withhold_hello"}
      {"op": "second_stream"}
      {"op": "stop"}
      ```

      - Each is answered on stdout with `{"ok": true}` or `{"ok": false, "error": "<text>"}`.
      - `robot.py` also prints `{"event": "ready"}` when the shim logs `link.connected`.
      - `withhold_hello` and `second_stream` are appended to the shim's hooks file.
    - **The `close` relay:** a small TCP relay between the agent and the shim. `close` cuts its connections, and the agent reconnects by itself.

##### 24. `edge/shim/tests/integration/` (Create)

*   **Proposed Changes:** the integration tests named in Technical Plan §11, against `fake_link.py`. That includes `test_tls13.py`, with the relay and record parsing described there.

##### 25. `packages/robot-sim/src/testing/shim.ts`, `packages/robot-sim/src/shim-conformance.test.ts` (Create); `packages/robot-sim/src/scenario.ts` (Modify)

*   **Proposed Changes:**
    - **`shim.ts`:** `ShimRobot` implements `RobotUnderTest`:
      - `connect(port, setup)` starts a `BlackholeProxy` (`src/proxy.ts`) in front of `port`;
      - it writes `setup.inventory` into the missions folder;
      - it starts `robot.py` with `{"op": "start", "link_port": <proxy port>}`;
      - it resolves on `{"event": "ready"}`;
      - `blackhole(ms)` pauses the proxy, and the other operations send the matching control line.
    - **`shim-conformance.test.ts`:**
      - for each scenario, in sequence: `runScenario(file, { robot: { connect }, agentKind: AgentKind.AGENT_KIND_SHIM, certs })`;
      - skipped unless `SHIM_PYTHON` is set.
    - **`scenario.ts`:** the `stepsStart` change of Technical Plan §11. The Matcher and `onMessage` keep `start`; the step timers and the deadline use `stepsStart`, taken after `connect()` or `sim.start()`.
*   **Rationale:** the conformance test reuses `runScenario`, `BlackholeProxy`, `certs.setup.ts` and every repository check (ESLint, Prettier, typecheck, the workspace-test check), with no exceptions.

##### 26. `.github/workflows/ci.yml` (Modify)

*   **Proposed Changes:** a new job, `edge-shim`, with a matrix of Python 3.8 and 3.10, built on the existing jobs' steps:
    1. `actions/checkout@v7`; `pnpm/action-setup@v6`; `actions/setup-node@v7` with `node-version-file: .node-version` and `cache: pnpm`; `astral-sh/setup-uv@v10.4.2` with `python-version: ${{ matrix.python }}`.
    2. `pnpm install --frozen-lockfile`.
    3. In `edge/shim`: `uv sync --locked`, then `uv run python generate.py`.
    4. In `edge/shim/tests/fixtures/edge-comms-agent`: `mkdir -p generated && PYTHON=../../../.venv/bin/python bash generate_proto.sh`.
    5. In `edge/shim`: `uv run ruff check`, `uv run ruff format --check`, `uv run mypy src tests`, `uv run pytest tests/unit`.
    6. `pnpm --filter @humanagi/robot-sim exec vitest run src/tls.test.ts`, which runs `robot-sim`'s global setup and fills `packages/robot-sim/.certs`.
    7. In `edge/shim`: `uv run pytest tests/integration`.
    8. `SHIM_PYTHON=$PWD/edge/shim/.venv/bin/python pnpm --filter @humanagi/robot-sim exec vitest run src/shim-conformance.test.ts`.

### Definition of done for F-41

- Every goal's measure passes in CI, on Python 3.8 and 3.10.
- Every scenario passes for `AGENT_KIND_SHIM`, apart from the exemptions in Technical Plan §11.
- `SimRobot` still passes every scenario in full.
- `/egm:egm-drift-report` on `docs/designs/` finds no drift for this design.
- The ADR-0041 amendment, the ADR-0025 note, the backlog changes and the CLAUDE.md lines are merged.

## Build notes

### Phase 2 (2026-12-17)

- **`core.py` is not a v1 module.** It joins the two layers, reading the agent's `NavigationStatus` through `mapper.py`, so it imports `navigation.v1`. The v1 modules that F-33 starts from are clock, store, inventory, link, events, gate, health and identity. `test_v1_modules_import_no_navigation_v1_types` checks them. The F-33 backlog line was corrected to match.
- **The store has its own lock.** The loopback server checks the pinned secret outside `Core`'s lock, and SQLite runs on one shared connection. So every statement runs under a lock inside `Store`.
- **Events from before a boot.** An event derived from a status older than the robot's uptime, or at the agent's 7-day clamp, is stored with the boot marker `previous`. It is then sent with `age_ms = 0` and `from_previous_boot = true`. Otherwise an event's monotonic time is set back by the status's age, so `age_ms` on the wire equals the status's age.
- **State after a late `CommandResult`.** When an agent's `CommandResult` arrives after the status that completes the command, for example a stop whose latch is already reported, the shim sends the acks and then the `StateSnapshot` again. This keeps the order event, ack, then state.
- **A dispatch's run seen before its `CommandResult`.** The agent's status stream and its `CommandResult`s travel separately, so the first status of a dispatched run can arrive before the dispatch's result. The shim then answers the dispatch `ACCEPTED` when it binds the run, before the run's `MISSION_STARTED`, and sends nothing for the late result. A platform always sees `ACCEPTED` before the run's events. This was found as an intermittent `mission-run` failure on CI; `test_a_run_seen_before_its_command_result_is_answered_accepted_first` covers it.
- **The CommandChannel reader** hands `CommandResult`s to `Core` as they arrive, on its own thread. The writer drains the queue for the agent, and sends a `Tick` when 2 s pass without a command.
- **The log catalogue** also has `shim.stopping`, `link.unknown_body`, `agent.sync_ignored` and `shim.error`.
- **Ruff.** The pinned ruff 0.17.7 includes the pyupgrade rules by default. All modules use `from __future__ import annotations`, so modern annotation syntax is safe on Python 3.8. No type alias is evaluated at runtime.
- **Tests.**
  - `tests/` and `tests/unit/` are packages, so the shared fixtures import relatively.
  - 48 unit tests pass on Python 3.8.20, 3.10.22 and 3.12.
  - `mypy src tests` passes under `strict` on all three.
- **Gate:**
  - `edge/shim`: ruff, ruff format, mypy and pytest on Python 3.8 and 3.10;
  - `packages/proto/python`: still passes its CI steps as a package (ruff, mypy, 37 tests);
  - the repository: `pnpm lint`, `typecheck` and `test`.

### Phase 3 (2026-12-17)

- **The harness (`tests/harness/robot.py`)** waits until the fake nav stack and then the shim are listening before it starts the next process. The agent backs off its nav stream to 16 s when the nav stack is not up yet.
  - The harness writes the shim's port to `ports`.
  - Its `close` relay records the shim's first handshake record, which `test_tls13` parses.
- **The fake nav stack** clears `run_id` on an emergency stop as well as on a result, and answers `StartMission` at once.
- **`FakeLink`** counts ended streams (`wait_ended`), and `wait_for` takes a start position, so a test can wait for a new opening after a restart.
- **Integration tests** (9):
  - `test_tls13`, `test_gateway_link_up`, `test_loopback_only`;
  - `test_opening_order_and_identity`, added: R2's order, the identity from the certificate, and `seq` from 1;
  - `test_new_error_id_after_restart`, `test_new_error_id_after_agent_drop`;
  - `test_agent_gone`: the stream upstream closes; the `ROBOT_ERROR` answer is covered by the unit test `test_a_command_with_the_agent_away_is_robot_error`;
  - `test_dispatch_after_edit`;
  - `test_events_survive_a_link_outage`, in `test_agent_through_shim.py`, not a separate `test_events.py`.

  G7's measure stays the unit test `test_disk_low_is_logged_once_an_hour`, with free space mocked.
- **`ShimRobot`** types its child process as `ChildProcessByStdio<Writable, Readable, null>`, because the harness's stderr is inherited.
- **A shutdown that was too slow**, found by a flaky run. `event-replay-after-restart` failed about one run in four. The shim took about 1.1 s to stop, because of the server's 1 s grace, so the agent's status retry could land after the scenario's deadline. The shim now stops with 0.1 s grace, and a restart takes about 0.27 s. Afterwards: 0 failures in 10 runs of that scenario, and 4 more full runs of all 14.
- **The checks are not vacuous.** With the gate answering `NOT_ALLOWED_IN_STATE` instead of `UNSUPPORTED`, `reject-reasons` and `unknowns` fail. That change was reverted.
- **Gate:**
  - **The `edge-shim` job's steps, run locally on Python 3.8 and 3.10:** ruff, mypy strict on `src` and `tests`, 48 unit tests, 9 integration tests, and all 14 conformance scenarios through the agent's real code, with the agent running on that Python.
  - **The repository:** `pnpm lint`, `typecheck` and `test`; robot-sim 123 tests, with the 14 shim scenarios skipped there because `SHIM_PYTHON` is not set; `check:docs`; `check:workspaces`.

### Drift fixes (2026-12-17)

A drift check of this design against the Phase 1–3 code found 13 differences. The code was changed where the design was right, and the design where the code was.

- **Code changed:**
  - **The old `error_id` after a gap.** The link could open on the stored live status and report, or accept a reset naming, the `error_id` from before the gap until the agent's next status. The agent sends a status only on a change or every 5 s, so the gap is now settled when the link opens (§6, `Core._settle_gap`), not by waiting for a status. Waiting delayed the link by up to 5 s and broke `offline-modes`, whose `close` step is a gap for the shim. Unit test: `test_a_link_opened_on_the_stored_status_never_carries_the_old_error_id`; removing the settle step fails it.
  - **A replaced `CommandChannel`** is handled as a drop of the old channel (§3). Commands the old writer took were already pending, so they are answered `ROBOT_ERROR`. Unit test: `test_a_new_channel_replacing_a_live_one_is_handled_as_a_drop`.
  - **The run ID with a result.** The nav stack clears `run_id` as it sets the result, so an idle `StateSnapshot` with a result now names the newest run and its mission file.
  - **R2 order.** `link_ready` puts the replayed events ahead of anything queued since the link came up.
  - **The dispatch's `COMPLETED` answer** is remembered for the dispatch's own time-to-live (`runs.ttl_ms`), not a fixed 30 s.
  - **The 7-day backstop** also removes old `events` rows.
  - **Log fields** as in §9: `agent.disconnected` carries `agent_version`, and `link.connected` carries `reason` (`agent ready`).
  - **`test_link_tls`** was missing. robot-sim's `.certs/negatives/wrong-ca` and `expired` are client certificates without the `robot-link` name, so they would fail on the name and prove nothing about the CA or expiry checks. Signing an expired server certificate with the development CA would need its key. The test makes throwaway CAs instead, so each bad certificate differs from the good one in one way only.
  - **`test_loopback_only`** reads the listening sockets instead of probing the machine's other addresses, so it no longer skips on a machine without one.
- **Design corrected to match the code:**
  - **Module split.** `mapper.py` holds the pure mapping functions. The tracker (previous and live status, run attribution, events, `error_id`), the command slot, pending commands and the mapping of the agent's answers are in `core.py`, under its one lock. `gate.py` holds R1's checks, expiry and the verb of a command. Targets 17 and 18 describe the same work split differently.
  - **Queue names.** `Core.take_outbox()` and `Core.take_for_agent()`, not `outbox()` and `to_agent()`.
  - **Test files.** Unit tests are in `test_core.py` (the core, including the order of event, ack, then state), `test_modules.py` (store, clock, inventory, events, gate, logs, and the v1 import check), `test_certs.py` (identity and loopback certificates, built in the test rather than taken from `.certs/negatives`) and `test_loopback.py`. Integration tests are in `test_agent_through_shim.py` and `test_link_tls.py`.
  - **The conformance adapter** is the function `startShimRobot(options)` in `shim.ts`, which returns the `RobotUnderTest`; the text's `ShimRobot` means it. The harness's `start` operation carries the certificate directory and the mission files.
- **Gate:** on Python 3.8 and 3.10, ruff, mypy strict, 53 unit tests and 14 integration tests; all 14 conformance scenarios, three runs in a row. On Linux grpcio binds `127.0.0.1` as `::ffff:127.0.0.1` in `/proc/net/tcp6`, so `test_loopback_only` decodes IPv4-mapped addresses (`test_kernel_addresses_decode`).

## Review history

Review reports are kept, git-ignored, at the repository root.

- **Brainstorm:** a review by seven reviewer personas (`f41_brainstorm_report.md`, 36 findings), and the TLS spike.
- **`/egm:egm-review` round 1** (2026-12-17) ran five stages: zoom-out, comprehension, critic, intermediate zoom-out and implementation readiness. Their findings were merged into 46 issues (`goldfish_review_report_f41_round1.md`). The author decided:
  - to reverse the replay design to the shim's own event buffer;
  - to put conformance inside `robot-sim`;
  - to build `packages/proto/python` as a wheel that the shim depends on;
  - to move install tooling to F-42;
  - to keep the v1 modules reusable for F-33;
  - to leave commands pending until the agent answers;
  - to give the Go2-W the reworked agent.

  Every other proposed fix was accepted. The author agreed with my contests of three findings: the "Rejected by author" label, extra report sections, and a mission-file copy.
- **Stage 9 re-audit** (round 2) found build and harness gaps, merged into 20 issues (`goldfish_review_report.md`). The author accepted all 18 proposed fixes:
  - the certificate folder;
  - fixture order;
  - an editable proto dependency;
  - import rewriting;
  - `stepsStart`;
  - the harness protocol;
  - re-marking events at start-up;
  - threads and `Core`;
  - dropping the separate `serverAuth` check;
  - version pins;
  - and reuse of `BlackholeProxy`, the worker's logging and the negative certificates.

  The review then concluded, because Stage 9 allows only one re-run.

### Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. The Drift fixes note above gives the real names; the body was not changed. For a reader of the body: the `Core` queues are `take_outbox()` and `take_for_agent()`; the conformance adapter is the function `startShimRobot(options)`, not a `ShimRobot` class; the goal measures' tests are in `test_modules.py`, `test_core.py` and `tests/integration/test_agent_through_shim.py`, not `test_gate.py`, `test_inventory.py` and `test_events.py`.

### Note from F-18a (2027-01-01)

The shim gained its delivery side: `keys.py` (Ed25519 keys seeded at enrollment or with `seed-key` in development), `registry.py` (the robot's `maps.json` as a `MapRegistry`), `delivery.py` (verification over the received manifest bytes, `Ingest.Fetch`, atomic `humanagi-` writes, the newest missions kept), `dispatch.py` (offers off the receive thread), `Hello` fields 7 and 8, the `delivery.answered` log event, and `scripts/grant-dispatch-folders.sh` for F-42's installer ([F-18a design](F-18a-mission-dispatch.md) §8, [ADR-0062](../adr/0062-mission-delivery-behind-the-shim.md)). The text above is kept as built.

### Drift report (2027-01-01)

F-18a changed these statements; the text above is kept as built and read with this note.
- **Permissions (§2, the §1 diagram, Alternatives).** The shim now writes into the agent's mission folder: only its own `humanagi-` files, under a temporary name then renamed, keeping the newest `SHIM_KEEP_MISSIONS`. It also writes graph files into `GRAPHS_DIR` and reads the map registry (`MAP_REGISTRY`). `scripts/grant-dispatch-folders.sh`, which F-42's installer calls, gives `humanagi-shim` group write on the mission folder, owns `GRAPHS_DIR` and gives it read access to the registry folder. "Read access to the mission folder … and nothing else" and the rejected "copy in the mission folder" alternative no longer hold (F18a-D15, ADR-0062).
- **Inventory (§7, target 15).** `humanagi-` files are listed first, then the robot's own files by name, within the 200-file limit (F18a-D16).
- **Opening and `Hello` (G2, the CUJs, §4).** A robot announcing `FEATURE_DELIVERY_V1` sends `MapRegistry` right after `MissionInventory`, and again when `maps.json` changes (R2). `Hello` carries `features` (field 7) and `signing_key_ids` (field 8).
- **Configuration (target 12).** New keys: `INGEST_ADDR` (default: the host of `ROBOT_LINK_ADDR`, port 8444), `GRAPHS_DIR` (default `/var/lib/humanagi-graphs`, which the compiled missions name, so keep the default), `SHIM_KEEP_MISSIONS` (default 20, at least 1) and `MAP_REGISTRY` (default `/home/unitree/map_registry/maps.json`).
- **State database (§8, target 14).** Six tables: the four above plus `signing_keys` (at most two platform keys) and `deliveries` (the stored answer per delivery ID, so a repeated offer gets the same answer). The program has two commands: `run` and `seed-key <base64>`.
- **Revision and the pose graph (G6, the capability matrix, Risks).** For route dispatches the revision now covers the graph: the compiled mission names its graph file by a name carrying the graph's hash, which the shim checked when it wrote it. Raw dispatch by file name keeps the accepted gap.

## Note (2027-01-02, F-18b)

The `progress` mapping changed: the mapper puts `mission_completed_nodes` / `mission_total_nodes` in `MissionProgress.completed_steps` / `total_steps` and sends `reached_waypoints = total_waypoints = 0`, since the nav stack counts mission steps, not waypoints reached. Deploy the platform before the shim: an older `robot-link` ignores the step fields and shows no counter (F-18b §7).
