# RobotCard

One robot in the fleet grid: what it is, what it is doing, whether it needs someone.

- **Media panel on top**: the robot model's product image (transparent cut-out, from the robot-model catalogue; see `../robot-images.md`) on `bg-raised`, bottom-aligned so robots of different shapes stand on the same line. The StatusChip sits top-left over the image; the model code (`A2`, `G1`) top-right in `data` style.
- The image belongs to the **robot model**, not the robot: the platform keeps one image per model in its robot-model catalogue, and every robot of that model shows it. Unknown models fall back to a neutral silhouette.
- **Images by model code** (F-10): RobotCard shows the image of its model code (`A2-W`, `GO2-W`, `G1`, from `packages/design-system/src/assets/robots/`), decorative (`alt=""`, the card names the model). A model with no image shows the neutral silhouette, drawn in `text-muted` so it follows the theme. Unitree's permission for the images (input 11) is still open: see `../robot-images.md`.
- **Media panel size** (F-10): 200 px tall, full-bleed to the card's edges with a `border-subtle` line under it; the image at most 148 px high and three quarters of the width, 8 px above the bottom; the chip and the model code 12 px from the top.
- **Offline** robots show the image in greyscale at 50% opacity, so a dead robot reads as dead even before the chip is read.
- Below the media, in fixed order: name + model and sensor kit, current task with progress, telemetry row, then at most one alert line with the most severe open item ("+2 more" for the rest).
- **Task line** (F-10): what the robot is doing, object first: "Route A · waypoint 4 of 9" with a ProgressBar while a run is in progress; "Ready · no mission" when idle; the maintenance reason in maintenance; "Never connected" for a robot that has never connected. Route progress by POI ("POI 11 of 18") replaces waypoint progress with F-18.
- **Alert line** (F-10): a tinted row (the severity at 12%) with the severity icon, the text in `text-primary`. A latched error shows its reason and time in `sev-critical`; the prompt to send a new stop, after a stop request expired and the robot came back still running, shows in `sev-warning`. Open alarms join with F-22.
- **Telemetry row**: Telemetry (battery, signal) and "Updated 5 s ago", from the robot's last state change.
- Selected card: 2px `accent` ring. Hover: `border-control` outline. The whole card is one click target to the robot dashboard.
- Width 260–300px in the fleet grid; the grid sorts robots needing attention first (Error, open alarms, Offline), then by name.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `href` | `string` | The robot dashboard; the card is one link |
| `name`, `modelCode`, `subtitle` | `string` | Subtitle: model, role and sensor kit |
| `status` | `RobotStatus` | One of the nine (StatusChip) |
| `lastSeen` | `Date` | Offline only |
| `task` | `string` | The task line |
| `progress` | `{ reached, total }` | Shows a ProgressBar labelled with the task |
| `batteryPercent` | `number \| null` | null: unknown |
| `charging` | `boolean` | |
| `signalPercent` | `number \| null` | null: unknown; omit to hide |
| `updated` | `string` | "Updated 5 s ago" |
| `alert` | `{ tone: "error" \| "warning", text, more? }` | At most one line |
| `selected` | `boolean` | Accent ring |
| `renderLink` | `(props) => ReactNode` | The console's router link; a plain `<a>` by default |

## Keyboard

The card is one link: Tab focuses it, Enter opens the robot dashboard.
