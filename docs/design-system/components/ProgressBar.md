# ProgressBar

A run's progress: its text, then a thin bar.

- The text comes first, object first and in `text-secondary`: "Route A · waypoint 4 of 9". The same text is the bar's accessible name.
- The bar is 6px, `accent` on `bg-raised`, pill-shaped. It shows progress only; it is never coloured by status or severity.
- Values outside the range are clamped; a run with no waypoints shows an empty bar.
- Used by RobotCard under the task line and by the robot dashboard's current mission (F-10). Route progress by POI comes with F-18.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `value` | `number` | Steps done |
| `max` | `number` | Steps in all |
| `label` | `string` | The text and accessible name |

## Keyboard

Not interactive.
