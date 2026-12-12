# AlarmRow

One alarm in the alarm list or a robot's dashboard, with the actions to move it along its lifecycle.

- 4px left edge in the severity colour, title naming asset + measurement + value, meta line with robot, site, time and state.
- Actions follow the lifecycle: Acknowledge (primary while unacknowledged) → Assign → Resolve. Acknowledged rows drop to 72% opacity.
- Sorted by severity, then time. Critical rows never collapse into a group.
