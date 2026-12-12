# RobotCard

One robot in the fleet grid: what it is, what it is doing, whether it needs someone.

- **Media panel on top**: the robot model's product image (transparent cut-out, from the robot-model catalogue; see `../robot-images.md`) on `bg-raised`, bottom-aligned so robots of different shapes stand on the same line. The StatusChip sits top-left over the image; the model code (`A2`, `G1`) top-right in `data` style.
- The image belongs to the **robot model**, not the robot: the platform keeps one image per model in its robot-model catalogue, and every robot of that model shows it. Unknown models fall back to a neutral silhouette.
- **Offline** robots show the image in greyscale at 50% opacity, so a dead robot reads as dead even before the chip is read.
- Below the media, in fixed order: name + model and sensor kit, current task with progress, telemetry row, then at most one alert line with the most severe open item ("+2 more" for the rest).
- Selected card: 2px `accent` ring. Hover: `border-control` outline. The whole card is one click target to the robot dashboard.
- Width 260–300px in the fleet grid; the grid sorts robots needing attention first (Error, open alarms, Offline), then by name.
