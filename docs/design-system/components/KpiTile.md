# KpiTile

A single headline number with its label and one line of context.

- `label` style title, `data-xl` value with unit in `text-muted`, one delta line.
- A delta that is bad for the user turns `sev-alarm`; good or neutral stays `text-secondary`. Never green arrows for vanity.
- Four tiles maximum in a row; each must answer a question an operator asks ("How many robots are working?", "How many alarms are open?").
