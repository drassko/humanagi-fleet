# Today's Edge Comms Agent, as a test fixture (F-41)

This folder is a copy of the agent's code, taken unchanged from [`docs/inputs/edge-comms-agent/`](../../../../../docs/inputs/edge-comms-agent/SOURCE.md). It is not synthetic: it is the company's own agent, the code that runs on the field robots.

- **Source:** `github.com/Human-AGI/humanagi-platform`, branch `main`, commit `9ab8e6fc3638414f6d0670f567e8567a29881a73` (2026-11-11), as recorded in `docs/inputs/edge-comms-agent/SOURCE.md`.
- **Copied:** `agent/`, `main.py`, `proto/`, `generate_proto.sh` and `requirements.txt`. Not copied: the agent's tests, documents and install files.

**Never edit this copy.** If the agent changes, copy it again from `docs/inputs/edge-comms-agent/`. The shim's tests run this code between a fake nav stack and the shim, and `edge/shim/generate.py` generates the legacy `navigation.v1` stubs from `proto/`.

**Retirement.** When F-32 imports the agent into `edge/agent/`, this fixture is replaced by that copy.

`generated/` is created by `generate_proto.sh` and is git-ignored.
