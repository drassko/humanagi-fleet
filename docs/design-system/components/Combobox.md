# Combobox

Picks from a long list by typing to filter: a timezone, or the sites a role covers.

- The input filters as you type; there is no separate chevron button.
- With `multiple`, chosen items show as removable chips inside the input.
- With `multiple` and `allOption`, choosing the all option ("All sites, including future sites") sets the value to `"all"` and clears the chips; choosing an item while `"all"` is set replaces it with that item.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `options` | `{ value, label, description? }[]` | |
| `multiple` | `boolean` | Chips |
| `value` | `string \| null`, or with `multiple` `string[] \| "all"` | |
| `onValueChange` | `(value) => void` | Same shape as `value` |
| `allOption` | `{ label: string }` | `multiple` only |
| `placeholder` | `string` | |
| `emptyText` | `string` | "No matches" by default |

## Keyboard

Typing or Down opens the list; arrows move; Enter chooses; Esc closes and keeps focus in the input. With `multiple`, Backspace in an empty input removes the last chip.
