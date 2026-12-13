# Checkbox

An on/off choice, inside a **Field** or with its own `aria-label` (a table row).

- Checked: `accent` fill with an `on-accent` tick. Indeterminate (a partly selected list) shows a dash and is announced as mixed.
- An invalid Field turns the border `status-error`.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `checked` | `boolean` | |
| `indeterminate` | `boolean` | Mixed |
| `onCheckedChange` | `(checked: boolean) => void` | |
| `aria-label` | `string` | When not inside a Field |

## Keyboard

Tab focuses it; Space toggles it.
