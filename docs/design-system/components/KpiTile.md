# KpiTile

A single headline number with its label and one line of context.

- `label` style title, `data-xl` value with unit in `text-muted`, one delta line.
- A delta that is bad for the user turns `sev-alarm`; good or neutral stays `text-secondary`. Never green arrows for vanity.
- Four tiles maximum in a row; each must answer a question an operator asks ("How many robots are working?", "How many alarms are open?").
- **Empty** (F-10): while the data behind a tile does not exist yet, the value is a dash in `text-muted` and the delta line says why ("No alarm data yet. Alarms appear once inspections are analysed."). Never a zero that looks like data.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `label` | `string` | The question it answers |
| `value` | `number \| string \| null` | null: the empty state |
| `unit` | `string` | "/ 9", "°C" |
| `delta` | `string` | One line of context |
| `deltaTone` | `"neutral" \| "bad"` | bad: `sev-alarm` |
| `emptyText` | `string` | The empty state's line |

## Keyboard

Not interactive.
