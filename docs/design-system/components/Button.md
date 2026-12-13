# Button

Buttons trigger an action; the label is a verb in sentence case ("Dispatch mission", "Export PDF").

- **Primary** (`accent` fill, `on-accent` text): at most one per view — the thing the screen is for.
- **Secondary** (`bg-raised`, `border-control`): everything else.
- **Ghost**: toolbar and table-row actions.
- **Danger** (`status-error` outline): destructive admin actions such as deleting a route. For stopping a robot use **StopButton**, not this.
- Sizes: `--sm` (`control-sm`, tables), default (`control-md`), `--lg` (`control-lg`, mission commands and tablets).
- Disabled buttons keep their label and get a tooltip saying why ("Robot offline").

- A disabled button stays focusable (`aria-disabled`), ignores activation and shows its reason in a **Tooltip** that is also its accessible description. This is the one case where a tooltip holds essential information.
- Loading shows a spinner, keeps the label and sets `aria-busy`.
- Icon-only buttons need an `aria-label` and are square at the size's control height.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `variant` | `"primary" \| "secondary" \| "ghost" \| "danger"` | `secondary` by default |
| `size` | `"sm" \| "md" \| "lg"` | `md` by default |
| `children` | `ReactNode` | The label: a verb in sentence case |
| `icon` | `LucideIcon` | Before the label; alone for icon-only |
| `aria-label` | `string` | Required for icon-only buttons |
| `disabledReason` | `string` | Disables the button and explains why |
| `loading` | `boolean` | Spinner, `aria-busy`, activation blocked |
| `onClick` | `() => void` | |
| `type` | `"button" \| "submit"` | `button` by default |

## Keyboard

Tab focuses the button, including when disabled with a reason; Enter and Space activate it.
