# TextInput

A single-line text input inside a **Field**.

- `bg-raised` with a `border-control` outline, `control-md` high; an invalid Field turns the border `status-error`.
- `copyable` makes it read-only in data style with a Copy button that announces "Copied" (the invitation link). Secrets use **SecretField**, not this.
- Without `onValueChange` the input is read-only.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `value` | `string` | |
| `onValueChange` | `(value: string) => void` | |
| `placeholder` | `string` | An example, not the label |
| `copyable` | `boolean` | Read-only with a Copy button |
| `type` | `"text" \| "email"` | `text` by default |

## Keyboard

Tab focuses the input; with `copyable`, Tab then reaches Copy, and Enter or Space copies.
