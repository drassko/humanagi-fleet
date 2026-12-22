# Map fixture site-a (real data, reduced)

Reduced copy of a real sample site (input 5, docs/inputs/maps/SOURCE.md), committed
with the owner's consent (2026-12-21). Made with tools/maps/reduce_sample_map.py.

- Point cloud: voxel-downsampled at 0.25 m, one real point per voxel; 1078637 points before, 320333 after. Coordinates unchanged.
- Graph: 126 nodes. 25 node names replaced with `asset-NN` (in order of first appearance; a repeated name keeps one label); `home` kept; the site name replaced with `site-a`.
- The mission file is left out: F-13 doesn't read missions.
- The probe and grid checks on this fixture run in the worker's tests (F-13 plan P4).
