# Telemetry

Compact battery and Wi-Fi indicators for robot cards, table rows and the map tooltip.

- **Battery**: 40×8 pill bar plus the percentage in `data` style. Fill is `status-charging` above 30%, `status-paused` at 15–30% (`data-level="low"`), `status-error` below 15% (`data-level="critical"`).
- **Signal**: four bars; lit bars in `text-secondary`, unlit in `border-subtle`. Zero bars plus the `wifi-off` icon when offline — and the robot's StatusChip says Offline.
- **Unknown** (F-10): a value the robot has not reported reads as unknown, never as zero: the battery shows an empty track and a dash, the signal four unlit bars, and each is named "Battery unknown" or "Signal unknown" for assistive technology.
- Each indicator has an accessible name ("Battery 41 %, charging", "Signal 3 of 4"); charging is said in the battery's name, because the charging icon belongs to the Charging status.
- Upload backlog sits beside the signal when a robot holds unsent data: "2.4 GB queued".

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `batteryPercent` | `number \| null` | null: unknown |
| `charging` | `boolean` | Said in the battery's name |
| `signalPercent` | `number \| null` | null: unknown; omit to hide the signal |
| `offline` | `boolean` | Zero bars and `wifi-off` |
| `children` | `ReactNode` | Trailing text ("Updated 5 s ago") |

## Keyboard

Not interactive.
