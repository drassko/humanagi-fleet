# Architecture — Go2-W Edge Navigation

Derived from the source tree, build files and systemd units on 2026-08-26. Every structural claim
below carries a `file:line` reference. Where the code and the previous documentation disagreed, the
code won; those disagreements are catalogued separately in [`../DRIFT.md`](../DRIFT.md).

**Conventions used here.** No line counts or file sizes are quoted — they were the single largest
source of rot in the previous version of this document. No completeness or readiness claims are
made. Behaviour is described as the code performs it, not as a component's name suggests.

---

## 1. What actually runs

On the A2-W, `unitree_slam` runs on **PC2** (`192.168.123.162`) under Unitree's own service
management; we deploy nothing there. Our units run on the **NX** (`192.168.123.164`, interface
`br0`), started in a fixed order by a script rather than by unit dependencies.
`bringup/bin/edge_stack.sh:16-21` lists the order and `do_start` (`:39-56`) blocks on
`wait_active "$svc" 60` between each:

```
edge_navigator → edge_comms_agent → edge_vision_stack → edge_web_app
```

`edge_vision_stack.service` is installed and **enabled** on the NX since 2026-11-03. The OAK is not
re-addressed yet: it still shares `br0` with PC2's traffic.

| Unit | ExecStart | Owns |
|---|---|---|
| *(PC2)* `unitree_slam` | vendor SLAM binary, not ours | localisation and navigation control, closed source |
| `edge_navigator.service:13` | `bringup/etc/edge_navigator.sh:13` → `build/edge_navigator --network-interface br0` | **this repository's C++ core** |
| `edge_comms_agent.service:13` | `…/edge_comms_agent/main.py` — **not in this repository** | uploads the artifact queue; the only production gRPC client |
| `edge_vision_stack.service:14` | `bringup/etc/edge_vision_stack.sh:32` → `inspection_server.py` | Python inspection/detection HTTP service |
| `edge_web_app.service:13` | `web_app/app.py:1284` (**`0.0.0.0:5000`** on the A2-W — reachable from the robot's LAN at `192.168.123.164:5000` by decision; `app.py` falls back to `127.0.0.1` without a `host` key) | operator setup wizard and mission builder; reach it over an SSH tunnel, see `bringup/SERVICE_BRINGUP.md` |

The only systemd-declared ordering is `edge_comms_agent` after `edge_navigator` (`:3`), and
`edge_vision_stack` after `edge_comms_agent` (`:3`). **`edge_navigator.service` declares no `After=`, `Requires=` or `Wants=` at all** (`:1-5`).
That is deliberate: `RobotAgent::initialize` retries DDS init 10 times at 1 s intervals
(`src/core/robot_agent.cpp:65-66`, loop `:71-87`), which is the mitigation for the interface
(`br0` on the A2-W) having no IPv4 address yet at boot.

### Communication topology

```
operator browser ──HTTP/socket.io──> edge_web_app ──spawns──> slam_tile_mapper / slam_pose
                                          │                          │
                                          └──── shared NX files ─────┘
                                (map_sessions/, poses/, missions/, map_registry/maps.json)
              edge_web_app ──DDS 1911/1931/1935/1901──> PC2 (maps/, maps/tiles/)
              edge_web_app ──gRPC 127.0.0.1:50052──> edge_navigator   (Run a Mission page)

edge_comms_agent ──gRPC 127.0.0.1:50052──> edge_navigator ──DDS──> unitree_slam
        │                                        │
        │                                        └──HTTP 127.0.0.1:9091──> edge_vision_stack
        │
        └── reads <queue>/pending/*.meta.json  <── written by BOTH edge_navigator and edge_vision_stack
```

Two facts worth stating plainly, because they are easy to assume otherwise:

- **The web app is the second gRPC client (since 2026-11-05).** Its Run a Mission page
  (`/run`) is `grpc_commander` and `grpc_monitor` in the browser: `web_app/nav_client.py` holds one
  channel and **one** `StatusStream` for every open tab, and sends StartMission, CancelMission,
  EmergencyStop and ClearError. It keeps one stream on purpose: `broadcastStatus` blocks on each
  subscriber while holding its lock (`src/grpc/status_publisher.cpp:368-388`), so every extra or
  slow stream also delays the comms agent's. While the navigator reports anything but IDLE, the web
  app refuses its own mapping and pose flows; while a mapping or pose tool runs, the web app holds
  the navigator's **maintenance lease** (`AcquireMaintenance`, renewed every 10 s, expiring 30 s
  after the last renewal), so StartMission from the platform is refused in-band and `start_mission`
  leaves `allowed_actions` (`NAV_CONTRACT_ANSWERS.md` §C8). Pressing Start on the web app stops its
  own tool first: the tool's stop command, then EOF on its stdin; one still alive after 15 s is
  killed and the web app sends 1901 (stop mapping, relocation and navigation) itself. The platform handles runs it didn't
  dispatch: it creates the run record from the status stream and the uploads, but has no audit row
  and no record of who started the run (its reply of 2026-11-05). The web app's **Manual Run** page
  (`/manual`, since 2026-11-23, `docs/MANUAL_RUN_PLAN.md`) starts a run the same way, with
  StartManualRun, and sends its captures one at a time with ManualCapture; the robot is driven with
  the handheld remote. `web_app/manual_run.py` builds each capture's measure step and keeps the
  point, labels and log in the server's memory.
- **The gRPC port is 50052 and the bind is loopback-only.** `src/main.cpp:37` defaults to
  `127.0.0.1:50052`; `edge_navigator.sh:13` passes no `--address`. Nothing off-robot can reach the
  API. Off-robot delivery is `edge_comms_agent`'s job.

### Port map — the canonical table

Every other document in this repository points here rather than restating a port. Supplied by the
platform team (`NAV_CONTRACT_ANSWERS.md` §C7); our own row is verified against `src/main.cpp:37`.

| Service | Port | Bind | Role |
|---|---|---|---|
| Edge Comms Agent `PlatformServer` (theirs) | 50051 | robot `wlan0` | control channel, gateway → agent |
| **Nav stack `RobotNavigator` (ours)** | **50052** | **robot loopback** | the agent's only nav dependency |
| Ingest Worker (theirs, server-side) | 50051 | server host | sensor upload, agent → server |
| API Gateway `NavigationService` (theirs) | 50060 | server host | status push, agent → server |
| API Gateway REST/WS (theirs) | 3000 behind Caddy | server host | operator console |

`50051` appears twice — once on the robot as the agent's control listener, once on the server as
ingest. Different hosts, no conflict. **It is not, and never was, our port**: the nav stack was moved
to `50052` specifically to free `50051` for the agent. Docs in this repo asserted `50051` in twenty-odd
places; every one of them was describing the wrong hop.

The agent was the sole dialler of `127.0.0.1:50052` (§C6) until the web app's Run page
(2026-11-05) became the second; see "Communication topology" above.

---

## 2. Building

There is **no root `CMakeLists.txt`**, and `add_subdirectory` appears nowhere in the repository.
Five independent CMake projects:

| Project | File | Targets |
|---|---|---|
| main | `edge_navigation/CMakeLists.txt:2` | `edge_navigation_lib` (STATIC, `:199`), `edge_navigator` (`:239`) |
| tests | `edge_navigation/test/CMakeLists.txt:2` | `test_mocks` (`:61`) + 14 gtest binaries + `test_sound_imager` (`:340`) |
| setup tools | `tools/setup_programms/CMakeLists.txt:2` | `slam_mapper` (`:51`), `slam_tile_mapper` (`:68`), `slam_pose` (`:85`) |
| gRPC clients | `tools/grpc_clients/CMakeLists.txt:2` | `grpc_commander` (`:76`), `grpc_monitor` (`:99`) |
| PTU | `tools/ptu_test/CMakeLists.txt:2` | `ptu_test` (`:47`), `ptu_control` (`:63`) |

The drift detector, a sixth project, was deleted on 2026-11-17; the localisation monitor inside
`edge_navigator` replaced it (§8, "Localisation monitor").

```bash
cd edge_navigation && mkdir -p build && cd build
cmake .. -DCMAKE_INSTALL_PREFIX=/opt/unitree_robotics
make -j$(nproc)
```

`ALL_SOURCES` (`CMakeLists.txt:185-197`) unions nine explicit lists — there is no globbing, every
file is named. Proto stubs are generated at build time by an `add_custom_command`
(`:97-107`) into `${CMAKE_CURRENT_BINARY_DIR}/generated`, with the plugin path hardcoded to
`/usr/bin/grpc_cpp_plugin` (`:102`). No generated file is tracked in git.

**Two build-order couplings that are not obvious:**

1. `tools/grpc_clients` has **no codegen rule of its own**. `CMakeLists.txt:39` points
   `GENERATED_PROTOBUF_PATH` at the literal `../../build/generated` and compiles from it
   (`:69-70,78-79,101-102`). The main project must be built first, at exactly that path — a
   `build-debug/` directory silently breaks it, and the clients can link stale stubs after a proto
   change without warning. The local-generation alternative exists but is fully commented out (`:41-63`).
2. `test/CMakeLists.txt` must be configured **from `test/`**, never via `add_subdirectory`. Every
   path is written against `CMAKE_SOURCE_DIR` (`:32,42,78`), which is the *top-level* source dir, so
   they resolve only when `test/` is itself the top level.

`HAVE_LIBIRIMAGER` is the **only** compile definition in the repository (`CMakeLists.txt:223`,
`PRIVATE` on `edge_navigation_lib`), detected at `:58-67`. It gates exactly one file:
`src/sensors/thermal_camera_sensor.cpp` — real driver at `:20-475`, stub at `:477-549`. The header
contains no `#ifdef`, so the class layout is identical either way.

`CMakeLists.txt:277-287` has no `install()` rules. Deployment is a clone of the whole repository at
`/home/unitree/edge/`, built in place — `edge_navigator.service:11` sets
`WorkingDirectory=/home/unitree/edge/edge_navigation/build`. What a fresh machine needs installed is
in `docs/PROVISIONING.md`.

The `.gitignore` core-dump rule is anchored (`/core`, `.gitignore:87`), so the three `core/`
source directories are tracked; it was a bare `core` until Phase 0 (DRIFT.md §2).

---

## 3. Process entry point

`src/main.cpp:98`. Linear startup, no dependency injection, and `server->Wait()` is never called.

| Step | Line | Detail |
|---|---|---|
| 1 | `:106` | `parseArgs`. Recognised flags: `--help/-h`, `--network-interface`, `--config`, `--address` (`:57-64`). Defaults: `br0` (`:51`), `../config/navigation_config.json` (`:52`, **relative**), `127.0.0.1:50052` (`:37`). Any unrecognised argument falls to `:65-68`, prints usage and returns **0**. |
| 2 | `:114-115` | `SIGINT`/`SIGTERM` → `signalHandler` (`:26-29`), which writes to `std::cout` (not async-signal-safe) then sets `g_shutdown_requested` (`:20`). |
| 3 | `:119` | `curl_global_init` — must precede any thread; rationale at `:117-118`. |
| 4 | `:123-130` | `RobotAgent` construction and `initialize(iface, config)`. |
| 5 | `:143` | `NavigatorServiceImpl`; its constructor throws `std::invalid_argument` on null (`navigator_service.cpp:16-18`), uncaught. |
| 6 | `:151-157` | `ServerBuilder`, insecure credentials, 4 MB send/recv caps. **No reflection service and no health service are registered** — bare `grpcurl` cannot introspect this server; `-proto`/`-import-path` is required. |
| 7 | `:159` | `BuildAndStart`. The port opens only here, after the whole of `RobotAgent::initialize`. |
| 8 | `:237-239` | Main loop is `while (!g_shutdown_requested) sleep_for(100ms)`. |
| 9 | `:193-205` | `server->Shutdown(now + 5s)` → `robot_agent->shutdown()` (**unbounded**) → `curl_global_cleanup()`. |

`RobotAgent::shutdown` (`robot_agent.cpp:193-290`): stop publisher (`:220`), **abort** the mission
(`:228` — `abortMission()`, not `cancelMission()`, so a SIGTERM never starts a drive home), then a
guarded `requestAbort()` plus a 2 s bounded wait for the in-flight hop to unwind (`:251-253`,
`:261-266`), SLAM shutdown (`:274`), then component resets — with `SensorManager::shutdownAll()`
(`:293`) between the mission orchestrator's reset (which joins the mission thread) and the
sensor manager's. Before Phase 7 `shutdownAll()` had **no production caller**, so no sensor's
`shutdown()` ever ran. Step 3 was a `// TODO` no-op until Phase 2
gave it a real cancel; Phase 5 changed which primitive it calls, because `requestCancel()` is now
flag-only and would notify nothing.

`main.cpp:52`'s relative config default is correct only because the unit sets `WorkingDirectory`.
Launched from any other directory the process silently loads a different config, or none.

---

## 4. gRPC API

`proto/robot_navigator.proto`, package `robot.navigator.v1`, service `RobotNavigator` (`:14`, `:38`).
**Fourteen** rpcs, all implemented, all called by something in-repo. Seven of them are **web-app
only** (the pause pair, the maintenance pair, and the three manual-run rpcs): the platform doesn't
call them and they are not in `allowed_actions`, which the platform console renders its buttons
from.

| RPC | Proto | Impl | Guard | Delegates to |
|---|---|---|---|---|
| `StartMission` | `:42` | `navigator_service.cpp:22` | `getTopState() != IDLE` (`:31-39`) | `robot_agent.cpp:354` → `MissionOrchestrator::startMission`. Refused while the web app holds the maintenance lease (`robot_agent.cpp:307-319`) |
| `CancelMission` | `:65` | `:57` | not MISSION and not active (`:67-72`) | `robot_agent.cpp:393`; fire-and-forget, `success` always true. Since Phase 5 this means **wrap up and come home**: the step in flight finishes (up to 30 s), then the mission drives to its home node and finalises `CANCELLED`. A second cancel during that drive is accepted and ignored |
| `EmergencyStop` | `:71` | `:82` | **none** — always allowed, by design | `robot_agent.cpp:417`; sends 1901 (stop mapping, relocation and navigation), which makes PC2 send `StopMove` once; **no SLAM restart** on the A2-W. The NX does **not** command the body — deliberate, see `robot_agent.hpp:172-192`. Since Phase 4 it reads `getTopState()` **before** stopping and returns it as `previous_state`; reading it afterwards could only ever have said CRITICAL_ERROR, which is why the field sat unpopulated |
| `ClearError` | `:76` | `:120` | `!= CRITICAL_ERROR` (`:110-118`) | `robot_agent.cpp:463`; sends 1901 (stop mapping, relocation and navigation) — no SLAM restart on the A2-W |
| `PauseNavigation` | `:91` | `:154` | `!= MISSION` (`:164-171`); the phase and cancel/e-stop checks are `MissionOrchestrator::pauseNavigation`'s | `robot_agent.cpp:473`; web app only. 1201 (pause navigation) on PC2, sent from the mission thread; see "Pause holds the robot mid-hop" in `CLAUDE.md` |
| `ResumeNavigation` | `:97` | `:188` | none here; refused unless paused | `robot_agent.cpp:487`; web app only. 1202 (resume navigation) |
| `AcquireMaintenance` | `:110` | `:210` | IDLE **and** no mission thread running, under `maintenance_mutex_` | `RobotAgent::acquireMaintenance`; web app only. Takes or renews a 30 s lease (`include/core/maintenance_lease.hpp`). While it is live, StartMission is refused and `start_mission` leaves `allowed_actions` |
| `ReleaseMaintenance` | `:115` | `:230` | none; always succeeds | `RobotAgent::releaseMaintenance`; web app only |
| `StartManualRun` | `:133` | `:334` | `!= IDLE` (`:345-354`); the lease and mission-starting checks are `RobotAgent::startManualRun`'s, under `maintenance_mutex_` | `robot_agent.cpp:1033` → `MissionOrchestrator::startManualRun`; web app only (`docs/MANUAL_RUN_PLAN.md`). A MISSION run with no SLAM call and no stand or sit; `RobotStatus.manual_run` is true throughout |
| `ManualCapture` | `:143` | `:375` | none here; the orchestrator refuses without a manual run, during another capture, a non-measure step, or a body_tilt outside default walk / posture | `RobotAgent::manualCapture`; web app only. **Blocks the server thread until the capture ends** (minutes at most); the sync server runs other calls on their own threads |
| `EndManualRun` | `:150` | `:402` | none here; refused during a capture | `RobotAgent::endManualRun`; web app only. Ends the run `DONE`, robot left standing |
| `GetStatus` | `:119` | `:240` | none | `robot_agent.cpp:581` → `StatusPublisher::buildStatus` |
| `StatusStream` | `:124` | `:253` | none | subscribe (`:261`), poll `IsCancelled()` every 100 ms (`:277-279`), unsubscribe (`:282`) |
| `ExecuteDebugCommand` | `:130` | `:289` | `getTopState() != IDLE` (`:303-314`), added in Phase 1 | `robot_agent.cpp:795`; `test_ptu` physically drives the PTU (`:803`) |

**Every handler returns `grpc::Status::OK` unconditionally.** Failures travel in
`response.success` / `error_message`, never as a gRPC status code.

**`RobotStatus.error_message` is the only failure channel that reaches a human.** The platform's
bridge drops `error_reason` entirely today (§I1), so a `CRITICAL_ERROR` badge carries whatever
string the orchestrator put in that field and nothing else. Since Phase 4 a relocation abort puts
the failing command's own message there — attempt tally, SLAM's `errorCode` (509 is ICP rejecting
the guess), SLAM's `info` text and the operator instruction — instead of the shape-only literal
`"Relocation failed during relocate"`. The mechanism: `executeStep` stores `getLastError()` into
`MissionOrchestrator::last_step_error_` as well as logging it, because the command object is local
to that function and `runMission` builds the `transitionToCriticalError` message after it returns.

### Status is pushed, not polled

`StatusPublisher::publishLoop` (`status_publisher.cpp:111-135`) is the only periodic producer:
`buildStatus` → `broadcastStatus` → `notify_cv_.wait_for(publish_interval_ms_)`. The interval is
**1000 ms, hardcoded** at the construction site (`robot_agent.cpp:773`) with a matching default at
`status_publisher.hpp:76`. No config key feeds it, and no client can vary it: `StatusStreamRequest`
is an empty message since Phase 3 — its `min_interval_ms`, `include_pose` and `include_battery`
toggles were deleted because the handler discarded the request object entirely
(`navigator_service.cpp:255`) and always had.

`subscribe()` no longer sends a synchronous first frame (Phase 3, §H7). A new subscriber's first
`RobotStatus` comes from the publish loop, at most 1000 ms later and sooner on any state change.
That removed the second of the two `writer->Write` calls made under `subscribers_mutex_`.

Immediate publishes come from `notifyStateChange` (`:95-99`), wired into
`StateMachine::setStateChangeCallback` at `robot_agent.cpp:177-181`. Transitions that notify:
`transitionToIdle` (`state_machine.cpp:46`), `startMission` (`:78`), `setMissionPhase` (`:106`),
`transitionToCriticalError` (`:129`), `clearError` (`:156`), `setMissionResult` (`:208`).
Transitions that deliberately do **not**: `updateProgress` (`:181-182`), `updateNodeContext` (`:191`),
`setGraphId` (`:199`) — those reach clients only on the next 1 Hz tick.

`buildStatus` writes the full `RobotStatus` message. One encoding choice matters to consumers:
`error_reason` is set **only** when `top_state == CRITICAL_ERROR`. `pose_age_ms` used to be the
other — it was forced to 0 when the pose was invalid, making a lost pose indistinguishable from a
fresh one on that field alone — and was deleted in Phase 3 (§H3, tag 31 reserved). `pose_valid` is
the discriminator and always was.

### Command legality

`StateMachine::getAllowedActions` (`state_machine.cpp:215-238`) derives a string list purely from
`top_state`: IDLE → `{start_mission, emergency_stop}`, MISSION → `{cancel_mission, emergency_stop}`,
CRITICAL_ERROR → `{clear_error, emergency_stop}`. Its only caller is `status_publisher.cpp:345`.

**This list is advertised, not enforced.** `StateMachine::isCommandAllowed` (`:254-257`) has zero
production callers. Enforcement is hand-written `getTopState()` comparisons in four handlers
(`navigator_service.cpp:31,67,129,303`) and is absent for `EmergencyStop`, which is always allowed
by design.

### Client tools

`tools/grpc_clients/src/grpc_commander.cpp` (interactive menu, 8 entries incl. debug at `:458`) and
`grpc_monitor.cpp` (status stream renderer). Neither is installed (`CMakeLists.txt:122-125`
commented out) nor referenced by any unit. Both default to `127.0.0.1:50052` (`:487`, `:543`).
`grpc_commander` sets a deadline on exactly one call — `GetStatus`, 2 s (`:54`) — so `StartMission`,
`EmergencyStop` and `ClearError` block for the full SLAM stop call (1901, up to the client's 10 s
timeout) with no deadline of their own.

---

## 5. State machine

`src/core/state_machine.cpp`. Three top-level states and seven mission phases
(`include/core/types.hpp:31-39`: `NONE, PREPARE, RELOCATE, NAVIGATING, MEASURING, FINISH, MANUAL`).
MANUAL is the manual run's phase between captures (`docs/MANUAL_RUN_PLAN.md`); `StateContext`
carries `manual_run` for the whole of such a run.

| Transition | Function | Line | Guard |
|---|---|---|---|
| any → `IDLE` | `transitionToIdle` | `:37-74` | **none** |
| `IDLE` → `MISSION`(PREPARE) | `startMission` | `:76-103` | rejects non-IDLE (`:82`) |
| phase → phase | `setMissionPhase` | `:105-131` | requires MISSION (`:109`) + `isValidPhaseTransition` (`:115`) |
| any → `CRITICAL_ERROR` | `transitionToCriticalError` | `:133-157` | **none**; forces `current_node_id = -1` (`:145`) |
| `CRITICAL_ERROR` → `IDLE` | `clearError` | `:159-180` | rejects non-CRITICAL_ERROR (`:163`) |

Legal phase edges (`isValidPhaseTransition`, `:286-323`): self-loop, `NONE→PREPARE`,
`PREPARE→RELOCATE`, `RELOCATE→NAVIGATING`, `NAVIGATING→MEASURING`, `MEASURING→NAVIGATING`,
`NAVIGATING→FINISH`, `FINISH→NONE`, early exits `PREPARE→FINISH` and `RELOCATE→FINISH`, and — added
in Phase 5, each previously reachable and rejected — `MEASURING→FINISH` (cancel or abort during a
measure), `PREPARE→NAVIGATING` (mission with no relocate step) and `RELOCATE→MEASURING` (measure
straight after relocate). The manual run adds `PREPARE→MANUAL`, `MANUAL→MEASURING`,
`MEASURING→MANUAL` and `MANUAL→FINISH`.

**`FINISH → NAVIGATING` is deliberately absent.** It is genuinely backwards, and the cancel wrap-up
skips its drive home when the cancel landed on a `stand_down` or `park_to_charge` rather than asking
for that edge.

**One structural fact remains about this table.** All six `setMissionPhase` call sites discard the
boolean return (`mission_orchestrator.cpp:869,868,872,876,881,930`), so a rejection only produces a
log line — Phase 5 fixed the reachable edges, not the discarded return, on the grounds that making
it fatal would ground a robot over a status-reporting detail. Separately,
`isValidTopStateTransition` (`:264-289`) has **zero callers**; the four transition methods use
ad-hoc inline guards instead, and two of them have no guard at all.

`transitionToIdle` clears `run_id`, `mission_id`, `mission_name`, `graph_id`, both node ids, all four
progress counters and the error context, deliberately keeping `mission_result` (`:51`).
**`clearError` clears only the error fields** (`:173-174`) — so after a `ClearError` the status
stream keeps advertising the dead mission's identity and frozen counters under `TOP_STATE_IDLE`.

`enforceInvariants` (`:317-344`) **throws `std::logic_error`** on violation, while `mutex_` is held.
`notifyStateChange` (`:346-350`) invokes the registered callback **under that same lock**, which is
non-recursive — so the callback must never touch the StateMachine. Today's callback only signals a
condition variable (`robot_agent.cpp:177-181`).

---

## 6. Mission execution

`src/mission/`. Four layers: `MissionConfig` (parse) → `CommandRegistry` (six command objects) →
`MissionOrchestrator` (one background thread) → six `IMissionCommand` implementations.

### Action types — the complete set

| Action | Parsed | Registered | Implemented |
|---|---|---|---|
| `stand_up` | `mission_config.cpp:31` | `command_registry.cpp:47-49` | `mission_command_impl.cpp:41-122` |
| `stand_down` | `:32` | `:51-53` | `:140-191` |
| `navigate` | `:33` | `:55-57` | `:213-359` |
| `relocate` | `:34` | `:59-61` | `:458-605` |
| `measure` | `:35` | `:63-65` | `:983-1307` |
| `park_to_charge` | `:36` | `:67-69` | `:1327-1401` |

No registered action lacks an implementation and vice versa. An unknown `action` string throws out of
`parseCommandType` (`mission_config.cpp:38`), rejecting the whole file at `:445-450`
(`MissionConfig::loadFromFile`'s `fromJson` catch). `MissionStep::isValid` (`:338-382`) switches over all six with no `default:`, so adding a seventh is a compile error there —
the one place the set is guarded.

Three **pseudo-sensors** dispatch inside `measure` rather than as actions: `"wait"`
(`mission_command_impl.cpp:1046-1056`, no sensor, no sidecar), `"gimbal"` (`:1166-1189`, positioning
only, no sidecar), and `"luxonis_camera"` (`:1182-1243`, HTTP start/stop/capture, sidecars written by
the Python side).

### Mission thread

`executeMissionThread` (`mission_orchestrator.cpp:340-673`):

1. `:330` load the mission file — **a second time**; `startMission` already parsed it at `:125-131`
   on the gRPC thread for validation. The two reads are not atomic. That validation also checks each
   `relocate` step's `map_file` **on PC2** with 1911 (list files in a PC2 directory) through
   `ISlamAdapter::map_file_exists`, and its `graph_file` locally (`:147-185`).
2. `:339-347` `startMission` on the state machine, phase → PREPARE.
3. `:363-396` kick off an **async thermal range switch** if the mission requests a range that differs
   from the camera's current one (`:381`).
4. `:398-411` re-initialise SLAM if needed.
5. `:413-449` build the `CommandRegistry` and `MissionContext`, create the queue dir, and call
   `measure->setMissionContext(mission_ctx)` (`:444-449`).
6. `:457-630` the step loop.
7. `:642` **`returnHomeAfterCancel`** — the operator-cancel wrap-up (see below); no-op on every other
   exit path.
8. `:654-666` registry reset → `stopLuxonisIfActive` → `mission_active_ = false` → `finalizeMission`.
   Step 7 sits before all four deliberately: it dispatches through the registry, the Luxonis
   recording continues through the drive, and the gRPC guards must keep seeing an active mission.

**The step loop is a step-type dispatch, not a phase machine.** Phase is a pure function of the
current step's action (`updatePhaseFromStepType`, `:900-923`): `STAND_UP`→PREPARE,
`RELOCATE`→RELOCATE, `NAVIGATE`→NAVIGATING, `MEASURE`→MEASURING,
`STAND_DOWN`/`PARK_TO_CHARGE`→FINISH. The sequence is whatever the mission file's step order says.

Guards evaluated per iteration, in order:

| # | Line | Condition | Effect |
|---|---|---|---|
| 1 | `:465-471` | skip latch set and step is MEASURE | `continue` — **skips the phase update**, so the phase stays NAVIGATING |
| 2 | `:463-464` | skip latch set and step is NAVIGATE | clear the latch |
| 3 | `:477-484` | `PARK_TO_CHARGE` and the last navigate failed | `continue` — never dock at the wrong place |
| 4–5 | `:486`, `:489` | — | update phase, execute step |
| 6 | `:521-531` | `EMERGENCY_STOP` | SLAM shutdown, CRITICAL_ERROR, break |
| 7 | `:534-539` | `CANCELLED` | set result, break — **no** CRITICAL_ERROR. The wrap-up then runs *after* the loop (`:642`): an operator cancel drives home before finalisation, a shutdown abort does not |
| 8 | `:542-569` | `FAILED_CRITICAL` | SLAM shutdown, CRITICAL_ERROR, break |
| 9 | `:573-584` | `SKIPPED` | set skip latch, record node, `continue` — **`required` is never consulted** |
| 10 | `:578-616` | `FAILED` | `required` → abort; else log and continue |

### The cancel wrap-up

`returnHomeAfterCancel` (`:664-848`) runs once, after the step loop, and returns immediately unless
the run is ending `CANCELLED` **via `cancelMission()`** — success, emergency stop, every failure
path and `abortMission()` all skip it.

It synthesizes a `NAVIGATE` step to `resolveHomeNode(current_mission_)` (the first relocate step's
`init_node_id`, else node 0) and runs it through `executeStep`, so `NavigateCommand` supplies node
validation, the pose gate, BFS, progress publishing and `RecoveryHandler` delegation — there is no
new navigation code. If that arrives and the mission declares a `park_to_charge`, a synthesized
`PARK_TO_CHARGE` follows.

Five preconditions skip the drive, each named in the log: an emergency stop is pending, the cancel
landed on a step that was already finishing (`STAND_DOWN`/`PARK_TO_CHARGE`, whose phase is FINISH),
no graph is loaded, no valid pose, or no node to path from. A skip is not a failure — the result
stays `CANCELLED`. Because the hop in flight may still be walking (`navigate_to`'s timeout is
client-side and tells SLAM nothing), a skip branch stops it with `slam_adapter_->shutdown()` —
the same API 1901 `requestCancel()` used to issue unconditionally, but idempotent on `initialized_`,
so `finalizeMission()`'s own shutdown does not fire a second one (Phase 5.1; before it, this path
fired 1901 twice).

The chain itself is not a method on the orchestrator: it is `resolveCancelSkipReason`
(`src/mission/mission_config.cpp:625`), a pure function of six plain values that lives beside
`resolveHomeNode` so it can be unit-tested without linking the SLAM adapter and the Unitree SDK.
`returnHomeAfterCancel` keeps the readings, the logging and the shutdown.

**`intended_result_` is never reassigned in the method.** That is the whole of the "always
CANCELLED" decision: a drive that fails critically lands in `CRITICAL_ERROR` while still reporting
`CANCELLED`, with the cause in `error_message`.

### The best-effort waypoint model

This is the single most important behaviour in the system and it is easy to misread from the mission
schema. `required` is read at **exactly one place**, `mission_orchestrator.cpp:595`, and only on a
`FAILED` result. An unreachable waypoint returns `SKIPPED`, which is handled at `:579-589` —
*before* the `required` check — so **`"required": true` on a navigate step does not abort the
mission**. `NavigateCommand` returns `SKIPPED` for an unknown target node
(`mission_command_impl.cpp:237`), when BFS finds no path (`:279`), and when recovery backtracked to a
known node (`:328`), with the rationale stated in the code at `:235-236`.

`MeasureCommand::execute` returns `SUCCESS` unconditionally (`:1383`) — its complete return set is
`EMERGENCY_STOP`, `CANCELLED`, `SUCCESS` — so sensor failures never fail a mission, and the
`required`-on-measure branch at `mission_orchestrator.cpp:592-594` is unreachable.

### Finalisation

`finalizeMission` (`:912-1016`): phase → FINISH (`:919`), SLAM shutdown (`:924`), two-step sit
(`:927-967`, skipped if the robot already sat), promote `DONE` to the charging outcome that
`ParkToChargeCommand` wrote directly (`:978-984`), set the result (`:987`), log skipped waypoints
(`:990-998`), re-read the top state and transition to IDLE (`:1008-1012`). The re-read is Phase 7:
an emergency stop landing during the blocking sit used to be erased by the IDLE transition.

**The `MISSION_COMPLETE__{run_id}` sentinel this section used to describe was deleted in Phase 3**
(`NAV_CONTRACT_ANSWERS.md` §L1 — the platform's upload glob is `*.meta.json` and never matched it).
The `.meta.json` sidecar is the only signal that a capture is ready.

The `DONE` promotion gate is `DONE` and only `DONE`. A cancelled run that drove home and then parked
successfully still reports `CANCELLED`, discarding the charging verdict — deliberate, since the
operator cancelled and that is the outcome of the run.

**SLAM is shut down exactly once per run, here.** Before Phase 5 an operator cancel shut it down
twice: once via `requestCancel()`'s API 1901 and again at `:921`.

---

## 7. Navigation, pathfinding, recovery

`src/navigation/`, `src/graph/`. `NavigationController` holds the only runtime copy of the pose graph
in `node_map_` (`navigation_controller.hpp:441`) under `graph_mutex_` (`:365`).

**The graph is loaded by the `relocate` step, not at startup.** `loadGraph`
(`navigation_controller.cpp:68-87`) has exactly one caller: `mission_command_impl.cpp:483`. There is
no `--graph` command-line flag; `main.cpp:87` says so explicitly.

### `navigateAlongPathSync` (`navigation_controller.cpp:242-472`)

A `while` loop over an index, not a `for`, because recovery can rewrite both the path and the index.
`current_path` is a **local mutable copy** (`:248`); the caller's vector is never updated.

Per-iteration checks, in order: emergency stop (`:281`) → cancel (`:289`) → pose validity (`:297`,
which **bypasses RecoveryHandler entirely** and returns `RECOVERY_FAILED` at `:312`) → hop
(`:327`) → arrival or `RecoveryHandler` delegation (`:329-409`).

**There is no path-level timeout.** The only time bound is the per-hop one inside `navigateToNode`.
Until Phase 8a the loop also opened with a "no-progress stuck detector" and a node-missing-from-graph
check, each with its own recovery call. Both were unreachable — the timer was reset after every hop
and every resume, so it could only measure the `on_node_reached` callback, and every path comes from
BFS over the same `node_map_`, which never yields a node missing from it — and 8a deleted them.

`nav_active_.store(false)` appears at **10 separate return points** with no RAII guard. Any new early
return that omits it wedges the destructor's busy-wait (`:51`) permanently. Phase 8c adds the guard.

### Hop classification (`navigateToNode`, `:384-454`)

| SLAM feedback | Extra condition | `HopResult` | Line |
|---|---|---|---|
| ARRIVED | distance < 0 (no pose) | `POSITION_LOST` | `:405-408` |
| ARRIVED | distance ≤ `node_arrival_tolerance_meters` | `ARRIVED` | `:410-412` |
| ARRIVED | distance > tolerance | `FALSE_ARRIVAL` | `:413-416` |
| INTERRUPTED (code 15) | pose valid / lost | `SLAM_FAILED` / `SLAM_INTERRUPTED` | `:417-427` |
| USER_INTERRUPTED (code 14) | pose valid / lost | `USER_INTERRUPTED` / `POSITION_LOST` | `:428-438` |
| anything else | pose valid / lost | `SLAM_FAILED` / `POSITION_LOST` | `:439-453` |

### Pathfinding

Three separate BFS traversals in `path_finder.cpp`: `findPathBFS(graph,start,goal)` (`:15-93`),
`reachableFrom` (`:95-131`), and `findPathBFS(…,excluded)` (`:137-223`). Only `reachableFrom` skips
neighbour ids that are absent from the map (`:120-122`); neither `findPathBFS` overload does.

**Directional orientation.** `getNodeForPathNavigation` (`navigation_controller.cpp:153-201`): the
**first and last** nodes of a path keep the orientation saved in the graph file (`:176`);
intermediate nodes get a yaw computed from the previous node via
`PathFinder::calculateDirectionQuaternion` (`path_finder.cpp:251-278`), which returns a **z-only**
quaternion `{0, 0, sin(yaw/2), cos(yaw/2)}` — discarding the node's saved roll and pitch. Below a
`1e-6f` displacement (`:261`) it returns identity, so a zero-length intermediate hop points north.

**Edge settings.** For `index ≥ 1` the edge `path[index-1]`–`path[index]` also sets the hop's 1102
`mode` and `speed` (`:172`, applied by `applyEdgeSettingsLocked` at `:220-236`): mode 3 on a blind
edge, the edge's own speed when it has one, otherwise the config defaults. `getNodeForHop` (`:204`)
does the same for the single-hop backtrack. The settings are a top-level `edge_settings` array in the
graph file, parsed and validated at every load (`include/graph/edge_settings.hpp`,
`graph_loader.cpp:96`) and held in `edge_settings_` under `graph_mutex_`. Design:
`docs/BLIND_EDGES_PLAN.md`.

### Recovery

`RecoveryHandler::handleFailure` (`recovery_handler.cpp:60-87`) looks up a per-`HopResult` policy
and corrects it with `sanitise` (`:68`, the rules at `:864`), runs the primary strategy (`:73`), and
runs the fallback **only** when the primary returned `RECOVERY_FAILED` and differs from it
(`:80-81`). Nine strategies are implemented, the eight at `:125-623` and `RE_RELOCATE` at `:673`
(`docs/RE_RELOCATE_PLAN.md`):

| Strategy | Impl | Terminal | Notes |
|---|---|---|---|
| `RETRY_HOP` | `:125-216` | no | backoff is **linear** `retry_backoff_sec*(attempt-1)` (`:146`), polled every 100 ms |
| `BACKTRACK_TO_LAST_CONFIRMED` | `:341-368` | yes | single hop |
| `BACKTRACK_TO_START` | `:370-409` | yes | BFS to `original_path[0]` |
| `BACKTRACK_THEN_RETRY` | `:497-522` | no | delegates to RETRY_HOP |
| `BACKTRACK_THEN_REPATH` | `:524-557` | no | attempt cap checked *before* committing to the backtrack |
| `BACKTRACK_THEN_RETURN_HOME` | `:559-606` | yes | `HOME_NODE_ID = 0` (`:20`) |
| `REPATH` | `:415-491` | no | **node-level** exclusion — every edge touching the failed node (`:432-437`) |
| `ABORT` | `:608-619` | yes | `cancel_navigation()` — 1901 (stop mapping, relocation and navigation) — for every reason, `SLAM_INTERRUPTED` included (`:615`); A2-W has no SLAM restart |
| `RE_RELOCATE` | `:670-855` | no | `LOCALISATION_LOST` and `POSITION_LOST` only, fallback always ABORT (`sanitise`, `:861`). 1901, wait for the legs to be still, 1804 from the localisation monitor's leg-odometry estimate through `RelocationProcedure`, then retry the hop. A loss on the retried hop is ABORT. `docs/RE_RELOCATE_PLAN.md` |

Policies load from `Config::getRecoveryPoliciesJson()` over a hardcoded `ABORT` default for all five
`HopResult` keys (`:678-687`), skipping `//` comment keys (`:700`) and swallowing per-key parse
errors (`:716-719`) — so a typo silently leaves that failure type on `ABORT`. The shipped config
(`navigation_config.json:107-131`) selects only `BACKTRACK_THEN_REPATH` and `ABORT`.

The recovery call has exactly one site, after a failed hop (`navigation_controller.cpp:427-462`). Until
Phase 8a its ~27-line resume block was duplicated verbatim at two more, both unreachable.

### Graph file format

Loader accepts a top-level `"graph"` array, or a legacy `"poses"` key (`graph_loader.cpp:67,74`;
the legacy branch auto-assigns sequential ids at `:80`). Node fields consumed by
`GraphNode::fromJson` (`graph_node.cpp:29-61`): `id`, `name`, `pose{x,y,z,q_x,q_y,q_z,q_w}`,
`neighbors`.

**`mode` and `speed` are not read from the file.** `fromJson` ends by overwriting both from config
(`:72-74`), and `toJson` never writes them — so a load/save round trip drops them. No node in any
shipped graph carries either key.

An optional identity header sits alongside `graph` (`graph_identity.hpp:48-62`): `graph_id`,
`graph_name`, `map_id`, `map_name`, `next_node_id`. `applyIdentity` (`:108-114`) never emits
placeholders — an unknown value leaves the existing key alone. `seedNextNodeId` (`:126-128`) takes
`max(recorded, max_existing_id + 1)`, so the counter never rewinds. The production writer is
`slam_pose.cpp:485-517`, atomically since 2026-11-11; `GraphLoader::saveGraphToFile` exists but is used only by tests.

`map_registry.hpp` resolves map identity header → registry → mint (`:230-267`), writing merge-only
under `flock` on a dedicated `maps.json.lock` file (`:153-165`) and landing via temp + `rename`
(`:181-189`). **That protocol is implemented three times in two languages** — here, in
`web_app/app.py:593-642`, and in `scripts/backfill_graph_identity.py:93-144` — all agreeing on the
lock filename by convention alone.

---

## 8. SLAM integration

`src/slam/slam_adapter_dds.cpp`. `SlamClient` derives from `unitree::robot::Client` with service
name `"slam_operate"` and `enableLease=false` (`:75`), API version `"1.0.0.1"` (`:19`), timeout 10 s
(`:76`).

### Registered API IDs — the complete set

| Constant | Value | Declared | Called from |
|---|---|---|---|
| `ROBOT_API_ID_STOP_NODE` | `1901` | `slam_adapter_dds.hpp:41` | `:134` (shutdown), `:396` (cancel_navigation) |
| | | | `cancel_navigation()`'s callers, after Phase 5: `NavigationController::requestAbort()` and `requestEmergencyStop()`, plus `RecoveryHandler`'s ABORT. **`requestCancel()` is no longer among them** — an operator cancel keeps its localisation so the robot can drive home |
| `ROBOT_API_ID_START_RELOCATION_PL` | `1804` | `:40` | `:261` (relocate) |
| `ROBOT_API_ID_POSE_NAV_PL` | `1102` | `:41` | `:314` (navigate_to) |

These same values are independently re-declared in `slam_pose.cpp:43-44`, `slam_mapper.cpp:46-48`
and `slam_tile_mapper.cpp:58-60` — four copies, no shared header.

### DDS topics

| Topic | Site | Consumed by |
|---|---|---|
| `rt/slam_info` | `:81`, QoS depth 1 | `handleSlamInfo` (`:532-604`) → pose atomics |
| `rt/slam_key_info` | `:92`, QoS depth 1 | `handleSlamKeyInfo` (`:606-703`) → arrival / failure reason |
| `rt/lf/sportmodestate` | `robot_state_controller.cpp:16` | `handleStateMessage` → `cachedState_` |
| `rt/dog_odom` | `slam_adapter_dds.cpp:922`, unless the localisation monitor is `off` | `handleDogOdom` (`:977`) → the monitor's inbox, decimated to 50 Hz |
| `rt/lf/sportmodestate` (second reader) | `:922`, same condition | `handleSportMode` (`:989`) → the monitor's gate, on change only |
| `rt/lf/bmsstate` | `:17` | `handleBmsMessage` → `primaryBattery_` |
| `rt/lf/secondary_bmsstate` | `:18` | `handleBmsMessage` → `secondaryBattery_` |

Both SLAM handlers run on the **DDS receive thread**. `handleSlamInfo` requires
`type == "pos_info"` with `data.currentPose` (`:565-578`) and stores seven pose floats relaxed
(`:589-595`) before publishing `last_pose_time_` and `has_pose_` with release semantics (`:598-599`).
A non-zero `errorCode` is not a pose update: a 503 (relocation stopped for good) clears `has_pose_`
and fails a hop in flight as `POSITION_LOST` (`:545-552`).
It `return`s silently on any missing field — a vendor key rename would simply stop pose updates.

`handleSlamKeyInfo` sets arrival only on `type == "task_result"` with `data.is_arrived == true`
(`:678-698`). On the A2-W, failure **is** signalled from this topic: a non-zero `errorCode` (3, 13,
14, 15) is classified by `slam::classifyKeyInfoError` (`include/slam/slam_codes.hpp`) and ends the
hop at once (`:633-673`). Anything else is discovered by timeout.

### Payload shapes (the contract with the closed vendor binary)

- **1804 relocate** — pose fields directly under `data`: `x,y,z,q_x,q_y,q_z,q_w,address` (`:189-197`).
- **1102 navigate** — pose nested under `data.targetPose`, plus `data.mode` and `data.speed` (`:277-285`).
- **1901 stop** (stop mapping, relocation and navigation) — literal `{"data": {}}` (`:129`).
- **1203 stop navigation, keep relocation** — literal `{"data": {}}`, sent when `navigate_to`
  gives up on a hop. 1901 and 1203 are registered on PC2's priority lane (`:24-25`) and sent on a
  dedicated stop client under `stop_mutex_` (`include/slam/slam_adapter_dds.hpp:168-178`), so an
  in-flight 1804 holding `client_mutex_` can't delay them. `stop_all_tasks()` (`slam_adapter_dds.cpp:698`) sends 1901
  for `ClearError` even while the adapter is shut down, on a short-lived client.

### Two load-bearing workarounds

1. **The code-15 preemption grace window.** `navigate_to` opens
   `preemption_grace_deadline_ms_ = now + PREEMPTION_GRACE_MS` (3000 ms, `slam_adapter_dds.hpp:62`)
   **before** issuing the goal (`slam_adapter_dds.cpp:366` before `:379`), and `handleSlamKeyInfo` suppresses SLAM-interrupt code 15
   inside that window (`:1078-1086`) as the *previous* goal's death rattle. Reversing the two
   statements reopens the bug.
2. **`is_arrived_` and `nav_fail_reason_` are reset *after* the 1102 call returns** (`:392-393`,
   rationale at `:388-390`) — the opposite of the obvious ordering, to avoid consuming an echo. It
   also absorbs the 15 that PC2 echoes after our own 1203 on a hop timeout.

The wait loop (`:331-365`) is a condition-variable wait with a 500 ms re-arm
(`wait_until(lock, min(deadline, now + 500ms))`). That re-arm is not a poll interval — it is the
**lost-wakeup backstop**, because `nav_cv_.notify_all()` is called without holding `nav_mutex_`
(`:419,551,647,654,662,669,697`).

### Recovery of last resort

None on the A2-W (decision D1). SLAM runs on PC2; nothing restarts it. Every ABORT, `EmergencyStop`
and `ClearError` sends 1901, and a wedged SLAM leaves the robot in CRITICAL_ERROR until an operator
sends `ClearError`.

### Pose freshness

Written at exactly one place (`:598`) — and cleared at once by a 503 (`:549`).
`has_valid_pose()` = `has_pose_ && !is_pose_stale(7000)` (`:511`) — **7000 ms is the operative
threshold**. `get_current_pose()` (`:492-508`) gates only on `has_pose_`, with **no staleness
check**. `get_pose_age_ms()` returns `UINT64_MAX` when there is no pose (`:515-517`) and clamps a
backwards wall-clock jump to 0 (`:522-525`).

Staleness maths uses `system_clock` (`:765-769`) while the preemption window uses `steady_clock`
(`:713-716`). The robot has no RTC.

### Relocation

The live relocation logic is **not** in the adapter. The adapter's `relocate()` issues 1804, sleeps
2 s (`slam_adapter_dds.cpp:300`) and returns, explicitly deferring the stability check to the caller
(`:303`). The attempts, the localisation monitor's verdict and the stability check are
`slam::RelocationProcedure` (`src/slam/relocation_procedure.cpp:52-126`, check at `:128`), shared
by the mission's relocate step and the `RE_RELOCATE` recovery strategy. Until the re-relocation work
they were inside `RelocateCommand`, linked into tests but never run; the procedure is SDK-free and
has its own suite, `test_relocation_procedure`.

`RelocateCommand::execute` (`mission_command_impl.cpp:458-605`): validate map/graph (`:460-476`) →
**load the graph** (`:481-489`) → publish the graph id (`:494`) → resolve `init_node_id` into a base
pose, falling back to origin with a warning (`:496-512`) → `max_angles =
clamp(getRelocateMaxAngles(), 1, 8)` (`:516-517`) → per angle, up to `MAX_ATTEMPTS_PER_ANGLE = 3`
attempts (`mission_command_impl.hpp:184`) via `tryRelocateAtAngle` (`mission_command_impl.cpp:419-456`),
which runs the procedure, rotating between angles (`:570`).

| Constant | Value | Site |
|---|---|---|
| attempts per angle | 3 | `mission_command_impl.hpp:184` |
| angle clamp ceiling | 8 | `:184` |
| **`relocate_max_angles` as shipped** | **1** | `navigation_config.json:82`, default `config.hpp:683` |
| yaw increment | 0.785398 rad | `mission_command_impl.hpp:186` |
| drift threshold | 0.2 m, **2-D on x/y only** | `relocation_procedure.hpp:66`, compared at `relocation_procedure.cpp:163-167` |
| staleness during stability | 2000 ms | `relocation_procedure.hpp:68` |
| drift tolerance | 2, **cumulative** — never reset on a good sample | `relocation_procedure.cpp:143,169-172`; `navigation_config.json:79` |
| stability duration | 10 s | `mission_command_impl.cpp:430-431`; `navigation_config.json:80` |
| settle after the API call | 2 s in the adapter **plus** 2 s in the procedure | `slam_adapter_dds.cpp:300`, `relocation_procedure.cpp:80` |
| inter-attempt delay | 1 s, flat | `relocation_procedure.cpp:73,120` |

With `relocate_max_angles: 1` the sweep tries **one orientation, three attempts**, and the rotation
block (`mission_command_impl.cpp:567-589`) is unreachable — `angle_index < max_angles - 1` is `0 < 0`.

Error code `509` on a 1804 call is annotated as "the scene at the start point does not match the map"
(`slam_adapter_dds.cpp:280`); `3104` is an API timeout (our request to SLAM timed out), treated as
fatal for relocate (`:256`) and logged only for 1901 (`:138`, `:574`).


### Localisation monitor

PC2 can lose track while it still publishes `errorCode 0` (`CLAUDE.md` SLAM quirk 7). The monitor
compares how far SLAM and leg odometry say the robot moved over sliding windows, never absolute
poses. Design and decisions: `docs/LOCALISATION_MONITOR_PLAN.md`; field fixtures and the executable
reference: `edge_navigation/test/fixtures/localisation_monitor/`.

```
rt/slam_info pos_info ─(sec/nanosec stamp)─┐
rt/dog_odom (1 kHz, kept at 50 Hz) ────────┼─► inbox ─► monitor thread ─► LocalisationMonitor
rt/lf/sportmodestate (mode, on change) ────┤            (20 Hz tick)        │ events, rows
relocate(): reset before 1804 ─────────────┤                                ├─► journal lines
1901 (shutdown, cancel_navigation,         │                                ├─► CSV per run
      stop_all_tasks): OFF ────────────────┘                                └─► enforce: latch + wake the hop
```

| Piece | Where | What |
|---|---|---|
| `LocalisationMonitor` | `include/slam/localisation_monitor.hpp`, `src/slam/localisation_monitor.cpp` | The algorithm. No SDK, threads or I/O; every clock is passed in. Pairs each SLAM pose with leg odometry interpolated at its stamp (`evaluate`, `:904`), runs `turn_3s`, `forward_speed_1s`, `distance_3s`, `position_30s`, `heading_30s` and (off) `height_30s` over trailing windows clipped at `t_live` (`metric`, `:766`), a hold timer per level, and the settle check 3 s after a reset (`settleCheck`, `:872`). LOST latches until the next reset, and snapshots the **anchor** for re-relocation (below). BLIND (`tick`, `:666`) and the gate on sport mode 3 restart the windows |
| `LocalisationMonitorHost` | `include/slam/localisation_monitor_host.hpp`, `src/slam/localisation_monitor_host.cpp` | The thread (`:78`), the inbox, the log lines, the CSV (`openCsv`, `:363`; pruning, `:414`), the published re-relocation estimate, and the **enforce latch**: set only in `enforce`, only for the current frame (`:330`), cleared by the next `requestReset()`, kept by `requestOff()` |
| `SlamAdapterDDS` | `slam_adapter_dds.cpp:922-1048` | Creates the host at `initialize()` (`:119`) unless the mode is `off`, stops it in `shutdown()` after the subscriptions (`:178`). Resets it right before every 1804, with the 1804's guess (`:235`), sends it OFF on every 1901 (`:594`, `:719`, and the stop in `shutdown()`), and forwards each `pos_info` with its PC2 stamp (`:908`) |

**Enforce.** The latch is `ISlamAdapter::localisation_lost()`. While it is set `has_valid_pose()` is
false, `navigate_to` refuses (`slam_adapter_dds.cpp:317`), `waitForHop` ends a hop in flight, paused
or not, with 1203 (`:455`, `:559`), `NavigationController::navigateToNode` refuses every hop as
`HopResult::LOCALISATION_LOST` (`navigation_controller.cpp:500`, mapping at `:582`), and
`RecoveryHandler` runs ABORT, or `RE_RELOCATE` when configured, and nothing else
(`recovery_handler.cpp:864`). The relocation procedure asks before and after the stability check and
fails the attempt (`relocation_procedure.cpp:93-95`);
the next attempt's 1804 resets the monitor. `NavigateCommand` names the LOST in `error_message`
(`:342`). Observe changes none of this: the latch is never set.

**What it cannot catch:** a relocation that starts in the wrong place but tracks consistently, drift
slower than the 30 s windows, a robot carried or pushed.

### Re-relocation (`RE_RELOCATE`)

A configurable recovery strategy for `LOCALISATION_LOST` and `POSITION_LOST`: relocate from where the
legs say the robot is, and carry on. Design and decisions: `docs/RE_RELOCATE_PLAN.md`. **Enabled in the
shipped config since 2026-11-25** for both policies (3 attempts, fallback ABORT); robot tests pending.

- **The estimate.** At a LOST, or a 503 (`LocalisationMonitorHost::requestPoseInvalidated`), the core
  freezes an **anchor**: the last row where SLAM and the legs agreed (the LOST check's hold start minus
  its window), or, when no row of the frame was ever confirmed, the guess sent with the last 1804.
  `LocalisationMonitor::estimate()` carries it forward by leg odometry, and reports the sport mode,
  a fall since the anchor and whether the legs are still. The host publishes it after every inbox
  drain, in every mode; `ISlamAdapter::relocation_estimate()` hands it out. In observe, every LOST
  logs the estimate it *would* have used.
- **Routing a loss at rest.** `ISlamAdapter::pending_loss()` is the latch, or a 503 /
  `mark_position_lost()` until the next 1804. The three gates let a pending loss through to
  `navigateToNode`, which refuses with that loss's `HopResult`, so `RecoveryHandler` decides:
  `NavigateCommand`'s 2 s gate (`mission_command_impl.cpp:258`), the path loop
  (`navigation_controller.cpp:351`), and the cancel wrap-up through `lossIsRecoverable()`.
- **The strategy** (`recovery_handler.cpp:673-858`): 1901, wait up to 5 s for the legs to be still,
  refuse unless sport mode is 3 and the robot hasn't fallen since the anchor, then
  `RelocationProcedure` from the estimate (3 attempts), then drive again to a node whose arrival
  postdates the anchor, then retry the hop. A loss on that hop is ABORT, and so is any refusal;
  `error_message` names why.

---

## 9. Robot and PTU control

`RobotStateController::initialize` (`robot_state_controller.cpp:34-150`) is a fixed sequence (A2-W):
subscribe `rt/lf/sportmodestate` → poll up to 30×100 ms for the first state → subscribe
`rt/lf/bmsstate` and `rt/lf/secondary_bmsstate` → poll up to 10×100 ms for battery → construct
`a2::SportClient`, `SetTimeout(20.0f)`, `Init()` → `SetAutoRecovery(0)` under `commandMutex_` (we
carry a PTU head payload) → `initialized_.store(true)` (`:128`). There is no `wheeled_sport`
service switch on the A2 (never ServiceSwitch `ai_sport`). `switchGait` is a no-op — PC2 sets sport
mode before every hop — and `verifyState(gait)` compares `SportModeState.mode` with
`expectedFsmModeForGait(gait)` (`include/robot/a2_body.hpp`).

**`SportClient` is not thread-safe and all calls must be serialised under `commandMutex_`** — 8 of
the 11 call sites honour that; the three construction/init calls at `:107-109` do not, and are safe
only by the release-store publication at `:127`.

`executeWithRetry` (`:402-443`) is the one genuinely exponential backoff in the system, and on the
A2-W it treats **only `0`** as success: `base_delay_ms * (1 << attempt)` (`:602`) → 2 s / 4 s / 8 s
with the shipped base of 2000
(`navigation_config.json:26`). It runs **inside** `commandMutex_`, so a retrying `standUp` can hold
the lock for tens of seconds. `StandUp`/`StandDown` get 4 retries rather than 3 (comment at
`:172-173`); the Go2-W reason, a ~12 s sport-service restart after a SLAM shutdown, is unverified on
the A2-W and the base delay is retuned on the robot.

**Body pitch** (`setBodyPitch` `:383`, `returnToWalk` `:433`) is the A2-W side of a measure step's
`body_tilt`. Euler (API 1007) moves the robot into posture mode (`A2_FSM_POSTURE`, 18), and
BalanceStand (API 1002) brings it back to default walk (3); both were verified on the robot on
2026-11-17, along with the fact that one ramp holds the pitch with nothing re-sent. A tilt from
outside posture mode sends BalanceStand and waits for mode 3, rather than sleeping, before ramping
Euler at 50 Hz over 1.5 s; an Euler sent while BalanceStand is still leaving posture mode is what
returned the intermittent `-1`. Retries (3 for a tilt, 5 back to walk, 1 s apart) go through
`resetToWalk` (`:495`): ramp to level if pitched, BalanceStand, wait for mode 3. Every SportClient
call takes `commandMutex_` per call, not across a ramp. Whether the robot is in posture mode is read
from the cached `SportModeState.mode`, never from a flag, so an e-stop that left it pitched can't
leave a stale one behind. `imu_state.rpy` on that topic is always zero on the A2-W and is not used.

Battery comes from the two A2-W BMS topics, each stored by `handleBmsMessage` (`:468-477`) under
`batteryMutex_`; `getBatteryState()` combines them with `combineBmsReadings` (`a2_body.hpp`): the
lower SOC of the batteries present and their summed current, a missing secondary meaning a single
battery. One live consumer, the status publisher (`status_publisher.cpp:322`).
`ParkToChargeCommand`'s battery-current check is commented out on the A2-W — an **INCOMPLETE
FEATURE** until the A2-W dock's charging signal is known — so every park reports `DONE_CHARGING`.

`PTU2Driver` (`src/hardware/ptu_driver.cpp`) speaks Modbus RTU over `/dev/pan_tilt` @ 115200, slave 1
(`ptu_driver.hpp:45-48`), with `modbus_rtu_set_serial_mode(RS232)` called **after** `modbus_connect`
(`:85`, order is load-bearing). Register map:

| Reg | Meaning | Site |
|---|---|---|
| 1 | serial number (`0xF000` year / `0x0FFF` num) | `:367,374-375` |
| 2 / 3 | hardware / software version | `:378` / `:389` |
| 5 | set-zero (write 1) | `:456` |
| 6 | speed (r/w) | `:327,345` |
| 7 / 8 | yaw / pitch target, centidegrees | `:139` / `:167` |
| 12 / 13 | yaw / pitch readback, centidegrees | `:279` / `:298` |
| 14 / 15 | yaw / pitch temperature, decidegrees C | `:418` / `:437` |

`move()` (`:177-265`) is **open loop**: it writes targets, reads current position and speed, computes
`seconds = max_delta / spd` (`:246`) and sleeps (`:253`). There is no arrival check. `GimbalSensor`
wraps it and `verifyPose` (`gimbal_sensor.cpp:128-190`) **never fails a measurement** — on readback
error it falls back to the commanded pose (`:131-139`), on timeout it logs and stores the measured
angles (`:160-166`), and `setPose` returns `Ok()` regardless (`:106`).

---

## 10. Sensors

`ISensor` (`include/sensors/sensor_interface.hpp:48-106`) is the only sensor abstraction: six pure
virtuals (`initialize`, `isReady`, `trigger`, `getType`, `getName`, `shutdown`) plus
`setOutputConfig` (default no-op, `:95`) and `producesDataFile` (default true, `:105`).

`sensor_interface_v2.hpp` is **not** a second interface generation — it is a 6-line umbrella
`#include` (`:17-22`) and says so at `:3`. Everything inherits `ISensor` from
`sensor_interface.hpp` directly.

`createDefaultSensorManager` (`sensor_manager.cpp:101-123`) registers six types in both real and mock
branches: `realsense`, `gimbal`, `microphone`, `sound_imager`, `luxonis_camera`, `thermal_camera`.

**Adding a sensor requires edits in three places, not two:** the class, the `registerSensor` call
(`sensor_manager.cpp:114-119`), **and an entry in `config/sensors.json`** — without the last,
`isValidSensorType` returns false (`config.cpp:332-340`) and `getSensorFileExtension` falls back to
`"bin"` (`:364`). `sensors.json:2` states this rule. Plus `CMakeLists.txt:154-160`.

`MeasureCommand::execute` (`mission_command_impl.cpp:994`) runs the entries through
`runMeasurements` (`:1003-1307`), then returns the robot to default walk if a `body_tilt` entry ran
(below). `runMeasurements` dispatches in this order: `wait` (`:1034`) → `body_tilt` (`:1050`) →
`thermal_camera` (`:1080`, **bypassing `SensorManager::trigger` entirely**) → generic prefix and
output config (`:1101`) → `gimbal` (`:1154`) → `luxonis_camera` (`:1182`) → the generic
`sensor_manager_->trigger()` path (`:1247`), which writes a sidecar only when `producesDataFile()`
(`:1271`).

**`body_tilt` is the body, not a sensor.** The entry calls `IRobotController::setBodyPitch(degrees)`
and then waits `body_tilt_settle_ms`; a failed tilt is recorded in the step summary and the
entries after it run untilted. Whenever an entry was tried, `execute` calls `returnToWalk()` on every
exit except `EMERGENCY_STOP` (D2), and turns its failure into `FAILED_CRITICAL`, the only way a
measure step ends a run. The orchestrator reports that as `RECOVERY_FAILED`, "robot not back in
default walk". See `docs/BODY_TILT_PLAN.md` and §9.

### Thermal camera

The most involved sensor. `openStream` records `current_xml_` first (`:98`), calls
`evo_irimager_usb_init` (`:102`), pushes radiation parameters (`:122`), forces a NUC and discards 80
frames (`:140-141`), then runs a warm-up loop requiring at least one good frame (`:145-155`).

Range switching is asynchronous: `reconfigureAsync` (`:196-247`) moves IDLE→WARMING under the lock,
the worker thread terminates and reopens off-lock (`:225-226`), and on failure falls back to the
config default range (`:237-247`). `beginCapture` (`:259-311`) blocks on that fence with a 60 s
budget (`:270-279`). **Self-heal reopens `current_xml_`** — the current range's XML, not the config
default (`:353-356`).

| Constant | Value | Meaning |
|---|---|---|
| `kSettleFrames` | 80 (`:35`) | frames discarded after a forced NUC |
| `kTriggerFlushFrames` | 8 (`:40`) | must be ≥ the XML's `buffer_queue_size` (5) or a stale queued frame is returned |
| `kGrabAttempts` | 60 (`:45`) | ~2 s of transient-error tolerance at 30 Hz |
| `kFlagWaitTimeout` | 6 s (`:51`) | shutter-flag settle; on expiry the frame is written anyway with `flag_state` recorded |
| `kReconfigWaitTimeout` | 60 s (`:56`) | how long `beginCapture` waits on an in-flight range switch |

Output is a single float32 TIFF where each pixel **is** degrees Celsius —
`t16.convertTo(celsius, CV_32F, 0.1, -100.0)` (`:437`), written at `:438`. Reload with
`IMREAD_UNCHANGED`.

Off-robot (`HAVE_LIBIRIMAGER` undefined, `:477-549`) the stub returns
`SensorError::NOT_SUPPORTED` with the literal substring `"built without libirimager"` from every
method, and `isReady()` is hard-coded `false` (`:520-522`). `MeasureCommand` short-circuits on
`isReady()` (`:907-911`), so a stub build logs "Thermal sensor not ready" and produces **no file and
no sidecar** — it cannot silently emit a plausible-looking capture.

Range selection: `thermal_config_xml` (`navigation_config.json:50`) sets the boot range; a mission
may override per-run via `thermal_range` (`mission_config.hpp:252`), resolved against the
`thermal_ranges` table (`navigation_config.json:57-61`). All four XMLs under `etc/` differ only in
`<temperature>` min/max and share `fov 29`, `framerate 32.0`, `buffer_queue_size 5`.

---

## 11. The artifact queue — the output contract

Everything the robot produces for the platform lands in one directory as a `<data file>` plus a
`<same stem>.meta.json` sidecar. `queue_base_dir` is
`/home/unitree/edge/edge_comms_agent/queue/pending` (`navigation_config.json:87`).

**Filename grammar is load-bearing:** `run_id + "__" + sensor_type + "__" + timestamp_ms`, built at
`mission_command_impl.cpp:1134-1136` (generic), `:905-906` (thermal, per burst frame) and
`vision_stack/edge_emitter.py:72` (Python). The three-part `__` split is how the agent parses it.
The sound imager depends on this from 400 lines away: it sends only the substring *after the last
`__`* as the device-side filename, because the device has a short-name limit
(`sound_imager_sensor.cpp:87-90`).

### Sidecar envelope (`MeasureCommand::writeSidecar`, `mission_command_impl.cpp:649-802`)

Always present: `run_id` (`:777`), `robot_id` (`:778`), `mission_id` (`:779`), `node_id` (`:789`),
`sensor_type` (`:809`), `timestamp_ms` (`:810`), `file_extension` (`:811`), `metadata`.

Emitted **only when non-empty** — never as a placeholder: `mission_name` (`:776-778`), `map_id`
(`:789-791`), `graph_id` (`:792-794`), `node_name` (`:796-800`), and `pose{x,y,z,qx,qy,qz,qw}`
(`:808-814`, only when SLAM has a pose).

Thermal `metadata` (`:834-862`) carries the capture stats plus `range_requested` (`:860`) and
`range_actual` (`:861`) — the pair exists so a consumer can detect a failed range switch, and they
are *meant* to differ in that case. The five burst keys `burst_id`, `burst_index`, `burst_count`,
`burst_interval_ms`, `capture_mode` are written **outside** the stats branch (`:877-882`) so a
degenerate capture still carries them, and are deliberately **strings** while the neighbouring stats
are numbers (`:872-876`) because the ingest `metadata` field is `map<string,string>`.

### Two writers, one directory

`edge_navigation/vision_stack/edge_emitter.py:78-114` writes the **same envelope and grammar into
the same directory** for luxonis artifacts. It differs from the C++ writer in three ways that
matter: it stringifies every metadata value (`:87`, `_as_str` at `:127-135`); it writes the data file
first then `os.replace` a `.tmp` sidecar (`:107-114`) whereas the C++ side uses a plain truncating
`ofstream` on the final path (`mission_command_impl.cpp:788-794`); and it refuses to emit when
`run_id` or `sensor_type` contains `__` (`:65-70`), a check the C++ side does not perform.

### Mission sentinel — none

There is no completion sentinel. `MissionOrchestrator::writeSentinel` wrote
`<queue_dir>/MISSION_COMPLETE__<run_id>` after the step loop ended; it was deleted in Phase 3
because the agent's upload glob is `*.meta.json` and never matched it (§L1). The sidecars are the
only signal.

---

## 12. Python vision stack

`edge_navigation/vision_stack/`. Two entry paths sharing one detector library.

**Deployed:** `edge_vision_stack.sh:32` → `inspection_server.py`. Note that `config = load_config(...)`
and `session = CameraSession(config)` run at **import** time (`:47-48`), not inside `main()`, so a
failure there kills the service at startup. Flask runs `threaded=True` on `INSPECTION_HOST:INSPECTION_PORT`
(`:99`), set to `127.0.0.1:9091` by the wrapper (`edge_vision_stack.sh:28-29`).

**CLI:** `main.py:268-560`, referenced by no systemd unit.

### HTTP API (the C++ ↔ Python boundary)

| Route | Handler | C++ caller |
|---|---|---|
| `GET /status` | `inspection_server.py:72-74` | `luxonis_camera_sensor.cpp:135-151` (optional, failure ignored) |
| `POST /inspection/start` | `:77-81` | `luxonis_camera_sensor.cpp:166` |
| `POST /inspection/stop` | `:84-87` | `:192` |
| `POST /capture` | `:90-94` | `:218` |

Context keys agree exactly on both sides: `run_id, mission_id, mission_name, robot_id, node_id,
map_id, graph_id, node_name, pose` (`inspection_server.py:55-68` vs
`luxonis_camera_sensor.cpp:27-51`), plus `roi`. `REQUIRED_CTX` is
`(run_id, mission_id, robot_id, node_id)` (`inspection_session.py:44`) → HTTP 400 if absent; the C++
side always sends all four and sends the other five only when non-empty. The C++ client treats HTTP
409 as success on both start (`:180-184`) and stop (`:200`).

**A timeout invariant nothing enforces:** `luxonis_request_timeout_sec` (45,
`navigation_config.json:104`) must exceed the Python `capture_timeout_sec` (default 30,
`inspection_session.py:90`), or the navigator sees a curl timeout instead of a clean 504.

### Session lifecycle

Two states, `STATE_IDLE` / `STATE_INSPECTING` (`inspection_session.py:39-40`). The worker loop
`_run` (`:275-316`) reads a frame, applies frame-skip, writes the raw video, calls
`system.process_frame`, feeds the alert manager and the violation exporter, and on a new
`ViolationRecord` writes a per-detection sidecar and emits a thumbnail (`:310-314`).

Detection dispatch (`core/system.py:101-153`) is a two-pass loop: it first collects
`get_shared_inference_requirements()` from every enabled detector and keeps the **lowest** `conf` per
key (`:119-124`), then runs each detector with a shared `frame_context` so **one YOLO forward pass is
reused** (`:125-142`). Per-detector exceptions are caught and printed (`:139-140`), never propagated.

`/capture` has two paths (`:219-244`): while INSPECTING it hands off via events and waits
`_capture_timeout_sec`; while IDLE it takes the lock and calls `oak_camera.capture_once` (`:241`),
which opens and closes its own `dai.Device` (`oak_camera.py:130-166`), discarding
`STILL_WARMUP_FRAMES = 9` at `STILL_COLD_FPS = 6` (`:30-31`) for 3A convergence.

Environment variables read: `INSPECTION_CONFIG`, `INSPECTION_HOST`, `INSPECTION_PORT`
(`inspection_server.py:43-45`) and `EDGE_PENDING_DIR` (`inspection_session.py:111`, falling back to
`config.get("edge_pending_dir")`).

---

## 13. Web app and operator UI

`edge_navigation/web_app/app.py`, Flask + Flask-SocketIO, `async_mode='threading'`,
`cors_allowed_origins=ALLOWED_ORIGINS` (`:62`), `0.0.0.0:5000` on the A2-W (`:1139`). No
authentication.

Module state: a **single process-global `_session` dict** (`:262`) driving the setup wizard, and
**one** running SLAM tool, `_tool` (a `ToolSession`, `web_app/tool_session.py`), under `_tool_lock`
(`:69`).

### The SLAM tools: `--json`, owned by the robot (2026-11-11)

`slam_tile_mapper` and `slam_pose` run with `--json`: one JSON event per line on stdout, their log
on stderr, one command per line on stdin (`tools/setup_programms/tool_protocol.hpp`; the tables are
in `edge_navigation/docs/setup_programms_README.md`). The pages show touch panels
(`static/js/tools.js`) instead of a terminal. Four rules:

- **The tool belongs to the robot, not to a browser tab.** A page disconnecting (a phone going to
  sleep) never stops it; any page that connects gets a `tool_state` snapshot and carries on.
- **Idle watchdog** (`_idle_watchdog`, `:246`): the tool is stopped only when **no page is open and
  nothing has happened, both for 30 s** — a command, a relocation in progress, or the robot moving
  ≥ 0.10 m or turning ≥ 5° (`tool_session.py`, `should_auto_stop`). It stops the way Finish does, so
  the work is kept (the mapper saves the tile in progress) and the wizard moves on; the next page
  is told why. Notices and errors raised while no page is open are replayed on connect.
- **Maintenance lease** (`_start_tool` `:138`, `_renew_maintenance` `:163`): taken before the tool
  starts, renewed every 10 s, released when it exits. An unreachable navigator locks nothing, as
  before; the renewal takes the lease as soon as it answers.
- **The wizard moves on the tool's `done` event**, not on its exit code (`_on_tool_exit`, `:182`).
  An exit without `done` is a crash: `step_error` with the last 20 log lines.

If the web app itself dies, the tool reads EOF on stdin, saves, sends 1901 and exits, and the
navigator's lease expires 30 s later.

### The wizard

`_session['step']` is an integer advanced by socket events and tool events:

| Step | Meaning | Advanced by |
|---|---|---|
| 1 | mapping — `slam_tile_mapper --json`; PC2 saves the tiles | `_spawn_mapper` (`:878`); its `done` → `_advance_to_stitching` (`:293`) |
| 2 | stitching — pull the tiles from PC2 (1931), `pcd_tile_stitcher.py` on the NX, push the map to PC2 (1935) | `_run_stitcher` (`:327`) → `_register_map` → `_reset_to_start` |
| 3 | repositioning | `start_pose_flow` (`:1026`) / `start_add_pose_flow` (`:1057`) |
| 4 | pose capture — `slam_pose --json` | `reposition_done` (`:949`), then `start_tool` (`:907`); its `done` with a poses file → step 5 (`_advance_to_done`, `:390`) |
| 5 | done | client redirects to `/graph` (`terminal.js:72-79`) |
| 6 | mission builder | `api_mission_post` (`:743`) |

Spawned processes: `[slam_tile_mapper, interface, pc2_tile_dir, <nx session dir>/anchors_session_<ts>.json, --json]`
(`:897`) and `[slam_pose, interface, stitched_pcd, poses_file, --registry-dir, map_registry_dir, --json]`
plus optional `--relocate-from <id>` (`:923-928`).

**Maps live on PC2 (A2-W).** `map_dir` (`/home/unitree/maps`) is a PC2 path, reached only through
`web_app/slam_files.py` — 1911 (list files in a PC2 directory), 1931 / 1935 (read / write a `.pcd`
on PC2 in 30 720-byte blocks, counted from 1) and 1913 (delete a file on PC2). The map list, the
"name taken" check and the pose- and mission-flow "map exists" checks all ask PC2; a failure names
PC2. Session JSONs, pulled tiles and the local stitched copy live on the NX under `session_dir`
(`/home/unitree/map_sessions/session_<ts>/`), and the registry under `map_registry_dir`
(`/home/unitree/map_registry/maps.json`). `slam_files.py` is unit-tested against a fake PC2
(`web_app/test_slam_files.py`).

**Every Flask route has a JS caller and every JS fetch URL has a route** — the cross-check is clean
in both directions. The one route not reached by `fetch()` is the occupancy PNG, loaded as an image
(`graph.js:641,663`; `maps.js:419,442`). All 19 socket events match in both directions.

### Write discipline

`_write_json_atomic` (`:395-411`) writes to `<name>.tmp` then `os.replace`. Used by `_register_map`
(`:388`) and `_write_graph_file` (`:441`) — the rationale is stated at `:396-399`: a truncating
`open()` on a robot that can lose power turns a 126-node pose file into a half-written one.
`api_mission_post` (`:536-537`) does **not** use it.

`_write_graph_file` (`:414-441`) merges rather than replaces: it drops `path` from the incoming body
(`:428`) and copies any key present on disk but absent from the body (`:436-439`). That is what keeps
`graph_id` and `next_node_id` alive when a stale browser tab saves.

`_register_map` (`:411-459`) takes `flock(LOCK_EX)` on `<map_registry_dir>/maps.json.lock` (on the NX), re-reads under the
lock, appends only if no entry has that `.pcd` **file name** (`:379-387`), and writes atomically.
Registry entries are keyed on the file name, so renaming a map on disk orphans its entry — the
docstring says so at `:349-351`.

### Operator JS

`graph.js` is the pose-graph editor: world is Y-up, SVG Y-down (`sx(n)=n.pose.x`, `sy(n)=-n.pose.y`,
`:60-61`), yaw extracted from the quaternion at `:63-66`, clicking two nodes toggles a bidirectional
edge (`:490-504`), and tapping an edge opens its settings — blind, speed, delete — written to the
file's `edge_settings` (`setEdgeSetting`, `:107`; hit-test `edgeAtTap`, `:537`). `maps.js` is its read-only twin plus a canvas JPEG export (`:297-405`).
`mission.js` builds and reconstructs mission JSON — `buildMissionJSON` (`:786-862`) emits
`stand_up` → `relocate` → (`navigate` + N × `measure`)* → `navigate(home)` → optional
`park_to_charge` → `stand_down`; `reconstructFromSteps` (`:152-215`) inverts it, treating the **last**
`navigate` as home (`:157-159,169-170`).

### Offline scripts

`scripts/pcd_to_occupancy.py` converts a stitched PCD to a ROS `map_server` grid: `OCCUPIED=0`,
`FREE=254`, `UNKNOWN=205` (`:84-86`), `origin` is the world coordinate of the **bottom-left** pixel
and row 0 is max-Y (`:176-200`). `--web-maps-dir` writes the `.png` + `.yaml` pair the web app serves
(`:392-398`). `app.py:500-520` reads only `resolution` and `origin` from that YAML.

`scripts/backfill_graph_identity.py` stamps `graph_id`/`graph_name`/`map_id`/`map_name`/`next_node_id`
onto pose graphs, matching the C++ writer's key set and document order exactly
(`graph_identity.hpp:109-113`). `scripts/backfill_mission_name.py` adds `mission_name` derived from
`path.stem`, inserted immediately after `mission_id` (`:59-65`). Both are **dry-run by default** and
require `--apply` (`:236-237`, `:90-91`), and neither ever overwrites a non-empty existing value.

---

## 14. Configuration

`edge_navigation/config/navigation_config.json`, loaded once into a mutex-guarded singleton
(`Config::instance()`, `config.cpp:17-20`). Keys that are actually read and materially affect
behaviour:

| Key | Value | Consumed at |
|---|---|---|
| `navigation_timeout_sec` | 30 | per-hop SLAM timeout and every recovery hop timeout — `navigation_controller.cpp:283-290,381`. It was also the no-progress stuck window until Phase 8a deleted that unreachable check |
| `node_arrival_tolerance_meters` | 0.7 | arrival verification — `navigation_controller.cpp:533` |
| `default_navigation_gait` | 0 | `mission_command_impl.cpp:48,102` |
| `default_navigation_mode` / `_speed` | 1 / 0.5 | set every node's `mode`/`speed` on load — `graph_node.cpp:59-60`; a hop over an edge with `edge_settings` overrides them (`navigation_controller.cpp:220-236`) |
| `robot_command_retry_base_delay_ms` | 2000 | `robot_state_controller.cpp:589-590,430` |
| `relocate_max_angles` | 1 | `mission_command_impl.cpp:516-517` |
| `relocate_stability_duration_sec` | 10 | `:430-431` |
| `relocate_stability_drift_tolerance` | 2, cumulative | `:432`; counted at `relocation_procedure.cpp:169-172` |
| `thermal_config_xml` | `/home/unitree/edge/etc/thermal_150-900.xml` | boot range — `config.cpp:224-228` |
| `thermal_ranges` | 3 entries | per-mission override — `config.cpp:235-246` |
| `thermal_warmup_frames` / `thermal_switch_warmup_frames` | 500 / 150 | asymmetric by design (comment at `:60`) |
| `thermal_burst_max_frames` / `_default_interval_ms` | 20 / 6000 | `mission_command_impl.cpp:852,849` |
| `luxonis_port` / `luxonis_request_timeout_sec` | 9091 / 45 | `luxonis_camera_sensor.cpp` |
| `queue_base_dir` | `/home/unitree/edge/edge_comms_agent/queue/pending` | `mission_orchestrator.cpp:417` |
| `robot_id` | absent — retired in Phase 7. `getRobotId()` returns `robot_name` (`"a2_w_despoinis"`), or `"unnamed-robot"` when that is absent or empty | sidecar + luxonis context |
| `recovery_policies` | 2 strategies in use; `LOCALISATION_LOST` is ABORT and nothing else applies | `recovery_handler.cpp:934-972` |
| `localisation_monitor` | `mode: observe`, the fixture limits, CSV in `/home/unitree/logs/localisation_monitor`, newest 200 kept | `slam::parseLocalisationMonitorConfig` (`localisation_monitor.cpp:147`), at every `SlamAdapterDDS::initialize()` (`slam_adapter_dds.cpp:922`) |
| `use_mock_sensors` | false | read via the generic `getValue<bool>`, not a dedicated getter — `robot_agent.cpp:689` |

`config/sensors.json` is the sensor-type registry — `isValidSensorType` (`config.cpp:332`) and
`getSensorFileExtension` (`:357`) both consult it, and `web_app/app.py:545-554` serves it to the
mission builder. It also contains a `"wait"` pseudo-entry that is registered nowhere (documented in
the file itself at `:47`).

> Fifteen config getters have zero callers, and several shipped keys are read by nothing. See
> DRIFT.md §6.

---

## 15. Threading model

| Thread | Created at | Runs |
|---|---|---|
| main | — | startup, then a 100 ms shutdown poll (`main.cpp:178-180`) |
| gRPC handler pool | `main.cpp:156` | all seven RPC handlers |
| status publisher | `status_publisher.cpp:50` | `publishLoop`, 1 Hz plus CV wakeups |
| mission | `mission_orchestrator.cpp:204` | one per run: the whole step loop, all commands, all recovery |
| DDS receive | SDK-owned | `handleSlamInfo`, `handleSlamKeyInfo`, `handleStateMessage`, `handleBatteryMessage`, and for the localisation monitor `handleDogOdom`, `handleSportMode` (copy and enqueue only) |
| localisation monitor | `localisation_monitor_host.cpp:78` | one per `SlamAdapterDDS::initialize()`, unless the mode is `off`: drains the inbox, 20 Hz liveness tick, log lines, CSV; in `enforce` sets the latch and wakes `navigate_to` |
| thermal reconfigure | `thermal_camera_sensor.cpp:212` | one per range switch |

**Recovery is synchronous on the mission thread** — no extra thread is created. That is why
`RecoveryHandler`'s `accumulated_excluded_edges_` and `repath_attempt_count_`
(`recovery_handler.hpp:352-353`) can be plain non-atomic members.

### Invariants that are enforced, and the ones held only by convention

- `graph_mutex_` guards `node_map_` and `graph_identity_` (nine call sites). But **`getNode` returns
  a raw pointer into the map after releasing the lock** (`navigation_controller.cpp:99-106`), and
  `recovery_handler.cpp:435-437` dereferences it unlocked. Safe today only because `loadGraph`
  runs on the same thread. `getNodeName` (`:85-89`) exists specifically to avoid this.
- `commandMutex_` serialises `SportClient` — and is **held across `executeWithRetry`'s sleeps**
  (`robot_state_controller.cpp:612`), and taken before `Config::mutex_` (`:595-596`), an unwritten
  lock order.
- `subscribers_mutex_` guards the subscriber map — and is **held across blocking `writer->Write`**
  (`status_publisher.cpp:368-388` → `navigator_service.cpp:269`). It is also the only thing
  serialising two threads onto a non-thread-safe `grpc::ServerWriter`.
- Lock order `subscribers_mutex_` → `StateMachine::mutex_` (`subscribe:69` → `buildStatus:78`).
  `publishLoop` avoids inversion only because `buildStatus` sits outside the lock at `:106`.
- `StateMachine::mutex_` is **non-recursive and held while the change callback runs** (`:343-347`).
- `reconfig_mutex_` guards the thermal reconfigure state and `current_range_` — but `current_xml_`,
  `initialized_`, `serial_` and the frame dimensions are written by the worker thread and read by the
  mission thread unguarded.
- `_pty_lock` guards `_ptys` at all eight access sites in `app.py`. `_session` is guarded by nothing.
- `_ms_lock` (`inspection_session.py:120`) guards `_last_ms`; `_frames_processed`, `_last_capture`
  and `state` are unsynchronised cross-thread.

### Ordering requirements with no runtime assertion

1. `ChannelFactory::Instance()->Init(0, iface)` (`robot_agent.cpp:73`) before any DDS component.
2. `Config::loadFromFile` before any graph load — `GraphNode::fromJson` reads config defaults
   (`graph_node.cpp:59-60`).
3. `createStatusPublisher` → `setStateChangeCallback` → `StatusPublisher::start`
   (`robot_agent.cpp:170,177-181,185`), enforced only by numbered comments.
4. `relocate` before any `navigate` — `NavigateCommand` checks `isGraphLoaded()`
   (`mission_command_impl.cpp:224-228`); nothing validates step order at parse time.
5. `loadGraph` before `setGraphId` (`:480` then `:491`).
6. `setMissionContext` before the first `measure` — otherwise `writeSidecar` returns false
   **silently** (`:650-652`) and the mission completes having written zero sidecars.
7. `resetSession()` before each `navigateAlongPathSync` (`navigation_controller.cpp:296`).
8. `preemption_grace_deadline_` store before the 1102 call (`slam_adapter_dds.cpp:366` before `:379`).
9. `is_arrived_` reset **after** the 1102 call returns (`:392-393`).
10. `modbus_rtu_set_serial_mode` after `modbus_connect` (`ptu_driver.cpp:75` then `:85`).
11. `command_registry_.reset()` before `finalizeMission` (`mission_orchestrator.cpp:636,643`).
12. Data file written before its sidecar (`edge_emitter.py:108-114`) — sidecar appearance is the
    agent's pickup trigger.

---

## 16. Tests

`edge_navigation/test/` builds fifteen gtest binaries covering 516 test cases, registered with ctest at
`test/CMakeLists.txt:407-421`. **All fifteen pass**, and `.github/workflows/ci.yml` runs them — with
`scripts/check_docs.sh` — on every PR and every push to `main`. The test project links no Unitree
SDK, gRPC or OpenCV, which is what makes it buildable on a hosted runner; `edge_navigator` itself
is not built in CI.

| Binary | Target | Production code linked |
|---|---|---|
| `test_result` | `test/CMakeLists.txt:147` | `errors.cpp` |
| `test_slam_codes` | `:158` | `slam/slam_codes.hpp` (header-only) |
| `test_nav_pause` | `:168` | `slam/nav_pause.hpp` (header-only) |
| `test_localisation_monitor` | `:180` | `localisation_monitor.cpp` and `localisation_monitor_host.cpp`: the ten PC2 fixtures against the reference's `expected.json` (first LOST, WARNs, maxima), the mechanics (unwrapping, hold timer, `t_live`, latch, BLIND, gate, pre-reset poses), the config parser against the shipped block, and the host (observe never latches, enforce latches once, a stale frame's LOST, the CSV and its pruning, 1 kHz decimation, the threaded run) |
| `test_maintenance_lease` | `:197` | `core/maintenance_lease.hpp` (header-only): the web app's maintenance lock |
| `test_tool_protocol` | `:207` | `tools/setup_programms/tool_protocol.hpp` (header-only): the mapping and pose tools' `--json` protocol |
| `test_robot_a2` | `:221` | `robot/a2_body.hpp` (header-only): FSM modes, the battery reading, the body pitch conversion and ramp |
| `test_path_finder` | `:231` | graph_node, graph_loader, path_finder, logger, errors, config |
| `test_graph_loader` | `:246` | as above + `graph_identity.hpp`, `map_registry.hpp` |
| `test_state_machine` | `:261` | `core/state_machine.cpp` |
| `test_sensors` | `:272` | `sensor_manager.cpp`, all six concrete sensors and `ptu_driver.cpp`; the thermal sensor is **always** its stub here |
| `test_relocation_procedure` | `:296` | `slam/relocation_procedure.cpp` on the recovery mocks' scriptable adapter and a fake clock: success, a rejected 1804 (509) retried, a drifting pose, a settle LOST skipping the stability check, e-stop and cancel (`stop_on_cancel` true for the relocate step, false for `RE_RELOCATE`) |
| `test_recovery_handler` | `:314` | `recovery_handler.cpp` and `relocation_procedure.cpp`, mocking only `INavigationAccessor` and `ISlamAdapter`. Includes `LOCALISATION_LOST`: ABORT by default and over any strategy but `RE_RELOCATE`, and RETRY_HOP stopping on it; and `RE_RELOCATE` on a fake clock: the retried hop, a suspect arrival driven again, the loop guard, every refusal (no estimate, sport mode, a fall, not still, no map, three failed 1804s), cancel and e-stop during the relocation, and the policy rule |
| `test_mission_orchestrator` | `:337` | the whole mission engine. The cancel wrap-up's pure decisions, the shipped config's `robot_id` fallback, and — through the Phase 8b seam — the orchestrator on a real mission thread: result arms, skip latch, park suppression, waypoint counters, the wrap-up's branches (a pending loss skips the drive home under ABORT and drives it under `RE_RELOCATE`), and the finalise e-stop fix. Also `MeasureCommand` itself, for `body_tilt`: the return to walk on success and cancel, none on e-stop, `FAILED_CRITICAL` when it fails |
| `test_navigation_controller` | `:360` | `navigation_controller.cpp` + `recovery_handler.cpp` against a scripted `ISlamAdapter` (`test/mocks/mock_mission_mocks.hpp`): the path walk, directional orientation, the three early exits, hop classification, ABORT and a REPATH resume, and the localisation monitor's latch: a refused hop, a stopped hop, ABORT over a configured REPATH. Re-relocation routing: a 503 or a latch at rest now reaches `RecoveryHandler`, a stale pose with no pending loss is decided at the gate as before, a latch at rest and a 503 mid-path re-relocated end to end, `lossIsRecoverable()` and the arrival clock |

**The orchestrator seam.** A protected `MissionOrchestrator` constructor takes an
`INavigationController` (`include/navigation/navigation_controller_interface.hpp`) instead of the
concrete controller and builds no `CommandRegistry`; `executeStep()` is virtual. A test subclass
scripts each step's `CommandResult`, so everything above the step boundary is real and nothing below
it runs. The mission commands themselves are linked but not exercised.

`test_sound_imager` (`test/CMakeLists.txt:386`) is a live-hardware driver with a `main()`,
deliberately not registered (`:398`). `test/integration/` contains only that file. Sensor tests never call
`GimbalSensor::initialize()` or record audio: on the robot those would move the PTU or open the
microphone.

These tests are **not built by the main project** — the test section in
`edge_navigation/CMakeLists.txt:257-271` is entirely commented out, including `enable_testing()`.
Graph fixtures come from `edge_navigation/test/graph_test_cases/` (`test/CMakeLists.txt:47-49`).

Six of the thirty `.cpp` files under `src/` are linked into no test target: `main.cpp`, the
gRPC boundary, `RobotAgent`, `RobotStateController` and the SLAM adapter — everything that touches
the SDK or gRPC.

---

## 17. Legacy tree

`edge_navigation_legacy/` was **deleted in Phase 7** (decision Q7), after `test/CMakeLists.txt` was
repointed at the byte-identical local fixtures. Git history is its archive. `DRIFT.md` and
`docs/archive/` still cite it by path as a record of what it said.

---

## Related documents

- [`../DRIFT.md`](../DRIFT.md) — every place the documentation and the code disagree, with both sides cited.
- [`SLAM_INTEGRATION.md`](SLAM_INTEGRATION.md), [`RECOVERY_STRATEGIES.md`](RECOVERY_STRATEGIES.md),
  [`THERMAL_SIDECAR_FORMAT.md`](THERMAL_SIDECAR_FORMAT.md), [`Mission_sentinel.md`](Mission_sentinel.md) —
  subsystem detail. Accuracy varies; DRIFT.md records where.
- [`../CLAUDE.md`](../CLAUDE.md) — build commands, code style, working rules.
