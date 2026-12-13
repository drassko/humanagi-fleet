# ADR-0014: Multi-tenancy — tenant and site on every record, enforced by row-level security

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-14
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Refined by:** ADR-0037 (database roles and tenant context)

## Context

Our shared cloud serves many customers from one install, so a bug in one query must not expose another customer's robots, captures or alarms. Dedicated and self-hosted installs serve one tenant with many sites, and users see only the sites they are granted. The hierarchy is Platform → Tenant → Site → robots, maps, routes, missions, places.

## Decision

- **Database:** `tenant_id` on every tenant-owned table, enforced by PostgreSQL row-level security from the session's tenant claim, in addition to role checks in the API.
- **Object storage:** one prefix per tenant (`t/<tenant>/…`), optionally one bucket per tenant; browsers and robots get only short-lived signed links.
- **Robot link:** a robot's certificate names its tenant and robot ID, and `robot-link` accepts messages only for that robot.
- **Live events:** WebSocket subscriptions are filtered by tenant and site on the server.
- **Support access:** a super admin's access to a tenant is time-boxed, needs a reason, and appears in the tenant's own audit log.

## Options considered

### Option A — Shared schema with row-level security (chosen)

- Pros: one schema and one migration path; isolation enforced by the database even if application code is wrong; efficient for many small tenants.
- Cons: every query runs under a tenant context; RLS policies must be tested.

### Option B — Schema per tenant

- Pros: stronger separation.
- Cons: migrations multiply with tenants; cross-tenant operations harder.
- Rejected.

### Option C — Database or install per tenant only

- Pros: physical isolation.
- Cons: cost and operations explode in the shared cloud.
- Available instead as the "dedicated cloud" deployment mode, not the default.

## Consequences

**Positive**

- Two independent layers (API and database) must both fail for a cross-tenant leak.
- The same code serves shared, dedicated and self-hosted installs.

**Negative / costs we accept**

- Connection handling must set the tenant context on every request; background jobs must carry it too.

**Follow-up work**

- Automated cross-tenant access tests in CI.

## Revisit when

- A customer contract requires physical isolation (offer a dedicated stack).

## References

- Architecture Design Document: Tenancy, identity and roles; Data model and storage layout; NFR-13
- Related: ADR-0009, ADR-0013
