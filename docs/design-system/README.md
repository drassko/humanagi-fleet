# HumanAGI Fleet — design system

> **Current version (12 Dec 2026).** This README is the design-system guide with three later decisions applied: Roboto and Roboto Mono replace IBM Plex; dark and light are separate, complete themes that are never mixed on one screen; the side navigation collapses to a 64 px icon rail with a burger button. `tokens.css` is the token source of truth; `tokens.json` is generated from it (same values, plus usage notes). Screens: `../screens/`.

HumanAGI Fleet is the console people use to watch, dispatch and report on quadruped and humanoid robots in plants, warehouses and office buildings. The design system serves one job: **an operator must know, at a glance from across a control room, which robot needs them and why.** Everything else — brand, decoration, delight — comes after that.

"HumanAGI Fleet" is a working name. There is no logo yet: the product name is set in Roboto SemiBold until one exists.

## Principles

1. **Status first.** Robot state and alarm severity have fixed colours, icons and words, used the same way on every screen, map and report. Nothing else may borrow those colours.
2. **Two equal themes, never mixed.** Dark is the default, built for 24/7 control rooms and large wall screens; light is a complete theme for offices and printing. Each user chooses a theme and every screen, reports included, renders entirely in it. Every component and every contrast check works in both.
3. **Calm until it matters.** Neutral surfaces, one accent colour for interaction, colour spent only on state. A screen with nothing wrong should look quiet.
4. **Numbers are data.** Measured values, coordinates, IDs and timestamps are set in Roboto Mono with units, so columns align and readings are unambiguous.
5. **Say what the robot will actually do.** Commands are mission-level (Dispatch, Pause, Resume, Return to dock, Stop). The UI never implies more control or more safety than the robot provides.

## Voice and content

- Plain, short, operational. Sentence case everywhere ("Return to dock", not "Return To Dock").
- Lead with the object, then the state: "Q-07 paused at waypoint 7", "Pump P-101 bearing 78.4 °C — above alarm (75 °C)".
- Always give the unit and the threshold beside a value that is out of range.
- Times are local to the site, 24-hour, with relative time for recency: "10:42 · 4 min ago".
- Buttons are verbs: Dispatch, Acknowledge, Assign, Export PDF. Destructive or physical actions name the robot: "Stop Q-07".
- No exclamation marks, no emoji, no humour in alarms.
- The Stop button is described honestly: "Sends a stop request. Not an emergency stop — use the robot's E-stop for safety."

## Visual foundations

**Colour.** Tokens are semantic, never raw hex in product code.

- Backgrounds step up in lightness: `bg-canvas` (app) → `bg-surface` (panels, cards) → `bg-raised` (hover, inputs, nested) → `bg-overlay` (menus, dialogs, with `shadow-overlay`).
- Text: `text-primary` for content and values, `text-secondary` for labels and headers, `text-muted` for units and timestamps only.
- `accent` is the only interactive colour: primary buttons, links, selection (`accent-soft`), focus (`focus-ring`) and the active route on a map. It never means a status.
- Borders: `border-subtle` for dividers and card outlines; `border-control` for anything a user operates (3:1 contrast).

**Status colours** (robots) and **severity colours** (alarms) are the heart of the system:

| Robot status | Token | Icon (Lucide) | Marker on map |
| --- | --- | --- | --- |
| Idle | `status-idle` | `circle-pause` | Solid, grey |
| Charging | `status-charging` | `battery-charging` | Solid, green, on dock |
| Inspecting | `status-inspecting` | `scan-search` | Solid, violet, with heading |
| Guiding | `status-guiding` | `footprints` | Solid, teal, with heading |
| Navigating | `status-navigating` | `navigation` | Solid, blue, with heading |
| Paused | `status-paused` | `pause` | Solid, amber |
| Error | `status-error` | `octagon-alert` | Solid, red, pulsing ring |
| Offline | `status-offline` | `wifi-off` | Hollow, dashed, last known position |
| Maintenance | `status-maintenance` | `wrench` | Hollow, solid outline |

| Alarm severity | Token | Meaning |
| --- | --- | --- |
| Critical | `sev-critical` | Act now. Robot fault or value far past its alarm limit. |
| Alarm | `sev-alarm` | Value crossed its alarm threshold. |
| Warning | `sev-warning` | Value inside the warning band, near its threshold. |
| Info | `sev-info` | Notice: analysis finished, upload complete. |
| OK | `sev-ok` | Within limits. |

Rules: a status colour is **always paired with its icon and its word** — colour is never the only signal (colour-blind users, greyscale prints). Status colour fills only small things: dots, chip tints at 14% opacity, map markers, the left edge of a severity row. Large areas stay neutral.

**Typography.** Roboto for UI, Roboto Mono for data (open licence; self-host the files so air-gapped installs work). Base size is 14px — the console is dense. The `label` style (11px, uppercase, tracked) sits above values; `data` and `data-xl` carry readings with tabular figures.

**Spacing and shape.** A 4px grid (`space-1` … `space-7`). Cards use `space-4` padding and `radius-lg`; controls `radius-md`; chips `radius-sm`. Cards never cast shadows — elevation is shown by background step and `border-subtle`; only overlays use `shadow-overlay`.

**Control sizes.** `control-md` (36px) by default; `control-lg` (44px) for mission commands and for tablets used with gloves on the plant floor.

## Maps

- 2D occupancy view by default: `map-free`, `map-unknown`, `map-obstacle`. The 3D point-cloud view uses `map-obstacle` for points.
- The active route is `accent`, 2px, with travelled segments in `map-route-done`. Waypoints are small hollow circles; POIs are diamonds coloured by their latest result (`sev-*`), grey when not yet inspected.
- Robot markers are a 20px circle in the status colour with a heading wedge; the selected robot gets a 2px `accent` ring. Offline robots stay at their last known pose, hollow and dashed, labelled with "last seen".
- No-go zones: `map-zone-nogo` fill with a `status-error` dashed outline.

## Iconography

Use [Lucide](https://lucide.dev) icons at 16px (inline) or 20px (navigation), stroke 1.75, coloured with `currentColor`. The status table above fixes which icon goes with which state; do not reuse those icons for anything else.

## Accessibility

- Text 4.5:1 or more on its background in both themes; icons, control borders and focus rings 3:1. Every token's note states where it is legible.
- Status and severity are never colour-only (icon + word).
- Every map action has a list equivalent (robots, POIs and alarms are also tables).
- Keyboard: every command reachable by keyboard; Stop is never bound to a single unmodified key.

## Using this system

Tokens are CSS custom properties in `tokens.css` (`--bg-surface`, `--status-error`, `--space-4` …) under `[data-theme="dark"]` and `[data-theme="light"]`; dark is the default. Component styles are in `components.css` with the `hf-` prefix; they use `var(--font-sans)` and `var(--font-mono)` and load no fonts themselves. The console build self-hosts Roboto (400, 500, 600, 700) and Roboto Mono (400, 500); nothing loads fonts from the internet. Guidelines for each component are in `components/`.

## Files

| File | Contents |
| --- | --- |
| `tokens.css` | Design tokens as CSS custom properties, dark and light. **Source of truth.** |
| `tokens.json` | The same tokens with usage notes, generated from `tokens.css`. If the two differ, `tokens.css` wins; fix `tokens.json`. |
| `components.css` | Reference component styles (`hf-` prefix), using tokens only. |
| `components/*.md` | One guideline per component (16 files). |
| `robot-images.md` | Rules for robot-model product images. |
