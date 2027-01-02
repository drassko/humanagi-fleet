# F-43 Scripted dev fleet — execution checklist (EGM Lite)

Backlog: [docs/backlog.md](docs/backlog.md) § F-43 (Lite). Depends on F-10. Inputs: none.
Scope: dev and CI only (`packages/robot-sim`, its synthetic scene, `pnpm dev:fleet`). No platform service, contract, migration or install change.

Decisions taken in the critique (alternatives: [egm_lite_alternatives.md](egm_lite_alternatives.md)):
- **Control channel:** lines typed on the standard input of the `pnpm dev:fleet` terminal. No port. (A local HTTP port was rejected: a listening port on a robot process reads against CLAUDE.md rule 1, and it is more code.)
- **Offline periods:** a new `SimRobot.offlineFor(ms)`. The stream is dropped and reconnection is held for `ms`. The run timer keeps going and events buffer, as on a real link loss.
- **Scripts:** an optional `script` per robot in the existing scene file, on new robots only (SIM-13 and up). SIM-01 to SIM-12 keep their fixed states for the F-10 screen review. Names are never reused.
- **Operators versus scripts:** both act. A script step that no longer fits the robot's state (for example pause while in error) is logged and skipped, never thrown. `SIM-xx script off|on` stops or restarts one robot's script.

**Review baseline:** commit `01df99d` on `develop`. Pre-existing change: `docs/backlog.md` (F-43 set to `designing`), part of this task.

## Change targets

### Simulator core
- [x] [packages/robot-sim/src/robot.ts](packages/robot-sim/src/robot.ts): add `offlineFor(ms: number): void`. There is one mode only; the `clean` option was dropped in round 2 [4].
  - How the stream ends (review [2]): `dropConnection(conn, true)` and then `conn.call.cancel()`, so the server sees the stream end at once. `connectionLost()` un-marks recently sent events, so they are replayed after reconnect, as on a real link loss. Without the cancel, the server would keep the stream open, because `dropConnection()` only marks the connection dead locally ([robot.ts:446-452](packages/robot-sim/src/robot.ts#L446-L452)).
  - It sets `offlineUntil = now + ms` and calls `scheduleReconnect()`.
  - The hold gate (review [4]): the reconnect timer's callback ([robot.ts:454-461](packages/robot-sim/src/robot.ts#L454-L461)) checks `offlineUntil` before `connect()`. If the hold has not ended, it re-arms itself for the remaining time and does not connect. So a timer already pending when `offlineFor` is called (during backoff) cannot open a stream early. The `lost()` path goes through the same timer. The re-armed hold timer is stored in `this.reconnectTimer`, so `stop()` clears it (round 2 [5]).
  - When it is called while already offline, `offlineUntil` becomes the later of the two times (the hold is extended); no second stream opens.
  - Reconnecting after the hold resets the backoff, as a normal reconnect does.
  - The run timer is not cleared, so the run keeps stepping and its events buffer.
  - `stop()` clears the hold.
  - Doc comment: this is a dev-fleet and test aid, not robot behaviour.
- [x] [packages/robot-sim/src/robot.ts](packages/robot-sim/src/robot.ts): `abortRun(result = MISSION_RESULT_CANCELLED)` (mandatory, round 2 [1]).
  - It applies `endRun` semantics ([nav.ts:167-183](packages/robot-sim/src/nav.ts#L167-L183)): activity IDLE, `missionResult` set, `runId` kept (as `endRun` keeps it).
  - It emits `EVENT_TYPE_MISSION_FINISHED`, calls the private `runEnded(result, runId)` (so a dispatched run's COMPLETED ack is sent), clears the run timer, then calls `opts.onRunEnded(result)`.
  - It throws when there is no run.
- [x] [packages/robot-sim/src/robot.ts](packages/robot-sim/src/robot.ts): a read-only `report` getter (round 2 [3]) returning `{ battery, charging, link: {type, signal}, online }`; `online` means a live stream.
- [x] [packages/robot-sim/src/robot.ts](packages/robot-sim/src/robot.ts): `latchError` and `clearError` emit the error-raised and error-cleared events, as the STOP and RESET paths do in [nav.ts](packages/robot-sim/src/nav.ts) (round 2 [1]).
- [x] [packages/robot-sim/src/robot.ts](packages/robot-sim/src/robot.ts): `resumeRun()`, only if missing. Activity goes back to `resumeTo`; it throws when not paused.
- [x] [packages/robot-sim/src/script.ts](packages/robot-sim/src/script.ts) (new): the scene script model, parser and runner.
  - **Script shape:** `script: { repeat?: boolean, steps: Step[] }`. Each step is `{ afterS: number, do: Action }`, with `afterS` counted from the previous step, or from the start for the first step.
  - **Actions:**
    - `run`: start a manual run of the scene mission when idle;
    - `pause` and `resume`: the robot-side pause, and resuming the run;
    - `error {reason, message}` and `clear`;
    - `maintenance {reason}` and `maintenance-end`;
    - `battery {percent, charging?}`;
    - `link {type, signal}`;
    - `activity {idle|charging|navigating}`;
    - `offline {forS, how?}`.
  - **`parseScript(raw, robotName)`** validates the shape: numbers ≥ 0, known actions, known error reasons and link types, at least one step, and `repeat` with a total cycle > 0 s. Errors name the robot and step index.
  - **`applyAction(robot, action, mission)`** is the one mapping from action to `SimRobot` method, shared with the control channel. Most `SimRobot` setters have no state checks ([robot.ts:276-340](packages/robot-sim/src/robot.ts#L276-L340)), so `applyAction` enforces these preconditions itself and throws `Error(<reason>)` when one fails (review [1]):

    | Action | Allowed when | Otherwise |
    | --- | --- | --- |
    | `run` | idle | refused (`startManualRun` already throws) |
    | `pause` | running run, not paused | refused (`pauseRun` throws) |
    | `resume` | paused | refused |
    | `error` | any state except error | refused in error. During a run, the run is ended first with `abortRun()` (MISSION_FINISHED, result CANCELLED, `onRunEnded` called), then the error is latched. |
    | `clear` | error only | refused |
    | `maintenance` | idle, charging or navigating | refused during a run or in error |
    | `maintenance-end` | maintenance only | refused (`setMaintenance(null)` would return silently) |
    | `activity` | idle, charging or navigating, with no run | refused in error, maintenance or during a run |
    | `battery`, `link` | always | — |
    | `offline` | while connected or already offline | — (extends the hold) |

  - **`runScript(robot, script, ctx)`** (ctx: mission name, log, optional `onStep(index, action)` hook for tests, round 2 [2]) returns `{ stop(), setEnabled(on), enabled }`.
    - It runs on one `setTimeout` chain: at most one pending timer per script at any time.
    - Each step calls `applyAction` inside try/catch. A step that does not fit is logged as `robot-sim SIM-xx: step N (pause) skipped: <reason>` and the script continues.
    - `stop()` and `setEnabled(false)` cancel the pending timer. `setEnabled(true)` first cancels any pending timer, then restarts the script from step 0, so `script on` typed twice never runs two chains (review [5]). After `stop()`, `setEnabled` does nothing.
    - It ends after the last step unless `repeat` is set.
- [x] [packages/robot-sim/src/fleet.ts](packages/robot-sim/src/fleet.ts):
  - `SceneRobot` gains an optional `script`. `readScene` calls `parseScript` for each robot that has one, so a bad script fails at start with the robot named.
  - `runFleet` starts each robot's script after `applyStart` and keeps the handles. `RunningFleet` gains `scripts: Map<string, ScriptHandle>`.
  - `stop()` stops every script before stopping the robots. `signal.stopped` also guards the script timers.
- [x] [packages/robot-sim/src/control.ts](packages/robot-sim/src/control.ts) (new): the control-line parser and dispatcher. A line is `<robot> <command> [args]`, or `help` or `list`.
  - **Commands:** the script actions spelled for typing:
    - `battery 12 [charging]`;
    - `link wifi 40`;
    - `error position_lost "message"`, `clear`;
    - `maintenance "reason"`, `maintenance-end`;
    - `activity idle`;
    - `run`, `pause`, `resume`;
    - `offline 90`;
    - `script off|on`.
  - **Parser:** `parseControl(line)` returns either a command or `{ error }`. Quoted strings are supported.
  - **Dispatcher:** `applyControl(fleet, sceneNames, cmd, log)` reuses `applyAction`. `sceneNames` is every robot name in the scene; `RunningFleet.robots` holds only started robots (review [9]). It answers each case with its own one-line reason, and changes nothing: an unknown robot ("no robot SIM-99 in the scene"), a robot not started ("SIM-09 is not started in this scene") and an action that does not fit (the precondition's reason).
  - `list` prints each robot's name, activity, battery, whether it is online and whether its script is on, from `robot.report` and `robot.state`.
  - `script on|off` for a robot without a script replies "SIM-03 has no script" (round 2 [10]).
- [x] [packages/robot-sim/src/cli.ts](packages/robot-sim/src/cli.ts): in `--fleet` mode, read standard input lines with `node:readline` and pass them to `applyControl`.
  - The input stream is injectable, for the test.
  - Ctrl-C (review [6]): the reader is created with `terminal: false` and no `output`, so standard input is never put in raw mode and Ctrl-C stays the process `SIGINT` that `waitForEnd` ([cli.ts:134-141](packages/robot-sim/src/cli.ts#L134-L141)) listens for. (The planned forward of the reader's own `SIGINT` was removed in the diff review: with `terminal: false` readline never emits it.)
  - Print `robot-sim: type "help" for dev-fleet commands` once.
  - End of input (Ctrl-D, or no TTY in CI) leaves the fleet running until Ctrl-C or `--duration-ms`, as today. The reader is closed on exit.
- [x] [packages/robot-sim/src/index.ts](packages/robot-sim/src/index.ts): no export change expected (`services/api/scripts/dev-fleet.ts` reads only name, model and role). Touch only if typecheck needs it.

### Scene fixture
- [x] [packages/robot-sim/fixtures/synthetic/dev-fleet/dev-fleet.json](packages/robot-sim/fixtures/synthetic/dev-fleet/dev-fleet.json): update the description and add four scripted robots, keeping the synthetic header. SIM-01 to SIM-12 are unchanged.
  - **SIM-13** (A2-W, inspection): idle; `run` after 10 s, then a `battery` step 170 s later (repeat; a run every 180 s). Shows repeated runs from idle.
  - **SIM-14** (GO2-W, inspection): idle; `run` after 5 s, `pause` 12 s later (after its first waypoint), `resume` 30 s later, then a `battery` step 60 s later that ends the cycle (repeat; about 107 s).
  - **SIM-15** (A2-W, inspection, 4G): idle; `run` after 45 s, `offline 90` 15 s later (at 60 s, during the run), then a `battery` step 120 s later (repeat; 180 s). Shows Offline appearing and recovering, with a run in progress.
  - **SIM-16** (G1, guide): idle; `error position_lost` after 60 s, `clear` after 120 s (repeat). Shows a latched error that an operator can also reset.
  - Loop recovery (round 2 [6]): a cycle's `run` step is skipped (logged) when the robot is busy. So after a console stop, an END_MISSION or a typed `error`, the next cycle restarts the run. A typed `SIM-xx run` restarts it at once.
  - Quiet start (round 2 [7]): no `offline` or `error` step comes earlier than 60 s, so the existing tests (3–15 s windows, which count Hellos) see no drop.
  - `pnpm dev:fleet` registers the robots by scene name, so re-running it adds SIM-13 to SIM-16 to an existing dev tenant.

### Wrapper and docs
- [x] [deploy/compose/scripts/dev-fleet.sh](deploy/compose/scripts/dev-fleet.sh): extend the usage comment with the control commands (a pointer to `help`). Standard input already reaches robot-sim through `exec`; no code change expected (see ACK below).
- [x] [packages/robot-sim/README.md](packages/robot-sim/README.md): a "Scripted dev fleet (F-43)" section covering the script shape, the actions, the control commands, the offline semantics, and the rule that scripts and operators both act.
- [x] [docs/backlog.md](docs/backlog.md): set F-43 to `approved` after approval, `building`, then `done`. Add a one-line note of the decisions above.
- [x] [docs/designs/F-43-scripted-dev-fleet.md](docs/designs/F-43-scripted-dev-fleet.md): copy of this approved checklist (CLAUDE.md §5.1 step 4); re-copied after the diff review if it changed.
- [x] [docs/designs/README.md](docs/designs/README.md): register F-43.

### Tests (Vitest, `packages/robot-sim`)
- [x] `src/script.test.ts` (new):
  - **Parser:** accepts a valid script; rejects an unknown action, a negative `afterS`, an unknown error reason or link type, an empty `steps`, and a repeat whose cycle is 0 s. Each message names the robot and the step.
  - **Runner, with fake timers and a stub robot:** steps fire at their offsets; `repeat` loops; a step that throws is logged and skipped while the next step still runs; `stop()` cancels the pending step; `setEnabled(false/true)` stops, then restarts from step 0; `setEnabled(true)` twice leaves one chain (each step fires once per cycle); `setEnabled` after `stop()` does nothing.
  - **`applyAction` preconditions, against a real `SimRobot` with no server (state only):** one case per row of the table: each allowed case changes the state, and each refused case throws its reason and leaves the state unchanged. Also: `error` during a run ends the run with a MISSION_ENDED event and `onRunEnded` called, and `error` then `clear` leaves the robot idle with no run and no error ID.
- [x] `src/control.test.ts` (new): `script on` for a robot without a script replies that it has none. the parser handles quoting, unknown commands, missing arguments and `help`/`list`. The dispatcher answers an unknown robot and a robot not started with their two different messages and no call; a refused action prints its precondition reason. `script off` disables that robot's script; `script on` twice leaves one chain.
- [x] `src/offline.test.ts`: add `offlineFor(3_000)` over a real test link server, with the robot created with `waypointMs: 1_000`, so one run spans the hold (review [7]).
  - The server sees the stream end within 1 s.
  - No new Hello arrives before 3 s; one Hello arrives after.
  - The run kept stepping: after reconnect, the server receives waypoint events carrying the same run ID as before the hold, including ones produced during it.
  - Events produced while offline arrive after the reconnect's state snapshot.
  - Called during backoff (right after `robot.close()`, which schedules the reconnect; round 2 [8]): no Hello arrives before the hold ends (review [4]).
  - A second `offlineFor` during the hold extends it.
  - `stop()` during a re-armed hold leaves no timer pending (round 2 [5]). As built, the test runs over the real link rather than with fake timers, because `offlineFor` needs a started robot. It extends a hold so that the first timer re-arms itself, checks that the robot's `reconnectTimer` is set, calls `stop()`, checks that it is cleared, and then checks that no Hello arrives.
- [x] `src/fleet.test.ts`:
  - `readScene` accepts the updated default scene and rejects a scene whose script is bad, with the robot named.
  - Robot counts follow the scene (review [3]): [fleet.test.ts:23](packages/robot-sim/src/fleet.test.ts#L23) expects 16 robots instead of 12, and [fleet.test.ts:78](packages/robot-sim/src/fleet.test.ts#L78) 15 Hellos instead of 11. The other assertions on SIM-01 to SIM-12 are unchanged.
  - `runFleet`'s `stop()` cancels the scripts (review [8], round 2 [2] and [9]).
    - The test writes a small scene and a copy of the mission file into a temporary folder, for one robot named SIM-01. It reuses SIM-01's certificates and `robots.json` from the dev-fleet test helper.
    - The robot's script repeats a `battery` step every 0.2 s, and `runFleet` takes an `onStep` hook that is passed to the scripts.
    - The test counts steps through the hook: at least one before `stop()`, none in the 1 s after.
- [x] `src/cli.test.ts`:
  - The fleet wait in [cli.test.ts](packages/robot-sim/src/cli.test.ts) becomes 15 connected robots instead of 11 (review [3]).
  - In `--fleet` mode, a control line written to an injected input stream reaches the dispatcher: `SIM-01 battery 9` changes SIM-01's reported battery.
- [x] Automated checks: `pnpm --filter @humanagi/robot-sim test`, `pnpm lint`, `pnpm typecheck`, `pnpm check:docs`.
- [ ] Manual check (the deferred test; closes the two ACKs): `pnpm dev`, `pnpm dev:fleet -- --tenant "<tenant name>"`, and watch SIM-13 to SIM-16 cycle on the Fleet screen. Type `SIM-03 battery 9`, `SIM-04 offline 30` and `SIM-16 script off`, and confirm each on screen. Then press Ctrl-C and confirm the fleet stops.

## Deferred empirical tests
- The manual Fleet-screen check above: the Offline timing for SIM-15 (Offline within the F-10 bound of 20 s for a dropped link, and recovery after reconnect), and the console showing the scripted transitions. It is not automated: the end-to-end fleet specs run their own robots and stay unchanged.

## Unverified blind-spot risks
- [⏳ ACK] Ctrl-C with standard input read (review [6]): handled by `terminal: false`. To be confirmed in the manual check above.
- [⏳ ACK] `exec pnpm --filter … exec tsx src/cli.ts` in `dev-fleet.sh` keeps the terminal's standard input attached to robot-sim, with pnpm passing it through. To be checked in the manual run. If pnpm does not pass it, `dev-fleet.sh` calls `tsx` directly through the package's `node_modules/.bin`, a one-line change.
- [⏳ ACK] The run's event buffer while offline has no cap in `SimRobot`. Ninety seconds offline at the default speeds produces a few dozen events, so this is accepted for dev; nothing is added.

## Spec review round 1 (Goldfish, 9 findings, all accepted)
[1] action preconditions; [2] how `offlineFor` ends the stream; [3] robot counts in tests; [4] the offline hold against a pending reconnect timer; [5] `script on` twice; [6] Ctrl-C with readline; [7] the offline test's mission spanning the hold; [8] a stop test that can fail; [9] unknown versus not-started robots. Each fix is marked "(review [n])" above.

## Spec review round 2 (Goldfish, 10 findings, all accepted; the user chose `exec`)
[1] `abortRun` made mandatory, with the real event (`MISSION_FINISHED`), result CANCELLED, `runEnded` and `onRunEnded`; error events on latch and clear; [2] the stop test counts steps through an `onStep` hook; [3] a `report` getter; [4] the `clean` option dropped; [5] the hold timer in `reconnectTimer`, checked with fake timers; [6] the scripted robots restart their run each cycle; [7] no drop or error before 60 s; [8] the backoff test uses `close()`; [9] fixtures for the stop test; [10] the reply to `script on` when a robot has no script.

## Pre-review exclusions (agreed in the critique)
- No HTTP or other listening control port.
- No change to the console's end-to-end fleet specs or to any platform service.
- No battery-drain model (battery changes only by step or command).
- SIM-01 to SIM-12 keep fixed states; scripts only on SIM-13 to SIM-16.

---

### 🔍 Assumption Lifecycle Legend:
- `[⚠️ UNVERIFIED]`: Siloed external contract. Requires indisputable evidence to verify.
- `[⏳ ACK]`: Acknowledged assumption. Factual evidence unavailable; risk accepted and opaque-box empirical test strictly scheduled.

## Build notes (exec, 2026-12-18)
- Built against baseline `01df99d`. `pnpm --filter @humanagi/robot-sim test`: 191 passed (15 skipped, as before). `pnpm typecheck` and `pnpm lint` are clean.
- `abortRun(reason = "")` takes the reason the MISSION_FINISHED event carries (`latchError` passes its message); the result is always CANCELLED, so it takes no result parameter (diff review [2]).
- The reader is created with `terminal: false`, in which readline emits no `SIGINT`; Ctrl-C is the process `SIGINT` alone (diff review [3]). The manual check is the evidence.
- `offline` on a connected robot is covered in `offline.test.ts`, not in the precondition tests (diff review [4]).
- `latchError` itself ends a run in progress with `abortRun`, so every caller (scripts, controls, the scene's starting state) is safe; `applyAction` still refuses `error` when the robot is already in error.
- The `cellular_4g` link on SIM-15 is the scene's own starting value; scripts change only what their steps say.
- Standard input through `pnpm --filter … exec tsx src/cli.ts` (the first ACK) was checked with piped lines: `list`, `SIM-03 battery 9` and `SIM-99 run` reached the fleet and were answered. Still to do by hand: the Fleet-screen run against the stack, typing in a real terminal, and Ctrl-C.

## Diff review (Goldfish, round 1, 2026-12-18)
No P0 or P1 findings. Four small fixes, all applied: [1] the manual check split from the automated checks and left open; [2] `abortRun` takes only `reason`; [3] the dead `SIGINT` forward removed; [4] `pause` refused in error is tested, and the offline row's coverage is noted.

## Closed (2026-12-18)
F-43 marked done on the user's instruction. The manual check against the stack (the Fleet screen, typing in a real terminal, Ctrl-C) is not recorded here; its item and the two ACKs stay open until someone runs it.

## Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. The checklist above is kept as approved.

- **Accepted: SIM-13's scene.** F-12 extended it: the run captures at the mission's three POIs and finishes, then the battery step follows, within the same 180 s cycle; scripts also take scene-only upload actions (`capture`, `skip`, `lose`, `finish`, fault injections), and `applyAction` takes an `uploads` argument (F-12 §11).
- **Corrected: `offline`.** The action is `offline {forS}`; the `how` option was dropped with the `clean` mode in round 2.
- **Corrected: the runner.** It is `runScript(script, ctx)`, where `ctx` is `{ apply(action), log, onStep?(index, action, applied) }`: `apply` stands for the robot and the mission name.
- **Corrected: the `report` getter.** Its link is `{ type, signalPercent }`.

## Note (2027-01-02, F-18b)

`runEnded` also calls `onRunClosed(runId, result)` however a run ends, `abortRun` included, and the fleet wires `onCaptures` / `onRunClosed` to a per-robot `MissionUploads` when `--ingest` is given. So SIM-13's scripted run has its manifest finished at run end even without its `finish` step (F-18b §8).
