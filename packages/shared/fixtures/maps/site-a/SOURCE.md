# Map fixture site-a (real data, reduced)

Reduced copy of a real sample site (input 5, docs/inputs/maps/SOURCE.md), committed
with the owner's consent (2026-12-21). Made with tools/maps/reduce_sample_map.py.

- Point cloud: voxel-downsampled at 0.25 m, one real point per voxel; 1078637 points before, 320333 after. Coordinates unchanged.
- Graph: 126 nodes. 25 node names replaced with `asset-NN` (in order of first appearance; a repeated name keeps one label); `home` kept; the site name replaced with `site-a`.
- Stop list: `stops.json` holds the legacy mission's `navigate` targets as node ids,
  in mission order (28 steps); no asset or site name. Committed with the
  owner's consent (2026-12-27) for F-16's golden tests.
- The probe and grid checks on this fixture run in the worker's tests (F-13 plan P4).
- Mission: `mission.json` is the legacy mission with its names replaced (mission ID,
  map and graph paths); steps, node ids and sensor entries unchanged. Committed with
  the owner's consent (2027-01-01) for F-18a's compiler tests.
