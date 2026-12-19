# vision_stack: raise the capture wait past the OAK reconnect window

**For:** whoever owns `edge_navigation/vision_stack/`
**From:** navigation/field-triage, 18 Aug 2026
**Context:** `docs/archive/aug_18_titan_logs.md` finding 1 (root cause) and finding 7

> **Status as of 2026-08-27 — partly done. Kept for the parts that are still open.**
>
> ✅ **The timeout was raised.** `inspection_session.py:90` now reads `capture_timeout_sec`,
> default **30**, applied at `:230`. The paired navigator-side change also landed:
> `luxonis_request_timeout_sec` is **45 s** (`edge_navigation/config/navigation_config.json:104`),
> preserving the invariant this document asks for. Note the deployed vision config carries no
> `capture_timeout_sec` key — the value in force is the hardcoded 30, not a configured one.
>
> ❌ **"Please check the worker's device-exception handling" was never addressed.**
> `oak_camera.py:87-93` still swallows the read exception and `inspection_session.py:288-289` still
> bare-`continue`s. There is no reconnect detection, no pipeline rebuild and no consecutive-failure
> counter anywhere. If the pipeline does not survive a FW crash, the longer wait returns a bad frame
> rather than a timeout — which is worse, not better.
>
> ❌ **A 504 still does not cancel the capture.** After `inspection_session.py:230-231` returns 504,
> the worker runs `_service_capture` (`:318-326`) → `_save_capture` → `_emit_capture` anyway, with
> the timed-out request's context. The navigator records `CAPTURE_FAILED` while the artifact
> uploads.

## The one-line change

`edge_navigation/vision_stack/inspection_session.py:225`, in `CameraSession.capture()`:

```python
if not self._capture_done.wait(timeout=10):     # <-- 10 s is too short
    return {"error": "capture timeout"}, 504
```

**Raise `timeout=10` to `timeout=30`.**

## Why 10 s is wrong

The Jetson's onboard NIC (`r8169`, eth0) intermittently wedges its transmit queue. The OAK-D
sits on that segment at `192.168.123.196`, so when it wedges the camera link drops, depthai's
firmware crashes, and depthai reconnects on its own.

**Measured OAK outage durations across the capture: 9 s, 13 s, 19 s, 21 s.**

The capture wait is 10 s. It expires *during* the reconnect, every time.

This is not a vision_stack bug — the NIC fault is a host/driver problem being investigated
separately. But the 10 s wait converts a recoverable blip into a lost inspection frame.

## The evidence — 12 Aug 2026, reconstructed true time

```
10:48:56.604  navigator POST /capture
10:49:02      depthai: Monitor thread - ping was missed, closing the device connection
10:49:04      depthai: Communication exception  (x2)
10:49:07      vision_stack -> 504 "capture timeout"     <-- 10.4 s after request
10:49:08.608  navigator retries POST /capture
10:49:09      depthai: FW crashed - trying to get out the crash dump
10:49:12      depthai: Device 599056737 has crashed
10:49:19      vision_stack -> 504 "capture timeout"     <-- 10.4 s after retry
10:49:22      depthai: Closed connection
10:49:23      depthai: Reconnection successful          <-- device is BACK
10:49:24      navigator tears the inspection down
```

The second attempt gave up at **10:49:19**. The device recovered at **10:49:23** — it missed
by **4 seconds**. A 15 s wait would have caught it; 30 s catches it with margin against the
21 s worst case observed.

Both frames were permanently lost. Client-visible as the 12 Aug Clinker Cooler mission.

## Important: this change is useless on its own

The navigator wraps the HTTP call in its own curl timeout:

- `edge_navigation/config/navigation_config.json` -> `"luxonis_request_timeout_sec": 15`
- applied at `src/sensors/luxonis_camera_sensor.cpp:83` and `:110` as `CURLOPT_TIMEOUT`

**15 s (outer) < 30 s (inner)** means curl would abort before vision_stack ever answers, and
you would see no improvement at all. The navigator side must be raised to ~35 s **at the same
time**. That change is ours and is already on the list — please coordinate so both land
together, and keep the invariant: **navigator timeout > vision_stack wait**.

## One thing we could not verify

We have no evidence about whether the capture worker thread produces frames correctly *after*
a device crash + reconnect, because in the observed case the mission tore the inspection down
one second after `Reconnection successful`. depthai reconnects itself, but if the pipeline or
output queue is dead after a FW crash, a longer wait will still return a bad frame or hang.

**Please check the worker's device-exception handling.** If the pipeline does not survive a
crash, the fix is a rebuild-on-reconnect rather than a longer wait, and the timeout change
alone will not be enough.

## Separate issue, same file area: cold-start `/inspection/start`

Seven mission-first captures failed with:

```
[MeasureCommand] Luxonis 'start' failed: start request failed: Timeout was reached
```

Dates: 07-30 10:39:42 - 07-31 09:45:35 - 07-31 11:28:07 - 08-03 09:09:51 - 08-03 10:45:22 -
08-11 09:29:06 - 08-12 10:38:50.

"Timeout was reached" is the curl error, not a 504 — so `/inspection/start` itself took longer
than the navigator's 15 s. **All seven are the first measure step of their mission**, which
points at loading the YOLO/torch detectors and cold-opening the device on demand
(`inspection_server.py` docstring: "loads detectors, opens device").

Unrelated to the NIC fault. Two candidate fixes, your call which is cleaner:

1. preload the detectors at service start rather than on first `/inspection/start`
2. or accept a longer start and let the raised navigator timeout absorb it

Note `/status` already reports `"device_connected": false` at navigator init, so the navigator
can tell the device is cold — a warm-up hook would be easy to trigger.

## Scope note

Sensor failures never abort a mission — `MeasureCommand` always returns `SUCCESS`
(`src/mission/mission_command_impl.cpp:1162`). So this is data loss, not mission loss:
9 lost frames across 433 measure steps in the capture. Worth fixing, not urgent in the way
the navigation-side changes are.
