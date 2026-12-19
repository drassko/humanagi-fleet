# ADR-0045: Robot link availability during a database outage

- **Status:** Accepted
- **Date:** 2026-12-17
- **Decision log:** none of its own; an exception to NFR-19 under D-22 and D-27 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-08 ([`docs/designs/F-08-robot-link.md`](../designs/F-08-robot-link.md), Goal 2 and Technical Plan §5)

## Context

NFR-19 requires a credential revocation to take effect everywhere within 60 s. `robot-link` checks each robot's client certificate against F-07's certificate list (`app.robot_current_certificates()`). It keeps a cached copy and reloads it at least every 30 s.

The F-08 backlog entry asks for two rules:
- new connections are refused when the cached list is more than 60 s old;
- existing connections close once it has been stale for N seconds, "N decided here, or an explicit NFR-19 exception".

With N at 60 s or less, any PostgreSQL outage longer than a minute would disconnect every robot and refuse its reconnects. The whole fleet would then reconnect at once when the database returned. Robots run their missions offline either way.

A revocation is itself a database write. So while the database is down for everyone, nothing can be revoked, and the last good list stays complete. The exception is that a partial outage, where `api` can commit but `robot-link` cannot read, hides revocations.

## Decision

Connected robots stay connected while the certificate list cannot be reloaded, within five limits.

1. **Who may reconnect while the cache is stale** (no successful load for over 60 s): only robots whose fingerprint was connected at some time since the last successful load. Every other connection is refused. This departs from the backlog's 60 s refusal rule.
2. **Certificate expiry:** each connection ends at its certificate's cached `not_after`, whether or not the cache is fresh.
3. **Ceiling:** after 15 minutes of staleness, every connection closes, and all are refused until a load succeeds.
4. **Fail closed on these errors:** login, permission and missing-object errors (SQLSTATE classes 28 and 3D, 42501, 42883, 42P01) close every connection at once. Every other failure counts as an outage, including timeouts, too many connections, and errors without a SQLSTATE. The list is loaded on its own dedicated connection, so a busy pool cannot starve it.
5. **Cold start:** a `robot-link` that starts during an outage has an empty cache and accepts no robot until a load succeeds. Nothing is stored on disk.

While the database is reachable, a robot whose certificate is revoked, superseded or retired, or whose tenant stops being active, is disconnected within 60 s of the change being committed. A `robot.certificate.changed` event triggers an early reload, which usually makes this about a second.

From the moment staleness begins, `robot_link.cache.stale` is logged at error level once and then every minute.

**Test-only exception:** `robot-link-test`, the stack-test container in the `tools` profile (CI and dev only, never an install), mounts the Docker socket. It uses it to restart `robot-link` and to stop PostgreSQL for the outage tests. This is an exception to the isolation model (rule 14, ADR-0028), limited to that profile.

## Options considered

### Option A — Keep connected robots within limits (chosen)

- **Pros:** a database outage does not drop the fleet or cause a reconnect storm; revocation within 60 s holds whenever the database is reachable.
- **Cons:**
  - a partial outage hides revocations for up to 15 minutes;
  - a restart during an outage drops the fleet.

### Option B — Close every connection after 60 s of stale data

- **Pros:** rule 17 and NFR-19 as written, with no exception.
- **Cons:** any outage over a minute disconnects the fleet, and it reconnects all at once.
- **Why rejected:** the author chose fleet availability during outages, within the limits above.

### Option C — Ask `api` whether the database is reachable

- **Mechanism:** while its own loads fail, `robot-link` asks `api` whether PostgreSQL can commit. If yes, it is a partial outage, so fail closed at 60 s. If no, keep connections with no ceiling.
- **Why rejected:**
  - it needs an internal port, a certificate and an isolation probe;
  - "can commit" is hard to define and test.

  The fail-closed error classes and the dedicated connection cover the partial outages `robot-link` causes itself.

### Option D — A local journal of the last good list

- **Mechanism:** the last good list is stored on a volume, so a restart during an outage starts in the stale state.
- **Why rejected:**
  - `robot-link` would stop being a disposable container;
  - a stored list would be a tampering target on the identity path.

## Consequences

**Positive**

- The fleet rides out database outages of up to 15 minutes.

**Negative / costs we accept**

- A partial outage can hide a revocation for up to 15 minutes. The error-level log starts at 60 s.
- A restart during an outage drops the fleet until the database returns.
- F-12 `ingest` inherits "the same cache rules as F-08" (backlog), so it inherits this exception unless its design decides otherwise.

**Follow-up work**

- F-10 shows robots refused or disconnected for a stale cache.
- Product phase 2's monitoring alerts on `robot_link.cache.stale`.

## Revisit when

- Product phase 2 adds a warm standby, or a second `robot-link` instance.
- An incident shows a revocation was needed during an outage.

## Note from F-12 (2026-12-19)

F-12 ([`docs/designs/F-12-upload-integrity.md`](../designs/F-12-upload-integrity.md), §7, brainstorm Q11) decides otherwise for `ingest`: it fails closed. It sets the certificate cache's ceiling equal to its stale limit (60 s); with no successful load for 60 s it closes open streams and refuses new ones with `UNAVAILABLE`. `ingest` can't make a chunk durable without PostgreSQL, so keeping streams open would accept nothing; the robot keeps its files and retries.

## References

- Architecture Design Document, NFR-19
- [ADR-0027](0027-per-install-robot-ca-and-platform-keys.md), F-07's amendment (one current certificate, reloaded every 30 s)
- F-08 design, Goal 2, Technical Plan §5, Risks
