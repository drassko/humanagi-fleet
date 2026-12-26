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
| `src/include/graph/graph_identity.hpp` | `edge_navigation/include/graph/graph_identity.hpp` | How the robot reads a graph file's identity keys (`map_id`, `graph_id`, names, `next_node_id`), and that absent keys are accepted; F-15a generates files without null header fields (copied 2026-12-26) |
| `src/include/graph/edge_settings.hpp` | `edge_navigation/include/graph/edge_settings.hpp` | How the robot reads `edge_settings` (`blind`, `speed`, both directions); F-15a compiles speed zones into it (copied 2026-12-26) |
| `src/tools/setup_programms/slam_pose.cpp` | `edge_navigation/tools/setup_programms/slam_pose.cpp` | The robot's own graph writer: nlohmann `dump(4)`, keys sorted; the platform's generated files follow it (copied 2026-12-26) |
| `src/web_app/write_graph_file.py` | `edge_navigation/web_app/app.py`, lines 805–832 | The robot web app's `_write_graph_file`, an excerpt: it keeps the top-level keys the editor never sent (copied 2026-12-26) |
| `src/src/navigation/path_finder.cpp` | `edge_navigation/src/navigation/path_finder.cpp` | Path finding over the graph's neighbour lists; the graph file has no field for an edge's direction or cost, so F-15a keeps those for planning only (copied 2026-12-26) |
| `src/src/navigation/recovery_handler.cpp` | `edge_navigation/src/navigation/recovery_handler.cpp` | Recovery returns the robot to `HOME_NODE_ID = 0`, its recovery home (copied 2026-12-26) |
| `src/config/navigation_config.json` | `edge_navigation/config/navigation_config.json` | The default navigation speed (0.5 m/s, F-15a's assumed robot speed) and the 0.7 m node arrival tolerance that F-15a's zone corridor uses (copied 2026-12-26) |

**A note on unknown keys.** `NAV_CONTRACT_ANSWERS.md` (D4, line 247) says the robot's builder destroys unknown top-level keys on save. The copied writers at this commit keep them: `write_graph_file.py` merges the posted document over the stored one, and `slam_pose.cpp` writes the document it read. F-15a stores unknown keys per version and writes them back either way.

## Not copied

- **Unitree SDK2:** a public third-party project (`unitreerobotics/unitree_sdk2`). It is referenced by name in `../robots/versions.md`, not copied.
- **Sensor material:** the Sorama L642V+ and Optris documents, the sensor drivers and the mission format are in `../sensors/` (input 7, copied 2026-12-18; see its `SOURCE.md`).
- **Site data:** `missions/*.json` and `poses/*.json` are real production missions and pose graphs. They are candidates for inputs 5 and 9 once checked for customer-identifying details.
- **The company presentation, tests, and the rest of the source code and web app** (F-15a copied the excerpts listed above).
