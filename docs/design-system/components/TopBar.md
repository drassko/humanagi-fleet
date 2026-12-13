# TopBar

The 56px bar above every page, on `bg-surface` with a `border-subtle` bottom edge.

- Three slots: `start` (site selector), `center` (search: "Search robots, POIs, alarms"), `end` (notifications), then the avatar menu.
- The avatar shows the user's initials; its accessible name starts with them ("AP, account menu for Ana Petrova") so the visible text is part of the name.
- The avatar menu holds account actions and the Theme radio group (Dark, Light).

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `start`, `center`, `end` | `ReactNode` | |
| `user` | `{ name, email }` | |
| `menuItems` | `MenuItem[]` | See **Menu** |

## Keyboard

Tab moves through the slots, then the avatar; the avatar menu behaves as **Menu**.
