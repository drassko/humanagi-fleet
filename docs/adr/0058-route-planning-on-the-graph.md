# ADR-0058: Route planning on the published graph

- **Status:** Accepted
- **Date:** 2026-12-27
- **Decision log:** — (refines D-24; no decision of its own)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Design:** [F-16](../designs/F-16-route-planning-engine.md) (F16-D1 to D4, D10, D12, D13, D15, D18)

## Context

D-24 and ADR-0024 describe the planner as five steps: a planning space (route graph, else a cost grid from a planning grid), OR-Tools for stop order, A\* paths smoothed in a corridor, time and energy estimates, and a `RouteVersion` as output. Today every map is a robot's pose graph with display grids only (ADR-0049), so no planning grid exists and the cost-grid path cannot run. The robot's own navigation picks its path between two `navigate` targets with a breadth-first search over the graph file (`findPathBFS` in `docs/inputs/edge-navigation/`), so a platform path that differs from the BFS is not what the robot drives. Energy and capture durations are unconfirmed (input 4). Route versions, tasks and dispatch are F-17's and F-18's. The planner must answer two very different requests: a leg between two nodes while a person drags a stop (immediate), and a full stop order for up to 200 POIs (seconds). ADR-0050's job queue retries a failed job three times with back-off, which is wrong for a plan a person is waiting for.

## Decision

Plan only on the published route graph of the site's current map version, with two kinds of request and stored travel tables.

- **Planning space.** Directed arcs from `route_edges` (both, a→b, b→a); time from the version's compiled `edge_settings` speeds, else its assumed robot speed, with the source on every hop; cost = time × cost factor, × 2 on blind edges (which also warn); one-way edges are honoured and warned as guidance. No cost grid until a grid of trust `planning` exists (ADR-0049).
- **Travel tables.** Per version, one row in `app.route_travel_tables`: all-pairs least cost, travel time, next hop on destination-rooted trees with smallest-id ties, the legacy robot's BFS parent for every pair, and the arc table (blob format 1, zlib). `ready`, `too_large` (over 1,000 nodes) or `failed`; rebuilt only when built by a lower engine version. Built by the `routes.tables` job (enqueued at publish, at import commit, by `api` on a missing or stale row, and by a migration backfill) or inline by the plan job; written only through `app.route_tables_put`.
- **Anchors.** A leg is a list of node ids. Its anchors are where the robot's own BFS from the previous anchor would leave the planned path; F-18 sends one `navigate` per anchor.
- **Leg lookups** are synchronous in `api` (`GET …/map-versions/{n}/route-leg`): it follows the stored pointers and arcs and runs the anchor walk; it computes no costs. A missing or stale row answers `409 route-tables-pending` and enqueues the build.
- **Plans** are `plan.route` jobs (`POST …/route-plans` answers `202 { planId }`), on plan-only worker slots that poll every 200 ms on their own connection. Stop order: Held–Karp up to 12 POI stops, OR-Tools above (2.5 s time limit, solution limit 200). Unreachable POIs are dropped with reasons; outcomes are `ok`, `ok_with_warnings` or `infeasible` with a reason; caveats say what the estimate leaves out (energy and capture time are `null`). The output is the versioned plan contract in `packages/shared/src/routes/`, not a route version.
- **Plan jobs are never retried.** A plan slot fails every job permanently and kills a child after 15 s (recorded as `run_limit`); the handler writes every failure it sees to the plan; the `routes.plans_sweep` loop closes the rest (`timeout`, `busy`, `internal_error`, `worker_lost`, `job_missing`) through `app.job_facts`, which returns a classified failure kind, never error text. A newer request supersedes the same person's pending plans. Caps: 6 requests per person per 60 s, and `plan.route` jobs queued or active per tenant (default 6) and per install (default 10), counted by `app.job_queue_depth_tenant` and `app.job_queue_depth`. No LISTEN wake-up: the 200 ms poll is the latency budget.
- **Plans are proposals.** Plan rows have forced RLS, are pinned to the version they were made on, publish `site.route_plan.finished` with the plan id, are deleted 7 days after they finish, and are not audited (F-17's route-version publish is).
- **The job-depth functions** give `humanagi_tenant_rw` an install-wide count of one queue's jobs: a reviewed exception to ADR-0051 §2 (a count only, which the `429` already reveals).

## Options considered

### Option A — Graph-only planning with stored tables and two kinds of request (chosen)

- Pros: matches what the robot can drive today; a leg answers in milliseconds without a second engine in TypeScript; plans run off the request path with bounded failure modes.
- Cons: tables must be built and kept fresh per version; two request paths to maintain.

### Option B — The platform's path as an estimate only, one `navigate` per stop

- Pros: simplest; no anchors.
- Cons: the robot drives its own BFS path, so the estimate and the drive differ on any graph with alternatives.
- Why rejected: F16-D1.

### Option C — One `navigate` per hop

- Pros: the robot follows the plan exactly.
- Cons: a stop at every node; slow, and the legacy agent pauses at each target.
- Why rejected: F16-D1.

### Option D — Leg paths through the job queue, or a request that waits for the job

- Pros: one engine, one path.
- Cons: a job claim and a child start per drag; a held HTTP request per plan.
- Why rejected: F16-D2.

### Option E — Retries as ADR-0050 gives every queue

- Pros: no new slot rules.
- Cons: a crashed plan retried after back-off answers long after the person moved on; a plan that crashed once crashes again.
- Why rejected: F16-D3.

## Consequences

**Positive**

- F-17, F-18 and F-27 build on one engine core that takes stops as node ids, and on one plan contract.
- Every plan reaches a final state within about 30 s of its claim, or about 10 s after its deadline if never claimed.

**Negative / costs we accept**

- Travel tables are O(n²): about 12 MB decoded at the 1,000-node limit; larger graphs answer `too_large` until sparse tables exist.
- A queued plan job that was superseded still costs a child start-up (ADR-0050 has no cancel).
- `humanagi_tenant_rw` can read an install-wide count of `plan.route` jobs.
- OR-Tools and the pandas and protobuf it brings add about 180 MB to the worker image.

**Follow-up work**

- F-17: time windows, locked legs, copying plans into route versions.
- F-18: compiling legs with anchors into missions; the version check against the robot's handover.
- F-15c: closures in the planning space and the tables.
- F-27: guide routes from the robot's node on the same core.
- Energy and capture durations when input 4 confirms the robot models.

## Revisit when

- A map gets a grid of trust `planning` (cost-grid planning, ADR-0049).
- A site's graph exceeds 1,000 nodes.
- The acceptance measurement on the minimum server misses NFR-22.
- Robot software stops planning its own path between targets (anchors become one per stop).

## Note from F-17a (2026-12-29)

`anchorsOf`, the anchor walk over the stored legacy BFS parents, is also used to decide whether a published route version is still driven the same way on a later map version ([ADR-0059](0059-route-versions-and-validity.md)): it runs over the stored node list, never a re-planned one. A new helper, `walkStored`, reads the stored hops' arcs, speeds and times from the tables as `legOf` does.

## Note from F-17b (2026-12-30)

A joined leg ([ADR-0060](0060-via-points-and-locked-legs.md)) is the least-cost pieces through its via-points, joined; its anchors come from the same `anchorsOf` over the whole list, and its time counts the navigate overhead once per anchor. `legFromNodes` (TypeScript) and `leg_from_nodes` (Python) are factored out of `legOf`, `walkStored` and `leg`. The plan request gains `locked` and `via` per stop and on `end`, additively; the engine version is unchanged.

## References

- [F-16 design](../designs/F-16-route-planning-engine.md), Technical Plan §1–§11
- [ADR-0024](0024-route-planner-and-on-robot-replanning.md) (refined), [ADR-0049](0049-display-grids-and-validation-severity.md), [ADR-0050](0050-job-queue-in-postgresql.md) (noted), [ADR-0051](0051-worker-database-access.md) (noted)
- `docs/inputs/edge-navigation/src/src/navigation/path_finder.cpp` (`findPathBFS`)
