# Thermal Camera Checkout — Porting to Another Robot

What the Optris thermal camera integration depends on, and what to copy to bring it up on another
robot running the same Linux (Jetson Orin NX, JetPack 5.1.1 / Ubuntu 20.04 aarch64).

For bring-up history and gotchas see [`optris-examples/INTEGRATION.md`](optris-examples/INTEGRATION.md).
For what the robot emits per capture see [`../docs/THERMAL_SIDECAR_FORMAT.md`](../docs/THERMAL_SIDECAR_FORMAT.md).

---

## 1. External libraries

| Library | Used for | On the robot |
|---|---|---|
| **Optris libirimager** — lib `irdirectsdk`, "direct binding" C API | USB acquisition, shutter flag (NUC), radiation params, frame grab | lib on the system linker path; header `/usr/include/libirimager/direct_binding.h` |
| **libudev** | Required by `irdirectsdk` for USB device discovery | system package (`libudev-dev` to build) |
| **OpenCV** (core + imgcodecs; TIFF writing uses libtiff) | min/max/mean/hotspot, raw→°C conversion, float32 TIFF write | JetPack ships 4.5.x |

CMake wiring (`edge_navigation/CMakeLists.txt:46-71`, `:218-227`):

```cmake
find_package(OpenCV REQUIRED)
find_library(IRDIRECTSDK_LIB irdirectsdk)
find_path(IRIMAGER_INCLUDE_DIR libirimager/direct_binding.h)

# when both are found:
target_compile_definitions(<target> PRIVATE HAVE_LIBIRIMAGER)
target_include_directories(<target> PUBLIC ${IRIMAGER_INCLUDE_DIR})
target_link_libraries(<target> PUBLIC ${IRDIRECTSDK_LIB} udev ${OpenCV_LIBRARIES})
```

> ⚠️ **Without `HAVE_LIBIRIMAGER` the build still succeeds** — the sensor compiles as a stub whose
> `isReady()` is hard-`false`. In the field that shows up only as
> `"[MeasureCommand] Thermal sensor not ready"`, with no files written and the mission still
> reporting success. Check the CMake configure output for
> `libirimager found (...): thermal_camera driver enabled`.

---

## 2. SDK API surface we use (complete)

All calls are in `edge_navigation/src/sensors/thermal_camera_sensor.cpp`.

| Call | When |
|---|---|
| `evo_irimager_usb_init(xml, 0, 0)` | Open the stream from a config XML |
| `evo_irimager_get_serial` | Logged, and recorded in each capture's sidecar |
| `evo_irimager_get_thermal_image_size` / `evo_irimager_get_palette_image_size` | Size the frame buffers |
| `evo_irimager_set_radiation_parameters(emissivity, transmissivity, ambient)` | At open, and once per capture/burst |
| `evo_irimager_trigger_shutter_flag` | Force one NUC at open |
| `evo_irimager_get_thermal_palette_image_metadata` | Every grab; also returns `EvoIRFrameMetadata` (counter, chip/flag/box temps, `flagState`) |
| `evo_irimager_terminate` | Shutdown, range switch, self-heal reopen |

**Temperature encoding:** `°C = raw / 10 − 100` (raw is `uint16`).

### The proven capture sequence

Mirrors the reference program `optris-examples/directbinding/snap_headless.cpp`.

**Open (once, at sensor init):**
1. `usb_init` with the range XML.
2. Query serial and image sizes.
3. `set_radiation_parameters` from config.
4. `trigger_shutter_flag`, then discard **80** frames while the shutter closes/reopens.
5. Warm up **500** frames (`thermal_warmup_frames`), tolerating per-frame errors but requiring
   **at least one** good frame — otherwise treat the stream as dead.
6. Keep the stream open for the sensor's lifetime.

**Capture (per waypoint / burst):**
1. Push radiation parameters once per burst, then settle 1 s.
2. Per frame: discard **8** frames to flush the SDK buffer queue (`buffer_queue_size` = 5 in the
   XML), then retry up to **60** grabs for a good one.
3. If `meta.flagState != 0`, re-grab every 200 ms for up to **6 s** until the shutter is open.
   If it never clears, write the frame anyway — `flag_state` goes in the sidecar.
4. If grabbing fails outright: `terminate` + reopen **with the current range's XML** (not the
   boot default), then retry once.
5. Convert to float32 °C and `cv::imwrite` a `.tiff`.

The palette buffer is fetched on every grab but discarded — no thumbnail is written.

---

## 3. Files to copy from this repo

### Driver

| File | Notes |
|---|---|
| `edge_navigation/include/sensors/thermal_camera_sensor.hpp` | Driver header |
| `edge_navigation/src/sensors/thermal_camera_sensor.cpp` | Driver implementation (real + stub branches) |

### Camera config XMLs

| File | Range |
|---|---|
| `etc/thermal_M20-100.xml` | −20…100 °C |
| `etc/thermal_0-250.xml` | 0…250 °C |
| `etc/thermal_150-900.xml` | 150…900 °C — **boot default** |
| `etc/thermal_generic.xml` | byte-identical to 0-250; selected by no mission |

The four files differ **only** in `<temperature><min>/<max>`.

### Tools and notes

| File | Notes |
|---|---|
| `thermal-temp/optris-examples/directbinding/snap_headless.cpp` (+ its `CMakeLists.txt`) | Standalone smoke test — build this first on the new robot |
| `thermal-temp/optris-examples/python/snap_headless.py` | Python/ctypes smoke test |
| `thermal-temp/optris-examples/INTEGRATION.md` | Bring-up notes and gotchas |

### Internal dependencies of the driver

Copy these, or replace them with the target project's equivalents:

- `edge_navigation/include/sensors/sensor_interface.hpp` — `ISensor` base class,
  `SensorOutputConfig` (`output_dir`, `file_prefix`), `SensorError`.
- `navigation::Result<T, E>` — result/error type.
- `navigation::Logger` — fmt-style `{}` logging.
- `navigation::Config` — JSON config singleton. Keys read by the driver
  (`edge_navigation/config/navigation_config.json:49-65`):

  | Key | Shipped value |
  |---|---|
  | `thermal_config_xml` | `/home/unitree/edge/etc/thermal_150-900.xml` |
  | `thermal_warmup_frames` | `500` |
  | `thermal_ranges` | `{"M20-100": …, "0-250": …, "150-900": …}` → XML paths |
  | `thermal_switch_warmup_frames` | `150` |
  | `thermal_emissivity` | `0.95` |
  | `thermal_transmissivity` | `1.0` |
  | `thermal_reflected_temp_c` | `null` (camera measures its own ambient) |

### Mission-layer integration (only if the other robot runs our mission engine)

- Range switch at PREPARE: `edge_navigation/src/mission/mission_orchestrator.cpp:322-352`
  (`reconfigureAsync`).
- Burst capture and sidecar writing: `edge_navigation/src/mission/mission_command_impl.cpp:708-958`
  (`runThermalCapture`, `beginCapture` / `captureFrame`, `getLastCaptureStats`).
- Burst keys: `thermal_burst_default_interval_ms` (6000), `thermal_burst_max_frames` (20).
- Sensor registration: `edge_navigation/src/sensors/sensor_manager.cpp:119`; type entry in
  `edge_navigation/config/sensors.json`.

---

## 4. System files NOT in git — copy from the current robot

- **Optris SDK package** (the `.deb`): the `irdirectsdk` library, headers, udev rules and data files.
  Reinstalling the same package is the cleanest route.
- **Per-serial calibration** in `/usr/share/libirimager/cali/`:
  `Cali-<serial>.xml`, `Cali-<serial>-*.dat`, `CaliExt-<serial>.xml`.
  - These belong to **one physical camera**. A different camera on the new robot needs **its
    own** calibration package — ours will not work.
  - `CaliExt-26042110.xml` was already missing on the current unit.
- **`/usr/share/libirimager/Formats.def`** — referenced by `<formatspath>`.
- **`<dppath>`** `/home/unitree/.irimager/Cali` — must exist and be writable by the service user.
- **USB permissions** — reload udev rules after installing the package; add the service user to
  the `video` group only if init fails with a permission error.

### XML fields to edit per camera

| Field | Current value | Action |
|---|---|---|
| `<serial>` | `26042110` in all four XMLs | Set to the new camera's serial, or `0` to auto-detect a single camera |
| `<fov>` | `29` | Must match an optic present in the new camera's calibration files |
| `<formatspath>` / `<calipath>` | `/usr/share/libirimager`, `…/cali` | Leave, if the package installs to the same place |
| `<dppath>` | `/home/unitree/.irimager/Cali` | Adjust if the user/home differs |

Also make sure the config's XML paths (`/home/unitree/edge/etc/…`) resolve on the new robot.

### Inventory commands (run on the current robot)

```bash
dpkg -S /usr/include/libirimager/direct_binding.h   # which package provides the SDK
dpkg -L <that-package>                              # everything it installed (lib, udev rules, data)
ls -l /usr/share/libirimager/ /usr/share/libirimager/cali/
ls -l /home/unitree/.irimager/Cali
ldd /home/unitree/edge/edge_navigation/build/edge_navigator | grep -iE 'irdirect|udev|opencv|tiff'
```

---

## 5. Checkout on the new robot

1. Install the Optris package and copy the calibration files for **this** camera.
2. `lsusb` shows the camera; `/dev/video0` exists.
3. Edit an XML (`<serial>`, `<fov>`), then build and run the smoke test:
   ```bash
   cd thermal-temp/optris-examples/directbinding
   mkdir -p build && cd build && cmake .. && make snap_headless
   ./snap_headless /path/to/thermal_150-900.xml
   ```
   Pass criteria: exit 0, the correct serial printed, plausible temperatures, and
   `snap_thermal_C.tiff` written.
4. Build `edge_navigation` and confirm CMake prints `thermal_camera driver enabled`.
5. At service start, the journal should show `Camera serial: …`, `thermal=382x288 …` and
   `Stream open, warmed up 500 frames`.

### Failure triage

| Symptom | Likely cause |
|---|---|
| `evo_irimager_usb_init failed` | Wrong XML path, missing calibration files for this serial, or USB permissions |
| `no valid thermal frame during warm-up` | Stream opened but not delivering — USB/cable, or another process holds the camera |
| `Thermal sensor not ready`, no CMake warning seen | Stub build — `HAVE_LIBIRIMAGER` not set |
| Readings saturate or look wrong for the target | Wrong range XML in force — the init parameter dump in the journal shows which XML actually loaded |
| Corner fixed-pattern noise | Captured before warm-up/NUC settled — keep the flag + 500-frame warm-up |
