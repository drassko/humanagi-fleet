# ConfirmDialog

Asks before a consequential action: suspend a person, remove a grant, revoke a credential.

- Title as an object-first question ("Suspend Ana Petrova?"), one sentence of consequence, and a confirm button that names the object ("Suspend Ana").
- `tone="danger"` uses the danger button for actions that remove access or data.
- Cancel comes first and takes the initial focus.
- While the action runs the confirm button shows loading and the dialog cannot close; if it fails, an error **Notice** appears inside the dialog and the dialog stays open.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `open` | `boolean` | |
| `onOpenChange` | `(open: boolean) => void` | |
| `title` | `string` | A question |
| `consequence` | `string` | One sentence |
| `confirmLabel` | `string` | A verb with the object |
| `tone` | `"default" \| "danger"` | |
| `onConfirm` | `() => void \| Promise<void>` | A rejection keeps the dialog open |

## Keyboard

Focus starts on Cancel; Tab cycles between the buttons; Esc cancels unless the action is running.
