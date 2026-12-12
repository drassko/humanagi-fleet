# ADR-0013: Identity with Keycloak (OIDC, SSO, MFA), with roles from day one

- **Status:** Accepted
- **Date:** 2026-11-25
- **Decision log:** D-13
- **Phase:** 1
- **Deciders:** Dragan Stankovski

## Context

Industrial customers expect single sign-on with their own directory (Entra ID or LDAP) and MFA for administrators. The platform has six human roles (super admin, tenant admin, site manager, operator, analyst, viewer), granted per tenant and narrowable to sites. One person can hold different roles in different tenants. Non-human clients also need identities: analysis workers, and since ADR-0022, OAuth clients for customer data platforms. Self-hosted and air-gapped installs cannot depend on a SaaS identity provider.

## Decision

- Keycloak is the identity provider in every install: OIDC login, SSO federation with Entra ID or LDAP, MFA required for admins.
- Role checks happen in the API, with tenant scope enforced again by row-level security (ADR-0014).
- Analysis workers use service accounts scoped to named tenants and analysis types.
- Customer data platforms use OAuth 2.0 client credentials issued through Keycloak, with 15-minute access tokens (ADR-0022).
- Robots do not use Keycloak; they authenticate with per-robot client certificates (mutual TLS).

## Options considered

### Option A — Keycloak (chosen)

- Pros: open source; runs on-premises and air-gapped; standard OIDC and SAML; federation and MFA built in.
- Cons: a heavyweight Java service to run and upgrade per install.

### Option B — Hosted identity (Auth0, Entra ID B2C)

- Pros: nothing to operate.
- Cons: unavailable for air-gapped installs; per-user costs; customer data residency questions.
- Rejected.

### Option C — Build our own auth in the API

- Pros: full control, lightweight.
- Cons: SSO, MFA and token security are easy to get wrong and expensive to maintain.
- Rejected.

### Option D — Lighter open-source IdPs (Authentik, Zitadel)

- Pros: smaller footprint.
- Cons: less widely known by customer IT teams; fewer enterprise federation references.
- Not chosen.

## Consequences

**Positive**

- Customer IT recognises the setup; SSO integration is configuration, not code.
- One token model for console users, workers and integration clients.

**Negative / costs we accept**

- Keycloak upgrades are part of every platform release.

**Follow-up work**

- Realm-per-tenant vs shared realm with groups: confirm for our shared cloud. → Decided in ADR-0026 (shared realm, tenant = Keycloak Organization).
- Provisioning script inside `humanagi install`.

## Revisit when

- Keycloak's resource use or upgrade cost becomes a problem on small installs.

## References

- Architecture Design Document: Tenancy, identity and roles; Network and security (Security controls)
- Related: ADR-0008, ADR-0014, ADR-0022
