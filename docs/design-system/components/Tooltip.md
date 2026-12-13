# Tooltip

A short label shown on hover and keyboard focus.

- Opens on hover and on keyboard focus, closes on Esc and when focus or the pointer leaves.
- A tooltip never holds the only copy of essential information, with one exception: a disabled button's reason ("Robot offline"), which is also the button's accessible description.
- In the collapsed side navigation, tooltips repeat each item's label.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `content` | `string` | Short text |
| `children` | `ReactElement` | The element it describes |

## Keyboard

Focus on the element opens it; Esc closes it.
