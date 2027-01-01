# humanagi-shim: the robot-side shim for today's agent

The shim lets a field robot that runs today's Edge Comms Agent use the new platform, without changing the agent's code (F-41; design: [`docs/designs/F-41-robot-shim.md`](../../docs/designs/F-41-robot-shim.md)).

- **To the agent,** it looks like the retired pilot gateway. It serves `navigation.v1` (`CommandChannel`, `UpdateStatus`) on `127.0.0.1` over TLS.
- **To `robot-link`,** it looks like a v1 robot. It dials `RobotLink.Connect` with the robot's client certificate and follows the robot rules R1–R11 ([`packages/proto/README.md`](../../packages/proto/README.md)).

Installing the shim on a robot, enrolling the robot and the cutover runbook belong to F-42.

## What works behind the shim

The same for the A2-W and the Go2-W.

| | Behind the shim |
| --- | --- |
| Dispatch, end mission, stop request, reset | Yes |
| Dispatch from the route planner (F-18a): signed delivery offers, files fetched from `ingest`, the map registry | Yes, with keys from enrollment (`seed-key` for development) and the folders `grant-dispatch-folders.sh` sets up |
| Pause, resume, skip POI, maintenance, manual runs from the platform | No: the agent cannot carry them |
| Paused, maintenance or a manual run started from the robot's own web app | Shown as navigating and not as a manual run |
| Pose | About every 5 s; map frame; map version unknown |
| Map identity (`graph_id`), the nav stack's error reason | No |
| Events | Mission started and finished, waypoint reached, error raised and cleared |
| Capture events | No |
| Uploads | No: captures stay queued on the robot's disk |
| Replay after an outage | Yes, from the shim's 24-hour event buffer |
| Revision covers the pose graph | For route dispatches (F-18a), yes: the mission names its graph file by a path carrying the graph's hash; otherwise only the mission file |

## Deliveries (F-18a)

Design: [`docs/designs/F-18a-mission-dispatch.md`](../../docs/designs/F-18a-mission-dispatch.md) §8; rule R12 in [`packages/proto/README.md`](../../packages/proto/README.md).

- `Hello` lists `FEATURE_DELIVERY_V1` and the signing key IDs the shim holds; `MapRegistry` (from `MAP_REGISTRY`) follows the inventory and is sent again when the file changes.
- A `DeliveryOffer` is verified over its manifest bytes as received, with the key its `key_id` names; files the shim does not hold are fetched with `Ingest.Fetch` (`INGEST_ADDR`) and checked by size and SHA-256; only then are they written: mission files into `MISSIONS_DIR`, graph files into `GRAPHS_DIR`, each under a temporary `.humanagi-tmp-…` name and renamed. The shim writes, renames and deletes only `humanagi-` files, and keeps the newest `SHIM_KEEP_MISSIONS` mission files and the graph files they name. Each delivery is answered once with `DeliveryAck`; a repeated offer gets the same answer.
- Keys come from the robot's enrollment answer (F-33's client, F-42's installer). For development: `python -m humanagi_shim seed-key <base64 raw public key>`.
- Folders: `scripts/grant-dispatch-folders.sh` (idempotent, `--check` reports only) gives `humanagi-shim` group write on the mission folder (group `humanagi-missions`, set-group-ID), creates `GRAPHS_DIR` (755, owned by `humanagi-shim`, outside the mode-700 state folder) and read access to the map registry. F-42's `install.sh` calls it.

## The agent's two configuration lines

In the agent's `agent.env` (`/home/unitree/edge/edge_comms_agent/agent.env`):

```text
API_GATEWAY_ADDR=127.0.0.1:50060
TLS_CA_CERT=/etc/humanagi-shim/loopback-ca.pem
```

To undo the change, restore the two old lines and restart the agent.

## Configuration

`KEY=VALUE` lines in `/etc/humanagi-shim/shim.env` (or the file named by `HUMANAGI_SHIM_CONFIG`). Environment variables override the file.

| Key | Default | Notes |
| --- | --- | --- |
| `ROBOT_LINK_ADDR` | required | `host:port` of `robot-link` |
| `ROBOT_LINK_SERVER_NAME` | the host of `ROBOT_LINK_ADDR` | the TLS name checked |
| `ROBOT_CERT_DIR` | `/etc/humanagi-shim/robot` | `cert.pem` (with the intermediate), `key.pem`, `root.pem` |
| `ROBOT_MODEL_CODE` | required | `GO2-W` or `A2-W` |
| `LOOPBACK_ADDR` | `127.0.0.1:50060` | any host other than `127.0.0.1` is refused |
| `INGEST_ADDR` | the host of `ROBOT_LINK_ADDR`, port 8444 | F-18a: where `Ingest.Fetch` is called |
| `GRAPHS_DIR` | `/var/lib/humanagi-graphs` | F-18a: delivered graph files; fixed on the platform side, do not change it on a robot |
| `SHIM_KEEP_MISSIONS` | `20` | F-18a: delivered mission files kept |
| `MAP_REGISTRY` | `/home/unitree/map_registry/maps.json` | F-18a: the robot's map registry, read only |
| `LOOPBACK_CERT_DIR` | `/etc/humanagi-shim` | `loopback-ca.pem`, `loopback-server.pem`, `loopback-server.key` |
| `MISSIONS_DIR` | `/home/unitree/missions` | the agent's `SYNC_MISSIONS_DIR` |
| `QUEUE_DIR` | `/var/edge-comms/queue` | the agent's `UPLOAD_QUEUE_DIR` |
| `DISK_FLOOR_BYTES` | `5368709120` (5 GiB) | below it, `shim.disk_low` is logged |
| `STATE_DB` | `/var/lib/humanagi-shim/state.db` | |
| `LOG_LEVEL` | `INFO` | |

`HUMANAGI_SHIM_HOOKS_FILE` and `HUMANAGI_SHIM_BOOT_ID` are for tests only. They are refused with the production `ROBOT_CERT_DIR`.

## Running

```bash
python -m humanagi_shim run
```

## Log events

JSON lines on stdout, one event each. They never contain the robot secret, a private key or the agent's API key.

| Event | Fields beyond `service` and `robot_id` |
| --- | --- |
| `shim.started`, `shim.stopping` | `version`, `boot_id` |
| `shim.pin_set`, `shim.pin_mismatch` | none |
| `agent.connected`, `agent.disconnected` | `agent_version` |
| `link.connected`, `link.dropped` | `reason` |
| `link.unknown_body` | `field` |
| `command.answered` | `command_id`, `verb`, `state`, `reject_reason`, `run_id` |
| `delivery.answered` | `delivery_id`, `state`, `reason` (F-18a) |
| `agent.sync_ignored` | `kind` |
| `shim.disk_low` | `free_bytes`, `pending_bytes` |
| `shim.error` | `where`, `error` |

## Development

```bash
uv sync
uv run python generate.py          # v1 code (packages/proto/python) and the legacy stubs into _gen/
uv run ruff check && uv run ruff format --check
uv run mypy src tests
uv run pytest
```

For one of the robots' Python versions, use a separate environment, for example `UV_PROJECT_ENVIRONMENT=.venv-3.8 uv run --python 3.8 pytest`.

`tests/fixtures/edge-comms-agent/` is the agent's own code, copied unchanged (see its `FIXTURE.md`).
