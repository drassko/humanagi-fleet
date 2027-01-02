# PoiDiamond

A point of interest's diamond, the map's POI shape at 12 px, one variant per progress state (F-18b). Used by [PoiProgress](PoiProgress.md).

| State | Diamond | Colour |
| --- | --- | --- |
| Pending | outline | `text-muted` |
| Captured | lower half filled | `text-secondary` |
| Uploaded | filled | `text-secondary` |
| Captures lost | outline with a slash | `text-secondary` |
| Skipped | dashed outline | `text-secondary` |
| Not started, Not captured | slash | `text-muted` |
| Progress unknown | question mark | `text-muted` |
| On robot | outline with a dot | `text-muted` |

- Neutral only: no status, severity or `accent` colour (rule 22, CLAUDE.md §20.3). States differ by shape; the word beside it says which.
- Decorative: `aria-hidden`, so the word carries the state for assistive technology.
- The map canvases still draw their own deck.gl POI polygons; adopting this geometry there is a later item.

## Props

| Prop | Type | Notes |
| --- | --- | --- |
| `state` | `PoiState` | One of the nine states above |

## Keyboard

Not interactive.
