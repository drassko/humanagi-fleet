# Field

Label, input and help text for configuration forms (thresholds, routes, sensor descriptors).

- Label in `label` style above the input; help text in `text-muted` below; error replaces help text in `status-error` with the border.
- Numeric inputs with units use the mono variant and show the unit inside the label ("Alarm level · °C").
- Inputs sit on `bg-raised` with a `border-control` outline (3:1).

- The Field gives its control the label, the help or error text as its description, and `aria-invalid` and `aria-required`: TextInput, Select, Combobox and Checkbox read them from the Field, with no extra props.
- An error shows the `circle-alert` icon with the text. Required fields show an asterisk after the label and set `aria-required`.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `label` | `string` | Sentence case |
| `unit` | `string` | Shown after a middle dot: "Alarm level · °C" |
| `help` | `string` | Under the control in `text-muted` |
| `error` | `string` | Replaces `help`; marks the control invalid |
| `required` | `boolean` | |
| `children` | `ReactElement` | One control |

## Keyboard

The Field adds no keyboard behaviour; a click on the label focuses the control.
