# Inputs from the team

Claude Code must build on these instead of inventing them. Put each item in the folder shown, then tick it here. Until an item is present, the backlog items that need it stay blocked.

All folders below are relative to `docs/inputs/`.

| # | Input | Folder | Needed by | Status |
| --- | --- | --- | --- | --- |
| 1 | Existing **Edge Comms Agent** source code (the robot-side gRPC service the edge agent builds on), and whether robots in the field already run it (decides whether `robot-link` needs a compatibility adapter, ADR-0029) | `edge-comms-agent/` | F-06, F-08, F-18, F-19 | [x] present (`Human-AGI/humanagi-platform` at `9ab8e6f`; see `edge-comms-agent/SOURCE.md`). In the field: yes, on the Go2-W and the A2-W against the pilot platform |
| 2 | Its **`.proto` files** and any message documentation | `edge-comms-agent/proto/` | F-06 | [x] present: the agent's `navigation_service`, `ingest` and `mission_sync` protos, plus `docs/PROTO_API_REFERENCE.md`; the nav stack's current `robot_navigator.proto` is in `edge-navigation/proto/` |
| 3 | **Unitree SDK2** version used, robot firmware versions, ROS 2 distribution on the Jetson | `robots/versions.md` | F-06, F-19 | [ ] mostly present for the A2-W (SDK2 2.0.0, `unitree_sdk2py` 1.0.1, PC2 `slam_nav` 1.0.0.68, JetPack 6, no ROS 2 on the robot); motion controller V1.5.3 (hardware V1.0); the SDK2 upstream commit, the Go2-W and the G1 are still to confirm |
| 4 | **Robot model specs** for A2 and G1 (footprint, max speed, step height, battery capacity and typical consumption) | `robots/models.md` | F-07, F-16 | [ ] missing |
| 5 | A **real map from a robot**: 2D occupancy grid (`map.png` + `map.yaml`), point cloud (PCD or LAS), frame metadata | `maps/<site>/` | F-13, F-14, F-15, F-16 | [ ] partly present: point clouds, pose graphs and missions of five real sites from the legacy edge stack, kept locally in `sample_maps/` (git-ignored; see `maps/SOURCE.md`). The robot produces no occupancy grid and no frame metadata or geo-reference: the grid is derived on the platform (F-13) |
| 6 | **Sample captures per sensor** with their file formats: thermal frames (radiometric), ultrasonic audio, acoustic camera output, visual images | `sensors/<sensor>/samples/` | F-11, F-12, F-20 | [ ] partly present: visual images from one robot camera, two committed in `sensors/visual-samples/samples/` (see its `SOURCE.md`); thermal, acoustic and ultrasonic samples missing (the navigation repository has none; the thermal output format is documented in `edge-navigation/docs/THERMAL_SIDECAR_FORMAT.md`) |
| 7 | **Sensor documentation / SDKs** for each launch sensor (capture API, output formats, licences) | `sensors/<sensor>/docs/` | F-11, F-20 | [ ] partly present: Optris thermal (bring-up notes, SDK examples), Sorama L642V+ (manual, robot and device APIs), the robot's sensor drivers and mission format (see `sensors/SOURCE.md`); ultrasonic microphone and Luxonis output formats missing; descriptors written in `packages/sensor-schema/descriptors` (F-11) |
| 8 | **Analysis rules from engineering**: thresholds and methods for thermal, vibration and acoustic checks (typical warning/alarm levels per asset type) | `analysis/rules.md` | F-20, F-22 | [ ] missing |
| 9 | **Sample site data**: a POI list with assets and inspection tasks; Meet & Greet places and people (anonymised) | `sites/<site>/` | F-15, F-17, F-27 | [ ] partly present for inspection: named pose-graph nodes and real mission files with sensor actions and gimbal aims (`maps/SOURCE.md`); Meet & Greet places and people missing |
| 10 | **Branding** when available (product name, logo); until then "HumanAGI Fleet" and no logo | `brand/` | F-01 (not blocking) | [ ] working name only |
| 11 | **Robot product images** (A2, G1) with permission from Unitree for use in the product | `brand/robots/` | F-01, F-10 (not blocking: RobotCard shows the neutral silhouette until then) | [ ] permission pending |
| 12 | **GPU sample model** for the optional GPU worker (for example PPE detection), with its licence | `models/<model>/` | F-20 | [ ] missing |
| 13 | **Test hardware access** for hardware-in-the-loop tests: at least one A2 (and one G1 before Meet & Greet on-robot work), or a Jetson with the robot software stack; how CI or a person runs tests on it | `robots/test-hardware.md` | F-35–F-38 | [ ] missing |

`edge-navigation/` holds the robot's navigation stack contract and its boundary documents (see its `SOURCE.md`); it is reference for inputs 1–3 and for F-12, not a replacement for input 1.

Inputs 10 and 11 do not block F-01 or F-10: the working name and the neutral silhouette are used until they arrive. Input 4 does not block F-07 (RobotModel rows may be marked "to confirm" until it arrives) and input 6 does not block F-12 (upload tests use synthetic payloads); both are needed before F-16 and F-20 respectively. Synthetic test data follows the fixture policy in CLAUDE.md §5.2.

**Rules for Claude Code**
- Treat everything in this folder as reference material: do not edit it, copy what is needed into the right package.
- Sample data used by tests is copied into the test fixtures of the package that uses it, so tests do not depend on this folder.
- Personal data (faces, names) in samples must be anonymised before it is committed.
