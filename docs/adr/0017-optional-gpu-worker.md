# ADR-0017: Heavy vision analysis runs on an optional GPU worker

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-17
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amended by:** F-11 (2026-12-19; see the note below)

## Context

Analysis spans light and heavy work:

- light: thermal statistics and hotspots, vibration spectra from ultrasonic audio, acoustic leak localisation;
- heavy: object and PPE detection on high-resolution images.

The robot's Jetson can run some models (e.g. PPE on the OAK-4S) but not everything (risk R7). Many self-hosted customers have no GPU server, and patrol data should be analysed within 15 minutes of upload (NFR-04).

## Decision

Analysis runs where each inspection task says:

- on the robot, for edge-capable analysers;
- on platform CPU workers (`worker`, Python);
- on an optional GPU worker (`worker-gpu`, Python and CUDA), switched on with the `gpu` Compose profile, on the same host or a separate machine with an NVIDIA GPU;
- at external workers, through the Worker API.

GPU jobs have their own queue, so they wait for a GPU worker and never block CPU work (ADR-0010). Without a GPU worker, heavy tasks can be assigned to the robot, an external worker, or left disabled.

## Options considered

### Option A — Optional GPU worker (chosen)

- Pros: customers without GPUs still get the full CPU feature set; heavy models available where hardware exists.
- Cons: two worker images to build and test.

### Option B — GPU required for every install

- Pros: one configuration; all models always available.
- Cons: raises hardware cost and excludes customers with standard servers or VMs.
- Rejected.

### Option C — All analysis on the robot

- Pros: no platform compute.
- Cons: the Jetson is too weak for every model; battery and thermal limits.
- Rejected.

## Consequences

**Positive**

- Hardware cost scales with the analyses a customer actually buys.

**Negative / costs we accept**

- Feature availability depends on the install's hardware; the console must show why a task is unavailable.

**Follow-up work**

- Benchmark PPE and detection models on CPU vs GPU to set NFR-04 expectations per install.

## Revisit when

- Efficient CPU models make the GPU worker unnecessary, or most customers buy GPU analyses.

## Note from F-11 (2026-12-19)

The Context names the OAK-4S as the camera on the robot's Jetson. The camera fielded today is a Luxonis model that the robot code calls OAK-D (`docs/inputs/sensors/SOURCE.md`; F-11). The decision is unchanged.

## References

- Architecture Design Document: Analysis, thresholds, alarms and reports; Deployment (Compose profiles); NFR-04; Risk R7
- Related: ADR-0010, ADR-0015
