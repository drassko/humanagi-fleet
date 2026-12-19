# Sensors: source of these files

These files are reference material copied unchanged from the team's robot-side navigation repository. Do not edit them here: change them in the source repository and copy them again. Vendor documents are copied with the team's permission (2026-12-18).

- **Repository:** `github.com/Human-AGI/go2w_edge_navigation` (private, no licence file: internal company code)
- **Branch:** `a2w_edge_navigation`
- **Commit:** `75c45caaac13c19a5fc878ad988086162533c410`, the same commit as `../edge-navigation/`
- **Copied:** 2026-12-18

## Files

| Folder | Source path | What it is |
| --- | --- | --- |
| `optris-pi/docs/` | `thermal-temp/` (all of it) | Optris thermal camera: bring-up notes (`INTEGRATION.md`, `thermal_checkout.md`), the vendor's SDK examples (`optris-examples/`), the headless capture smoke test. The capture sidecar format is in `../edge-navigation/docs/THERMAL_SIDECAR_FORMAT.md` |
| `sorama-l642v/docs/` | `docs/L642V+ Industrial 2.20.0.pdf`, `docs/Sorama L642V+ Robot API Specification V1.2.pdf`, `docs/SoramaDeviceManagementAPI-2.21.2.yaml` | Sorama L642V+ acoustic camera: product manual, the robot API the robot calls, and the device-management API. The YAML quotes the vendor's factory-default login; it is the vendor's published default, not a credential of ours |
| `luxonis/docs/` | `docs/vision_stack_capture_timeout_request.md` | The nav team's request to the vision_stack service about capture timeouts and outages |
| `edge-code/edge_navigation/` | `edge_navigation/config/sensors.json`, `include/sensors/*.hpp`, `src/sensors/*_sensor.cpp`, `src/sensors/sensor_manager.cpp` | The robot's sensor drivers today: one class per sensor type behind `sensor_interface`, and the sensor configuration |
| `edge-code/edge_navigation/{include,src}/hardware/ptu_driver.*`, `include/sensors/gimbal_sensor.hpp`, `tools/ptu_test/README.md` | same paths | The pan-tilt unit driver (IQR PTU-2 over Modbus RTU) and its diagnostics tools |
| `edge-code/docs/` | `docs/Mission_sentinel.md`, `docs/RobotAPI.yaml`, `docs/BODY_TILT_PLAN.md` | Mission file format and its `measure` step; Sorama's L642 integration API, as the robot calls it; the `body_tilt` action used to aim the acoustic camera |

## Other sources

| Folder | Source | What it is |
| --- | --- | --- |
| `visual-samples/` | Images from one robot camera at one customer site, received from the author on 2026-12-19, not from the repository above | Two visual sample captures (input 6, partly received); see `visual-samples/SOURCE.md` |

## What the code and documents establish

Facts read from the files above, for F-11 and F-20. Where a fact is an inference, it says so.

| Legacy `sensor_type` | Device | Actions and parameters | Output |
| --- | --- | --- | --- |
| `thermal` | Optris **PI 400** (`thermal_checkout.md`; serial on the fielded unit 26042110), 382×288, 32 Hz | Range `M20-100`, `0-250` or `150-900` °C (default `150-900`; switching takes about 20–25 s); emissivity and transmissivity clamped to (0.01, 1.0], defaults 0.95 and 1.0; reflected temperature optional; burst of up to 20 frames with an interval (default 6000 ms) | One 32-bit float TIFF per frame, every pixel in °C, and a `.meta.json` sidecar with min, mean, max, centre and hotspot temperatures and the hotspot pixel. Calibration files per camera serial |
| `sound_imager` | Sorama **L642V+** | One trigger: `POST /LeakDetection` (port 9017, basic auth). Cost parameters (gas and electricity cost, power ratio, operating hours) come from the robot's configuration, not the mission | A `.sorx` ZIP: `metadata.json`, a 3 s `video.mp4`, `image.jpeg`, `BeamformedData.ibin`. About 4 s per capture, one at a time. The `metadata.json` schema and the `.ibin` format are not documented here |
| `microphone` | Ultrasonic microphone, model not named (Ultramic 384K is an inference) | `arecord`; `duration_seconds` is required but ignored | 384 kHz mono 16-bit WAV, always 15 s |
| `luxonis` | Luxonis camera; the code says **OAK-D** | `start`, `capture` (optional `roi`), `stop`, through the separate vision_stack HTTP service | Written by vision_stack, not by the navigator; formats not documented here |
| `gimbal` | IQR **PTU-2** pan-tilt unit over Modbus RTU | `gimbal_pose` with `pan_deg` and `tilt_deg`; poses outside the configured limits are rejected. Limits ±60° pan and tilt (driver defaults, "matches IQR PTU-2 specifications", and `navigation_config.json`); speed 0–30 °/s; position read back after each move, 1.5° tolerance, a divergence is only a warning | None |
| `body_tilt` | The robot body | `body_pose` pitch in degrees, nose-down positive, at most 34.4° | None |
| `realsense` | Intel RealSense | Configuration entry only | JPEG (from the configuration) |

Also established:
- A sensor that fails does not stop the mission: the capture is lost and the run carries on, with no skip record. CLAUDE.md rule 6 requires a skip with its reason.
- There are no mount poses and no per-robot sensor assignment: every robot registers every sensor type in `sensors.json`.

**Conflicts with our documents** (to resolve in F-11): ADR-0015 and the architecture document's descriptor example name an Optris **PI 450i** and a Luxonis **OAK-4S**. The fielded hardware is a PI 400 and, per the code, an OAK-D.

## Values from `navigation_config.json` (not copied)

`edge_navigation/config/navigation_config.json` holds the Sorama's login, so it is not copied. The sensor values it sets, at the same commit:

- Gimbal: pan and tilt limits −60° to 60°; post-move check on, tolerance 1.5°, timeout 2000 ms; default speed 15.
- Thermal: boot range `150-900`; ranges `M20-100`, `0-250`, `150-900`, each mapped to a calibration XML; warm-up 500 frames, 150 after a range switch; defaults emissivity 0.95, transmissivity 1.0, reflected temperature null (the camera measures its own); an omitted parameter resets to the default and never inherits the previous capture; burst default interval 6000 ms, at most 20 frames (larger values clamped with a warning).
- Sorama: serial 285713035, reached at `{serial}.local:9017`; unit system metric; gas cost 0, electricity cost 0.11, power ratio 6.5, operating hours per year 8760; capture timeout 30 s.
- Luxonis: vision_stack at `127.0.0.1:9091`; client timeout 45 s (a cold start measured at 15–21 s).
- Body tilt: settle time 1000 ms after each tilt.

## Not copied

- **Sample captures** (input 6): the repository has none.
- **The Optris SDK package** (`.deb`) and Unitree SDK2: third-party installs, referenced by name.
- **The rest of the navigation repository**: see `../edge-navigation/SOURCE.md`.
