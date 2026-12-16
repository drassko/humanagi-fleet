# gRPC API Reference - Robot Navigator Protocol

This document provides comprehensive documentation for the gRPC API contract between the Go2-W robot navigation system and the HumanAGI Inspection Platform.

---

## Overview

The robot communicates with the platform using gRPC. The robot's **Edge Comms Agent** acts as the client; platform services act as service providers.

**Proto File**: `robot_navigator.proto` (located in this directory)

**API Versioning**: Semver on proto packages (`robot_navigator.v1`) — NFR-18. See [Versioning Strategy](#versioning-strategy) below.

---

## Architecture Context

The platform has **two separate gRPC channels** (PDF section 1.9.3):

| Channel | Path | Protocol | Purpose |
|---------|------|----------|---------|
| **Control** | Console → API Gateway → Edge Comms Agent | gRPC/TLS 1.3 (unary + server-stream) | Mission commands, status streaming |
| **Data Upload** | Edge Comms Agent → **Ingest Worker** | gRPC/TLS 1.3 (client-stream) | Chunked protobuf inspection data |
| **Heartbeat** | Edge Comms Agent → API Gateway | gRPC server-stream | Robot liveness, connectivity indicator |

**Key distinction**: Data uploads go directly to the **Ingest Worker** (not the API Gateway). The control channel and data channel are separate gRPC connections to separate services.

### Robot Perspective (Edge Comms Agent)

The Edge Comms Agent calls these RPCs:
- **Status stream**: Report navigation state and mission progress to API Gateway
- **Data upload**: Upload sensor data chunks to Ingest Worker
- **Heartbeat**: Keep-alive pings to API Gateway

### Server Perspective

- **API Gateway**: Receives mission commands from Operator Console, proxies `StartMission` / `CancelMission` / `EmergencyStop` to Edge Comms Agent, relays status stream to WebSocket
- **Ingest Worker**: Receives chunked sensor data uploads, validates, stores

**Note**: The platform dispatches missions to robots via gRPC but **never controls robot internals** (motors, sensors, navigation stack). The Edge Comms Agent is the sole bridge to the robot's isolated ROS 2 network.

---

## Service Definitions

### NavigationService

**Purpose**: Receive navigation status updates from the robot, and carry the
platform's commands to it over a robot-initiated stream.

```protobuf
service NavigationService {
    // Send navigation status update to server
    rpc UpdateStatus(NavigationStatus) returns (StatusResponse);

    // Robot-initiated command channel (multi-robot). See below.
    rpc CommandChannel(stream RobotMessage) returns (stream PlatformCommand);
}
```

**Usage Pattern**:
```
Robot (autonomous navigation) → UpdateStatus() → API Gateway (logs status, relays to WebSocket)
                                                      ↓
                                               StatusResponse (ack)
```

#### CommandChannel (multi-robot, `docs/architecture/MULTI_ROBOT_PLAN.md` §5.1)

The Edge Comms Agent opens one `CommandChannel` stream to the gateway (`:50060`, same
TLS and `x-api-key` as `UpdateStatus`) and keeps it open. The gateway needs no robot
IP: it sends each robot's commands down that robot's own stream.

```
Agent  ── RobotMessage{hello{robot_id, agent_version}} ──▶ Gateway   (first message, within 5 s)
Agent  ◀── response headers ──────────────────────────────  Gateway   (Hello accepted)
Agent  ◀── PlatformCommand{request_id, start_mission|cancel_mission|emergency_stop|clear_error} ──
Agent  ── RobotMessage{command_result{request_id, success, error_message, run_id}} ──▶
Agent  ◀── PlatformCommand{request_id, sync_missions} ──
Agent  ── RobotMessage{sync_file{request_id, mission.sync.v1.SyncedFile}} × N ──▶
Agent  ── RobotMessage{sync_done{request_id, file_count, error_message}} ──▶
```

| Rule | Behaviour |
|------|-----------|
| Identity | Metadata `x-api-key` + `x-robot-id` + `x-robot-secret` (≥ 32 chars, the robot's own secret) on this stream, on `UpdateStatus` and on ingest uploads. First use pins `sha256(secret)` per robot name; a different secret → `UNAUTHENTICATED` + `robot_identity_mismatch` alert; no secret (old agent) → `UNAUTHENTICATED` + `robot_agent_outdated` alert; identity store down → `UNAVAILABLE`. `hello.robot_id`, `NavigationStatus.robot_id` and every chunk's `robot_id` must equal `x-robot-id` (else `PERMISSION_DENIED` / chunk NACK). A wrong secret is refused before registration, so it can never replace the real robot's stream |
| Correlation | Every answer echoes the command's `request_id` (UUID). Answers for unknown ids (late, after a timeout) are ignored |
| Timeout | 10 s per command (`COMMAND_TIMEOUT_MS`), 60 s per sync. A timed-out command is reported to the operator (504 "no answer") and **never retried** |
| Offline | A robot with no open stream → 503 immediately. Commands are **never queued** |
| Stream close | Pending requests on that stream fail at once (502) |
| Never execute late | Every command carries the gateway's `issued_at_ms` and a `ttl_ms` (operator timeout − 2 s = 8 s). The gateway also sends a `tick` on accept and every 5 s. The agent estimates the clock offset as the max of `issued_at_ms − local monotonic receive time` (least-delayed sample, 100 ppm drift allowance) and **refuses** a command that arrived more than `ttl_ms` late (`success=false`, `expired: …`), so bytes parked in TCP buffers by a Wi-Fi drop never run after the operator was told "no answer". `emergency_stop` is exempt (stopping is always executed); `sync_missions` has no TTL. No clock synchronisation is assumed |
| Reconnect | A newer stream for the same `robot_id` replaces the older one (ABORTED). >3 replacements in 60 s raises a `robot_connection_flapping` alert (two agents sharing one `ROBOT_ID`) |
| Refusal | `success=false` → 502 with the robot's `error_message` |
| Sync failure | `sync_done.error_message` non-empty → files received for that request are discarded; the store is unchanged |
| Keepalive | Both sides ping every 10 s (20 s timeout), permitted without data; max message 32 MiB (pose files are single messages) |

The agent reconnects with exponential backoff (1 s → 30 s, ±50 % jitter). Its legacy inbound
`RobotNavigator`/`MissionSync` server on `:50051` is off by default (`PLATFORM_SERVER_ENABLED=false`);
enable it only when rolling the platform back to a pre-multi-robot image, which can only dial robots.

---

### DataUploadService — Chunked Streaming (Selected)

**Decision**: Option 2 (chunked client-streaming gRPC) — selected per PDF ADR-003.

**Key design choices**:
- 1 MB chunks (default)
- SHA-256 checksum per chunk
- Ingest Worker ACKs each chunk individually
- Edge Comms Agent removes chunks from local queue only after ACK
- On Wi-Fi loss: upload pauses, resumes from last ACK'd chunk on reconnect
- Full-run checksum sent in final chunk, verified by Ingest Worker

```protobuf
message SensorDataChunk {
    // Header fields — robot MUST repeat on every chunk
    string run_id          = 1;    // UUID — generated by nav stack at StartMission
    string robot_id        = 2;    // Human-readable identifier, e.g. "go2w-001" — used as S3 path prefix and DB lookup key
    string mission_id      = 3;    // Human-readable identifier, e.g. "factory-inspection-v2" — used as DB lookup key
    int32  node_id         = 4;
    Pose   pose            = 5;
    int64  timestamp_ms    = 6;    // Unix timestamp in milliseconds (UTC)
    string sensor_type     = 7;    // Open set — see "Sensor dispositions" below
    string file_extension  = 8;    // "jpg", "wav", etc.
    map<string, string> metadata = 9;

    // Chunk payload — present on every chunk
    bytes  chunk_data     = 10;
    int32  chunk_index    = 11;    // Sequential position (0-based)
    string chunk_checksum = 12;    // SHA-256 hex of this chunk's data
    bool   is_final       = 13;    // True for last chunk
    string run_checksum   = 14;    // SHA-256 hex of full file — set on final chunk only (informational; not verified server-side)

    // Optional identity carried from the meta sidecar. Empty means "no opinion",
    // never a placeholder — the ingest worker stores an absent value as NULL and
    // an absent key never causes a rejection.
    string mission_name   = 15;    // Operator-facing mission name — see EDGE_CHANGES.md §2.1
    string map_id         = 16;    // See EDGE_CHANGES_GRAPH.md §2.2
    string graph_id       = 17;    // See EDGE_CHANGES_GRAPH.md §2.2
    string node_name      = 18;    // Node's name at capture time; "" for an unnamed node
}

message ChunkAck {
    int32  chunk_index   = 1;      // Index of the acknowledged chunk
    bool   success       = 2;
    string error_message = 3;      // Populated on failure
}

service DataUploadService {
    // Bidirectional streaming: Edge Comms Agent sends chunks, Ingest Worker ACKs each one
    rpc UploadSensorDataStream(stream SensorDataChunk) returns (stream ChunkAck);
}
```

**Field types**: `run_id` is the only UUID field (format validated by the Ingest Worker). `robot_id` and `mission_id` are human-readable string identifiers passed through as-is and used as name-based lookup keys in TimescaleDB. The Ingest Worker validates only `run_id` as a UUID; `robot_id` and `mission_id` are accepted as arbitrary non-empty strings.

**Implicit registration**: The Ingest Worker creates stub robot and mission rows on first encounter using `ON CONFLICT (name) DO NOTHING`. Neither field requires pre-registration in the database.

**Sensor dispositions**: `sensor_type` is an **open set**. The Ingest Worker
accepts any non-empty value, stores the blob, and writes a `processing_jobs` row
for every upload. What differs is whether that row is queued for a worker:

| `sensor_type` | Disposition |
|---|---|
| `thermal_camera`, `thermal` (legacy alias) | → `thermal_analysis` |
| `microphone` | → `audio_analysis` |
| `sound_imager` | → `sound_image_analysis` |
| `luxonis_camera` | store only — production inspection camera, no CV routine yet |
| `realsense` | store only — test camera, no CV routine yet |
| anything unlisted | store only, plus a `WARN` log |

A store-only row is written with `job_type='store_only'`, `status='stored'`, and
the full sidecar context (`node_id`, `pose`, `metadata`, `map_id`, `graph_id`,
`node_name`). Workers poll `status='pending'`, so the row is inert until a
pipeline exists, at which point the backlog is activated with a single statement.

Store-only is a deliberate disposition, not a gap. Do **not** route a store-only
sensor to an existing `job_type` before its worker does real work: `camera-worker`
is currently a stub that marks jobs completed without reading the image, which
would make an unprocessed backlog indistinguishable from real results.

`gimbal` and `wait` are mission-orchestration entries in the robot's sensor file,
not file producers — they never reach ingest.

**Header repetition**: All header fields (`run_id` through `metadata`) must be sent on **every** chunk, not only the first. This allows the Ingest Worker to correctly re-initialise state if a new stream is opened mid-upload after a connection drop.

**Resume semantics**: The Ingest Worker persists each ACK to the `upload_chunks` table. If the connection drops, the Edge Comms Agent opens a new stream and resumes from the chunk after the last acknowledged `chunk_index`. Duplicate chunks with matching checksums are silently re-ACK'd.

For the `upload_chunks` table schema, see `../architecture/DATA_STORAGE.md`.

---

## Message Definitions

### NavigationStatus

**Purpose**: Comprehensive navigation state sent from robot to server.

```protobuf
message NavigationStatus {
    string robot_id = 1;              // Robot identifier
    State state = 2;                  // Current navigation state
    string state_description = 3;     // Human-readable state description

    // Mission context
    string mission_id = 4;            // Mission identifier
    string run_id = 5;                // Unique run instance (UUID)
    int32 current_node = 6;           // Current graph node ID
    int32 target_node = 7;            // Target node ID (if navigating)

    // Robot pose (position and orientation)
    Pose current_pose = 8;            // Current robot pose

    // Mission progress
    repeated int32 completed_nodes = 9;    // Nodes visited in this mission
    repeated int32 remaining_path = 10;    // Remaining nodes in path

    // Timing
    int64 timestamp = 11;             // Unix timestamp (milliseconds)

    // Error information
    string error_message = 12;        // Error description (if state = ERROR)
    repeated string allowed_actions = 13;  // Valid actions in current state

    // ... 14–20: battery, mission progress, mission_name, mission_result ...

    int64 age_ms = 21;                // How long this update waited on the robot (ms)
}
```

`age_ms` (tag 21) lets a status replayed after an outage be dated correctly. The
agent journals updates on disk while the gateway is unreachable and replays them on
reconnect; the gateway uses *received − age_ms* as the event time for the run's
`started_at` / `completed_at`. It is an age, not a timestamp, because the robot
measures it on its own monotonic clock — an unsynchronised robot clock cannot skew
it. An update older than 30 s is recorded into run history only: it is not broadcast
to the console or written as the robot's live status. `0` (an older agent) means
"now", so old and new agents and gateways interoperate in any upgrade order.

---

### RobotStatus (nav stack → Edge Comms Agent)

**Purpose**: The nav stack's own status message (`robot_navigator.proto`), consumed
by the Edge Comms Agent and translated into `NavigationStatus` above. Only the
optional identity fields are reproduced here; see `docs/api/robot_navigator.proto`
for the full message.

```protobuf
message RobotStatus {
    // ... state, mission, pose, battery fields ...

    // Optional — a nav build that predates either field simply sends nothing,
    // and the agent reads both with getattr so it works against either generation.
    string mission_name = 8;       // Operator-facing mission name — see EDGE_CHANGES.md §2.1
    string graph_id     = 9;       // Pose graph being navigated, verbatim from the
                                   //   graph file header — see EDGE_CHANGES_GRAPH.md §2.3
}
```

`graph_id` is currently logged by the Edge Comms Agent's status bridge but is
deliberately **not** forwarded into `NavigationStatus` — there is no consumer yet.

`mission_result` (tag 5) is **level-triggered**: the nav stack sets it when a
mission finishes and holds it until the next `StartMission`. The Edge Comms Agent
forwards it into `NavigationStatus.mission_result` (tag 20), and the API Gateway
uses it to write the run's terminal status.

It commonly arrives with **no run identity attached**. The nav stack sets the
result and clears `run_id`/`mission_id` microseconds apart on one thread, and its
publisher reads state after waking on a condition variable — so the intermediate
state is never observable and the frame we receive is post-clear. The gateway
therefore attributes the outcome to the robot's single `in_progress` run, which is
unambiguous because `StartMission` is only legal from `IDLE`.

Note the asymmetry: after `ClearError` the nav stack keeps *both* the failed
`mission_result` and the run identity, so the failure path carries more context
than the success path. Both are handled.

---

### State Enum

```protobuf
enum State {
    IDLE = 0;                // No mission active, robot sitting
    PREPARING = 1;           // Loading mission, standing robot
    RELOCALIZING = 2;        // Localizing in map
    NAVIGATING = 3;          // Moving to waypoint
    MEASURING = 4;           // Executing sensors at waypoint
    FINISHING = 5;           // Completing mission (charging, shutdown)
    ERROR = 6;               // Error occurred, manual recovery needed
    EMERGENCY_STOP = 7;      // Emergency stop active
}
```

| State | Description | Duration | Data Uploads? |
|-------|-------------|----------|---------------|
| `IDLE` | No mission running, SLAM off, robot sitting | Indefinite | No |
| `PREPARING` | Loading mission, standing robot, preparing SLAM | 5-10 sec | No |
| `RELOCALIZING` | Localizing robot in map | 12-15 sec | No |
| `NAVIGATING` | Moving to next waypoint via graph navigation | 10-60 sec | No |
| `MEASURING` | Triggering sensors at current waypoint | 5-30 sec | **YES** |
| `FINISHING` | Returning home, charging, shutdown SLAM, sit robot | 30-120 sec | No (may flush queue) |
| `ERROR` | Critical error occurred, manual recovery required | Indefinite | No |
| `EMERGENCY_STOP` | Emergency stop engaged, motors disabled | Indefinite | No |

---

### Pose Message

```protobuf
message Pose {
    double x = 1;      // X position in meters
    double y = 2;      // Y position in meters
    double z = 3;      // Z position in meters
    double qx = 4;     // Quaternion X component
    double qy = 5;     // Quaternion Y component
    double qz = 6;     // Quaternion Z component
    double qw = 7;     // Quaternion W component
}
```

**Coordinate System**: Origin defined by SLAM map initialization. Right-handed coordinate system. Units: meters.

---

### StatusResponse

```protobuf
message StatusResponse {
    bool success = 1;           // True if status logged successfully
    string message = 2;         // Optional message from server
    int64 server_timestamp = 3; // Server-side timestamp of receipt (Unix ms)
}
```

---

## Error Handling

### gRPC Status Codes

| Code | Name | When Used |
|------|------|-----------|
| `OK` (0) | Success | Request processed successfully |
| `INVALID_ARGUMENT` (3) | Validation Error | Invalid request data (missing fields, bad format, checksum mismatch) |
| `ALREADY_EXISTS` (6) | Duplicate | Duplicate chunk already ACK'd |
| `RESOURCE_EXHAUSTED` (8) | Quota Exceeded | Storage quota exceeded, too many requests |
| `FAILED_PRECONDITION` (9) | State Error | Invalid state for operation |
| `INTERNAL` (13) | Server Error | Unexpected server error |
| `UNAVAILABLE` (14) | Service Down | Server temporarily unavailable |

### Retry Strategy (Edge Comms Agent)

**Idempotent RPCs** (safe to retry):
- `UpdateStatus()` — can be retried indefinitely
- `UploadSensorDataStream()` — resume-safe via chunk-level ACK; retry from last ACK'd chunk

```typescript
// Exponential backoff with jitter (TypeScript example)
const maxRetries = 3;
const baseDelay = 1000;  // ms
const maxDelay = 60000;  // ms

for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
        const response = await stub.updateStatus(status);
        break;  // Success
    } catch (err) {
        if (isTransientError(err)) {
            const delay = Math.min(baseDelay * Math.pow(2, attempt) + Math.random() * 1000, maxDelay);
            await sleep(delay);
        } else {
            logError(err);
            break;  // Permanent error, don't retry
        }
    }
}
```

---

## Security

**MVP**: API key + TLS 1.3 on all gRPC and HTTPS endpoints (PDF section 1.10.2).

- All gRPC connections use TLS 1.3 (NFR-9)
- Edge Comms Agent includes API key in gRPC metadata header `x-api-key`
- API Gateway validates key and writes audit log entry for every mission command
- Operator identity logged with every action (operator_id, action, target, timestamp)

**Growth phase** (not MVP): JWT + RBAC (Operator, Analyst, Admin, Engineer roles), LDAP/local identity provider, per-robot access control.

**Future**: mTLS between internal services.

```typescript
// Edge Comms Agent: API key in gRPC metadata
const metadata = new grpc.Metadata();
metadata.add('x-api-key', process.env.ROBOT_API_KEY);
const response = await stub.updateStatus(statusUpdate, metadata);
```

```typescript
// API Gateway: validate API key (Fastify middleware)
fastify.addHook('preHandler', async (request, reply) => {
    const apiKey = request.headers['x-api-key'];
    if (apiKey !== process.env.API_KEY) {
        reply.code(401).send({ error: 'Invalid API key' });
    }
});
```

---

## Versioning Strategy

**Decision**: Semver on proto packages — NFR-18 (PDF section 1.14.1).

```protobuf
syntax = "proto3";
package robot_navigator.v1;
```

**Rules**:
- **Patch** (v1.0.x): Bug fixes, new optional fields — backward compatible, no stub regeneration required
- **Minor** (v1.x.0): New optional RPCs or message fields — backward compatible, regenerate stubs
- **Major** (vX.0.0): Breaking changes (removed fields, changed types) — create `robot_navigator_v2.proto`, support both versions during transition

**Sync strategy**: Proto file is shared with `go2w_edge_navigation`. Manual copy to start; git submodule or package registry for production.

---

## Monitoring and Observability

**Server-Side Metrics** (Grafana / Prometheus via ADR-010):
- `grpc_requests_total{method, status}` — Total RPC calls
- `grpc_request_duration_seconds{method}` — Request latency histogram
- `data_uploads_total{sensor_type}` — Total uploads by sensor type
- `data_upload_bytes_total{sensor_type}` — Total bytes uploaded
- `upload_chunks_total{status}` — Chunk ACK/failure counts
- `active_robots` — Number of robots seen in last minute (from heartbeat)

**Logging**:
- Log all status updates with full context (run_id, node_id, robot_id)
- Log upload events (chunk received, chunk ACK'd, upload complete/failed)
- Log all mission commands to `audit_log` table
- Use structured logging (JSON) for easy parsing

---

## References

- **Proto File**: `robot_navigator.proto` (in this directory)
- **Ingest Worker upload design**: `../architecture/DATA_STORAGE.md` → `upload_chunks` table
- **Sensor Data Formats**: `../context/SENSOR_DATA_FORMATS.md`
- **Mission Flow**: `../context/MISSION_FLOW.md`
- **Design Patterns**: `../patterns/DESIGN_PATTERNS.md`
- **Target Architecture**: [`../System-Architecture-Design.pdf`](../System-Architecture-Design.pdf) §1.9, §1.10
