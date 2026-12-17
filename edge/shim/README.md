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
| Pause, resume, skip POI, maintenance, manual runs from the platform | No: the agent cannot carry them |
| Paused, maintenance or a manual run started from the robot's own web app | Shown as navigating and not as a manual run |
| Pose | About every 5 s; map frame; map version unknown |
| Map identity (`graph_id`), the nav stack's error reason | No |
| Events | Mission started and finished, waypoint reached, error raised and cleared |
| Capture events | No |
| Uploads | No: captures stay queued on the robot's disk |
| Replay after an outage | Yes, from the shim's 24-hour event buffer |
| Revision covers the pose graph | No: only the mission file |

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
