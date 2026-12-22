# Runbook: copy a map version onto a robot

Until map bundles reach robots over Robot Link, a person copies an exported map version onto each robot by hand (F-13, [ADR-0047](../adr/0047-legacy-map-import-platform-master.md)). This runbook is for vendor engineers and site managers with `maps.manage`.

**To confirm with the edge team:** the folders marked *(to confirm)* below ([edge team note](../designs/F-13-edge-team-note.md)).

## Before you start

*   The robot is docked or idle: **never copy during a mission.**
*   You know which version should be on the robot (the site's current version on the Maps page, unless you were asked for another).

## Steps

1.  **Export.** On the site's Maps page, choose the version and **Export**. Download both files: the point cloud (`<name>.pcd`) and the graph (`<name>.json`). Their names are the ones the robot used when the map was imported; don't rename them.
2.  **Copy the point cloud** to the robot's SLAM computer (PC2), into `/home/unitree/maps/` *(to confirm)*. Copy it under a temporary name first, then rename it over the old file, so the robot never reads a half-written file.
3.  **Copy the graph** to the navigation computer (NX), into the robot's poses folder *(to confirm)*, the same way: temporary name, then rename.
4.  **If a file name changed** (a re-map), update the robot's map registry, `maps.json`, which is keyed by file name *(to confirm the procedure)*.
5.  **Check on the robot** that its web app shows the expected graph (node count, names) and that it relocalises on the map.
6.  **Record** the version number, the robot's name and the date, in your site's commissioning notes or the PR or ticket that asked for the change. Nothing on the robot reports the version to the platform yet.

## If something goes wrong

*   The robot can't relocalise: copy back the previous version's files (export it from the Maps page, or make it current again first).
*   The robot's graph and the platform's differ after someone edited it on the robot: import the robot's graph with the same `.pcd`; it becomes a new version of the current Map.
