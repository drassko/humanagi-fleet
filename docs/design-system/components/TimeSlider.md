# TimeSlider

A moment inside a period (F-14b): a range control and a "Go to" field for a typed time.

- A native range input, so pointer, touch, Arrow keys, Home and End behave as everywhere; Page Up and Page Down move one minute.
- `onValueChange` fires while dragging or stepping; `onValueCommit` when the pointer or key is released, or a typed time is entered. Callers read data on commit, not on every step.
- The thumb and filled track use `accent`; the value is announced as a time (`aria-valuetext`).
- The "Go to" field takes a time in the caller's format ("10:42"). An invalid time keeps the field open with a `status-error` border (Field's error treatment) and moves nothing.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `label` | `string` | The slider's accessible name |
| `from`, `to` | `number` | The period, in ms since the epoch |
| `value` | `number` | The moment |
| `onValueChange` | `(ms) => void` | While dragging or stepping |
| `onValueCommit` | `(ms) => void` | On release, or a typed time |
| `step` | `number` | Arrow-key step, in ms |
| `formatTime` | `(ms) => string` | How a moment reads |
| `parseTime` | `(text) => number \| null` | A typed time, or null when not valid in the period |

## Keyboard

Arrow keys step by `step`; Page Up and Page Down by one minute; Home and End go to the period's edges. In "Go to", Enter applies the typed time.
