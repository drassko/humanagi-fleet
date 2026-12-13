# Tabs

Switch between views of one object, such as a robot's Overview, Missions, Captures, Alarms and Settings.

- Active tab: `text-primary` with a 2px `accent` underline; others `text-secondary`.
- A count chip follows tabs whose content can need attention (open alarms).
- Five tabs maximum; more means the object needs a different layout.

- Tabs renders the tab list only; the screen shows the panel for the selected tab.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `items` | `{ id, label, count? }[]` | At most five |
| `value` | `string` | The selected tab's `id` |
| `onValueChange` | `(id: string) => void` | |

## Keyboard

Tab moves into the tab list; Left and Right move between tabs; Enter or Space selects the focused tab.
