# Notice

A message inside a page, panel or dialog: an API error or a form-level error. Not for alarms, which use **AlarmRow** and **SeverityBadge**.

- `info` is neutral: `text-secondary` icon (`info`) on `bg-surface`.
- `error` takes the Field error treatment, with **Field** as its precedent: the title in `status-error` with the `circle-alert` icon. The body stays neutral. It is announced as an alert.
- Title object first ("Invitation not sent"); the body says what to do next.
- With a request ID, the ID is shown in data style with a Copy button for support.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `tone` | `"info" \| "error"` | |
| `title` | `string` | |
| `children` | `ReactNode` | What to do next |
| `requestId` | `string` | From the API's problem response |
| `className` | `string` | Layout only |

## Keyboard

Only the Copy button is interactive: Tab focuses it, Enter or Space copies.
