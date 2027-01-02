# PoiProgress

The list of points of interest in a mission run, with each one's state, its reason and, once analysed, its latest value (F-18b, ADR-0063).

- One row per stop: a [PoiDiamond](PoiDiamond.md) (the map's POI shape), the POI's name, the state's word, and the reason beneath in `text-muted`.
- States and their words: Pending, Captured, Uploaded, Captures lost, Skipped, Not started, Not captured, Progress unknown, On robot. The word always accompanies the diamond; colour never carries the state.
- No status, severity or `accent` colour: severity fills are for analysed results (F-20), status colours for robot states (rule 22), `accent` for interaction. Once analysis exists, the analysed result fills the diamond with its `sev-*` colour.
- The reason line says why: "Uploading 1 of 3", "Waiting for analysis", the robot's skip reason, "Not captured: the run aborted. …", "Uploads from this robot are not supported yet (F-34)". Further reasons (lost captures, skipped tasks) follow with " · ".
- A row with details (lost captures, skip reasons) is a button that opens inline, listing them; it does not open the capture.
- "POI n of m" above the list: n counts stops with an outcome (not Pending, not On robot), m the stops.
- No "robot is here now" ring until movement progress exists (F-33).
- Value column in `data` style with unit, once analysis exists.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `rows` | `PoiProgressRow[]` | `id`, `name`, `state`, `reason`, optional `extras` and `details` (strings, worded by the page) |
| `counted` | `number` | Stops with an outcome |
| `total` | `number` | Stops in the run |

## Keyboard

A row with details is a `<button>` with `aria-expanded`: Tab reaches it, Enter or Space opens and closes it. Rows without details are not interactive.
