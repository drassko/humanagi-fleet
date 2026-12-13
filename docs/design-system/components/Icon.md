# Icon

Draws a Lucide icon at the design system's size and stroke.

- 16px inline, 20px in navigation; stroke 1.75; colour from the surrounding text (`currentColor`).
- Decorative by default (hidden from assistive technology). Give a `label` only when the icon is the only thing that carries the meaning.
- The status icons (`circle-pause`, `battery-charging`, `scan-search`, `footprints`, `navigation`, `pause`, `octagon-alert`, `wifi-off`, `wrench`) are reserved for robot states.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `icon` | `LucideIcon` | |
| `size` | `16 \| 20` | 16 by default |
| `label` | `string` | Accessible name; without it the icon is hidden |

## Keyboard

Not interactive.
