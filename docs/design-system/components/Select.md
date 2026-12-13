# Select

Picks one value from a short fixed list, such as a role.

- Ten options or fewer; longer or searchable lists use **Combobox**.
- An option can carry a one-line description under its label ("Dispatch and alarms").
- The trigger matches TextInput: `bg-raised`, `border-control`, `control-md`.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `options` | `{ value, label, description? }[]` | |
| `value` | `string \| null` | `null` shows the placeholder |
| `onValueChange` | `(value: string) => void` | |
| `placeholder` | `string` | "Choose a role" |

## Keyboard

Enter, Space or the arrow keys open the list; typing jumps to the first matching option; arrows move; Enter selects and closes; Esc closes and returns focus to the trigger.
