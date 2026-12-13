# Dialog

A modal for a short task that needs the user's full attention: invite a person, edit a grant.

- `bg-overlay`, `radius-xl`, `shadow-overlay`; title in `h2`, object first ("Invite a person"), optional one-line description.
- The footer holds Cancel and one primary action, primary last.
- Focus moves into the dialog on open, stays inside while it is open, and returns to the opener on close.
- `dismissible={false}` keeps Esc and outside clicks from closing it (a form with unsaved input) and hides the close button.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `open` | `boolean` | |
| `onOpenChange` | `(open: boolean) => void` | |
| `title` | `string` | |
| `description` | `string` | |
| `children` | `ReactNode` | The form |
| `footer` | `ReactNode` | The actions |
| `dismissible` | `boolean` | `true` by default |
| `className` | `string` | Layout only (width) |

## Keyboard

Tab and Shift+Tab cycle inside the dialog; Esc closes a dismissible dialog.
