# Tag

An account state: Invited, Active, Suspended or Expired.

- Neutral only: `bg-raised`, `border-subtle`, `text-primary`, with an icon in `text-secondary` (`mail`, `user-check`, `user-x`, `clock-alert`) and the word.
- Status and severity colours are reserved for robots and alarms (rule 22), so Suspended is not red.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `state` | `"invited" \| "active" \| "suspended" \| "expired"` | |

## Keyboard

Not interactive.
