# Button

Buttons trigger an action; the label is a verb in sentence case ("Dispatch mission", "Export PDF").

- **Primary** (`accent` fill, `on-accent` text): at most one per view — the thing the screen is for.
- **Secondary** (`bg-raised`, `border-control`): everything else.
- **Ghost**: toolbar and table-row actions.
- **Danger** (`status-error` outline): destructive admin actions such as deleting a route. For stopping a robot use **StopButton**, not this.
- Sizes: `--sm` (`control-sm`, tables), default (`control-md`), `--lg` (`control-lg`, mission commands and tablets).
- Disabled buttons keep their label and get a tooltip saying why ("Robot offline").
