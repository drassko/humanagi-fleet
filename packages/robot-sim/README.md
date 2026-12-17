# @humanagi/robot-sim — simulated robots (dev and CI only)

Simulated robots that speak the robot contract `humanagi.robot.v1` ([`packages/proto`](../proto/README.md)) over mutual TLS, and a test link server to run them against. They follow the robot rules R1–R11 of the contract README. This package is for development and CI only; it never runs on a robot or in an install. Design: [F-06](../../docs/designs/F-06-protobuf-contract.md); decision: [ADR-0041](../../docs/adr/0041-robot-protocol-v1-and-robot-side-shim.md).

## What is here

| Export | What it is |
| --- | --- |
| `SimRobot` (`@humanagi/robot-sim`) | One simulated robot: the connect order, `seq`, the clock round trip, command checks in R1's order, remembered answers, a nav-stack-like state machine, mission runs with events, an event buffer that survives restarts, and offline modes (`close`, `blackhole`, `restart`) |
| `TestLinkServer` (`@humanagi/robot-sim/testing`) | A minimal RobotLink server with mutual TLS 1.3: identity from the certificate, clock answers, commands queued until the first clock answer, R10 (the newest stream wins) and the 5 s Hello timeout |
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

## Conformance scenarios

The scenarios in [`fixtures/synthetic/`](fixtures/synthetic/README.md) are synthetic. Their format is [`fixtures/scenario.schema.json`](fixtures/scenario.schema.json): timed steps on the platform side or the robot, then the messages the robot must, or must not, send. `SimRobot` passes every scenario (`src/conformance.test.ts`). The robot-side shim (F-41) must pass the same files through `runScenario(file, { robot: { connect }, agentKind: AGENT_KIND_SHIM })`; a scenario can exempt steps or expectations for an agent kind.

## Choices the contract leaves open

- **Event replay (R9).** Events have no acknowledgement. The robot marks an event sent when it writes it; on losing the connection, it un-marks the events written in the last 30 s, because a stalled link may have lost them. After every reconnect it replays the unsent events of the last 24 h, oldest first. The platform deduplicates on `event_id`.
- **Completions while offline.** A command that completes while the robot is offline is not sent then. The `StateSnapshot` after the reconnect is the authority, and a re-offered command gets the remembered `COMPLETED`.
- **`SimRobot.stop()`** shuts a robot down for good; `close()` is an offline period after which it reconnects.
