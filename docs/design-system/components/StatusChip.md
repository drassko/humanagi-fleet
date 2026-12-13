# StatusChip

Shows one robot's current state with its fixed colour, icon and word — the same everywhere in the product.

- Nine states, each bound to a `status-*` token and a Lucide icon (see the table in the README). Never invent a tenth or recolour one.
- Tint is the status colour at 14% over the surface; the label stays `text-primary`, so the chip reads in both themes and in greyscale print.
- **Offline** is hollow (1px `status-offline` outline, no tint) and appends the time since last message.
- Do not use status chips for alarms — use **SeverityBadge**.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `status` | `"idle" \| "charging" \| "inspecting" \| "guiding" \| "navigating" \| "paused" \| "error" \| "offline" \| "maintenance"` | |
| `lastSeen` | `Date` | Offline only: "Offline · 4 min ago" |

## Keyboard

Not interactive.
