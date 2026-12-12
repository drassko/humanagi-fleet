# StopButton

Sends a software stop request to one robot; always shows the honest hint underneath.

- The platform Stop is **not** an emergency stop. The hint text is part of the component and may not be removed: "Sends a stop request. Not an emergency stop — use the robot's E-stop for safety."
- Label names the robot: "Stop Q-07".
- Requires press-and-hold (600 ms) or a confirm step; never a single unmodified keyboard key.
- Uses `status-error` for the 2px border and icon, a 14% tint fill, `text-primary` label, `control-lg` height.
- Placed apart from Pause/Resume, at the end of the command bar.
