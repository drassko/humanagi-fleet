# Maps and route graphs: the platform becomes the master

*   **From:** the HumanAGI Fleet platform team
*   **To:** the edge team (`go2w_edge_navigation`, branch `a2w_edge_navigation`)
*   **Date:** 2026-12-22
*   **Why:** the new platform's map import, F-13 ([design](F-13-map-upload.md), [ADR-0047](../adr/0047-legacy-map-import-platform-master.md))

## What changes

*   **The platform is now the master of each site's map and route graph.** This reverses your answers K1 and K2 in `NAV_CONTRACT_ANSWERS.md` (mapping, stitching, pose capture and graph editing are yours; the web app is the only authoring tool), **for maps and graphs only**.
*   **Missions are unchanged.** Your web app still authors missions (D3) until the platform's dispatch (F-18) replaces it.
*   **How maps move.** A person imports the stitched `.pcd` and the pose graph JSON in the platform's console, copied off the robot. The platform keeps both files byte for byte and exports them again, under their original names, for a person to copy back onto the robot. Nothing on the robot sends or receives maps automatically yet.
*   **How the platform reads your graph files:**
    *   node ids are kept exactly; the platform mints no ids for now;
    *   the identity header (`graph_id`, `graph_name`, `map_id`, `map_name`) and `next_node_id` are kept;
    *   `edge_settings` is kept verbatim and read exactly as `parseEdgeSettings` reads it (clamped speeds, ignored entries, first entry wins);
    *   unknown keys are kept in the stored file;
    *   a file with duplicate node ids, or with a neighbour that doesn't exist or isn't listed back, is refused; everything your loader tolerates is imported with a warning.
*   **One Map per coordinate frame.** A graph edited on the same `.pcd` becomes a new version of that Map; a re-map (a new `.pcd`) becomes a new Map. A second graph on the same robot map is refused.

## What we ask of you

1.  **Keep writing the identity header, `next_node_id` and `edge_settings`** in every graph file, and keep unknown keys when you read and write a file.
2.  **Tell people that every graph edit or re-map on the robot must be imported to the platform** (with the same `.pcd` for a graph edit), or the robot and the platform will disagree. Until the rework, the web app can still change what the robot drives on without the platform knowing.
3.  **Please confirm:**
    *   the folders the `.pcd` and the graph file are loaded from on the A2-W (PC2's `/home/unitree/maps/<site>.pcd`, and the graph's folder on the NX?), and how a replaced file should be put in place safely (atomically, never during a mission, and the map registry `maps.json` if a file name changes);
    *   the stitcher's PCD output format: always `DATA binary`, fields `x y z` float32? The platform refuses ASCII and `binary_compressed`;
    *   the A2-W LiDAR's height above the ground, for a cross-check in the platform's grid.

## Update from F-15a (2026-12-27)

Since the map editor (F-15a, ADR-0053 and ADR-0054), three things in this note have changed. Please read this section over the text above.

1.  **The platform now writes graph files.** A published version, or a version given to a robot, is a file the platform generates: its keys are sorted, it carries a `humanagi` stamp, and unknown keys from your file are written back. It is no longer your file byte for byte under its original name. The `.pcd` is still kept and exported byte for byte.
2.  **The platform now assigns node ids.** Each robot that gets a version also gets its own window of 1,000 node ids, through the file's `next_node_id`. New nodes you add on the robot should take ids from that counter; ids that already exist are kept.
3.  **A changed graph on the same `.pcd` is not imported any more.** It is sent as a robot review, which a site manager merges onto the platform's draft and publishes. Importing it is refused (`use_robot_review`). Step 2 above still holds for a re-map: a new `.pcd` with its graph is imported, and becomes a new Map.
4.  **`edge_settings` is written by the platform too.** Speed zones drawn in the editor are compiled into the file's `edge_settings`, and walls and no-go zones block the graph edges and nodes they cross. Your loader should expect entries the platform wrote, in the same format `parseEdgeSettings` reads.
5.  **One more refusal.** A node that lists itself as a neighbour is refused, like a duplicate id or a one-sided neighbour.
