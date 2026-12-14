# SideNav

The app's main navigation: fleet, map, missions, inspections, alarms, reports, and an admin section by role.

- `nav-width` (232px), `bg-surface`; from 768px up, a burger button at the top collapses it to a 64px icon rail (labels become tooltips, the alarm count becomes a badge on the icon, group headings become dividers). The choice is remembered per user. Below 768px it stacks instead (see Narrow screens).
- Current page: `accent-soft` background and `accent` icon. The Alarms item carries a count badge of unacknowledged alarms in `sev-alarm`.
- The tenant and site switcher sits at the top; items a role cannot use are hidden, not disabled.

- The burger button is labelled "Collapse menu" or "Expand menu" and sets `aria-expanded`. Collapsed, each item's label becomes its tooltip and stays its accessible name.
- Links are rendered by `renderLink`, so the console passes its router's link component.

## Narrow screens

Below 768px the nav stacks above the page at full width, with a bottom border instead of a side one. Labels and group headings stay visible and there are no tooltips. It starts folded to its header row (the burger button and the switcher); the burger button unfolds it, and choosing a page folds it again. The folded state belongs to the nav: it is not stored and does not change `collapsed`, so the desktop rail setting is untouched. The console's shell becomes a column below 768px, so the page follows the nav.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `items` | `{ id, label, icon, href, badge? }[]` | Only items the role can use |
| `groups` | `{ id, label, itemIds }[]` | Headings when expanded, dividers when collapsed |
| `currentId` | `string` | Marked `aria-current="page"` |
| `collapsed` | `boolean` | The icon rail, from 768px up; ignored below |
| `onCollapsedChange` | `(collapsed: boolean) => void` | The console remembers the choice per user; never called below 768px |
| `header` | `ReactNode` | Tenant and site switcher; hidden when collapsed |
| `renderLink` | `({ href, className, aria-current?, children }) => ReactNode` | A plain `<a>` by default |

## Keyboard

Tab moves through the burger button and the links in order; Enter follows a link. Collapsed (the rail), focusing a link shows its tooltip. Below 768px, Enter or Space on the burger button folds and unfolds the nav, and `aria-expanded` follows.
