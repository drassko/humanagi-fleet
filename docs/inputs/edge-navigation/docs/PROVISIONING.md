# Provisioning a machine

What a fresh machine needs before anything in this repository builds or runs. There are three
kinds of machine, and they need different subsets:

| Machine | Builds | Needs |
|---|---|---|
| **Robot — A2-W NX dock** (Jetson Orin NX, JetPack 6 / L4T R36.5, Ubuntu 22.04 aarch64, Python 3.10; `192.168.123.164`, interface `br0`) | everything, and runs it | §1, §2, §3, §4 |
| **Dev workstation** (Ubuntu 22.04 x86_64 is what this was verified on) | all five CMake projects; thermal builds as a stub | §1, §2 |
| **CI runner** (`.github/workflows/ci.yml`, `ubuntu-22.04`) | the unit-test project only | the test subset of §1 |

The build commands themselves are in `CLAUDE.md` ("Build Commands") and the root `README.md`.

On the A2-W, `unitree_slam` runs on **PC2** (`192.168.123.162`), a separate machine. **Nothing is
deployed to PC2** beyond two folders created once by hand (§4). Everything below is for the NX.

---

## 1. System packages (apt)

One line for every C++ dependency the five projects need — the ones declared in their
`CMakeLists.txt` files, plus `spdlog`, which is included header-only and declared nowhere:

```bash
sudo apt-get install -y \
  build-essential cmake pkg-config \
  libprotobuf-dev protobuf-compiler libgrpc++-dev protobuf-compiler-grpc \
  nlohmann-json3-dev libfmt-dev libspdlog-dev libmodbus-dev libcurl4-openssl-dev \
  libgtest-dev \
  python3-venv
```

| Package | Required by | Declared at |
|---|---|---|
| `libprotobuf-dev`, `protobuf-compiler` | gRPC stubs | `edge_navigation/CMakeLists.txt` (`find_package(Protobuf)`) |
| `libgrpc++-dev`, `protobuf-compiler-grpc` | gRPC server and clients; the latter ships `/usr/bin/grpc_cpp_plugin`, which the main build invokes by absolute path | `pkg_check_modules(GRPC grpc++)` |
| `nlohmann-json3-dev` | every project | `find_package(nlohmann_json 3.2.0)` |
| `libfmt-dev` | logger, sensors, setup tools, PTU tools | `find_package(fmt)` |
| `libspdlog-dev` | `navigation::Logger` (`include/navigation/logger.hpp:12`) — every project that compiles `logger.cpp`, the tests included | **no `find_package` anywhere** — header-only include, found on the default path. A package list derived from the CMake files alone misses it (the first CI run failed exactly this way) |
| `libmodbus-dev` | PTU gimbal driver | `pkg_check_modules(MODBUS libmodbus)` |
| `libcurl4-openssl-dev` | sound imager, Luxonis HTTP client | `find_package(CURL)` |
| `libopencv-dev` | thermal TIFF/thumbnail encoding — **only with the Optris SDK**; the stub build needs no OpenCV. Not in the line above: on the A2-W NX, Ubuntu's `libopencv-dev` would *remove* the image's existing OpenCV dev packages, so install it only with the sensor update, after an `apt-get -s` check | `find_package(OpenCV)`, inside `if(HAVE_LIBIRIMAGER)` |
| `libgtest-dev` | unit tests only | `edge_navigation/test/CMakeLists.txt` |
| `python3-venv` | the two Python services (§3) | — |

**The CI subset** is `cmake make g++ pkg-config libgtest-dev nlohmann-json3-dev libfmt-dev libspdlog-dev
libcurl4-openssl-dev libmodbus-dev` — the test project links neither gRPC, OpenCV nor the
Unitree SDK.

Verified by name and version on Ubuntu 22.04 (protobuf 3.12, gRPC 1.30, fmt 8.1) — the same release
the A2-W's NX runs, so the robot and the workstation now share one package list.

**Check before installing on the NX.** `scripts/nx_build.sh --skip-build` simulates every missing
package on its own and lists which only add packages and which would upgrade or remove an installed
one. On the A2-W image, `libcurl4-openssl-dev` upgrades `libcurl4`/`curl` and `libprotobuf-dev`
(also pulled in by `libgrpc++-dev`) upgrades `libprotobuf23` — Ubuntu jammy security patch releases
of the same upstream version, needed because a `-dev` package must match its runtime library.

**Never `pip install` into the system Python on the NX.** Every Python dependency goes into a venv
(§3).

> **Workstation trap: a second `ld` on `PATH`.** If Homebrew/Linuxbrew's `binutils` sits ahead of
> `/usr/bin` on `PATH`, every compile succeeds and the final link of `edge_navigator` fails with
> ~200 `undefined reference`s inside the system `libcurl.so`/`libgrpc.so`. It is not this
> repository. Build with `PATH=/usr/bin:/bin make`, or take Linuxbrew off `PATH` for the build.

---

## 2. Vendor SDKs (not in apt)

| SDK | Where | Needed on | If absent |
|---|---|---|---|
| **CycloneDDS C 0.10.2** | `/usr/local`, built from GitHub (`eclipse-cyclonedds/cyclonedds`, tag `0.10.2`) | robot | the Python SDK cannot build its DDS binding, and the C++ SDK may pick up a second `libddsc` |
| **Unitree SDK2** (C++, A2 headers) | `/opt/unitree_robotics` (`include/`, `lib/`, `lib/cmake/unitree_sdk2`), built from GitHub (`unitreerobotics/unitree_sdk2`) | robot, dev workstation | projects 1 and 2 fail to configure (`find_package(unitree_sdk2)`) |
| **Optris libirimager** (`irdirectsdk`, header `/usr/include/libirimager/direct_binding.h`) | system linker path | robot only | the main build **warns** and compiles the thermal sensor as a stub whose `isReady()` is hard-`false` — see `CLAUDE.md` "Known gaps". On the robot this means no thermal data, silently |

Optris installation and bring-up history: `thermal-temp/optris-examples/INTEGRATION.md`. On the A2-W
the Optris SDK on Ubuntu 22.04 is part of the later sensor update; until then the thermal sensor
builds as the stub and the CMake warning stays visible.

After building on the NX, check that `edge_navigator` links a single CycloneDDS:

```bash
ldd edge_navigation/build/edge_navigator | grep ddsc   # expect exactly one libddsc
```

---

## 3. Python services

Both virtualenvs are gitignored, so a fresh checkout has neither.

| Service | Provision with | Creates | Notes |
|---|---|---|---|
| web app | `edge_navigation/web_app/setup.sh` | `web_app/.venv` | `python3.10 -m venv`; `numpy<2`, `open3d==0.18.0` (cp310 aarch64 wheel), `cyclonedds==0.10.2`, and `unitree_sdk2py` installed editable from `${UNITREE_SDK2PY_DIR:-$HOME/unitree_sdk2_python}` with `CYCLONEDDS_HOME=/usr/local` — it needs the PC2 file APIs |
| comms agent | its own repository | `/home/unitree/edge/edge_comms_agent/venv` | Python 3.10 venv; missions arrive through it, so it is in scope on the A2-W |
| vision stack | `edge_navigation/vision_stack/setup.sh`, run as `unitree` | `vision_stack/venv` | `python3.10 -m venv`. Scripts the order in the header of `vision_stack/requirements.txt`: NVIDIA's JetPack 6 torch 2.5 wheel (`jp/v61`, CUDA 12.6), torchvision 0.20 from source (~15–20 min, wheel cached), the requirements with torch held by a constraints file, a forced torch reinstall, `depthai==3.0.0rc4`. **Needs cuDNN 9 and cuSPARSELt first** — the torch wheel links both, a clean JetPack image has neither, and `setup.sh` stops and prints the sudo commands (`libcudnn9-cuda-12` from NVIDIA's r36.5 apt repo; cuSPARSELt 0.6.3.2 from NVIDIA's Jetson tarball, in no apt repo). Needs a synced clock (`timedatectl set-ntp true`) — the robot has no RTC. `edge_vision_stack.service` is **not installed** on the NX yet; that is a separate, manual step |

`bringup/etc/edge_vision_stack.sh` accepts either `.venv` or `venv`.

**Check before provisioning the vision stack on the NX.** `scripts/nx_vision_preflight.sh` is
read-only: it reports the JetPack/CUDA version, the libraries NVIDIA's JetPack 6 torch wheel loads,
which of torch, torchvision, OpenCV, numpy, ultralytics and depthai are already installed and where,
build tools, disk and memory, clock and download reachability, and the camera's network link. Its
log goes to `~/nx_vision_preflight_logs/`.

---

## 4. Robot-only steps

1. **Clone the whole repository to `/home/unitree/edge/`** on the NX. The deployment *is* that
   checkout — `etc/`, `config/` and the bringup scripts all resolve out of it. Nothing is installed;
   `edge_navigation/CMakeLists.txt` declares no install rules.
2. **Build** project 1 in `/home/unitree/edge/edge_navigation/build` (the systemd unit's
   `WorkingDirectory`) and project 2 for `slam_pose` / `slam_tile_mapper`. Run the `ldd` check in §2.
3. **Create the folders.** On the NX: `mkdir -p /home/unitree/{map_sessions,map_registry,poses,missions}`.
   On PC2, once, by hand, as `unitree`: `mkdir -p /home/unitree/maps/tiles` — none of the PC2 file
   APIs creates a folder, and they only accept paths under `/home/unitree`.
4. **Install the units** — `edge_navigation/bringup/SERVICE_BRINGUP.md`, "Auto-start on Boot":
   `edge_navigator`, `edge_comms_agent`, `edge_web_app` enabled; `edge_vision_stack` installed but
   **disabled**. The sudoers rule in `bringup/etc/unitree_slam_sudoers` now only covers the edge
   units' start/stop; nothing restarts SLAM, and recovery from a wedged SLAM is an operator
   `ClearError`.
5. **Check `br0`'s STP forward delay** (`bridge link`, `ip -d link show br0`). The navigator retries
   DDS init 10 × 1 s at boot; a bridge still in its forwarding delay longer than that fails it.
6. **Per-release checks** — `edge_navigation/bringup/releasing.md`.
