# Edge Comms Agent: source of these files (inputs 1 and 2)

Reference material copied unchanged from the team's existing platform repository. Do not edit it here: change it in the source repository and copy it again.

- **Repository:** `github.com/Human-AGI/humanagi-platform` (private, no licence file: internal company code). Its README calls it `go2w_data_server`.
- **Branch and commit:** `main`, `9ab8e6fc3638414f6d0670f567e8567a29881a73` (2026-11-11, "Thermal worker feature")
- **Copied:** 2026-12-16

## What it is

The Edge Comms Agent is a Python service on the robot's edge computer. On the A2-W that is the NX dock; on the Go2-W it is the Go2 dock. It sits between the navigation stack and the existing platform:
- **Nav stack side:** a client of the nav stack's `RobotNavigator` (`robot.navigator.v1`) on loopback. It reads its status stream and passes commands on.
- **Platform side:** it dials the API Gateway and keeps one stream open: `navigation.v1.NavigationService.CommandChannel`. A `Hello` goes up first, then status and command results; commands and mission syncs come down. It also pushes `UpdateStatus` and uploads captures in chunks to the ingest worker (`ingest.v1.DataUploadService`).
- **Legacy:** an inbound server the platform could dial (`platform_server.py`) is off by default (`PLATFORM_SERVER_ENABLED`). The robot opens the connection in the current setup, as rule 1 requires. `NAV_CONTRACT_ANSWERS.md` in `../edge-navigation/` predates this and describes the inbound path.

**Field status (ADR-0029's question):** two robots run this agent today against the existing pilot platform: the Go2-W (`HGI-Go2W`) and the A2-W (`HGI-A2W`). See `docs/ROBOT_ONBOARDING.md`.

## Files

| Path | Source path | Notes |
| --- | --- | --- |
| `proto/navigation_service.proto` | `edge_comms_agent/proto/` | `navigation.v1`: `CommandChannel` (`RobotMessage` with `Hello`, `CommandResult`, `SyncFile` and `SyncDone` up; `PlatformCommand` with start, cancel, emergency stop, clear error and sync down) and `UpdateStatus` (`NavigationStatus`) |
| `proto/ingest.proto` | `edge_comms_agent/proto/` | `ingest.v1.DataUploadService.UploadSensorDataStream`: bidirectional chunk stream, SHA-256 per chunk, a file checksum on the final chunk, and an ack per chunk |
| `proto/mission_sync.proto` | `edge_comms_agent/proto/` | `mission.sync.v1.MissionSync`: the robot streams its mission and pose-graph files up (pull-only) |
| `proto/robot_navigator.proto` | `edge_comms_agent/proto/` | The agent's copy of the nav stack's contract. **It is older** (416 lines) than the nav stack's own copy in `../edge-navigation/proto/` (760 lines). The nav stack's copy is the current contract |
| `agent/`, `main.py` | `edge_comms_agent/` | The agent's source: command channel, commands, status bridge and journal, mission files and sync, upload worker and queue monitor, state database, configuration |
| `tests/` | `edge_comms_agent/tests/` | The agent's tests |
| `edge_comms_agent.service`, `install.sh`, `generate_proto.sh`, `requirements*.txt` | `edge_comms_agent/` | Install and build |
| `docs/PROTO_API_REFERENCE.md` | `docs/api/` | The message reference the protos follow |
| `docs/EDGE_CHANGES_GRAPH.md` | `docs/api/` | Graph and map identity on captures (`map_id`, `graph_id`, `node_name`) |
| `docs/ROBOT_ONBOARDING.md` | `docs/` | Per-robot values and how a robot is put on the platform: robot ID, robot secret pinned on first contact, a shared API key and a shared TLS certificate set |

## Not copied

- **`agent.env`:** it holds what looks like a real shared API key. The same value also appears in the platform repository's `docker-compose.dev.yml`, `mock-robot/mock_robot.py` and `docs/Security_Fixes.md`. The keys it reads are visible in `agent/config.py`.
- **`generated/`:** code generated from the protos.
- **The rest of the platform** (API Gateway, ingest worker, console). Copy those parts if a design needs them.
