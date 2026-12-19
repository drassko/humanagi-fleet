# Body Tilt in the Measure Step: Implementation Plan

**Drafted:** 2026-11-17. **Branch:** `a2w_edge_navigation`. **Status:** implemented 2026-11-17 on
the dev box (Tasks 0 to 7). The robot test list below is still to run. Where the code departs from
this plan, see "Implementation notes" at the end.

**Goal:** a measure step can pitch the A2-W's body to aim the Sorama sound imager. It does this
through the A2 sport API: BalanceStand (API 1002, lock the stance), then Euler (API 1007, body
pose). The tilt is an entry in the measure step's `sensors` list, like the gimbal. Before the step
ends, the robot returns level and goes back to default walk, so the next navigate starts from a
normal stance.

---

## Decisions (2026-11-17)

| # | Question | Decision |
|---|---|---|
| 1 | Where the tilt lives in the mission | An entry in `sensors`, like the gimbal: `{"sensor": "body_tilt", "body_pose": {"pitch": 15}}` |
| 2 | Units | Degrees, like `gimbal_pose`; converted to radians in code |
| 3 | Axes | Pitch only. **Positive = nose down** |
| 4 | Limit | The API's own: ±0.6 rad (±34.4°). Larger values are clamped with a warning, like the thermal fields |
| 5 | Settle time before the sensors fire | One config default, `body_tilt_settle_ms` |
| 6 | Motion | Same as `a2w_euler_tilt.py`: ramp at 50 Hz over 1.5 s |
| 11 | The tilt fails | Best effort: name it in the step summary and **measure anyway**, untilted |
| 12 | Returning to default walk fails | Retry; if the robot still isn't in default walk, `FAILED_CRITICAL` → CRITICAL_ERROR |
| 13 | Retries | Short and fixed (1 s apart), not `executeWithRetry`'s 2/6/14 s backoff |
| 14 | Cancel / e-stop while tilted | Cancel: return to walk first, then `CANCELLED`. E-stop: no body command (decision D2), documented |
| 15 | Which sensors | The Sorama (`sound_imager`) only. The entry is generic, but the docs say what it's for |
| 16 | Tilt in `.meta.json` | Not yet |
| 17 | Web app mission editor | Yes, in this work |
| 18 | Standalone `tilt` action | No, only inside a measure step |

---

## Context: what we know about the API

- **The call.** `SportClient::Euler(roll, pitch, yaw)` takes radians, ±0.6 per axis
  (`/opt/unitree_robotics/include/unitree/robot/a2/sport/sport_client.hpp:147-156`). Unitree's guide
  says to call BalanceStand once first. Euler has worked on the A2-W since the motion-controller
  OTA of 2026-10-23; before that it returned 3203 (API not implemented).
- **The intermittent `-1`.** It comes from the motion controller, not the SDK: client errors are
  31xx and RPC server errors 32xx. In the one failure we have:
  - It failed on the **first** Euler of the ramp, 1 s after BalanceStand returned 0.
  - That run **started in `ai_posture` (fsm 18)**. Every successful run started in normal sport
    mode.

  Our reading: the previous run left the robot in posture mode, because `StopMove` doesn't leave
  it. BalanceStand from posture mode starts a mode change, and the Euler arrived before the change
  finished. The design below never relies on a fixed sleep. It waits until `rt/lf/sportmodestate`
  reports default walk (mode 3, `A2_FSM_DEFAULT_WALK`) before tilting and before handing the robot
  back to navigation. Task 0 checks this reading.
- **The tilt holds without fresh commands** (Task 0). The script's 50 Hz re-send during its hold
  isn't needed: one ramp in, nothing while the Sorama captures, one ramp out.
- **Euler moves the robot into posture mode** (mode 18, `ai_posture`), and BalanceStand brings it
  back to default walk (mode 3) (Task 0).

---

## Behaviour

**A `body_tilt` entry** sets the body pitch to `body_pose.pitch` and leaves it there. The entries
after it run tilted. A later `body_tilt` entry with `pitch: 0` levels the body, but the robot stays
in posture mode until the step ends.

```json
{
  "action": "measure",
  "required": false,
  "sensors": [
    { "sensor": "body_tilt", "body_pose": { "pitch": 20 } },
    { "sensor": "sound_imager" },
    { "sensor": "body_tilt", "body_pose": { "pitch": 0 } }
  ]
}
```

**Tilting** (`setBodyPitch`):
1. **First tilt in the step:**
   - Send BalanceStand.
   - Wait up to 5 s for mode 3.
   - Ramp from level.
2. **Later tilts:** ramp from the pitch last commanded.
3. **The ramp:** 50 Hz over 1.5 s, the same constants as the script. It stops at the first
   refused call.
4. **Settle:** wait `body_tilt_settle_ms` after the ramp.
5. **Retry:** up to 3 attempts, 1 s apart. Each retry is BalanceStand, wait for mode 3, ramp from
   level (default walk means the body is level).
6. **After 3 failures:** record `body_tilt` in the step's failure summary and carry on. The Sorama
   still captures, untilted.

**Returning to walk** (`returnToWalk`). It runs once at the end of the step, if this step tilted
the body:
1. Ramp to level from the pitch last commanded. A failure here is only logged.
2. Send BalanceStand.
3. Wait up to 5 s for mode 3.

Steps 2–3 are retried up to 5 times, 1 s apart. If mode 3 is never reached, the step returns
`FAILED_CRITICAL` with the reason, the mission ends in CRITICAL_ERROR, and the robot is not driven
anywhere.

**Exits:**

| How the step ends | Return to walk? | Result |
|---|---|---|
| All entries done | yes | `SUCCESS` (measure stays best effort) |
| Cancel | yes | `CANCELLED`, so the drive home starts from a normal stance |
| Return to walk fails (after either of the above) | — | `FAILED_CRITICAL`, which wins over `CANCELLED` |
| Emergency stop | **no** | `EMERGENCY_STOP`. The robot stays tilted (D2: the NX never commands the body during an emergency). The next `stand_up` step's BalanceStand levels it |

`FAILED_CRITICAL` reaches the orchestrator's existing arm (`src/mission/mission_orchestrator.cpp:558`),
which reports `RECOVERY_FAILED` with `last_step_error_` as the message ("body tilt: robot did not
return to default walk: ..."), so we don't need a new `ErrorReason`.

---

## Tasks

One commit per task, authored by the user, with no co-author trailer. After every task:
`scripts/check_docs.sh` passes, the test project passes (`cd edge_navigation/test/build && cmake ..
&& make -j$(nproc) && ctest --output-on-failure`), and `edge_navigator` compiles
(`PATH=/usr/bin:/bin make`).

### Task 0: hold test on the robot (done 2026-11-17)

`~/Documents/a2w_playground/a2w_euler_hold_test.py` (written 2026-11-17). Run it on the NX:

```bash
~/a2w/.venv/bin/python ~/a2w/a2w_euler_hold_test.py br0          # ramp, like the tilt script
~/a2w/.venv/bin/python ~/a2w/a2w_euler_hold_test.py br0 single   # one Euler call, to see the jump
```

What it reports, and what each answer decides:

| It prints | Decides |
|---|---|
| Measured pitch over 10 s of silence | Holds → no hold thread. Sags → Task 2 adds the hold thread |
| `default walk before tilt` | Whether mode 3 is the right "ready to tilt" condition |
| Mode while tilted | For the docs only (18 or 15?) |
| `back to default walk` after BalanceStand | **Yes** → the exit sequence above stands. **No** → find the call that leaves posture mode before Task 2 |

**Results, 2026-11-17 (ramp run, all motions smooth):**
- Before the tilt: mode 3 (`ai_free_walk`), and the mode-3 wait passed.
- While tilted: **mode 18 (`ai_posture`)** in both `GetState` and `rt/lf/sportmodestate`, for the
  whole 10 s hold.
- BalanceStand from mode 18 returned 0 and brought the robot **back to mode 3**. The exit sequence
  stands as written.
- **The measured pitch can't be used:** `imu_state.rpy` on `rt/lf/sportmodestate` read +0.000
  throughout, tilted or not, so the A2-W leaves it empty. The hold has to be judged by eye.
- **The tilt holds.** The body stayed visibly pitched for the whole 10 s with no commands sent,
  so there is no hold thread.

### Task 1: pure helpers in `include/robot/a2_body.hpp`

- `A2_EULER_LIMIT_RAD = 0.6f`.
- `bodyPitchRadFromDeg(float deg)`: converts and clamps to the limit, and reports whether it
  clamped.
- `rampValue(start, end, step, steps)`: the script's linear interpolation.
- Tests in `test/unit/test_robot_a2.cpp`: clamping at ±34.4°, the sign passes through, ramp end
  points.

### Task 2: body control behind `IRobotController`

- **The interface.** Add `setBodyPitch(float rad)` and `returnToWalk()` to
  `include/robot/robot_controller.hpp`. Their default returns a new `RobotStateError::NOT_SUPPORTED`
  instead of a no-op `Ok()`: a platform without tilt must not report a tilt that never happened,
  which is the trap the header's comment warns about.
- **`RobotStateController`:**
  - Members `bodyPitch_` (last commanded, rad) and `bodyTilted_`, used only by the mission thread.
  - Each Euler and BalanceStand call takes `commandMutex_`.
  - The mode wait reads `cachedState_.mode` under `stateMutex_`, as `verifyState` does.
- **No hold thread.** Task 0 showed that the tilt holds on its own.
- **The mock.** `MockRobotController` (`test/mocks/mock_mission_mocks.hpp:216`) overrides both
  methods, with counters and scripted failures.

### Task 3: mission format

- **`include/mission/mission_config.hpp`:** add `struct BodyPose { float pitch = 0.0f; }` (degrees,
  positive = nose down), with `fromJson`/`toJson` alongside `GimbalPose`. Add
  `std::optional<BodyPose> body_pose` to `Measurement`.
- **`src/mission/mission_config.cpp`:**
  - Parse and serialise `body_pose`.
  - `isValid`: `body_tilt` requires `body_pose`, the same rule as `gimbal`.
  - Print it in the mission summary.
- **`config/sensors.json`:** add a `body_tilt` entry with no `file_extension` and
  `required_params: ["body_pose"]`, plus a `//` note that it isn't a real sensor (as for `wait`).
  This feeds `isValidSensorType` and the web editor's chip list.
- **Tests** in `test/unit/test_mission_orchestrator.cpp`, which already links `mission_config.cpp`:
  parse, the toJson round trip, and a `body_tilt` without `body_pose` being invalid.

### Task 4: config

`"body_tilt_settle_ms": 1000` in `config/navigation_config.json`, with a `//` note and a
`Config::getBodyTiltSettleMs()` getter that follows the `getThermalBurstMaxFrames` pattern. The cap
is the API constant from Task 1, not a config key.

### Task 5: `MeasureCommand`

- **Wiring.** The constructor takes `robot::IRobotController*`; `command_registry.cpp:63` passes the
  `robot_controller` it already holds.
- **The tilt branch.** Add a `body_tilt` branch in the sensor loop, beside the gimbal's
  (`src/mission/mission_command_impl.cpp:1154`). It calls `setBodyPitch`, records a failure in
  `step_failures_` and carries on, then waits the settle time through `interruptibleDwell`.
- **Returning to walk on every exit.** `execute()` today has many return points. Move its body
  into `runMeasurements()` and wrap it, so returning to walk happens in one place:

  ```cpp
  CommandResult MeasureCommand::execute(const MissionStep& step, const MissionConfig& config) {
      body_tilted_ = false;
      CommandResult result = runMeasurements(step, config);
      if (body_tilted_ && result != CommandResult::EMERGENCY_STOP) {
          auto walk = robot_controller_->returnToWalk();
          if (walk.isError()) {
              last_error_ = "body tilt: robot did not return to default walk: " + walk.errorMessage();
              return CommandResult::FAILED_CRITICAL;
          }
      }
      return result;
  }
  ```

  `body_tilted_` is set at the first BalanceStand, so a tilt that failed halfway still gets
  returned to walk.

### Task 6: web app mission editor

`edge_navigation/web_app/static/js/mission.js`, following the gimbal in four places:
- `addSensor` defaults `pitch = 0`.
- The chip renders a number input from −34 to 34, labelled `pitch (°, + nose down)`.
- `reconstructFromSteps` reads `body_pose.pitch`.
- `buildMissionJSON` writes `body_pose: {pitch}`.

The chip itself comes from the `sensors.json` entry (Task 3) through `/api/sensors`.

### Task 7: docs

- **`CLAUDE.md`:**
  - In the mission file format, add `body_tilt`.
  - The "`MeasureCommand::execute` never returns `FAILED`" paragraph stays true, but add that it
    can return `FAILED_CRITICAL` when the robot can't return to walk.
  - Add e-stop while tilted to the known gaps.
  - Add roll/yaw and the tilt in `.meta.json` to Future work.
- **`docs/ARCHITECTURE.md`:** the measure step's body control.
- **This file:** set the status and add implementation notes.

---

## Robot test list (after Task 6)

1. The anthrakas-style example above at one node: tilt 20°, Sorama capture, level. Then the next
   navigate starts normally.
2. Two tilts in one step (20° then 10°): the second ramps from 20°, not from level.
3. Cancel during the Sorama capture while tilted: the robot levels, reaches mode 3, then drives
   home.
4. `pitch: 40`: clamped to 34.4° with a warning.
5. Watch `rt/slam_info` and the pose during a tilt: no 503, and no pose jump after levelling.
6. Run 1 ten times in a row, to see whether the `-1` still appears and whether the retries absorb
   it.

## Not in this plan

- Roll and yaw.
- Recording the tilt in `.meta.json`.
- Levelling the body on `ClearError` after an e-stop.
- A standalone tilt action outside a measure step.
- Restricting `body_tilt` to steps that contain a `sound_imager`.

---

## Implementation notes (2026-11-17)

Where the code departs from the plan above, and why. All found while reviewing the plan against
the code before starting.

1. **Posture mode is read from the robot, not kept as a flag.** `setBodyPitch` decides whether to
   send BalanceStand by asking whether the cached `SportModeState.mode` is 18. A flag would go stale
   after an emergency stop: the next mission's `stand_up` levels the body, but the flag would still
   say 20°, and the next tilt would ramp from there, a jump.
2. **Retries ramp to level before BalanceStand.** Every retry, and every attempt to return to walk,
   goes through `resetToWalk`: ramp to level if pitched (a refused ramp is only logged), then
   BalanceStand, then wait for mode 3. Without the ramp, a retry would send BalanceStand from a
   pitched body.
3. **`returnToWalk` is immediate in mode 3.** It does nothing when the robot already reports default
   walk. That covers a tilt that failed before the first Euler was accepted.
4. **The mode wait is 5 s, not 3 s**, the value `a2w_euler_hold_test.py` used on the robot.
5. **`setBodyPitch` takes degrees.** The interface stays in the mission's units, like the gimbal's
   `setPose`. The A2-W controller converts to radians and clamps, so the limit lives with the
   platform that has it.
6. **The orchestrator's critical-failure message** used to say "robot position unknown" for every
   `FAILED_CRITICAL`. For a measure step it now says "robot not back in default walk"
   (`mission_orchestrator.cpp:560-566`). The mission result stays `FAILED_NAVIGATION`, the value any
   aborted measure already got: `MissionResult` crosses the platform contract, and there is no
   closer value.
7. **`MeasureCommand` is unit-tested** (`BodyTiltMeasureTest` in `test_mission_orchestrator.cpp`).
   The plan only had parse tests, but `ParkToChargeTest` showed a command can be built directly, so
   the return-to-walk rules (success, cancel, e-stop, failed tilt, failed walk) are covered. A
   further test checks the orchestrator's new message. The test count went from 373 to 390.
8. **No hold thread** (Task 0).
