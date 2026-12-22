# Map fixture site-c-header (real data, with synthetic additions)

The graph of `site-c` (same nodes, poses and names), with keys ADDED for tests
(synthetic; no sample carries them): an identity header (`graph_id`, `map_id` as
fixed UUIDv5 values, `graph_name`, `map_name`), `next_node_id`, and two
`edge_settings` entries (one blind edge, one edge at 0.3 m/s) on the first two
edges. Use it with `../site-c/cloud.pcd`.
