# ADR-0026: One shared Keycloak realm, with each tenant as an Organization

- **Status:** Accepted
- **Date:** 2026-12-12
- **Decision log:** D-26 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amended by:** ADR-0037 (request step order; RoleGrant keyed by person through Membership; token-based cross-tenant tests in F-04); ADR-0031 (the super admin limited to the platform, its grant in PostgreSQL, not a realm role); ADR-0032 (MFA by API-driven step-up instead of a conditional flow on role); ADR-0039 (the API, not the browser, receives the token and checks it once at sign-in; switching tenant is a new sign-in)

## Context

ADR-0013 chose Keycloak and left one follow-up open: realm per tenant, or one shared realm, for our shared cloud. ADR-0014 enforces tenancy with row-level security "from the session's tenant claim", so the answer decides where that claim comes from.

Facts that constrain the choice:

- Roles already live in the platform database: the `RoleGrant` table holds Keycloak subject, tenant, role and site scope. Keycloak does not need to hold roles.
- One person can hold different roles in different tenants (integrators). The architecture document treats this as a feature.
- Each customer may bring its own SSO (Entra ID, LDAP).
- Dedicated cloud stacks and self-hosted installs have exactly one tenant. The choice mainly matters for the shared cloud, but all installs should run the same code path.
- Keycloak's admin and startup performance degrades with many realms.

## Decision

All installs use **one Keycloak realm**. Each tenant is a **Keycloak Organization** (a fully supported Keycloak feature since version 26), so the pinned Keycloak image (F-00, ADR-0025) must be 26 or later.

- **Tenant ↔ organization.** Creating a tenant creates its organization. The `Tenant` row stores the organization ID.
- **Per-tenant SSO.** A tenant's identity providers (Entra ID, LDAP, SAML) are linked to its organization, with the tenant's email domains used to send users to the right provider at login.
- **Several tenants per person.** A user can be a member of several organizations. The console asks Keycloak for a token for the tenant the user selects, and switching tenant gets a new token. The access token carries the selected organization. F-04 verifies the exact token claim and the scope used to select one organization, against the pinned Keycloak version.
- **Per request in the API:**
  1. Validate the token (issuer, audience, signature, expiry).
  2. Map the organization in the token to `tenant_id`.
  3. Require a `RoleGrant` for (subject, tenant). Without one the request is refused with 403, even if the user is a member of the organization.
  4. Set the tenant for row-level security for the transaction only (`SET LOCAL`).
  5. Role and site checks run in the API on top.
- **Background jobs** set the tenant from the job's own record, never from a user token. This uses the F-03 helper.
- **Super admins** are not members of tenant organizations. They hold a platform role in the realm. Support access to a tenant is a time-boxed grant with a reason (F-04), recorded in that tenant's audit log (F-05).
- **Non-human identities.** Analysis worker service accounts and integration OAuth clients carry their tenant scope as a fixed client attribute mapped into the token. The API applies the same mapping and `RoleGrant`-equivalent scope check. Robots do not use Keycloak (ADR-0013).
- **Realm-wide policies are shared by all tenants**: password policy, session lengths, and MFA required for admin roles (enforced by a conditional authentication flow on role). A tenant that needs different realm policies is offered a dedicated stack.

## Options considered

### Option A — One shared realm, tenant = Organization (chosen)

- Pros: one realm to run and upgrade; integrators use one account across tenants; per-tenant SSO without per-tenant realms; the tenant is in a token signed by Keycloak, so row-level security does not depend on a request header; the same model works for single-tenant installs.
- Cons: depends on a feature that became fully supported only in Keycloak 26; realm-wide policies cannot differ per tenant.

### Option B — One realm per tenant

- Pros: strongest isolation; per-tenant policies and issuer; matches dedicated stacks.
- Cons: a realm is created at every onboarding; the API must trust one issuer per tenant; integrators need a separate account per tenant; Keycloak performance degrades with hundreds of realms.
- Rejected by author: it does not scale to many tenants in the shared cloud, and it conflicts with the integrator use case.

### Option C — One shared realm with no tenant knowledge

- Pros: least Keycloak configuration; no dependence on newer features.
- Cons: the tenant for row-level security comes from a value the console sends, checked only by the API. A bug in that check turns two layers of defence into one.
- Rejected by author: it weakens the defence in depth that ADR-0014 relies on.

## Consequences

**Positive**

- The `tenant_id` used by row-level security comes from a signed token and is confirmed against `RoleGrant`, so two independent sources must agree.
- One identity per person across tenants; tenant onboarding is an organization plus optional identity-provider links, not a new realm.

**Negative / costs we accept**

- Keycloak must be 26 or later and upgrades must keep Organizations behaviour; this becomes part of the release checks.
- Tenants cannot have different password, session or MFA policies in the shared cloud.
- Switching tenant in the console means getting a new token.

**Follow-up work**

- F-00: pin a Keycloak 26+ image; the dev realm (if in scope) includes Organizations enabled and two seed organizations.
- F-03: `Tenant` table stores the organization ID; cross-tenant tests use tokens for two organizations.
- F-04: verify the organization claim and scope names; implement the per-request steps above; tenant switcher in the console; conditional MFA flow for admin roles; super admin support grants.
- `humanagi install`: realm provisioning with Organizations enabled.

## Revisit when

- A shared-cloud customer requires realm-level policies that differ from the platform defaults and will not take a dedicated stack.
- Keycloak changes or deprecates Organizations, or the organization claim format changes between versions.
- Organization count or membership size causes measurable login or admin slowdowns.

## References

- ADR-0013 (identity: Keycloak), ADR-0014 (multi-tenancy with row-level security), ADR-0022 (integration credentials)
- Architecture Design Document, section "Tenancy, identity and roles"; data model (Tenant, User, RoleGrant)
- Keycloak documentation, "Managing organizations" (Keycloak 26 server administration guide)
