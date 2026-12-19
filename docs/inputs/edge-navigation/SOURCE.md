# Edge navigation stack: source of these files

These files are reference material copied unchanged from the team's robot-side navigation repository. Do not edit them here: change them in the source repository and copy them again.

- **Repository:** `github.com/Human-AGI/go2w_edge_navigation` (private, no licence file: internal company code)
- **Branch:** `a2w_edge_navigation` (the A2-W port; the Go2-W stays on its own branch)
- **Commit:** `75c45caaac13c19a5fc878ad988086162533c410` (2026-12-03, "Navigation tuning")
- **Copied:** 2026-12-16

## What this repository is

It is the robot's **navigation stack** (`edge_navigator`, C++), which runs on the A2-W's NX dock. It does the following:
- runs mission files over a pose graph;
- drives Unitree's closed-source `unitree_slam` on PC2 through Unitree SDK2 over DDS;
- triggers the sensors;
- writes each capture into the upload queue of the **separate Edge Comms Agent**.

It is **not** the Edge Comms Agent (input 1). That agent is in `../edge-comms-agent/`, copied from `Human-AGI/humanagi-platform`, which also holds the existing gateway and console that `NAV_CONTRACT_ANSWERS.md` cites.

## Files

| File | Source path | Why it is here |
| --- | --- | --- |
| `proto/robot_navigator.proto` | `proto/robot_navigator.proto` | The gRPC contract `robot.navigator.v1` (`RobotNavigator`): missions, status stream, errors. The nav stack serves it; the Edge Comms Agent is its client. F-06 maps it into the `Envelope` body (ADR-0029) |
| `NAV_CONTRACT_ANSWERS.md` | `NAV_CONTRACT_ANSWERS.md` | The platform team's answers on everything crossing the robot ↔ platform boundary: mission delivery, control path, identity, sidecars, status stream, errors |
| `docs/ARCHITECTURE.md` | `docs/ARCHITECTURE.md` | The nav stack's component map |
| `docs/PROVISIONING.md` | `docs/PROVISIONING.md` | What each machine needs; the source of `../robots/versions.md` |
| `docs/THERMAL_SIDECAR_FORMAT.md` | `docs/THERMAL_SIDECAR_FORMAT.md` | The capture sidecar format: per-capture metadata that the upload manifest (F-12) builds on |
| `docs/MANUAL_RUN_PLATFORM_NOTE.md` | `docs/MANUAL_RUN_PLATFORM_NOTE.md` | What a manual run (no map) means for the platform |

## Not copied

- **Unitree SDK2:** a public third-party project (`unitreerobotics/unitree_sdk2`). It is referenced by name in `../robots/versions.md`, not copied.
- **Sensor material:** the Sorama L642V+ and Optris documents, the sensor drivers and the mission format are in `../sensors/` (input 7, copied 2026-12-18; see its `SOURCE.md`).
- **Site data:** `missions/*.json` and `poses/*.json` are real production missions and pose graphs. They are candidates for inputs 5 and 9 once checked for customer-identifying details.
- **The company presentation, source code, tests and web app.**
