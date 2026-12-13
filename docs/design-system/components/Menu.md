# Menu

A button that opens a list of actions: table row actions and the account menu.

- The default trigger is an icon-only ghost button (`ellipsis`) whose `label` names the object: "Actions for Ana Petrova".
- Items are verbs in sentence case. A radio group (Theme: Dark, Light) sits under a label-style heading.
- **Danger** items ("Suspend", "Revoke") use `status-error` text on the menu's normal highlight. They do not use the danger button's red tint: over `bg-overlay` it leaves the text below 4.5:1 in the dark theme. An action that removes access or data still asks with **ConfirmDialog**.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `label` | `string` | The trigger's accessible name |
| `items` | `MenuItem[]` | `{ type: "action", id, label, onSelect, tone? }` or `{ type: "radio", id, label, options, value, onValueChange }` |
| `trigger` | `ReactElement` | A custom trigger, such as the avatar |

## Keyboard

Enter, Space or Down on the trigger opens the menu with the first item focused; Up and Down move; Enter selects and closes; Esc closes and returns focus to the trigger.
