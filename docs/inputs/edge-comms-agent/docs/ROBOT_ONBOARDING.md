# Robot onboarding: putting a robot on the platform

How to put a robot on the platform by installing the Edge Comms Agent on it. Written for the
**A2-W** (`a2_w_despoinis`, NX dock), the second robot after the Go2-W. The steps are the same for any
later robot; only the values in §1 change.

The A2-W port (edge repo branch `a2w_edge_navigation`, `docs/A2W_PORT_DESIGN.md`) left the gRPC
contract, proto, sidecars and upload paths unchanged. The agent needs no code change for it; only
its configuration changes.

---

## 1. Per-robot values

| | Go2-W | A2-W |
|---|---|---|
| Agent host | Go2 dock, `192.168.123.18` | NX dock, `192.168.123.164` (interface `br0`) |
| OS / Python | Ubuntu 20.04, Python 3.8 | Ubuntu 22.04 (JetPack 6), Python 3.10 |
| `ROBOT_ID` (agent.env) | `HGI-Go2W` | `HGI-A2W` |
| Thermal camera serial | 26042110 | 26072035 (the platform stores it and never uses it) |

Everything else is shared by all robots: the platform host `192.168.123.203`, the API key, and the
TLS cert set (`ca.crt`, `edge.crt`, `edge.key`). What is NOT shared is each robot's own **robot
secret** (`/etc/edge-comms/robot_secret`), which `install.sh` generates on the robot.

**Several robots at once, no per-robot platform setup.** The agent opens a command channel to the
gateway (`API_GATEWAY_ADDR`, `:50060`) and gets its commands down it, so the platform needs no robot
IP. The first connection under a `ROBOT_ID` pins that robot's secret; later connections must present
the same one. A robot with no open command channel shows **offline** and its commands fail at once
(503) — they are never queued. See `docs/architecture/MULTI_ROBOT_PLAN.md`.

## 2. Platform host (`192.168.123.203`)

Nothing per robot. The platform must run a multi-robot release (phase 2 or later): it publishes
`:50060` for robots and needs no robot address. Upgrades: `./scripts/update.sh` (pull + `up -d`;
never `down -v`, see CLAUDE.md "Data Safety"). **Upgrade every robot's agent before the platform**
(§7) — a phase-2 platform refuses agents that send no robot secret.

## 3. On the robot (NX)

Prerequisites, from the edge repo's `docs/PROVISIONING.md`: `python3-venv` installed, and
`edge_navigator.service` running and serving on loopback (`ss -ltn | grep 127.0.0.1:50052`).

1. **Copy the agent from this repo**, not from the Go2-W:
   `rsync -a --exclude venv --exclude '__pycache__' --exclude 'generated/*.py' edge_comms_agent/ unitree@192.168.123.164:/home/unitree/edge/edge_comms_agent/`.
   If a Go2-W venv does get copied over, `install.sh` now detects that it was built for another
   Python and rebuilds it.
2. **TLS material.** Put the pilot's `ca.crt`, `edge.crt` and `edge.key` in `/etc/edge-comms/`
   (the same files as on the Go2-W). Check:
   - `openssl verify -CAfile /etc/edge-comms/ca.crt /etc/edge-comms/edge.crt` prints `OK`;
   - `openssl x509 -in /etc/edge-comms/edge.crt -noout -ext subjectAltName` lists `DNS:edge-comms-agent`;
   - the `ca.crt` fingerprint (`openssl x509 -noout -fingerprint -in ca.crt`) matches the pilot's
     `config/tls/ca.crt`.
3. **Install:** `cd /home/unitree/edge/edge_comms_agent && sudo bash install.sh`. It needs PyPI for
   the venv. On an offline NX, first download the wheels on any machine with
   `pip download --only-binary=:all: --platform manylinux_2_17_aarch64 --python-version 3.10 -r requirements.txt -d wheels/`,
   copy them over, then run `python3 -m venv venv && venv/bin/pip install --no-index -f wheels/ -r requirements.txt && sudo bash install.sh --skip-venv`.
   There should be no warning about `edge_navigator`. `install.sh` also creates
   `/etc/edge-comms/robot_secret` **only if it is absent** (mode 600, owned by the service user), so
   re-running it keeps the robot's identity. Never copy that file to another robot.
   If the secret is lost or regenerated, an operator must use **Reset identity** on the robot's
   control panel (under **Advanced settings**) before the robot is accepted again.
4. **agent.env** (`/home/unitree/edge/edge_comms_agent/agent.env`):
   - `ROBOT_ID=HGI-A2W`
   - `ROBOT_API_KEY` and `GATEWAY_API_KEY` are the pilot's `PLATFORM_API_KEY`, the same as on the Go2-W
   - `INGEST_GRPC_ADDR=192.168.123.203:50051`, `API_GATEWAY_ADDR=192.168.123.203:50060`
   - leave the paths, `NAV_GRPC_ADDR=127.0.0.1:50052`, `COMMAND_CHANNEL_ENABLED=true`,
     `PLATFORM_SERVER_ENABLED=false` and `ROBOT_SECRET_FILE=/etc/edge-comms/robot_secret` as they are.
     The nav stack writes captures to `/home/unitree/edge/edge_comms_agent/queue/pending`
     (`queue_base_dir` in `navigation_config.json`).
5. **Start:** `sudo systemctl start edge_comms_agent && journalctl -u edge_comms_agent -f`. Expect:
   - `CommandChannel: connected to 192.168.123.203:50060 as HGI-A2W`
   - `StatusBridge: gateway link up — UpdateStatus accepted by 192.168.123.203:50060`
   - `CommandChannel: mission sync sent N file(s)` — the gateway syncs the robot's missions each time
     its channel opens. It proves the platform → robot leg over the robot's own connection.
   - An `UNAUTHENTICATED … different secret than the one pinned` error means this `ROBOT_ID` is
     already pinned to another secret: either a reinstall (use **Reset identity**) or a second
     device using the same `ROBOT_ID` (fix the ID — never reset in that case).
6. **Console:** the robot's card shows `online`; its control panel, under **Advanced settings**, shows `Robot identity: pinned …`.

## 4. Checks with the robot held or wheels free

These cover only the agent and platform side; the A2-W's own motion tests are in its design doc
§7. Run them from the Operator Console.

| # | Action | Expected |
|---|---|---|
| 1 | Open the Fleet page | An `HGI-A2W` card with the A2-W picture, **online**, showing battery. The "coming soon" placeholder is gone |
| 2 | Start a short A2-W mission | The run appears; the state goes PREPARING → RELOCALIZING → … |
| 3 | E-stop mid-hop | EMERGENCY_STOP in the console; the nav log shows 1901 |
| 4 | Start while E-stopped | Refused |
| 5 | ClearError | Back to IDLE |
| 6 | Start, then Cancel | IDLE, run cancelled |
| 7 | After a mission that measured something | The files leave `queue/pending/` for `queue/done/` on IDLE. A thermal job carries `metadata->>'serial' = '26072035'` |
| 8 | Wi-Fi out of range during a mission | The files stay in `pending/` (`Gateway unreachable … leaving … queued`) and upload on the next IDLE in range |

Check 7 needs a sensor that is ready. Until the A2-W sensor update, measure steps are skipped, so
there is nothing to upload. The local run (§5) covered the upload path.

**Missions in the console.** Each robot's sync lands in its own folder (`missions_store/robots/<name>/`)
and the console lists only that robot's missions. A robot that has never synced shows the
pre-multi-robot history (the legacy flat folder) until its first sync, which happens as soon as its
command channel opens.

## 5. What was verified locally (2026-11-03)

The agent ran on Python 3.10.12 against a fake RobotNavigator and the dev stack's real gateway,
ingest worker and thermal worker. Dev images were two months old, so this also proved compatibility
with an ingest build that predates the graph-ID fields. The gateway dialed the agent through a
Docker host IP that isn't in the cert's SAN, with `TLS_SERVER_NAME_OVERRIDE=edge-comms-agent`:

- status upload, and the gateway auto-sync dialing the agent over TLS;
- StartMission, EmergencyStop, a refused start while E-stopped, ClearError and CancelMission, all
  forwarded to the nav server;
- an A2-W thermal capture (serial 26072035, range M20-100, `ambient_temp_C: null`) uploaded on IDLE,
  ingested, and processed by the thermal worker;
- with ingest stopped, the capture stayed queued and uploaded after reconnect without spending its
  retry budget;
- the same dial without the override failed with a TLS `Peer name` error, and a wrong `x-api-key`
  was rejected (`UNAUTHENTICATED`);
- the pinned `grpcio`/`grpcio-tools` 1.59.3 and `protobuf` 4.25.3 have cp310 aarch64 wheels.

## 6. Known gaps (future work)

- **First use is trusted.** Identity pinning proves a robot is the same one that first connected
  under its name; anyone with the shared API key can still claim a *new* name. That is accepted
  (C6): the shared key keeps strangers out, the secret stops robots impersonating each other.
- **Robot model on the wire.** `robots.model` is always `'unknown'`. The console infers the
  model from the robot name (`services/operator-console/src/robotModel.ts`).
- **Bare mission names.** A `mission_file` without a path that already ends in `.json` resolves
  to `<name>.json.json` (`edge_comms_agent/agent/mission_store.py`). The console always sends
  `/home/unitree/missions/<file>.json`, so real use is unaffected.

## 7. Runbooks (multi-robot phase 2)

**Upgrade order.** Update every connected robot's agent first, then the platform. A phase-2 agent
works against a phase-1 platform (the extra identity headers are ignored); a phase-2 platform
refuses an agent that sends no secret (`robot_agent_outdated` alert). A refused agent's uploads
fail transport-side and land in `queue/failed/`, which it requeues on every scan — nothing is lost,
they upload once the agent is updated.

**Reinstalled robot (new secret).** It is refused with a `robot_identity_mismatch` alert. Confirm
it really is the same robot (not a second device with a copied `ROBOT_ID`), then click **Reset
identity** on its control panel (operator role; audited). Its next connection pins the new secret.
Reset removes only the pin, never data.

**Adding the Go2-W (or any retired robot) back.**
1. Update its agent from this repo and run `install.sh` (it creates the robot secret).
2. Set `ROBOT_ID` to the robot's **existing** name — `SELECT name FROM robots;` on the platform —
   so its history stays attached (e.g. `HGI-Go2W`).
3. If that name was pinned before (`SELECT robot_name FROM robot_credentials;`), use **Reset
   identity** first.
4. Start it. Then move anything in `queue/failed/` back to `queue/pending/` to re-upload files that
   were refused while it ran an older agent.

**Rolling the platform back.**
- To phase 1: pin the phase-1 image tags and `up -d`. `robot_credentials` is ignored; phase-2 agents
  still send the shared key, so they are accepted.
- To before multi-robot: the old gateway can only dial a robot. Set `PLATFORM_SERVER_ENABLED=true` on
  that robot's agent and the old `ROBOT_GRPC_ADDR` / `TLS_SERVER_NAME_OVERRIDE` in `.env`. **Copy
  `missions_store` out first**: an old gateway replaces the flat mission folder on every robot connect.

