# Optris libirimager — Integration Notes

> **This is the surviving copy.** A byte-identical duplicate at `thermal-temp/INTEGRATION.md`
> was deleted on 2026-08-27 rather than kept in sync by hand. Corrections since then are here only.
> For what the *robot* emits — as opposed to what this SDK can do — see
> `docs/THERMAL_SIDECAR_FORMAT.md`.

Practical notes for integrating an Optris thermal camera into our platform via
the **libirimager / IRImager Direct SDK**, based on bring-up on a headless
**Jetson Orin NX (JetPack 5.1.1, aarch64)** with an **Optris PI400**.

---

## 1. Camera & SDK identified

| Item | Value (this unit) |
|---|---|
| Camera | Optris **PI400**, serial **26042110** |
| Sensor | 382 × 288, UVC device on `/dev/video0`. **Framerate is 32 Hz** — `<framerate>32.0</framerate>` in all four repo XMLs (`etc/thermal_generic.xml:24` and siblings) |
| Control | HID interface (HW 410, FW 2510) |
| Temp encoding | `°C = raw / 10 − 100` (standard 1-decimal range) |
| SDK | libirimager "IRImagerDirect SDK", installed **system-wide** |

We use the **direct binding** (C API, `evo_irimager_*`) rather than the OOP API
— it's the simplest to embed and works headless.

---

## 2. Is the SDK *folder* needed? No — just the installed artifacts.

Once libirimager is installed **system-wide**, you do **not** need the SDK
source/build tree to build or run against it. You need:

| Artifact | Location (this install) | Needed for |
|---|---|---|
| Shared lib `irdirectsdk` | on the linker/`ldconfig` path | link + run |
| Header `libirimager/direct_binding.h` | `/usr/include/libirimager/` | compile (C++) |
| **Calibration files** | `/usr/share/libirimager/cali/` | init (per serial) |
| **Format definitions** `Formats.def` | `/usr/share/libirimager/` | init |
| **Config XML** | your app. **This repo ships four**, in `etc/`: `thermal_generic.xml`, `thermal_0-250.xml`, `thermal_150-900.xml`, `thermal_M20-100.xml`. The deployed path is set by `edge_navigation/config/navigation_config.json:50` and must resolve under `/home/unitree/edge/etc/` | init |

> The example `CMakeLists.txt` files contain `LINK_DIRECTORIES(.../../../build)`
> pointing at the SDK build tree. That's a leftover from building against an
> uninstalled SDK — **harmless and unused** with a system-wide install (the
> linker finds `irdirectsdk` on the system path). Delete it if it ever causes
> confusion.

### Calibration files (per camera serial) — critical
Loaded automatically at `init` based on the detected serial. For serial
`26042110` we saw the SDK open:
- `Cali-26042110.xml` — base calibration
- `Cali-26042110-29-M20-100.dat` — range/optic calibration data
- `CaliExt-26042110.xml` — **extended** calibration — **was MISSING** on our
  unit (logged `Failed to open file`). Obtain it with the camera's calibration
  package / PIX Connect and drop it in `cali/`.

There is **no install/register step** — placing the correctly-named files in
`cali/` *is* the setup. A clean `init` (returns 0) + correct serial + sane
temperatures confirms they loaded. Enable logging (3rd arg of `*_init`) to see
exactly which files open.

---

## 3. Config XML — the fields that actually matter

Use `etc/thermal_generic.xml` as a template. Key fields:

- `formatspath` / `calipath` — must point at the installed data dirs above.
- `serial` — `0` auto-detects a single camera.
- `temperature` (min/max) — **selects a factory-calibrated range**, NOT auto-exposure.
  **All four repo XMLs set it explicitly** (`etc/thermal_*.xml:19-22`); none leaves it commented, so
  the "SDK auto-picks −20…100 °C" fallback does not apply to anything shipped here. The range in
  force is whichever XML the mission's `thermal_range` selects:

  | Mission `thermal_range` | XML | Range |
  |---|---|---|
  | `M20-100` | `etc/thermal_M20-100.xml` | −20…100 °C |
  | `0-250` | `etc/thermal_0-250.xml` | 0…250 °C |
  | `150-900` | `etc/thermal_150-900.xml` | 150…900 °C — **the boot default** (`navigation_config.json:50`) |

  ⚠️ A low range **saturates on a hot target** (a cement kiln shell runs 200–400 °C). This is why
  the boot range is 150-900 and why the mission-level range enum exists.

  > `etc/thermal_generic.xml` is **byte-identical to `etc/thermal_0-250.xml`** and appears in no
  > `thermal_ranges` entry (`navigation_config.json:57-61`), so **no mission can select it** — yet it
  > is the compiled-in fallback constant. Do not treat "generic" as a neutral range: it is 0-250.
- `autoflag` (enable=1, mininterval=15s) — internal shutter NUC (see §5).

Emissivity/transmissivity/ambient are **not** in the XML — set at runtime via
`evo_irimager_set_radiation_parameters(...)`.

---

## 4. Build & dependencies

- **CMake** + OpenCV (JetPack ships 4.5.x — has `COLORMAP_INFERNO`, float-TIFF
  via libtiff).
- Link: `irdirectsdk`, `udev`, `${OpenCV_LIBRARIES}` (see `directbinding/CMakeLists.txt`).
- USB access: works if the camera is already accessible; only add the user to
  the `video` group if `init` fails with a permission error.

---

## 5. Runtime gotchas discovered

- **Headless**: the stock examples call `cv2.imshow`/`cv::imshow` — those crash
  without a display. Save frames to disk instead.
- **Flag / NUC (non-uniformity correction)**: on a *cold connect*, the corner(s)
  show fixed-pattern noise. A short snap catches the frame **before** the shutter
  flag has corrected it. Fix: **trigger a flag explicitly** and **warm up ~500
  frames** before capturing. The `autoflag` min interval is 15 s, so a <15 s snap
  never gets an auto-flag on its own. Confirmed identical behavior in the newer
  **OTC SDK** (clears after warm-up + camera motion) → it's a camera warm-up
  characteristic, **not an SDK bug and not damage**. Reading frames / cycling the
  flag is passive and safe.
- **Temperature range**: see §3 — the default range saturates on hot targets.
- **Emissivity**: the header default of 1.0 is **immediately overwritten from config** during
  `initialize()` (`edge_navigation/src/sensors/thermal_camera_sensor.cpp:172`), so the value actually
  in force is `thermal_emissivity` — **0.95** (`config/navigation_config.json:52`,
  `include/navigation/config.hpp:663`), which is right for oxidized steel. A mission measurement may
  override it per capture; an omitted field **resets to the config value**, it never inherits the
  previous capture's.
- **Palette buffer**: the SDK palette is **RGB**, and its width has **stride-4
  padding** (`palette_w ≥ thermal_w`) — crop to the thermal width, swap RGB→BGR
  for OpenCV.
- **16-bit raw PNG looks black**: raw counts sit low in the 16-bit range. For
  archival/interop use a **float32 °C TIFF** instead (self-describing).

---

## 6. Data formats & analysis

- **Per-pixel temperatures** come straight from the thermal buffer
  (`uint16`, `°C = raw/10 − 100`). This *is* the "temperature array" — everything
  else (max/min/mean, hotspot, zones, profiles) is arithmetic on it.
- **The SDK is acquisition + camera control, not an analysis library.** There is
  **no** built-in ROI/zone/alarm API — you compute those yourself (a few lines of
  OpenCV/NumPy). Measurement areas, alarms, `.ravi` recording, reporting live in
  **PIX Connect** (Windows GUI) — unsuitable for a headless embedded pipeline, and
  not needed: it does no analysis the raw temperature field can't reproduce.
- **Recommended interop outputs** (for third-party pipelines):
  1. **Radiometric float32 TIFF (°C)** — lossless source of truth.
  2. **JSON sidecar** — timestamp, serial, units, resolution, emissivity/ambient,
     chip/flag/box temps, flag state, summary stats.
  3. **Thumbnail** (SDK palette, downscaled) — human/dashboard quick-look only.

  > ⚠️ **What actually ships is 1 and 2 only. No thumbnail is ever encoded.** The single
  > `cv::imwrite` in the sensor writes the float TIFF
  > (`edge_navigation/src/sensors/thermal_camera_sensor.cpp:438`) and nothing else. The palette
  > buffer *is* allocated and fetched on **every grab** — up to `thermal_burst_max_frames` per
  > capture — and then discarded (`:328,332-334`). The comment justifying the OpenCV dependency,
  > `edge_navigation/CMakeLists.txt:49`, still says "float TIFF + palette thumbnail encoding".
  > `docs/THERMAL_SIDECAR_FORMAT.md` is the authority on what the robot really emits.
  - ⚠️ Do **not** feed a **per-frame auto-normalized** image to an analysis
    pipeline — its gray→temp mapping changes every frame. Use the float field, or
    a **fixed** temperature window for any image tensor.

---

## 7. Our tools in this repo

| File | What it does |
|---|---|
| `python/snap_headless.py` | Headless single-shot (Python/ctypes): warm-up + flag, writes a viewable image + prints stats. Quickest smoke test. |
| `directbinding/snap_headless.cpp` | Headless single-shot (C++): warm-up + flag, writes `snap_thermal_C.tiff` (float32 °C) + `snap_thermal.json` (sidecar) + `snap_thumb.jpg` (SDK palette). This is the **reference implementation** the production sensor was derived from — note the production path drops the thumbnail. |

> `thermal-temp/snap_headless.cpp` at the top of that tree is byte-identical to
> `directbinding/snap_headless.cpp`, and **only the nested copy is built**. Confusingly,
> `edge_navigation/src/sensors/thermal_camera_sensor.cpp:5,34,126` cites the **unbuilt** top-level
> copy as its reference. Read the nested one.

Build/run:
```bash
cd directbinding/build && cmake .. && make snap_headless
./snap_headless ../../config/generic.xml
```

---

## 8. Open items for the cement-kiln use case

- Add `CaliExt-<serial>.xml` to `cali/` (was missing).
- Select a **higher calibrated temperature range** in the XML. **Done** — the boot range is
  150-900 and missions can switch per-run via `thermal_range`.
- Set **emissivity ≈ 0.9** (oxidized steel) + ambient/reflected temp. **Done** — shipped as
  `thermal_emissivity: 0.95`, `thermal_transmissivity: 1.0`, `thermal_reflected_temp_c: null`
  (`config/navigation_config.json:52-54`); `null` means the camera measures its own ambient.
- Kiln rotates in ~20 s → plan a **5-frames-every-4s capture with a per-pixel
  max-hold** to map the full shell circumference (separate tool, own filenames).

  > **Status: shipped, but without the max-hold and without separate filenames.** Burst capture
  > exists as an in-mission feature (`edge_navigation/src/mission/mission_command_impl.cpp:870-958`),
  > default interval 6000 ms (`config/navigation_config.json:65`), capped at
  > `thermal_burst_max_frames` = 20 (`:70`). Each frame is an ordinary `.tiff` + `.meta.json` pair
  > using the **standard** filename grammar, tagged with a shared `burst_id`. **The robot does no
  > combination, stacking or reduction** — reassembling circumferential coverage is ingest's job, and
  > the platform confirmed their summary worker does exactly that, including flagging short bursts
  > (`NAV_CONTRACT_ANSWERS.md` §G4). See `docs/THERMAL_SIDECAR_FORMAT.md`.
  >
  > Note also the interval should **not** be a divisor of the revolution period, or every frame lands
  > on the same sector (`navigation_config.json:64`).
