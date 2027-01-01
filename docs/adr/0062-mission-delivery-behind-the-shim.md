# ADR-0062: Mission delivery behind the shim

- **Status:** Accepted
- **Date:** 2027-01-01
- **Decision log:** — (refines D-24, D-27 and D-29; records decisions of its own, listed below)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Design:** [F-18a](../designs/F-18a-mission-dispatch.md) (F18a-D1 to F18a-D22)

## Context

Routes are planned and published in the route planner ([ADR-0024](0024-route-planner-and-on-robot-replanning.md),
[ADR-0058](0058-route-planning-on-the-graph.md), [ADR-0059](0059-route-versions-and-validity.md)), but no
published route reached a robot: the only dispatch was by the name of a mission file already on the
robot. Today's robots run the Edge Comms Agent, reached through the robot-side shim
([ADR-0041](0041-robot-protocol-v1-and-robot-side-shim.md); F-41). The agent runs legacy mission files by name from its
mission folder and relocates on a point cloud and a pose graph it already holds. Signed map bundles
(D-23) and the native mission executor are later items (F-15c, F-33). The robot always opens the
connection (D-03); commands carry an ID, an expiry and a revision (D-06). `api` holds the platform signing key that
[ADR-0027](0027-per-install-robot-ca-and-platform-keys.md) gives it for packages robots verify.

## Decision

1. **A route dispatch delivers two files to the robot** behind the shim: the compiled legacy mission
   file and the map version's graph file. The point cloud is already on the robot; the shim reports
   where in a **map registry** (Envelope field 18, after the inventory), and `api` writes that path
   into the mission. The legacy mission file is the form a mission package takes behind the shim,
   until the native agent (F-33).
2. **Offer, then pull.** `robot-link` sends a **delivery offer** on the config path (Envelope field
   30): the manifest bytes (delivery, run, robot, files with role, name, size and SHA-256), an Ed25519
   signature over those bytes as stored, and the key ID. The robot pulls each file by hash with
   `Ingest.Fetch` on its mutual-TLS certificate and answers with a **delivery ack** (field 31):
   written, or rejected with a reason. An offer is answered once per delivery (rule R12). `Hello`
   announces the feature (field 7) and the key IDs the robot holds (field 8). `Ingest.Fetch` keeps a
   `from_index` for F-15c's larger bundles.
3. **`api` compiles and signs.** The key is the ADR-0027 signing key, held by `api` alone; relays never
   sign; the offer carries no expiry (the delivery's deadline is kept by the platform). The key ID is
   the first 16 hex characters of SHA-256 of the raw 32-byte public key. Keys reach robots only in
   the enrollment answer; there is no trust on first use; rotation stays with F-29.
4. **The bytes live in PostgreSQL** (`app.delivery_files`, at most 4 MiB a file, once per hash),
   written with the run, the delivery, the audit rows and the dispatch command's `requested` row in
   one transaction. `robot-link` inserts the dispatch command when the robot answers written.
5. **The shim writes only `humanagi-` files**, atomically (a temporary name, then rename), never
   touching another file; it keeps the newest N mission files and the graphs they name, and lists
   `humanagi-` files first in its inventory. F-18a ships `grant-dispatch-folders.sh`, which F-42's
   installer calls.
6. **Runs.** A route dispatch creates a run at once (`origin = 'dispatch'`); `robot-link` moves its
   mission status forward from what the robot reports (dispatched, running, paused, completed,
   aborted, failed with a reason). Only explicit evidence fails a run. Raw dispatch by file name is
   unchanged and creates no run.
7. **Versions.** A dispatch uses the site's current published map version when the route version is
   valid there; delivered graphs use that version's reserved node-id window and are not handovers.
   "Version on robot" is the map version of the robot's latest written delivery.

## Options considered

### Option A — offer on the stream, pull from ingest, signed by api (chosen)

- Pros: the control stream stays small; files are fetched by hash and resumable; the robot verifies
  the platform's signature over exactly the bytes it received; `api`, which compiles, is the only
  signer; the same shape carries F-15c's bundles.
- Cons: a second connection (to `ingest`) per delivery; the bytes are kept in PostgreSQL for up to
  30 days.

### Option B — files inline on the stream

- Pros: one connection.
- Cons: large messages on the control stream delay commands; no resume.
- Why rejected: the control stream's bounds (and phase 2's MQTT) stay small.

### Option C — `robot-link` signs

- Pros: the key stays next to the robots.
- Cons: a relay that signs what it did not compile; a second holder of the key.
- Why rejected: ADR-0027 gives the key to `api`, which compiles.

## Consequences

**Positive**

- A published route can be dispatched to a robot running today's software.
- The robot refuses anything the platform did not sign, addressed to another robot, or changed in
  transit.
- Every step of a dispatch is audited; failures end the run with a reason and a sentence.

**Negative / costs we accept**

- Robots enrolled before F-18a hold no key and must be re-enrolled (no field robot predates F-42).
- Aim conversion for the legacy format is a table of stated, unconfirmed assumptions; the console
  says so.
- Delivered file bytes take space in PostgreSQL until the nightly cleanup (30 days).

**Follow-up work**

- F-18b: schedules, POI states, the robot dashboard's verbs, closing a run.
- F-15c: signed map bundles in place of the graph file.
- F-29: signing key rotation. F-33: the native mission executor. Thermal descriptor 2.0.

## Revisit when

- The native agent runs mission packages itself (F-33).
- Bundles or missions exceed 4 MiB, or PostgreSQL storage for delivered files grows past a few GB.

## References

- Architecture Design Document, "Transfer to the robot", "Robot Link", "Inspection missions".
- [`packages/proto/README.md`](../../packages/proto/README.md), "Deliveries" (rules R2 and R12).
- [`edge/shim/README.md`](../../edge/shim/README.md), "Deliveries".
