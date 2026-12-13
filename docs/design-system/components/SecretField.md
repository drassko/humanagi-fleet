# SecretField

Shows a secret once, right after it is created: the invitation's one-time code, and later API keys.

- Read-only, in data style, with a Copy button that announces "Copied".
- The help line is fixed: "Shown once. Copy it now; it cannot be shown again."
- The value lives only in the component's props: it is never logged, stored, put in a URL or shown again (rule 15).

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `label` | `string` | |
| `value` | `string` | |
| `onCopy` | `() => void` | Called after a successful copy |

## Keyboard

Tab focuses the value, then Copy; Enter or Space copies.
