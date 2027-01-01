# @humanagi/robot-sim — simulated robots (dev and CI only)

Simulated robots that speak the robot contract `humanagi.robot.v1` ([`packages/proto`](../proto/README.md)) over mutual TLS, and a test link server to run them against. They follow the robot rules R1–R11 of the contract README. This package is for development and CI only; it never runs on a robot or in an install. Design: [F-06](../../docs/designs/F-06-protobuf-contract.md); decision: [ADR-0041](../../docs/adr/0041-robot-protocol-v1-and-robot-side-shim.md).

## What is here

| Export | What it is |
| --- | --- |
| `SimRobot` (`@humanagi/robot-sim`) | One simulated robot: the connect order, `seq`, the clock round trip, command checks in R1's order, remembered answers, a nav-stack-like state machine, mission runs with events, an event buffer that survives restarts, and offline modes (`close`, `blackhole`, `restart`, `offlineFor`) |
| `TestLinkServer` (`@humanagi/robot-sim/testing`) | A minimal RobotLink server with mutual TLS 1.3: identity from the certificate, clock answers, commands queued until the first clock answer, R10 (the newest stream wins) and the 5 s Hello timeout |
| `Uploader`, `sendFile` (`@humanagi/robot-sim`) | The upload client (F-12): one `Ingest.Upload` stream per file on the robot's certificate, the run's newest manifest before any file it lists, resume from `OUT_OF_ORDER`'s index, a file deleted only after VERIFIED, and every refusal answered as the [F-12 design](../../docs/designs/F-12-upload-integrity.md) §4.6 says |
| `ManifestBuilder` (`@humanagi/robot-sim`) | A run's append-only manifest, named `manifest.` + the first 16 hex characters of its SHA-256 |
| `TestIngestServer` (`@humanagi/robot-sim/testing`) | A fake `Ingest.Upload` server in memory that gives the F-12 design's §4 answers, for unit tests; `ingest` (F-12 P4) is the real one |
| `runScenario` (`src/scenario.ts`) | Runs a conformance scenario: plays the platform side with a `TestLinkServer`, runs its steps, and checks the robot's messages |

**`TestLinkServer` is a test double, not `robot-link`.** It enforces no identity rules beyond reading the certificate, and it is not built for load. `robot-link` (F-08) is the real server.

## Development certificates

The tests and the CLI use the development robot CA, [`deploy/compose/scripts/dev-robot-ca.sh`](../../deploy/compose/scripts/dev-robot-ca.sh): a root and an intermediate, as ADR-0027 has (the root kept on this machine, dev only). The intermediate signs the robot-facing server certificates (`serverAuth`). Robot client certificates (URI SAN `urn:humanagi:tenant:<tenant>:robot:<robot>`, `clientAuth`) are issued as enrollment issues them, with the signer core in [`@humanagi/robot-identity`](../robot-identity/README.md) (F-07; `src/issue.ts`). Clients send their certificate with the intermediate and trust `root.pem`. The script refuses to run on an installed system.

The test setup (`src/test/certs.setup.ts`) writes them into `.certs/` (git-ignored): the root and intermediate, the server certificate and the negative cases (`wrong-ca`, `expired`, `server-only`, `no-uri-san`, `two-uri-sans`, `both-usages`) from the script, and two robots of one synthetic tenant from the signer core. They are regenerated when missing or older than 30 days. It needs OpenSSL 3 or later.

## The CLI

```bash
# A conformance scenario against a local TestLinkServer:
pnpm --filter @humanagi/robot-sim sim -- --scenario fixtures/synthetic/mission-run.json

# Robots against another RobotLink server (smoke or load), with no expectations.
# Robot N uses the Nth directory under <certs>/robots, issued there from <certs>/intermediate.pem if missing.
pnpm --filter @humanagi/robot-sim sim -- --target localhost:7443 --certs .certs --robots 2
pnpm --filter @humanagi/robot-sim sim -- --target localhost:7443 --cert robot.pem --key robot.key --ca root.pem
```

`--duration-ms <n>` stops the robots after `n` ms; otherwise they run until Ctrl-C.

## The dev fleet and its scripts (F-10, F-43)

`pnpm dev:fleet -- --tenant "<tenant name>"` (the name or the ID, not the alias) registers the robots of [`fixtures/synthetic/dev-fleet/dev-fleet.json`](fixtures/synthetic/dev-fleet/dev-fleet.json) and runs them with `--fleet` against `robot-link`. The scene is synthetic (CLAUDE.md §5.2) and never part of an install.

- **SIM-01 to SIM-12** start in fixed states, one per status, for reviewing the fleet screens (F-10).
- **SIM-13 to SIM-16** follow scripts (F-43): repeated runs, a pause and resume, an offline period during a run, and a latched error that is cleared later. Each loops for as long as the fleet runs. No drop or error comes before 60 s.
- **Uploads (F-12)** are off by default. `pnpm dev:fleet -- --tenant "<tenant name>" --uploads` runs the fleet with `--uploads --ingest localhost:<INGEST_PORT>`: SIM-13, which has a sensor kit, then captures a camera sample at each of the mission's three POIs and finishes the run. Each robot keeps its files in its own temporary folder until the platform verifies them. Without `--uploads`, the upload steps do nothing.
- **Deliveries (F-18a).** When `deploy/compose/certs/api-signing/signing-key.pub` exists (`pnpm dev` writes it), the fleet runs with `--signing-key` and `--ingest`, and with `--registry` pointing at the `registry.json` that `dev-fleet.ts` writes from the site's current Map. Each robot then announces deliveries, holds the platform key, reports that map registry, and takes route dispatches as a robot behind the shim does (`src/delivery.ts`): it verifies the offer, fetches the files from ingest, and runs the compiled mission by its `navigate` targets. With an empty registry, dispatch refuses with "The robot does not list this map's point cloud."

**A script** is an optional `script` on a scene robot. Each step's `afterS` counts from the previous step (from the start for the first one), and `repeat` loops the whole script:

```json
"script": {
  "repeat": true,
  "steps": [
    { "afterS": 5, "do": "run" },
    { "afterS": 12, "do": "pause" },
    { "afterS": 30, "do": "resume" },
    { "afterS": 60, "do": "battery", "percent": 67 }
  ]
}
```

| Action | Parameters | Allowed when |
| --- | --- | --- |
| `run` | — | idle |
| `pause`, `resume` | — | a running run; paused |
| `error` | `reason` (an `ErrorReason` such as `position_lost`), `message` | not already in error; a run in progress is ended first (MISSION_FINISHED, cancelled) |
| `clear` | — | error |
| `maintenance`, `maintenance-end` | `reason` | idle, charging or navigating without a run; maintenance |
| `activity` | `activity`: `idle`, `charging` or `navigating` | idle, charging or navigating without a run |
| `battery` | `percent`, optional `charging` | always |
| `link` | `link` (`wifi`, `cellular_4g`, `cellular_5g`, `ethernet`), `signal` | always |
| `offline` | `forS` | always; during a hold it extends the hold |

**Upload steps (F-12)** are scene steps only; the control channel doesn't take them. They act on the robot's current run, or else its newest run not yet finished, and do nothing without `--uploads`:

| Step | Parameters | What it does |
| --- | --- | --- |
| `capture` | `poi`, `task`, `slot` (default `visual`), `output` (default `image`), `fixture` | Stores a file and lists it as `capture-<n>` in the run's manifest. `fixture` names a camera sample in [`docs/inputs/sensors/visual-samples/samples/`](../../docs/inputs/sensors/visual-samples/SOURCE.md) (default `visual-landscape.jpg`) or `synthetic:<name>` from [`fixtures/synthetic/payloads.ts`](fixtures/synthetic/payloads.ts) |
| `skip` | `skipId`, `poi`, `reason` | Lists a skipped capture |
| `lose` | `file`, `reason` | Declares a listed file lost; the local copy is kept |
| `finish` | — | Marks the run's manifest final |
| `drop-after-chunk`, `corrupt-chunk` | `chunk` | The next capture's stream is dropped after that chunk, or sends it once with a wrong SHA-256 |
| `wrong-file-hash`, `parallel-stream` | — | The next capture claims a wrong file SHA-256, or is sent on two streams at once |
| `unknown-slot` | — | The next capture names a slot on no kit (SENSOR_NOT_ATTACHED) |
| `swap-kit` | `slot` | Later captures name this slot, as after a kit change |

**Scripts and operators both act.** A console command (stop, reset, end mission) can leave a robot in a state the script did not expect. A step that does not fit is logged (`step 2 (pause) skipped: …`) and the script goes on. A cycle that starts with `run` restarts the robot's run on its next loop; typing `<robot> run` restarts it at once.

**Offline** (`SimRobot.offlineFor`) cancels the stream, so `robot-link` sees it end at once, and holds every reconnect until the time is up. The run keeps going and its events are buffered; they are sent after the reconnect's state snapshot, as on a real link loss.

**The control channel.** Lines typed in the `pnpm dev:fleet` terminal change a running robot without restarting it. No port is opened. Type `help` for the list and `list` for every robot's state. The commands are the actions above, plus turning a robot's script on or off:

```text
SIM-03 battery 9
SIM-04 offline 30
SIM-08 error position_lost "Lost near WP 2"
SIM-08 clear
SIM-16 script off
```

A refused command says why and changes nothing. `script on` restarts a script from its first step.

## Conformance scenarios

The scenarios in [`fixtures/synthetic/`](fixtures/synthetic/README.md) are synthetic. Their format is [`fixtures/scenario.schema.json`](fixtures/scenario.schema.json): timed steps on the platform side or the robot, then the messages the robot must, or must not, send. `SimRobot` passes every scenario (`src/conformance.test.ts`). The robot-side shim (F-41) must pass the same files through `runScenario(file, { robot: { connect }, agentKind: AGENT_KIND_SHIM })`; a scenario can exempt steps or expectations for an agent kind.

## Choices the contract leaves open

- **Event replay (R9).** Events have no acknowledgement. The robot marks an event sent when it writes it; on losing the connection, it un-marks the events written in the last 30 s, because a stalled link may have lost them. After every reconnect it replays the unsent events of the last 24 h, oldest first. The platform deduplicates on `event_id`.
- **Completions while offline.** A command that completes while the robot is offline is not sent then. The `StateSnapshot` after the reconnect is the authority, and a re-offered command gets the remembered `COMPLETED`.
- **`SimRobot.stop()`** shuts a robot down for good; `close()` is an offline period after which it reconnects.
