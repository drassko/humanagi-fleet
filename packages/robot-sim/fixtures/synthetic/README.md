# Synthetic conformance scenarios

Everything in this folder is **synthetic** (CLAUDE.md §5.2, fixture policy): made-up IDs, times and a made-up mission file. Nothing here describes a real robot, map or sensor.

- `example-mission.json`: a mission file in the shape the robot web app writes (`mission_id`, `mission_name`, `home_node`, `steps` of `navigate` and `measure`), with 3 navigate steps and 3 measure steps.
- `*.json` scenarios: each plays the platform side of RobotLink against one robot and lists the messages the robot must, or must not, send. Their format is `../scenario.schema.json`. `@humanagi/robot-sim` runs every scenario against `SimRobot`; the robot-side shim (F-41) runs the same files.
