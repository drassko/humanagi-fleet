# ADR-0022: Integration credentials are scoped by site, robot and data type, expire, rotate, and can be revoked within 60 s

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-22
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

Customer data platforms access the Data API and receive webhooks (ADR-0021). Their credentials live in systems we do not control and may leak (risk R15). Tenant admins must decide exactly what each credential can see, and be able to cut access off quickly. Enterprise data teams expect OAuth 2.0; simpler scripts expect API keys.

## Decision

**Credential types**

| Type | Use | Authentication |
| --- | --- | --- |
| API key | Scripts and simple server-to-server pulls | `Authorization: Bearer hfk_live_…` over TLS |
| OAuth 2.0 client (recommended) | Enterprise data platforms | Client-credentials grant against Keycloak; 15-minute access tokens |
| Webhook signing secret | Verifying webhooks | HMAC-SHA256 signature header |

**Scope** — set at creation, editable later:

- sites;
- robots, listed or "all robots in these sites, including future ones";
- data types: raw files, analysed results, measurements, alarms, positions, maps;
- optionally a start date.

**Actions and constraints**

- Read-only by default; acknowledging alarms is an explicit extra permission.
- A mandatory expiry date (12 months maximum by default policy), an optional IP allowlist, and a rate-limit tier.
- No escalation: a credential never exceeds the permissions of the admin who created it.

**Lifecycle**

- **Create:** the secret is shown once. API keys are stored only as Argon2id hashes, with a visible prefix for identification.
- **Rotate:** a new secret, with an overlap window (7 days by default) for switching without downtime.
- **Revoke:** immediate, enforced everywhere within 60 s (revocation list cached at most 60 s; OAuth tokens revoked in Keycloak).
- **Expire:** reminders 14 and 3 days before; credentials can also be suspended and resumed.
- **Audit:** every change, plus a daily access summary per credential (requests, data volume, last use, last IP). Anomalies such as volume spikes or new source networks raise alerts.

**Who manages them:** tenant admins; site managers for their own sites if tenant policy allows; super admins switch integrations on per licence.

## Options considered

### Option A — Scoped API keys and OAuth clients with full lifecycle (chosen)

- Pros: least privilege per integration; fast containment of a leak; fits both simple and enterprise clients.
- Cons: more UI and storage than a single key per tenant.

### Option B — One API key per tenant with full read access

- Pros: trivial to build.
- Cons: a leak exposes everything; cannot separate integrations; revocation breaks all of them at once.
- Rejected.

### Option C — Integration users with username and password

- Pros: familiar.
- Cons: passwords in scripts, no scoping beyond roles, MFA conflicts.
- Rejected; the OAuth client ID and secret is the standard form of a "user/pass" for machines.

## Consequences

**Positive**

- NFR-19 met (revocation ≤ 60 s); risk R15 residual Low.

**Negative / costs we accept**

- A per-request scope check on every Data API call, and a cached revocation list to keep it fast.

**Follow-up work**

- Credential management screens in the console (UC-28).

## Revisit when

- Customers require mutual TLS or private connectivity (e.g. PrivateLink) for data access.

## References

- Architecture Design Document: Customer data integration (Integration credentials); Network and security (Security controls); NFR-19; Risk R15; UC-28
- Related: ADR-0013, ADR-0021
