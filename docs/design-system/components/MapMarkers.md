# MapMarkers

The symbols drawn on the 2D occupancy map and the 3D point cloud: robots, route, waypoints, POIs, docks and zones.

- **Robot**: 20px circle in its `status-*` colour with a heading wedge; selected = 2px `accent` ring; Offline = hollow, dashed, at last known pose; Error = extra ring in `status-error`.
- **Route**: 2px `accent`; travelled part `map-route-done`. **Waypoint**: 8px hollow circle with its number.
- **POI**: 12px diamond, filled with the latest `sev-*` result, grey outline when pending.
- **Dock**: rounded square with the `battery-charging` glyph. **No-go zone**: `map-zone-nogo` fill, dashed `status-error` outline.
- Labels appear on hover and for the selected robot only, to keep busy maps readable.
