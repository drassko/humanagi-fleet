# ADR-0029: Robot protocol precedence: a fixed new Envelope, filled with the existing Edge Comms Agent messages

- **Status:** Accepted, with a mandatory check against the existing proto when team inputs 1–3 arrive, before F-06 design starts. If the check fails, a new ADR supersedes this one.
- **Date:** 2026-12-12
- **Decision log:** D-29 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

Two statements in the starter kit pull against each other:

- CLAUDE.md §7 and the design document define a new `humanagi.robot.v1` package: an `Envelope` with fixed field numbers (`message_id` 1 … `schema` 6; body `oneof` fields 10–15 and 20–24) and the `RobotLink.Connect` bidirectional stream.
- CLAUDE.md §5.2 and ADR-0004 say the robot protocol builds on the existing Edge Comms Agent messages, which must never be reinvented.

The existing agent's source and `.proto` files (team inputs 1–3) are not yet in the repository, so nobody has checked how they map onto the design. Most body messages named in the Envelope (`Hello`, `StateSnapshot`, `Pose`, `Event`, `Command`, `CommandAck`, `Route`, `RoutePatch`, `ResolveRequest`, `ResolveResult`, `RouteDeviation`) are not defined anywhere in the repository. The Envelope also has no fields yet for the config path (map bundles, mission packages, temporary closures, signing key updates), although CLAUDE.md §7 says these travel on the stream.

## Decision

**The Envelope wrapper is new and fixed. The existing messages fill it.**

1. **Fixed by the design.** Fixed means the field numbers don't change once F-06 is merged:
   - the `humanagi.robot.v1` package
   - the `Envelope` wrapper fields 1–6
   - the body `oneof` field numbers 10–15 and 20–24
   - the `RobotLink.Connect` and `Ingest.Upload` services
2. **Existing messages fill the body.** Where an existing Edge Comms Agent message carries the same information as a body type, it is imported as that body type:
   - It keeps its field names and numbers.
   - It moves into the `humanagi.robot.v1` package, which changes type names but not how the fields are encoded on the wire.
   - F-06 records the mapping (existing message → body type) in `packages/proto/README.md`.
3. **Missing fields are added, never renumbered.** An imported message that lacks something the architecture requires gets new fields with new numbers. Examples: a pose without map version and confidence; a command without expiry and revision (rule 4). Existing fields are never renumbered, retyped or reused.
4. **Unsuitable messages are replaced only when there's a written reason.** If an existing message cannot meet the architecture even with added fields, F-06 writes a new message instead. It records the reason in the mapping, and the human approves it in the F-06 design. This is the only exception to CLAUDE.md §5.2.
5. **Missing body types are written new.** Body types with no existing equivalent are designed in F-06.
6. **The config path gets a reserved range.** Body `oneof` field numbers **30–39** are reserved for it: map bundle offer and acknowledgement, mission package, temporary closure, signing key update (ADR-0027). F-06 defines what it needs; F-15 and F-18 define the rest.
7. **Deployed agents.**
   - **If robots in the field already run the existing agent:** `robot-link` runs a compatibility adapter for the old service, translating to the same internal model, until the last such robot is upgraded to `RobotLink.Connect`. The adapter is then removed.
   - **If none are deployed:** no adapter is built.
   - Which case applies is confirmed with inputs 1–3.

## Options considered

### Option A — Fixed new Envelope, existing messages fill it (chosen)

- Pros: keeps both the design (Envelope, application-level reliability, rule 19) and CLAUDE.md §5.2; reuses tested message definitions; deployed robots migrate one by one.
- Cons: if the existing messages fit poorly, "import unchanged plus added fields" can grow into a near-rewrite; an adapter may be needed during migration.

### Option B — The existing proto wins; the design documents change to match

- Pros: no protocol migration for deployed robots.
- Cons: if the existing design lacks sequence numbers, a snapshot after reconnect or command expiry, those gaps become part of v1 and need a v2 to remove.
- Rejected by author: it risks copying protocol gaps into the v1 contract.

### Option C — Clean break; existing messages are reference only

- Pros: the cleanest contract, designed only from the architecture.
- Cons: deployed agents must all be upgraded at once; tested definitions are thrown away; contradicts CLAUDE.md §5.2.
- Rejected by author: it discards working definitions and assumes a one-step fleet upgrade.

## Consequences

**Positive**

- One rule tells F-06 what wins in every case: the wrapper and its numbers from the design, the body content from the existing proto, and additions only by new field numbers.
- The config path has a home before F-15 and F-18 need it.

**Negative / costs we accept**

- The decision is made before the existing proto has been seen. If inputs 1–3 show the existing messages are mostly unsuitable, this ADR is revisited before F-06, not worked around.
- A compatibility adapter in `robot-link` is extra code to build and later delete, if agents are deployed.

**Follow-up work**

- Team: supply inputs 1–3 and say whether robots in the field run the existing agent.
- When inputs arrive: check this decision against them; if it does not hold, write a new ADR that supersedes this one.
- F-06: mapping table in `packages/proto/README.md`; imported, extended and new messages; reserved range 30–39 declared; `google.protobuf.Timestamp` import; compatibility tests; adapter plan if needed.

## Revisit when

- Inputs 1–3 arrive (mandatory check before F-06 design).
- More than a few existing messages need replacing rather than extending.
- Phase 2 MQTT work finds a body type that cannot travel unchanged over MQTT (rule 19 says it must).

## References

- CLAUDE.md §2 rules 4, 18, 19; §5.2; §7
- ADR-0004 (gRPC then MQTT, same Envelope), ADR-0006 (command semantics), ADR-0027 (signing keys)
- Architecture Design Document: Robot edge agent and robot link; APIs and contracts
- `docs/inputs/README.md` items 1–3
