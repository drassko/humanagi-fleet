# SideNav

The app's main navigation: fleet, map, missions, inspections, alarms, reports, and an admin section by role.

- `nav-width` (232px), `bg-surface`; a burger button at the top collapses it to a 64px icon rail at any screen width (labels become tooltips, the alarm count becomes a badge on the icon, group headings become dividers). The choice is remembered per user; narrow screens start collapsed.
- Current page: `accent-soft` background and `accent` icon. The Alarms item carries a count badge of unacknowledged alarms in `sev-alarm`.
- The tenant and site switcher sits at the top; items a role cannot use are hidden, not disabled.
