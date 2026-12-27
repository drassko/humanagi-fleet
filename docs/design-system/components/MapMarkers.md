# MapMarkers

The symbols drawn on the 2D occupancy map and the 3D point cloud: robots, route, waypoints, POIs, docks and zones.

- **Robot**: 20px circle in its `status-*` colour with a heading wedge; selected = 2px `accent` ring; Offline = hollow, dashed, at last known pose; Error = extra ring in `status-error`.
- **Halo** (F-14a): every robot marker sits on a disk in `map-free`, 2px wider than its outermost ring, and its heading wedge has a 2px `map-free` edge. No status colour reaches 3:1 against `map-obstacle`; `map-free` does, so markers stay visible over obstacle cells. The wedge reaches 6px past the outermost ring, so the heading shows on a selected marker.
- **Route**: 2px `accent`; travelled part `map-route-done`. **Waypoint**: 8px hollow circle with its number.
- **POI**: 12px diamond, filled with the latest `sev-*` result, grey outline when pending.
- **POI states before results** (F-15b): with no result yet, a POI is a 12px diamond with a `text-secondary` outline; selected, it is filled in `accent`. Its name shows on hover and while selected, and in the POIs table. The live map draws no aims.
- **Aim ray** (F-15b, map editor): each step of a POI's aim that captures draws a 3 m line from the node at the step's pan, in `text-secondary` (the selected POI's in `accent`), labelled "Field of view unknown". No wedge is drawn: no descriptor gives a field of view.
- **Dock**: rounded square with the `battery-charging` glyph, in `text-secondary` (never a status colour); node 0, the robot's recovery home, is always one. **No-go zone**: `map-zone-nogo` fill, dashed `status-error` outline.
- **Wall** (F-15a): a dashed `status-error` line, no fill.
- **Speed zone** (F-15a): `status-guiding` at 12 %, a dashed `status-guiding` outline, and its limit ("0.3 m/s") beside it.
- **Note** (F-15a): a small `text-secondary` square; its text on hover and in the notes table.
- **Edit handles** (F-15a, map editor): vertices and nodes being edited in `accent`, as the selection is; never a status colour.
- **Zone wording** (F-15a): a zone is named in words beside its shape ("No-go zone · Pump pit"); a wall or no-go zone's help says "The route graph avoids this zone. The robot can still leave the graph when it relocates, avoids an obstacle, plans between nodes or makes its first hop."; a speed zone's says "Edges in this zone are written to the graph file at no more than 0.3 m/s. Off the graph, and on the robot's first hop, the robot isn't limited." Never word a zone as making an area safe (rule 5).
- Zone colours reach map code only through `mapZoneTone` in `tones.ts`; the fills are translucent and the dashed outline and the name carry the meaning.
- Labels appear on hover and for the selected robot only, to keep busy maps readable.
- **Last-hour path** (F-14a): 2px `text-muted` line per robot; the selected robot's path in `accent`. The line breaks at a gap or a jump the robot could not have travelled; it is never drawn across two maps.
- **Assumed map** (F-14a): a robot that does not report its map version is drawn on the map current at that time; its popover and list row say "assumed — the robot does not report its map".
- **Low confidence** (F-14a): the list shows localization confidence in % with the word "Low" below 50 %; colour never carries it alone.
- Status colours reach map code only through `mapMarkerTone` in `tones.ts` (Tailwind classes, `fill-hf-status-*`); the map derives the CSS variable from the class.

## Props

| Name | Type | Meaning |
| --- | --- | --- |
| `robotMarker(status, { selected, offline, error })` | function | Returns the marker's shape (radius 10 px, heading wedge, ring widths, dash) and its classes from `mapMarkerTone`, for the map view to draw |
| `readMapColours(element)` | function | Resolves the classes and `--map-*` tokens to RGBA for the current theme; read again on a theme change |
| `MapMarkerSwatch` `status` | `RobotStatus` | The marker drawn as SVG, for legends and stories |
| `MapMarkerSwatch` `selected`, `offline`, `error` | `boolean` | The marker's states, as on the map |
| `MapZoneSwatch` `kind` | `"wall" \| "no_go" \| "speed"` | A zone drawn as SVG, for legends and stories (F-15a) |
| `MapZoneSwatch` `limitMps` | `number` | A speed zone's limit, in its accessible name |

## Keyboard

Markers are reached through the map's list ("Robots on this map"), which is the table equivalent: selecting a row selects the marker, and Escape clears the selection. The zoom buttons are ordinary buttons. Every map has a list/table equivalent (CLAUDE.md §20.7).
