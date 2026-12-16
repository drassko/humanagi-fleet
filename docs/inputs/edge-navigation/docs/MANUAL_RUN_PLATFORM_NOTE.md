# Manual run: note to the platform team

**Date:** 2026-11-23. **From:** the edge navigation team. **Design:** `docs/MANUAL_RUN_PLAN.md`.

The A2-W can now run a **manual run**: an inspection of a site with no map. The operator drives the
robot with the handheld remote and triggers captures from the robot's own web app. To the comms
agent and to you it is a normal run, and we checked your side (main at 2026-11-11): nothing needs
changing for it to work. Three small things would make it read better.

## What you will see

- A run whose first status frame carries `run_id` and `mission_id`, as for any mission. The
  mission row is get-or-created by `mission_id` (`repository.ts:219-229`). The `mission_id` is a
  UUIDv5 of the name the operator typed, so the same name continues the same mission.
- `mission_phase` goes PREPARE, then **`MISSION_PHASE_MANUAL = 6`** between captures, MEASURING
  during one, FINISH, then IDLE with `MISSION_RESULT_DONE` (or `CANCELLED` from the console's
  Cancel). Cancel ends the run once the capture in flight finishes; there is no drive home.
- `current_node_id` is the capture point, 1..N. `target_node_id` is -1, `pose_valid` false and
  `graph_id` empty throughout.
- Sidecars carry `node_id` (the point) and `node_name` (the operator's label, when given), and
  never `pose`, `graph_id` or `map_id`. The seven keys `upload_worker.py` requires are all there.
- A new status field, `bool manual_run = 29`. Your stubs don't know it; proto3 ignores it.
- Uploads drain at IDLE, after the run, as for a mission.

## What we'd ask

1. **Map `MISSION_PHASE_MANUAL`.** `status_bridge.py:115` turns a phase it doesn't know into
   NAVIGATING, so the console shows a manual run as navigating. A label such as "Manual" would be
   accurate.
2. **Node names in reports.** `report-context.ts` takes node names only from a synced pose file,
   which a manual run doesn't have, so a report reads "Node 1", "Node 2". Falling back to the stored
   `processing_jobs.node_name` would show the operator's labels.
3. **The map panel.** `MapPanel.tsx:60-78` draws the mission the operator selected, not the running
   one, and highlights `status.current_node` on it. During a manual run with a mapped mission
   selected, point 3 lights up that graph's node 3. A mission run has the same weakness when the
   selection doesn't match the run; skipping the highlight when `manual_run` is set would cover
   this case.

None of these blocks the feature. Starting or ending a manual run from the console is not planned.
