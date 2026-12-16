# Robot software versions (input 3)

Taken from two private team repositories and the robot's own version screen. Items marked **to confirm** are stated in none of them.
- **[nav]** `../edge-navigation/docs/PROVISIONING.md`: repository `Human-AGI/go2w_edge_navigation`, branch `a2w_edge_navigation`, commit `75c45ca` (2026-12-03).
- **[re]** `Human-AGI/a2w_slam_re`, commit `0418a09` (2026-12-02): the A2-W SLAM reverse-engineering repository. Its `CLAUDE.md` and its vendored SDKs were read; nothing was copied, because it contains Unitree's closed-source software and a PC2 backup with credentials.

## A2-W (inspection)

| Item | Value | Source |
| --- | --- | --- |
| Robot | Unitree A2-W (wheeled-leg A2). The Go2-W is frozen on its own branch | [nav] README |
| Edge compute (NX dock) | NVIDIA Jetson Orin NX, JetPack 6 / L4T R36.5, Ubuntu 22.04 aarch64, Python 3.10; `192.168.123.164` on interface `br0` | [nav] PROVISIONING.md, line 8 |
| Navigation and SLAM | Unitree's closed-source `unitree_slam` on the robot's **PC2** (`192.168.123.162`); the NX talks to it through SDK2 over DDS (CycloneDDS, domain 0). Maps live on PC2 | [nav] README; [re] README |
| PC2 software | `version.json`: `robot_type A2_W`, `slam_nav 1.0.0.68`, packaged 2026-08-11. Unitree said on 2026-10-23 that there is no newer release | [re] CLAUDE.md, line 102 |
| Motion control unit (`192.168.123.161`) software | **V1.5.3**, hardware version **V1.0**, model "A2 WHEEL": the robot's own version screen, photographed by the team on 2026-12-16. This is after Unitree's over-the-air update of 2026-10-23, which made `Euler` (1007) and `BodyHeight` (1013) work | [screen] robot version screen; [re] CLAUDE.md, line 91 |
| JT128 LiDAR firmware | Assumed current (the July 2026 release); **not verified** | [re] CLAUDE.md, line 102 |
| Unitree SDK2 (C++) | 2.0.0 (the team's vendored copy: `project(unitree_sdk2 VERSION 2.0.0)`), built into `/opt/unitree_robotics` with the A2 headers. **The upstream commit on the robot: to confirm** | [nav] PROVISIONING.md, line 74; [re] `vendor/unitree_sdk2/CMakeLists.txt` |
| Unitree SDK2 (Python) | `unitree_sdk2py` 1.0.1, installed editable (used by the robot's web app for PC2's file APIs) | [nav] PROVISIONING.md, line 95; [re] `vendor/unitree_sdk2_python/setup.py` |
| DDS | CycloneDDS; the Python binding is `cyclonedds==0.10.2` | [nav] PROVISIONING.md, line 95 |
| ROS 2 | **Not installed on the NX**, and not needed: the SDK covers sport, SLAM and LiDAR. `unitree_ros2` v0.3.0 has no A2 examples. ROS 2 Humble is used only on a developer laptop, for visualisation (`rviz2`, `rmw_cyclonedds_cpp`) | [re] CLAUDE.md, lines 95 and 103 |
| gRPC and protobuf (nav stack build) | gRPC 1.30, protobuf 3.12 (Ubuntu 22.04 packages) | [nav] PROVISIONING.md, line 50 |
| Vision stack | JetPack 6 PyTorch 2.5 (CUDA 12.6), torchvision 0.20, `depthai==3.0.0rc4` | [nav] PROVISIONING.md, line 97 |

## G1 (Meet & Greet)

**To confirm:** none of the above covers the G1.

## Maps

`Human-AGI/a2w_slam_re` holds real A2-W point-cloud maps saved from PC2 (`data/maps/*.pcd`, 43 MB, including a stitched session). They cover part of input 5. Input 5 also needs the 2D occupancy grid (`map.png` + `map.yaml`) and frame metadata. They are not copied yet: that happens when F-13 needs them.
