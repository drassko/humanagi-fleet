# ADR-0002: One host per install in phase 1; warm standby in phase 2

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-02
- **Phase:** 1–2
- **Deciders:** Dragan Stankovski

## Context

The first customers run a modest number of robots per site. Robots run missions offline and buffer their data (ADR-0003, ADR-0005), so a short platform outage does not stop inspections or lose captures. Our shared cloud serves many tenants at once, so it needs higher availability than a single self-hosted install. Automatic failover on two nodes risks split-brain unless a third witness is added.

## Decision

**Phase 1:** one Docker Compose host per install, protected by backups:

- pgBackRest nightly base backup plus continuous WAL archiving (recovery point ≤ 15 min, to confirm);
- nightly copy of object storage to a second location chosen by the customer (another disk, a NAS or a cloud bucket);
- `humanagi restore` rebuilds the install on a new host (recovery time one working day, to confirm); the restore is tested at every release;
- every container has a health check and `restart: unless-stopped`; systemd starts the stack at boot.

**Phase 2:** a warm standby host — PostgreSQL streaming replica and replicated object storage. Failover is a manual `humanagi promote`, not automatic. Robots reconnect through a DNS name or floating IP. The standby is required for our cloud (target 99.5% monthly) and optional for self-hosted customers.

## Options considered

### Option A — Single host + backups, then warm standby (chosen)

- Pros: simplest to install and operate; robot buffering covers short outages; standby arrives when the cloud needs it.
- Cons: in phase 1 a host failure means a restore, measured in hours.

### Option B — Active/active or automatic failover from day one

- Pros: higher availability immediately.
- Cons: needs a third node or consensus service to avoid split-brain; far more operational skill; overkill for single-site customers.
- Rejected for phases 1–2.

### Option C — Managed cloud database and storage only

- Pros: offloads availability to the cloud provider.
- Cons: does not exist for self-hosted or air-gapped installs, which must use the same design.
- Not chosen as the default; scaling may still move PostgreSQL and storage to managed services (see Consequences).

## Consequences

**Positive**

- One host is enough for the pilot and first customers.
- Recovery is a documented, tested command, not a manual procedure.

**Negative / costs we accept**

- Phase 1 residual risk R2 (single-host failure) stays Medium until the standby lands.
- Manual promotion in phase 2 means a person must act during an outage.

**Follow-up work**

- Confirm recovery targets (RPO/RTO) with the first customers.
- Phase 2: implement replication, `humanagi promote`, robot reconnection through DNS or floating IP.

## Revisit when

- A customer contract requires availability above what manual failover gives.
- Scaling: first a bigger host, then PostgreSQL and object storage on their own host or a managed service, then worker-only hosts.

## References

- Architecture Design Document: Deployment (Backups, Warm standby, Scaling within Compose); NFR-08 to NFR-11; Risk R2
- Related: ADR-0001
