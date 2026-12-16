# Platform → Nav Stack: answers to the 82 contract questions

Reply to *"Go2-W Edge Navigation · nav stack ↔ platform — Nav Stack Contract Questions"* (audited 2026-08-26).
Answered from a five-agent audit of the platform repo on 2026-08-26. Every "we do X" below is cited to `file:line`
in the platform working tree so you can hold us to it.

**Legend**
- **[OURS]** — we own this; the answer below is binding on us.
- **[YOURS]** — your call. Where we have a constraint or an opinion it is stated, otherwise we have none.
- **[CHANGING]** — the answer requires a change on our side; it is on our list, referenced by number in §14.

---

## 1. Answer-first: D1 and C1

### D1 — How does a mission file reach the robot?

**You are right that there is no transfer path, and that is the actual design, not a hole we forgot to fill.**
Missions are authored **on the robot** (your web app) and flow *upward only*:

1. **Pull, robot → platform, read-only.** `MissionSync.SyncMissions` (`edge_comms_agent/agent/mission_sync_server.py:35-62`)
   streams every `*.json` under `/home/unitree/missions` and `/home/unitree/poses` as raw bytes — a plain filesystem
   read in our agent, never delegated to the nav stack. The gateway caches them (`services/api-gateway/src/missions/store.ts:32-78`)
   and serves them read-only to the console. Triggered by the operator's **SYNC MISSIONS** button, and automatically on
   every robot reconnect (`services/api-gateway/src/grpc/nav-service-server.ts:178-191`).
2. **Dispatch, platform → robot, path only.** The console builds the path by string-concatenation —
   `robotMissionPath()` returns `` `/home/unitree/missions/${fileName}` `` (`services/operator-console/src/mission.ts:44-46`) —
   and the gateway passes that string through unchanged as `StartMissionRequest.mission_file`
   (`services/api-gateway/src/grpc/robot-client.ts:66-68`). **No mission bytes ever travel downward.**

So: the console dispatches a file that your web app authored and that we previously read. It is not picking from a
list we put there. **Your web app is the authoritative authoring tool and we have no plan to build a second one** —
that answers D3 and K2 as well.

Two consequences we are fixing on our side (§14.1, §14.2): our agent contains a dormant `x-mission-json` code path
(`edge_comms_agent/agent/platform_server.py:91-104`) that would write a pushed mission to disk — it is dead, the
gateway never sets that header, and we are deleting it. And the hardcoded dispatch path will be derived from the sync
source instead of being a literal.

### C1 — Is `ExecuteDebugCommand` reachable from the gateway?

**Yes. Our agent re-exposes it on the robot's `wlan0:50051`, and we are removing it.**

`NavigatorServicer.ExecuteDebugCommand` (`edge_comms_agent/agent/platform_server.py:176-186`) opens a second
insecure loopback channel to you and proxies the request verbatim — no argument validation, no state check, no
permission tier beyond the same shared `x-api-key` that gates every other RPC
(`platform_server.py:44-59`, installed server-wide at `:214-217`).

Nothing in the API Gateway or the Operator Console calls it — `RobotClient` exposes only
`startMission`/`cancelMission`/`emergencyStop`/`clearError` (`services/api-gateway/src/grpc/robot-client.ts:28-34`),
and there is no debug UI. But it was **live and callable by anyone holding the api key**, which is the same single
key used for everything else. That is a real exposure, not a theoretical one, and it is ours — you exposed it on
loopback where it belongs; we published it to the network.

**[CHANGING]** We are deleting the passthrough from our `NavigatorServicer` (§14.3). Keep the RPC on loopback
`50052` for your own bench use — after our change it stops being reachable from the network entirely, so **you do
not need to gate it, build-flag it, or remove it on your side.**

---

## 2. Your three corrections

**Ask 1 — `mission_result` is level-triggered.** Agreed, verified, no change wanted. Our proto comment already
documents it that way (`services/api-gateway/proto/navigation_service.proto:61-68`).

**Ask 2 — the terminal frame does not exist.** **Withdrawn, and no change needed on your side.** You are right that
the frame is post-IDLE with identity cleared, and we already built for exactly that. Our gateway branches on
*presence of identity*, not on state: when `run_id`/`mission_id` are empty and state is IDLE, it calls
`completeActiveRunsForRobot()` (`services/api-gateway/src/grpc/nav-service-server.ts:160-171`,
`services/api-gateway/src/db/repository.ts:210-229`), attributing the result to the robot's single `in_progress`
run by `robot_id` alone. That is safe because your StartMission-only-from-IDLE invariant guarantees at most one
`in_progress` run per robot.

On your coalescing concern at `status_bridge.py:173-182`: that is the **docstring** of `_has_significant_change`;
the comparison is at `:183-194`. `mission_result` **is** in the coalescing key deliberately — the docstring says
*"a frame carrying only that change must never be coalesced away"*. Our second coalescer is real but is explicitly
built not to eat the terminal frame. **Please do not force a pre-IDLE emission or retain identity through IDLE on
our account.**

**Ask 3 — already satisfied, but inverted.** Correct, and both shapes are handled. A ClearError-driven IDLE that
still carries identity *and* a failed `mission_result` takes the "update this specific run" branch, where a terminal
`mission_result` overrides the `IDLE → completed` mapping (`nav-service-server.ts:145-159`). Without that override
the old code recorded a cleared failure as a clean completion — the comment at `:146-149` says so. **No change wanted.**

## 3. Your two further findings

**`ambient_temp_C` null-dropping — already fixed, keep sending `null`.** Our `_to_str` no longer drops null keys:
`json.dumps(None)` yields the string `"null"`, deliberately, *"preserving the difference between a key that was
measured-but-unavailable and one that was never sent"* (`edge_comms_agent/agent/upload_worker.py:295-307`, caller at
`:242-252`). Both consumers treat the literal `"null"` as absent: `metaText()`
(`services/ingest-worker/src/db/repository.ts:316-329`) and `_to_float()`
(`services/thermal-worker/src/processors/thermal.py:143-153`). **Keep emitting a genuine JSON `null` when the camera
reports its sentinel — that is the behaviour we want, and your comment explaining the distinction is correct.**

**`luxonis_camera` / `realsense` unmapped — correct, but deliberate, and nothing is silent.** Our routing table is
neither the set you quoted nor yours. Verbatim, `services/ingest-worker/src/db/repository.ts:221-232`:

```ts
const SENSOR_DISPOSITION: Record<string, string | null> = {
  thermal_camera: 'thermal_analysis',
  thermal:        'thermal_analysis',  // back-compat: legacy sensor_type
  microphone:     'audio_analysis',
  sound_imager:   'sound_image_analysis',
  luxonis_camera: null,  // production inspection camera — stills + video, no CV yet
  realsense:      null,  // test camera — no CV yet
  violation_detection: null,
};
```

`null` means **store-only, on purpose** — not unrouted-by-accident. Every upload, mapped or not, gets its blob
written to object storage and a full `processing_jobs` ledger row (`job_type='store_only'`, `status='stored'`) with
node, pose, metadata, `map_id`, `graph_id`, `node_name` all preserved
(`services/ingest-worker/src/db/repository.ts:260-295`). Luxonis imagery is stored and browsable today; what it does
not yet have is a **CV worker**, which is our roadmap item, not a contract gap. `camera` and `lidar` are not in our
table at all — you had an out-of-date copy.

---

## 4. A — Mission completion on the stream

- **A1 [OURS] — neither option. Change nothing.** See Ask 2 above. We attribute a result-bearing IDLE frame with no
  identity to the robot's single in-progress run. Forcing a pre-IDLE emission would add a race to your publisher for
  no gain on our side.
- **A2 [OURS] — retained identity would also be safe, but we don't need it.** We gate nothing on `run_id == ''`; the
  gateway's branch is `if (runId && missionId) … else if (state === 'IDLE')` (`nav-service-server.ts:145,160`), so
  populated identity always wins regardless of state. If you retained it, the console would cosmetically show the
  previous run's ID while idle (`ControlPanel.tsx:100-125` renders them as plain strings). Acceptable, not requested.
- **A3 [OURS] — current state at 1 Hz is sufficient. We do not need every transition.** We persist no phase history:
  `mission_runs` has only `status`, `started_at`, `completed_at`, `data_status` (`config/db/init.sql:40-51`), and each
  status frame is an upsert, not an append. A short measure vanishing between two navigates costs us nothing today.
- **A4 [OURS] — keep it empty until the run ends.** Our gateway only consults `mission_result` when `state == IDLE`
  (`nav-service-server.ts:151-152`); a provisional value mid-run would be silently ignored — safe, but useless.
  `ParkToChargeCommand` writing it mid-mission and promoting it at finalisation is fine, since nothing observes it
  until IDLE.
- **A5 [OURS] — yes, cancellation is a first-class outcome, and yes, a cancelled run's captures must still upload.**
  `MISSION_RESULT_CANCELLED → status='cancelled'` (`nav-service-server.ts:64-65`), distinct from `completed` and
  `failed` and treated as terminal for settling (`repository.ts:370-372`). Ingest never checks run status before
  accepting a chunk (`services/ingest-worker/src/handlers/upload.handler.ts:186-191`), so captures taken before the
  cancel land normally — that is intended, and it matters more once cancel means "return home" (B7).

## 5. B — Mission lifecycle semantics

- **B1 [YOURS, with a constraint] — best-effort is fine, but `DONE` after skips is not.** Today `MISSION_RESULT_DONE`
  maps straight to `status='completed'` (`nav-service-server.ts:58-63`) and nothing cross-checks completed against
  total nodes. **A run that skipped 8 of 20 waypoints is recorded and displayed identically to a clean one.** That is
  the single worst silent-data-loss path in the contract. Keep best-effort navigation if you prefer — but the *result*
  must distinguish "did everything" from "did most of it". Either a distinct result value or B3 below.
- **B2 [YOURS]** — no platform constraint. If you add mandatory waypoints, a per-step flag is more useful to us than
  a "last navigate is always mandatory" rule, because we'd eventually want to show which ones were required.
- **B3 [OURS — REQUESTED]** This is one of the two things we are actually asking you for. **Yes, we want per-waypoint
  outcomes.** Ride the **stream**, not the sidecars: a skipped waypoint produces no file, so it would never get a
  sidecar or a `processing_jobs` row — our per-file ledger structurally cannot represent it. A repeated
  `{node_id, outcome}` alongside `mission_completed_nodes` on `RobotStatus` is what fits. We'll add the storage
  (§14.7); nothing exists for it today.
- **B4 [YOURS] — add a separate waypoint pair; leave steps alone.** We read the pair as an opaque "N of M" progress
  readout only (`ControlPanel.tsx:117-119`), never persisted, never validated against the mission definition. Our
  proto comment says "Total mission waypoints" (`robot_navigator.proto:416`), so today it is simply wrong. Whichever
  way you go, tell us which it counts and we'll fix the comment.
- **B5 [OURS] — mission waypoints only.** We already stopped fabricating the array: `completed_nodes` is now sent
  unconditionally empty (`edge_comms_agent/agent/status_bridge.py:153-158`), with the proto documenting *"ALWAYS EMPTY
  today … do not populate it from the count"*. The console's "visited" node colouring (`MapPanel.tsx:26-31`) is
  therefore dark until you send real IDs. Intermediate graph hops have no consumer on our side.
- **B6 [YOURS] — forward progress only.** We render inspection stops, not traversal. A backtrack shown as a visit
  would be misleading in the console.
- **B7 [CHANGING — our proto is wrong, and this is a real ask]** We want **cancel = wrap up and come home**: abort the
  remaining waypoints, navigate to the dock, then IDLE with `MISSION_RESULT_CANCELLED`. Our proto currently says
  *"stops at current position … position is preserved - no navigation home occurs"* (`robot_navigator.proto:44-49`);
  **that comment is wrong and we are changing it** (§14.4), along with the console button label. Note the implication
  for your `// TODO: Temporary solution`: cancel must **not** call SLAM API 1901, because the robot needs its
  localisation to drive home. Your operator string in `grpc_commander.cpp:120` was closer to right than your proto.
- **B8 [OURS] — answered above: "wrap up and come home".** The hard "stop now" primitive stays `EmergencyStop`. Two
  buttons, two meanings: red **EMERGENCY STOP** halts; **End Mission & Return** wraps up.
- **B9 [YOURS] — yes, confirm the operator must ClearError first; fix your proto comment.** We hold no independent
  opinion: the console enables commands purely from the `allowed_actions` array you report
  (`ControlPanel.tsx:31,190-215`). Your `getAllowedActions` omitting `start_mission` in `CRITICAL_ERROR` is therefore
  already authoritative for us. Make `allowed_actions` the single source of truth and correct `robot_navigator.proto:112`.

## 6. C — Control path and safety

- **C1 [CHANGING]** — see §1.
- **C2 [OURS — we own the gateway gap]** There is **no server-side enforcement anywhere in our chain**. The gateway's
  four command routes do session auth, write an audit row, and forward
  (`services/api-gateway/src/routes/missions.ts:19-125`); `allowed_actions` is read in exactly one place, the console's
  `disabled=` props (`ControlPanel.tsx:31`), which is cosmetic. Our agent's `PlatformServer` adds no checks either. So
  **your per-RPC state guards are currently the only real guard in the system.** Please keep and extend them; we will
  add gateway-side checks as defence in depth (§14.5), not as a replacement. (The `CLAUDE.md:166 "backend enforces"`
  line you cite does not exist in our repo today — nothing at that location claims it.)
- **C3 [YOURS — needs your hardware answer]** Our UI promises the operator that EMERGENCY STOP *"immediately halts all
  movement"*, in any state, always accepted — that is our button (`ControlPanel.tsx:207`), our REST message
  (`missions.ts:101`), and our proto comment (`robot_navigator.proto:69-74`). If restarting SLAM without commanding
  the body is all that happens, **our UI is lying to the operator.** We'd rather you damp/stop the body first and we
  keep the copy, than soften the copy. Whether the last velocity command stays latched when SLAM is killed is exactly
  the thing that needs a hardware answer, and we can't give it.
- **C4 [OURS — our gap] Go async; we'll set deadlines regardless.** We set **zero gRPC deadlines** on either hop —
  neither `services/api-gateway/src/grpc/robot-client.ts:50-61` nor
  `edge_comms_agent/agent/nav_client.py:66-83` passes a timeout. Worse, the console has no in-flight state at all
  (`useRobotActions.ts:36-52` has no `isLoading`), so the operator sees literally nothing until the response lands.
  We are adding deadlines and a pending state (§14.6). If you go async: **there is no field on `RobotStatus` today
  that says "operation in progress"** — `allowed_actions` going empty is a weak proxy. Adding one is cheap and we'd
  consume it.
- **C5 [CHANGING] — TLS on that hop is a config toggle, and we are making it fail closed.** `PlatformServer` uses
  `ssl_server_credentials` when `PLATFORM_TLS_CERT`/`PLATFORM_TLS_KEY` are set, and silently falls back to
  `add_insecure_port` with only a warning log when they are not
  (`edge_comms_agent/agent/platform_server.py:221-237`; neither var is `_require()`d in
  `edge_comms_agent/agent/config.py:82-91`). Our reference `agent.env` sets both, so **the pilot install is TLS
  today** — but a stripped env file silently puts the bearer key in cleartext on the wireless link. We are making
  the agent refuse to start without them unless an explicit dev opt-out is set (§14.8). Your instinct was right.
- **C6 [OURS] — confirmed, permanent.** Our `NavClient` is the sole dialler of `127.0.0.1:50052`
  (`edge_comms_agent/agent/nav_client.py:58`); nothing else in our repo reaches it. Document us as the sole relay.
- **C7 [OURS] — yes, your docs were describing the wrong hop.** `50051` is **our agent's** platform-facing listener
  (`edge_comms_agent/agent/config.py:105`, `platform_server.py:4`). The nav stack was moved to loopback `50052`
  specifically to free `50051` for us — our own note records the request:
  *"50052 to avoid conflict with the agent's own ingest-facing port 50051"* (`docs/architecture/EDGE_COMMS_AGENT_PHASE2.md:39`).
  Full port map, so you can correct your docs precisely:

  | Service | Port | Bind | Role |
  |---|---|---|---|
  | Edge Comms Agent `PlatformServer` (ours) | 50051 | robot `wlan0` | control channel, gateway → agent |
  | Nav stack `RobotNavigator` (yours) | 50052 | robot loopback | agent's only nav dependency |
  | Ingest Worker (ours, server-side) | 50051 | server host | sensor upload, agent → server |
  | API Gateway `NavigationService` (ours) | 50060 | server host | status push, agent → server |
  | API Gateway REST/WS (ours) | 3000 behind Caddy | server host | operator console |

  Note `50051` appears twice — once on the robot (our control listener) and once on the server (ingest). Different
  hosts, no conflict, but it is probably how the confusion started.
- **C8 [YOURS] — no platform concept of local lockout exists, and we think it should be yours.** We have no signal
  path for "a human is standing next to the robot" and no way to acquire one; a physical interlock or a nav-stack
  maintenance mode is the right place. If you add one, report it on `RobotStatus` and we'll surface it in the console.
- **C9 [YOURS] — no battery gate for the pilot, on either side.** We don't gate dispatch (battery is display-only,
  `ControlPanel.tsx:107`) and we're not asking you to. Operators dispatch from the dock at full charge. Revisit before
  the pilot widens. If you do add a refusal later, `StartMissionResponse.success=false` + a human-readable
  `error_message` already surfaces correctly in our console — no new field needed.

## 7. D — Mission delivery

- **D1 [OURS]** — see §1.
- **D2 [OURS] — no, keep the path.** Given your web app authors missions and our sync only reads them, inline
  documents would invert the ownership we just confirmed. **We are removing our dormant `x-mission-json` branch**
  rather than wiring it up (§14.1). On the double-read race: we have our own version of it (the gateway records
  mission identity from *its cached copy* while you execute the *live file*), and we accept that — it is the cost of
  robot-authored missions, and it resolves itself on the next sync.
- **D3 [OURS] — your web app is authoritative. The console does not author, and will not.** There is no mission
  builder anywhere in `services/operator-console/src`. Console = sync + dispatch + review.
- **D4 [YOURS, but it matters to us] — please make the builder round-trip faithfully.** Since your builder is the only
  authoring tool, "silently rewrites on save" isn't a round-trip bug, it's the authoring semantics. Our cache is
  byte-identical and refreshed each sync, so a rewrite is safe for future dispatches — but it **reinterprets history**,
  because reports resolve node names from whatever pose file is currently synced. Destroying unknown top-level keys
  is the part that will bite us later.
- **D5 [OURS] — you mint `mission_id`; we never do.** We use the mission JSON's own `mission_id` verbatim
  (`services/api-gateway/src/missions/mission-meta.ts:16-17`), folding a non-UUID deterministically via MD5 as a
  legacy fallback (`mission-key.ts:24-30`). There is no platform concept of locking a mission after it has run.
- **D6 [OURS] — outcome plus node names; not waypoint geometry, for reports.** Report generation needs only
  `node_id → node_name` (`services/api-gateway/src/missions/report-context.ts:35-43`). The live console map does need
  full waypoint poses and the step sequence, but it fetches those from the synced mission/pose files each session and
  never persists them. **So no upward path for mission content is needed beyond the sync you already support.**
- **D7 [YOURS, we'd take it] — we have no map/graph inventory today.** Nothing tracks which maps a robot holds
  (`robots` table has no such column), and `GRAPH_NOT_LOADED` is not a value in our `ErrorReason` enum
  (`robot_navigator.proto:173-190`) — it would reach the operator only as free text. Preventing an impossible dispatch
  is desirable but is new work on both sides; not asking for it now.

## 8. E — Identity

- **E1 [OURS — contradiction resolved: keep writing it, we ignore the value].** Both halves of what you found are
  true. `robot_id` **is** in the sidecar's required set (`edge_comms_agent/agent/upload_worker.py:77-79`) — a sidecar
  missing the key is rejected — **and** the value is then discarded and replaced with our agent's own configured
  identity (`upload_worker.py:220-222`, commented `# canonical platform identity, not nav-stack UUID`). So we validate
  presence and ignore content. **Keep writing it exactly as you do now** — it costs you nothing and avoids touching the
  required-set contract. We'll document that the value is ignored.
- **E2 [OURS] — yes, the nav-stack UUID can be retired entirely.** Nothing platform-side keys on it. Our canonical
  robot identity is the `ROBOT_ID` env var configured on our agent (e.g. `"HGI-Go2W"`), which becomes `robots.name`;
  `robots.id` is a platform-minted UUID unrelated to yours.
- **E3 [OURS] — yours is canonical. We never remint.** Your UUIDv4 becomes our `mission_runs.id` primary key directly
  and the FK target for every measurement table. It is the **only** field we validate as a strict UUID with no
  fallback (`services/ingest-worker/src/handlers/upload.handler.ts:160-164`). Keep it a clean UUID **and never let it
  contain `__`** — see G6.
- **E4 [OURS] — sending it.** `docs/api/EDGE_CHANGES_GRAPH.md` is attached alongside this reply. It answers E5-E8 and
  most of G2-G3. Short version: your header/sidecar/proto side and our carry-and-store side are both **already shipped**;
  §5 lists graph archive, run pinning, derived identity and provenance as explicitly **not built**.
- **E5 [OURS] — yes, please run the backfill and start emitting `graph_id`.** We carry and store it end-to-end today
  (`processing_jobs.graph_id`, `vision_detections.graph_id`, both nullable) and it reads NULL on every row because no
  shipped graph has an identity header. The plumbing is waiting on you.
- **E6 [OURS] — the pair is required; we do not infer the graph from the mission.** We store bare `node_id` as an int
  and it is a weak label until paired. Our display path resolves the pose graph from the mission's
  `relocate.graph_file` **filename**, which is a *different* identity channel from the `graph_id` UUID we store on
  measurements — two parallel paths we have not yet reconciled (§14.9). That is our mess, not yours; `graph_id` is
  what fixes it.
- **E7 [OURS] — acceptable, don't withhold `node_id`.** `graph_id` is captured from the first chunk of a stream and
  absent means "no opinion", never an overwrite (`upload.handler.ts:174-176`). A PREPARE-phase node with no graph is
  stored with a NULL graph, which is honest. Withholding `node_id` would lose information for no gain.
- **E8 [OURS] — you own map identity; we consume it and never mint.** Deliberate, and documented:
  *"`map_id` is deliberately not requested \[on RobotStatus\] — the platform derives it from `graph_id` via the graph
  header. One authority per fact."* (`EDGE_CHANGES_GRAPH.md:157-158`). That your `maps.json` registry has three
  implementations in two languages under one advisory lock is a robustness concern on your side, but the ownership is
  correct.

## 9. F — Sensor types and routing

Our real table is in §3 above. The overlap is larger than you thought, and nothing is silently dropped.

- **F1 [OURS] — extend neither; the two lists you compared were both wrong.** You had a stale copy of ours.
  `luxonis_camera` and `realsense` are **known store-only** types with explicit `null` dispositions — stored,
  ledgered, browsable, just not CV-processed yet. **Do not rename anything.** Keep `luxonis_camera`, `realsense`,
  `thermal_camera`, `microphone`, `sound_imager` exactly as they are.
- **F2 [OURS] — yes, we need to tell the cameras apart; do not collapse them to `camera`.** `sensor_type` is our only
  discriminator: it keys routing and the storage path (`{robot_id}/{run_id}/raw/{sensor_type}/…`). Collapsing them
  would merge the production inspection camera with a test camera in the same prefix.
- **F3 [OURS] — `thermal_camera` is canonical; `thermal` is a permanent back-compat alias.** Both route to
  `thermal_analysis` and both are grouped as one in reports. Use `thermal_camera` for everything new; we won't remove
  `thermal` (it would orphan historical rows).
- **F4 [OURS] — `lidar` is not in our table and never was.** No worker, no column, no artifact expected. Your LiDAR
  feeding SLAM only is exactly right. Our `SENSOR_DATA_FORMATS.md` still lists a LiDAR type as `TBD` — aspirational
  documentation, not a contract.
- **F5 [OURS] — `violation_detection` yes, `camera` no, `camera_recording` please rename.**
  `violation_detection` is fully supported end-to-end: known store-only *and* parsed into a structured
  `vision_detections` row (violation type, alert level, confidence, detail) at
  `upload.handler.ts:393-407`. `camera` is dead on our side. **`camera_recording` is not a type we route** — the only
  reference in our entire repo is one stale Grafana panel, which we are fixing (§14.10). **Please emit video as
  `sensor_type=luxonis_camera` with an `.mp4` extension** — it is the same camera, and `file_extension` is a
  sufficient discriminator. Adding a sensor type for a capture mode is the wrong axis.
- **F6 [OURS] — remove `gimbal` from the registry, or at least don't emit a file.** We expect no gimbal file and have
  no slot for a pose record; every `SensorDataChunk` already carries a `Pose` regardless of sensor. Your
  `file_extension: "json"` and the documented metadata shape in `Mission_sentinel.md:110-114` describe something that
  is never written — worth deleting on your side.
- **F7 [OURS] — filter `wait` out.** It is mission orchestration, not a sensor. We don't want it in the authoritative
  list.
- **F8 [OURS] — RealSense is still fitted; keep it.** Keep it registered and keep the type. Store-only on our side for
  now.
- **F9 [YOURS — and yes, we agree with you]** **Refuse the mission at load.** Our ingest is deliberately open-set: an
  unknown `sensor_type` is **never rejected**, it is stored with node/pose/metadata intact plus a single `WARN` log
  (`upload.handler.ts:371-378`) — because our design goal is never to lose data over a naming mismatch. That is the
  right behaviour for a receiver and the wrong place to catch a typo. **You are the only side that can catch it before
  it produces a run that measures nothing and reports SUCCESS.** Reject at mission load; we'll keep accepting whatever
  arrives.

## 10. G — Sidecars and metadata

- **G1 [OURS] — resolved, keep sending `null`.** See §3.
- **G2 [OURS] — absent and empty are identical to us; keep omitting.** Both become NULL and never overwrite a known
  value (`uuidOrNull`/`textOrNull`, `upload.handler.ts:90-104`, plus `COALESCE(NULLIF($2, ''), …)` in the queries).
  Omission is stylistically preferred and matches the documented contract — **keep never writing placeholders.**
- **G3 [OURS — confirmed, and we have our own bug here]** Confirmed: we want omission, and we will store NULL rather
  than identity. But **our agent currently defeats that**: `upload_worker.py:210-217` defaults a missing pose to
  `(0,0,0, qw=1.0)` before sending, so a capture with no fix is already indistinguishable from one at the map origin
  by the time it reaches ingest. The DB column is nullable and never NULL in practice. **Ours to fix** (§14.11) — keep
  omitting the key.
- **G4 [OURS] — yes, we reconstruct bursts, and a short burst is handled correctly.** `summary-worker` groups frames
  by `burst_id`, aggregates peak/min/mean across the burst, and **explicitly flags when fewer frames arrived than
  `burst_count` requested** (`services/summary-worker/src/report/template.ts:253-256,301-370,524-535`). So a
  mid-burst failure renders as a short burst, not as data loss. Strings are fine — the metadata map is
  `map<string,string>` by design. `burst_interval_ms` and `capture_mode` are carried but unused; keep sending them.
- **G5 [OURS] — we compare them, but only onto a JPEG.** `range_requested != range_actual` raises a `RANGE MISMATCH`
  badge burned into the annotated preview (`services/thermal-worker/src/processors/thermal.py:482-485`), and clamp
  detection correctly keys off `range_actual` (`:249-265`) — so **the temperatures themselves are calibrated against
  the right band.** But the mismatch is not a column, not queryable, not alertable; an operator only sees it if they
  open that specific image. **Ours to fix** (§14.12). Keep emitting both fields — they are doing real work.
- **G6 [OURS — please add the guard]** Our enumerator splits the stem on `__` and requires exactly three parts
  (`edge_comms_agent/agent/queue_monitor.py:185-189`). A fourth part does **not** go to `rejected/` — the file is
  skipped and **stays in `pending/` forever**, re-logged as an error on every scan, never uploaded, never filed. That
  is worse than a rejection because it is invisible. **Yes, please add the same guard the Python writer has.** We are
  also fixing our side to file the failure instead of looping (§14.13).
- **G7 [OURS] — we have not observed one, but that is not an answer we're willing to rely on.** A torn read is a
  **permanent, terminal rejection on first attempt** — `json.JSONDecodeError` → `REJECTED` → moved to `rejected/`,
  documented as "never rescanned". There is no retry and no settle-window, so we cannot distinguish "caught mid-write"
  from "malformed forever". **Please make the C++ writer atomic (temp file + `rename()`), matching your Python
  writer.** We'd rather this be correct by construction than rely on nobody having noticed it yet; we'll add a
  settle-window on our side as defence in depth (§14.14), but that is belt-and-braces, not the fix.
- **G8 [OURS] — we clean up `done/` on a timer; nobody handles disk pressure.** Successful uploads move
  `uploading/ → done/`, and `done/` is swept of files older than 7 days at most once an hour
  (`queue_monitor.py:260-278`, `config.py:112`). **There is no disk-space awareness anywhere in our agent** — no
  free-space check, no early eviction. A long Wi-Fi outage that fills the disk faster than the retention window drains
  it is unhandled on our side today. Our gap (§14.15). Your side should keep capturing and let us drain; refusing new
  missions on a full queue would be a reasonable backstop if you want one, but we're not asking for it yet.
- **G9 [OURS] — no, nothing surfaces queue depth today, and there is no field for it.** `NavigationStatus` has nothing
  queue-related and `queue_monitor` only logs its counts. Combined with G6/G7 this means a stuck file is invisible
  without SSH. **Ours to add** (§14.16) — no proto change needed from you, since our agent already knows the numbers.

## 11. H — Status stream mechanics

- **H1 [OURS] — delete the field and the flags.** We send `min_interval_ms=1000` and never vary it
  (`edge_comms_agent/agent/nav_client.py:110-114`); no caller overrides it. We don't depend on it being honoured
  because our bridge coalesces on **content**, not rate. Dropping the field costs us one line.
- **H2 [OURS] — remove them, provided the response fields stay populated.** We set both `true`, always, and consume
  pose and battery unconditionally. To be explicit, because the distinction matters: removing the **request toggles**
  is free for us; if removal instead means `current_pose`/`pose_valid`/`battery_soc`/`is_charging`/`battery_current_ma`
  stop being populated by default, that breaks the console. We assume you mean the former. We agree the bandwidth
  saving is meaningless.
- **H3 [OURS] — delete it.** We never read `pose_age_ms` anywhere; only `pose_valid`
  (`edge_comms_agent/agent/status_bridge.py:130`). No cost to us either way, and a field whose encoding destroys its
  own meaning is worse than no field.
- **H4 [OURS] — one, today.** Exactly one persistent subscriber per robot: our `StatusBridge`, opened once at agent
  startup and held for the process lifetime. A second path exists in our `PlatformServer` proxy RPC but **nothing
  calls it** — and it disappears in spirit once we strip that servicer down (§14.3). **Make the fan-out non-blocking
  regardless** — one wedged peer stalling the publish thread and blocking every subscribe is a self-inflicted outage
  waiting to happen, independent of how many subscribers we open.
- **H5 [OURS] — confirmed, it accumulates slowly, and flaky Wi-Fi is not the driver.** Worth correcting: the stream
  you're asking about is our **loopback** connection to you, which reconnects on 1s→60s exponential backoff with
  ±50% jitter (`nav_client.py:107-142`) — capped at once a minute during a sustained outage. Wi-Fi flakiness affects a
  *different* connection (our outbound `UpdateStatus` to the gateway, same backoff shape). So the real driver of your
  leak rate is **nav-stack restarts**, not Wi-Fi. A week of flaky Wi-Fi is fine; a week of crash-looping is not.
- **H6 [OURS] — we genuinely cannot tell "starting" from "gone", and both show the operator the same thing.** Our only
  liveness signal is time-since-last-tick (`status_bridge.py:219-230`), and the console flips to inactive after 7s of
  silence. A readiness/health service would let us say "nav starting" instead of "disconnected" — **useful, but it is
  the fourth-most-valuable thing on this list and we are not asking for it now.** If it's cheap alongside other work,
  we'd consume it.
- **H7 [OURS] — not special; we re-derive from whatever arrives.** Every frame goes through one path
  (`nav_client.py:116-123`), and the first frame is forwarded unconditionally because "changed from nothing" is always
  significant (`status_bridge.py:182-183`). **You can drop the synchronous snapshot inside `subscribe()`** — which
  also removes a status build while holding the subscriber mutex, which is probably worth doing for H4's sake.

## 12. I — Errors and recovery

- **I1 [OURS] — `1` is `ERROR_REASON_EMERGENCY_STOP`, and it is the only value we read.** We compare it once
  (`edge_comms_agent/agent/status_bridge.py:75,107-109`) to split `EMERGENCY_STOP` from generic `ERROR`. **Values 2-5
  all collapse to the same generic ERROR**, and worse, `error_reason` is **dropped entirely** at our bridge — our
  `NavigationStatus` has no such field, so the console never sees it in any form. The operator gets a red badge and
  whatever free text you put in `error_message`.
- **I2 [OURS — REQUESTED]** This is the second of our two real asks. **Yes, the console wants to explain the cause.**
  Binary recoverable/not is not enough: "relocation failed at the start pose" and "adapter failure" call for
  completely different operator actions, and today they are the same red badge. We will carry `error_reason` through
  to the console (§14.17) — that is our work, it needs no proto change from you, and it makes the taxonomy you already
  populate actually reach a human. **Please keep populating the full enum**, and consider populating it outside
  `CRITICAL_ERROR` too.
- **I3 [YOURS] — manual recovery is the right intent for the pilot.** A robot that tries to drive home while in an
  error state it can't characterise is worse than one that stops. Blocking a walkway is an operations problem we can
  live with at one site; an uncommanded drive is not.
- **I4 [YOURS] — keep it robot-local.** We don't want recovery policy in the console. Site-tunable strategy selection
  is a deployment concern; five unreachable strategies at the shipped config is a config-hygiene issue on your side,
  not a platform surface.
- **I5 [YOURS, deferred] — log-analysis concern for now.** We have nowhere to put recovery counters: no proto field,
  no column, no UI. `error_message` free text is the only channel that reaches an operator today without platform
  work. If "a majority of failed missions terminate through recovery exhaustion" is really true, that is worth saying
  out loud in `error_message` right now — it costs you nothing and we'd surface it immediately.
- **I6 [YOURS, and this is the one to prioritise among I3-I6]** If relocation failure is the dominant field failure
  and a failed relocate aborts before any waypoint, then **the console shows a run that did nothing, with no reason.**
  Attempt counts and the ICP rejection reason in `error_message` would make a bad start pose remotely diagnosable
  today, with no schema change on either side. That is a much better return than structured telemetry.

## 13. J, K, L — Fleet, versioning, web app, operations

- **J1 [OURS] — one pilot robot now, designed for a fleet.** Our schema and status ingestion are multi-robot
  (`robots` registry, per-robot connection map). Our **command** path is not yet: the gateway builds one client from a
  single `ROBOT_GRPC_ADDR` and cancel/e-stop ignore the robot in the URL — our gap, on our list (§14.18). Plan for
  5-20 robots within a year: **please don't hardcode absolute paths or assume a single install identity.**
- **J2 [OURS] — no lockstep, and skew is the normal operating condition.** Your bridge and our agent are separate
  systemd units installed from separate repos; our server-side OTA never touches the robot. Our agent tolerates the
  nav bridge being absent (uploads keep working). **Design every change as additive.**
- **J3 [OURS] — keep the field, don't maintain it yet.** We read `protocol_version` nowhere. Our actual compatibility
  strategy is per-field optionality — `getattr` defaults on our side plus the "empty means no opinion" contract — and
  it has carried two additive changes (`mission_name`, `graph_id`) without a version check. Start reading it the day
  someone proposes a non-additive change; that's the point of a `_v2.proto`, which our versioning doc already
  describes.
- **J4 [OURS] — additive-only, no coordinated release needed.** We diffed all copies: `robot_navigator.proto`,
  `navigation_service.proto`, `ingest.proto` and `mission_sync.proto` are **byte-identical** across
  `docs/api/`, `edge_comms_agent/proto/` and the service copies. Only our **mock-robot** simulator has drifted
  (missing `mission_name`, `graph_id`, `mission_result` and the whole `MissionResult` enum) — our file, our fix
  (§14.19). Our stubs are generated at install time on the robot and loaded at runtime by the TS services, never
  committed, so a proto change takes effect on next start. **Everything in this document can be batched additively.**
- **J5 [OURS] — worth doing, and we'll host it.** We already publish an OCI `deploy-bundle` to GHCR with a pinned
  `VERSION`, pulled with plain `docker pull`/`docker cp` and no extra tooling. A `proto-bundle` alongside it, semver'd,
  is the natural shared artifact for both sides to consume instead of hand-copying. Not urgent — the three live copies
  agree today — but it is what would have caught our own mock-robot drift.
- **K1 [OURS] — permanently yours.** We have no plan to own mapping, stitching, pose capture or graph editing. Our
  console shows a read-only map. Keep the laptop-on-the-robot workflow.
- **K2 [OURS] — keep it; it is the only authoring tool and we're not building a replacement.** See D3/D4.
- **K3 [OURS] — desirable, not now.** We store `map_id`/`graph_id`/`node_name` per measurement, so inventory today is
  derived row-by-row from whatever happened to be measured. A real inventory is the "graph archive" / "run pinning"
  work in `EDGE_CHANGES_GRAPH.md` §5, explicitly unbuilt. Not blocking.
- **K4 [YOURS — but we'll back you loudly].** Not our app; nothing in our repo touches port 5000. It matters to us
  because **our threat model already assumes the robot's `wlan0` is on a customer LAN that isn't fully trusted** —
  that is precisely why we TLS- and key-gate our own listener on that same interface (C5). An unauthenticated
  `0.0.0.0:5000` with `cors_allowed_origins='*'` that spawns processes and writes the filesystem sits on the same
  segment and undercuts that assumption: anyone who can reach our hardened port can reach your open one. **Yes — bind
  it to loopback and reach it over an SSH tunnel.** We consider this the highest-severity item in the whole document,
  ours included.
- **L1 [OURS] — stop writing the sentinel immediately. No deprecation window needed.** We never read it. Our upload
  glob is `*.meta.json`, which `MISSION_COMPLETE__{run_id}` does not match, so the file is never opened, parsed, moved
  or acted on — our own source comment says *"The nav stack team can stop writing them at any time."*
  (`queue_monitor.py:27-29`). Flushes are triggered by nav state entering IDLE, once at startup, and a periodic
  fallback timer — never by a file.
- **L2 [OURS] — nothing else reads it.** Repo-wide grep finds no ops or debug script referencing it. Confirm nothing
  on **your** side depends on it before you drop it; we're clear.
- **L3 [YOURS, deferred] — journald plus telemetry is enough for now.** Our own agent logs to journald only, nothing
  pulls logs centrally, and there is no RPC seam for it — adding one is real work on both sides. Two notes: your
  configured rotating file sink never being initialised means `log_file_path`/`log_level` are inert, which is worth
  fixing regardless of us. And on the missing RTC — **we don't correct for it either**; our agent stamps from the
  robot's local OS clock with no sync logic, so boot-time timestamps are unreliable on both sides of the boundary.
  That is a shared problem worth a shared fix (NTP on the robot) more than a log-shipping one.
- **L4 [OURS, deferred] — not yet, and `audit_log` is the wrong sink.** There is a designed seam —
  `POST /api/v1/alerts` with `source: "edge-comms-agent"` — schema-ready and documented, but **unbuilt: nothing pushes
  today**. Waypoint-level granularity via that path would need new detection logic on both sides. **Do B3 (per-waypoint
  outcomes on the stream) first** — it delivers most of the value for far less work, and a structured event log can
  come later if B3 proves insufficient.

---

## 14. What we are changing on our side

Listed because several answers above are only true once these land. Numbered for reference from the text.

**Safety / security**
1. Remove the dead `x-mission-json` branch from `platform_server.py:91-104` and the now-unused `MissionStore` write path.
2. Derive the dispatch path from the sync source instead of hardcoding `/home/unitree/missions/` in `mission.ts:44-46`.
3. **Remove `ExecuteDebugCommand` from our `NavigatorServicer`** (`platform_server.py:176-186`) — closes C1.
4. Correct the `CancelMission` proto comment and the console button to "abort remaining waypoints, return to dock" (B7/B8).
5. Add server-side state validation in the gateway's four command routes as defence in depth (C2).
6. Add gRPC deadlines on both hops and an in-flight/pending state in the console (C4).
8. Make the agent fail closed without `PLATFORM_TLS_CERT`/`KEY`, behind an explicit dev opt-out (C5).

**Data correctness**
7. Storage for per-waypoint outcomes, once B3 lands.
9. Reconcile the two graph-identity paths — `relocate.graph_file` filename for display vs. `graph_id` UUID on measurements (E6).
10. Fix the stale `camera_recording` Grafana panel to query `luxonis_camera` + `.mp4` (F5).
11. Stop defaulting an absent pose to `(0,0,0,qw=1)` in `upload_worker.py:210-217`; store NULL (G3).
12. Persist the thermal `range_requested`/`range_actual` mismatch instead of only badging the preview JPEG (G5).
13. File a filename-grammar parse failure to `rejected/` instead of leaving it looping in `pending/` (G6).
14. Add a settle-window before reading a `.meta.json`, as defence against torn writes (G7).
15. Give the agent disk-space awareness so a long outage cannot silently fill the robot (G8).
16. Surface upload queue depth and rejection count on the status stream (G9).
17. Carry `error_reason` through the bridge to the console and render the taxonomy (I1/I2).

**Housekeeping**
18. Per-robot command routing in the gateway — one client map, and honour the robot in the URL for cancel/e-stop (J1).
19. Refresh the stale `mock-robot` proto copies (J4).
20. Fix the console's `StatusBadge` colour map, whose keys (`CANCELLED`, `ABORTED`, `GOAL_REACHED`) match no value we
    actually send — cancellation may not render distinctly today.

## 15. Summary — what we are actually asking you for

Everything else above is either "no change", "yours to decide", or ours to fix. In priority order:

1. **Per-waypoint outcomes on the status stream (B3)** — a run that skipped 8 of 20 waypoints currently reports
   identically to a clean one, everywhere in our platform. Biggest silent-data-loss path in the contract.
2. **Cancel = wrap up and come home (B7/B8)** — and therefore cancel must **not** destroy localisation. Our proto
   comment is wrong and we are fixing it.
3. **Keep populating the full `error_reason` enum (I1/I2)**, and put relocation attempt counts and the ICP rejection
   reason into `error_message` today (I6). We'll do the work to get it to the operator.
4. **Make the C++ sidecar writer atomic, and add the `__` filename guard (G6/G7)** — a torn read is a permanent,
   unrecoverable rejection on our side, and a `__` in a run id makes a file invisible forever.
5. **Reject unknown sensor types at mission load (F9)** — you are the only side that can, because our ingest is
   deliberately open-set and will never reject one.
6. **Run the graph-identity backfill and start emitting `graph_id` (E5)** — our side has been shipped and reading NULL.
7. **Emit video as `luxonis_camera` + `.mp4`, not `camera_recording` (F5).** Don't rename any other sensor type.
8. **Bind the on-robot web app to loopback (K4).** Highest severity item in this document.
9. **Stop writing the mission sentinel whenever you like (L1)** — we never read it.
10. **Free deletions**: `min_interval_ms`, `include_pose`, `include_battery`, `pose_age_ms` (H1-H3). Make the status
    fan-out non-blocking regardless of subscriber count (H4).
