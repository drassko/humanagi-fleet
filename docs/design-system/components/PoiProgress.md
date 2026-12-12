# PoiProgress

The list of points of interest in a mission run, with each one's state and latest value.

- Diamond marker per POI (the same shape as on the map): grey outline = pending, `accent` ring = robot is here now, filled `sev-ok` / `sev-warning` / `sev-alarm` = analysed result, dashed = skipped (reason in the sub-line).
- Sub-line shows the processing state when not yet analysed: Captured, Uploading, Waiting for analysis.
- Value column in `data` style with unit; clicking a row opens the capture.
