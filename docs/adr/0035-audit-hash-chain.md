# ADR-0035: Audit hash chain: per-tenant and platform chains, external anchoring, Keycloak events scoped out

- **Status:** Accepted
- **Date:** 2026-12-14
- **Decision log:** D-35 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-05 (the decision was taken in the M0/M1 brainstorm, decision 16 in [`docs/designs/RFC-m1-identity-tenancy.md`](../designs/RFC-m1-identity-tenancy.md))
- **Amends:** CLAUDE.md §2 rule 16 and the design document's Table 8 Audit row (credential changes inside Keycloak are recorded by Keycloak's event store)
- **Amended by:** F-08 (2026-12-17; see the amendment below)

## Context

Rule 16 promises an append-only, hash-chained audit log of every command, configuration change, credential change and support access, and NFR-14 promises that it is tamper-evident for at least 12 months. Constraints:

- A hash chain inside the database proves only that rows agree with each other. Whoever can rewrite the table (the schema owner, a superuser, a migration run as `postgres`) can also recompute every hash. Without a copy of the chain head held outside the database, a rewrite is undetectable.
- Phase 1 has no log store (Loki is phase 2), and Docker's log files rotate and are deleted when containers are recreated. Installs may be air-gapped, so no internet witness (timestamping, transparency log) is available everywhere.
- Tenants are isolated by row-level security (ADR-0014, ADR-0037). One tenant's audit volume and order must not be visible to another.
- If application code may insert audit rows, it can insert any hash. Two concurrent writers in one tenant must not take the same sequence number.
- Some changes cannot be rolled back with the transaction: Keycloak calls and robot commands.
- Keycloak keeps its own event store for logins and credential changes made inside Keycloak.

The full design, with tests and measurements, is [`docs/designs/F-05-audit-log.md`](../designs/F-05-audit-log.md).

## Decision

One chain per tenant plus one platform chain, written only by the database, anchored outside the database, with Keycloak's own events left in Keycloak.

**Tables.** `app.audit_events` (one chain per tenant, under the ADR-0037 `tenant_isolation` policy) and `app.platform_audit_events` (one platform chain, no `tenant_id`), each with a head table (`app.audit_heads`, `app.platform_audit_head`) holding the latest `seq` and `hash` and a verification status. Rows hold IDs and fixed values only, with no foreign keys to what they describe, and are never deleted.

**Append-only, in layers.** No runtime role has INSERT, UPDATE, DELETE or TRUNCATE on the four tables. Triggers marked `ENABLE ALWAYS` refuse UPDATE, DELETE and TRUNCATE on the event tables even for the owner and a superuser. Rows go in only through `SECURITY DEFINER` functions (`app.audit_append`, `app.platform_audit_append`, `app.audit_open_tenant_chain`), which lock the chain's head row, take the next gapless sequence number, and compute the hash in the database.

**Hash version 1.** SHA-256 over a fixed byte layout: the prefix `humanagi.audit.v1` and a zero byte, the previous row's hash, then every field length-prefixed (`details` as PostgreSQL prints the jsonb). A shared test-vector file keeps the database function and the verifier's TypeScript implementation identical. A layout change is a new hash version; rows are never rewritten.

**Cross-anchoring.** Creating a tenant writes a platform row, and the tenant chain's first row links to that row's hash. One way only; the platform head is always locked before a tenant head.

**Written with the change.** The audit row is appended in the same transaction as the change, as its last write before commit. The tenant entry point refuses to commit a tenant transaction that wrote or locked a row without an audit entry, unless the code opts out with a fixed reason. A failed audit write fails the change. Changes outside the database write an intent row before the outside call and an outcome row after it.

**Anchors.** A runner in `api` checks the rows added since the last anchor every 5 minutes and writes each chain's latest sequence number and hash as a structured log line and as a line in a daily anchor file on a volume. The operator copies the files off the host. A rolling sweep re-verifies older rows. Anchors are not signed in phase 1.

**Verifier.** A command recomputes every chain from row 1, or from a trusted anchor, compares it with anchor files, and exits 0 (ok), 1 (broken) or 2 (cannot run).

**Keycloak scoped out.** Logins and credential changes made inside Keycloak are recorded by Keycloak's event store, kept at least 12 months; they are not imported into the chain. Credential changes made through the platform are audited in the chain.

## Options considered

### Per-tenant and platform chains, hashed by the database, anchored off the host (chosen)

- Pros: tenant isolation holds for the log itself; no runtime role can forge a sequence or hash; a rewrite inside the database is detected by any anchor copy taken off the host before it; works on air-gapped installs; no new service.
- Cons: two tables and their head rows; a definer function per write path; the operator must copy anchor files off the host until automatic copies exist.

### pgaudit, immudb, Trillian or logical decoding

- Pros: existing tools; immudb and Trillian give verifiable logs out of the box.
- Cons: pgaudit has no chain and no tenant scope; immudb and Trillian are new services for about 10 writes a minute; logical decoding records row changes, not who did what or why.
- Why rejected: none records a tenant-scoped, actor-attributed change in the same transaction as the change, and each adds a service to every install.

### A hash computed in the application

- Pros: simpler SQL; one implementation.
- Cons: any code inside the tenant entry point could insert any hash and sequence number; ordering depends on every caller locking correctly.
- Why rejected: the database must compute the hash from values it checks, under its own lock.

### One chain for the whole install

- Pros: one head, one anchor.
- Cons: serialises every tenant's writes; reveals one tenant's change volume and order to anyone verifying another's; cannot sit under row-level security.
- Why rejected: the tenant boundary applies to the log too.

### Anchors in the structured log only

- Pros: no file or volume.
- Cons: phase 1 has no log store, and Docker's log files rotate and are deleted on upgrade.
- Why rejected: the verifier needs something durable that can be copied off the host; the log line stays beside the file.

### Signed anchors, Object Lock, RFC 3161 timestamping, a transparency log or a TPM

- Pros: a stronger or external witness.
- Cons: a signing key or bundled object store on the same host as the database proves nothing about that host; internet witnesses do not reach air-gapped installs; TPM or HSM signing is deferred by ADR-0027.
- Why rejected for phase 1: none works on every install type; signing follows with ADR-0027's key-handling work.

### Importing Keycloak events into the chain

- Pros: one record for everything.
- Cons: a second copy of events Keycloak already stores; a sync process and its failure modes.
- Why rejected: Keycloak's event store is their record, kept at least 12 months.

## Consequences

**Positive**

- No runtime role can update, delete, reorder or forge audit rows; a mistaken migration data step is stopped by the triggers.
- A change and its audit row commit together, and a tenant change without an entry cannot commit.
- A rewrite by a superuser is detected by the verifier against an anchor copy taken off the host before the rewrite.

**Negative / costs we accept**

- Tamper evidence, not tamper-proofing: a superuser can still rewrite the chain, and rows deleted from the tail since the last copy off the host are not detectable.
- The operator must copy anchor files off the host (at least daily) until F-29's `export-anchors` and later automatic copies exist.
- A full verifier pass stops anchoring while it runs.
- A database restore is reported as a break until F-29 teaches the chains and the verifier to record it.
- Free text a person types as a `reason` cannot be erased without breaking the chain.
- `humanagi_api` may list every tenant ID through `app.audit_chains()`, for verification only: a recorded relaxation of ADR-0037 T2.

**Follow-up work**

- F-04: a platform transaction helper with the same commit check; realm events kept at least 12 months; tokens produce the `person` actor.
- F-29: restore handling, `humanagi audit verify`, `export-anchors`, `acknowledge`, and the anchor age in `status`.
- F-08, F-31, F-39: outside effects through `runOutsideEffect`; F-08 widens the `stage` list.
- F-40: reading the log.

## Revisit when

- The tenant audit table passes about 500 million rows, or F-08's robot commands change the volume estimate (partitioning).
- A PostgreSQL major upgrade changes jsonb printing (a new hash version).
- ADR-0027's key handling allows signing anchors, or customers ask for automatic off-host copies.
- Erasure of a typed `reason` is required (a digest under a new hash version).

## Amendment from F-08 (2026-12-17)

The design of F-08 ([`docs/designs/F-08-robot-link.md`](../designs/F-08-robot-link.md), §4 and §7) amends this record. Nothing above is rewritten.

1. **Robot answers are closing stages.**
   - A robot command is audited by F-05 §6's rule. The command row and a `requested` row commit together. The robot's answers then close the request as `accepted`, `rejected` or `completed`, and a command that expired unconfirmed closes as `expired`.
   - There is no `succeeded` row for robot commands.
2. **The stage set widens.**
   - The stage CHECK gains `accepted`, `rejected`, `completed` and `expired`.
   - The correlation CHECK requires `correlates_seq` for every outcome stage: `succeeded`, `failed` and the four new ones.
   - The change is one-way. The verifier needs no change, because it hashes the stage as text.
3. **Several outcome rows per request.** A request may have more than one closing row, for example `accepted` then `completed`, or `expired` then a late `accepted`. The one-outcome index stays unique per stage.
4. **Actors.** `robot-link` writes the robot's answers as actor `robot` and `expired` as actor `system`, with no person.

## References

- Architecture Design Document, Table 8 "Security controls" (Audit row), NFR-14, and the data model
- [`docs/designs/F-05-audit-log.md`](../designs/F-05-audit-log.md)
- [`docs/designs/RFC-m1-identity-tenancy.md`](../designs/RFC-m1-identity-tenancy.md), "Audit chain (F-05)" and decision 16
- ADR-0014, ADR-0027, ADR-0037
