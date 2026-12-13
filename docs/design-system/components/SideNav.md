# SideNav

The app's main navigation: fleet, map, missions, inspections, alarms, reports, and an admin section by role.

- `nav-width` (232px), `bg-surface`; a burger button at the top collapses it to a 64px icon rail at any screen width (labels become tooltips, the alarm count becomes a badge on the icon, group headings become dividers). The choice is remembered per user; narrow screens start collapsed.
- Current page: `accent-soft` background and `accent` icon. The Alarms item carries a count badge of unacknowledged alarms in `sev-alarm`.
- The tenant and site switcher sits at the top; items a role cannot use are hidden, not disabled.

- The burger button is labelled "Collapse menu" or "Expand menu" and sets `aria-expanded`. Collapsed, each item's label becomes its tooltip and stays its accessible name.
- Links are rendered by `renderLink`, so the console passes its router's link component.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `items` | `{ id, label, icon, href, badge? }[]` | Only items the role can use |
| `groups` | `{ id, label, itemIds }[]` | Headings when expanded, dividers when collapsed |
| `currentId` | `string` | Marked `aria-current="page"` |
| `collapsed` | `boolean` | |
| `onCollapsedChange` | `(collapsed: boolean) => void` | The console remembers the choice per user |
| `header` | `ReactNode` | Tenant and site switcher; hidden when collapsed |
| `renderLink` | `({ href, className, aria-current?, children }) => ReactNode` | A plain `<a>` by default |

## Keyboard

Tab moves through the burger button and the links in order; Enter follows a link. Collapsed, focusing a link shows its tooltip.
