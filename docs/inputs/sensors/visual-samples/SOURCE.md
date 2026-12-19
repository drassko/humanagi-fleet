# Visual sample captures: source

Real images, input 6 (partly received). Used by F-12 for showing a visual capture; not synthetic.

- **What the set is:** 23 JPEG files (22 distinct; two are byte-identical) from one robot camera at one customer site, showing plant equipment (valves, pressure gauges, pumps, an air receiver, oil-check floors). The camera model is unconfirmed: the Luxonis OAK-D (through the robot's `vision_stack` service) or the robot's built-in camera.
- **Condition on delivery:** resized (1000×750, 960×1280 or 1280×960) and stripped of all metadata (no camera make, model or time) before they reached the team. They show what a capture looks like, not the camera's raw output format, resolution or encoding.
- **File names:** the originals are named after the site's assets (Greek in Latin letters, for example `vanes_manometra_aerofylakio`, "valves, air-receiver gauges"). The committed copies have neutral names.
- **Where the set is kept:** locally, in the git-ignored `samples/images/` at the repository root. Only the two files below are committed (author's decision, 2026-12-19).
- **Received:** 2026-12-19, from the author.

## Committed files

| File | Original | Size |
| --- | --- | --- |
| `samples/visual-landscape.jpg` | `vanes_manometra_aerofylakio.jpeg` | 1000×750, 80,569 bytes |
| `samples/visual-portrait.jpg` | `vanes_antlia_ygrou_mt.jpeg` | 960×1280, 226,002 bytes |

Both were viewed in full by Claude (the design's drafting agent) on 2026-12-19: neither shows a person, a face or readable personal data. The author re-checks both before they are committed (F-12 design, Phase P1).

## Used by

- `packages/sensor-schema/descriptors/luxonis.oak-camera.yaml` 1.1: the `image` output (JPEG), listed as unconfirmed.
- F-12's simulator, console component tests, CaptureCard stories and the console stack test (`docs/designs/F-12-upload-integrity.md`).
