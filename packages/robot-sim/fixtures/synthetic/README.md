# Synthetic conformance scenarios

Everything in this folder is **synthetic** (CLAUDE.md §5.2, fixture policy): made-up IDs, times and a made-up mission file. Nothing here describes a real robot, map or sensor.

- `example-mission.json`: a mission file in the shape the robot web app writes (`mission_id`, `mission_name`, `home_node`, `steps` of `navigate` and `measure`), with 3 navigate steps and 3 measure steps.
- `dev-fleet/dev-fleet.json`: the dev fleet's scene (F-10): twelve made-up robots in fixed starting states covering the nine statuses, run by `robot-sim --fleet` after `pnpm dev:fleet` registers them. It is in its own folder so no conformance runner reads it as a scenario.
- `payloads.ts`: deterministic made-up upload payloads (F-12): 1 byte, 1 MiB, 1 MiB + 1 and 20 MiB, and a small payload with JPEG markers that is not a real image. The upload tests and a scene's `capture` steps (`synthetic:<name>`) use them; real camera samples come from `docs/inputs/sensors/visual-samples/`.
- `*.json` scenarios: each plays the platform side of RobotLink against one robot and lists the messages the robot must, or must not, send. Their format is `../scenario.schema.json`. `@humanagi/robot-sim` runs every scenario against `SimRobot`; the robot-side shim (F-41) runs the same files.

## Exemptions

A scenario's `exempt` field lists, for an agent kind, the step and expectation IDs that `runScenario` skips for it. `AGENT_KIND_SHIM` exemptions, and their reasons, are listed in each scenario's description and in [`docs/designs/F-41-robot-shim.md`](../../../../docs/designs/F-41-robot-shim.md) (Technical Plan §11). `SimRobot` runs as `AGENT_KIND_SIMULATOR`, which has no exemptions.
