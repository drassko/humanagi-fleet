# Telemetry

Compact battery and Wi-Fi indicators for robot cards, table rows and the map tooltip.

- **Battery**: 40×8 pill bar plus the percentage in `data` style. Fill is `status-charging` above 30%, `status-paused` at 15–30% (`data-level="low"`), `status-error` below 15% (`data-level="critical"`).
- **Signal**: four bars; lit bars in `text-secondary`, unlit in `border-subtle`. Zero bars plus the `wifi-off` icon when offline — and the robot's StatusChip says Offline.
- Upload backlog sits beside the signal when a robot holds unsent data: "2.4 GB queued".
