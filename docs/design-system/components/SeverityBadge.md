# SeverityBadge

Labels an alarm or a measurement result with its severity: Critical, Alarm, Warning, Info or OK.

- Outline badge in the `sev-*` colour, uppercase `label` style; **Critical** is filled (`sev-critical` with `on-accent` text) so it stands out in a list.
- Always next to the value or alarm title it qualifies, never alone.
- Severity comes from threshold rules; the UI never upgrades or downgrades it.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `severity` | `"critical" \| "alarm" \| "warning" \| "info" \| "ok"` | |

## Keyboard

Not interactive.
