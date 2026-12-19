# ADR-0031: Platform admin path: the super admin is limited to the platform

- **Status:** Accepted
- **Date:** 2026-12-14
- **Decision log:** D-31 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-04 ([`docs/designs/F-04-keycloak-login.md`](../designs/F-04-keycloak-login.md), Technical Plan §2 and §6); the decision was taken in the M0/M1 brainstorm (decision 7 in [`docs/designs/RFC-m1-identity-tenancy.md`](../designs/RFC-m1-identity-tenancy.md)). F-39 adds the tenant screen.
- **Amends:** ADR-0026 (super admin and support access); CLAUDE.md §6 and design document Table 9 (the super admin row)
- **Amended by:** ADR-0040 (the provisioning login; see the note below); F-11 (sensor kit assignment; see the note below)

## Context

CLAUDE.md §6 gave the super admin tenant capabilities ("Users, sites, integrations: Yes", "Register robots: Yes") and support access to tenant data. ADR-0026 kept super admins out of organizations and assumed a realm role in the token. Facts from the M0/M1 spike and the F-04 design:

- Keycloak issues a token without an organization claim to anyone who asks for an organization they are not in, or who asks without the organization scope. A missing claim does not identify anyone.
- The provisioning account needs `manage-users`, and with it can assign realm roles. A realm role would let that account make someone a super admin.
- Mixing platform and tenant authority in one session makes every check choose which applies.
- Support access to tenant data (time-boxed, with a reason, in the tenant's audit log) is not built in phase 1's M1.

## Decision

The super admin acts on the platform only: tenants, licences, the sensor catalogue and sensor-unit assignment, plus creating a tenant and inviting its first or an additional tenant admin. Everything inside a tenant changes from "Yes" to "Through support access" (time-boxed, with a reason, in the tenant's audit log; F-40). A super admin session has no tenant capability.

- **The grant lives in PostgreSQL:** `app.platform_grants` (person, role `super_admin`), created only by the `platform:create-super-admin` bootstrap command, audited on the platform chain. Nothing in Keycloak confers it.
- **A platform session needs the stated intent:** `GET /v1/auth/login?intent=platform`, then the grant, read again on every request; a grant that is gone ends the session. A missing organization claim never means "platform".
- **One authority per session** (ADR-0039): a super admin who is also a member of a tenant signs in separately to each.
- Platform routes declare `{ authority: "platform", mfa: true }`; the route registry refuses a platform route without the second factor (ADR-0032).
- The platform role in PostgreSQL (`humanagi_platform`) is used only by the provisioning container and reaches tenant tables only through `app.provision_tenant_admin`.

## Options considered

### The grant in PostgreSQL, a stated platform intent, one authority per session (chosen)

- Pros: nothing in Keycloak can make a super admin; the same row-level checks as tenant grants; every route sees one authority.
- Cons: a super admin who is also a member signs in twice; the platform sign-in is a separate button.

### A Keycloak realm role in the token

- Pros: in the token; the mapper exists; ADR-0026 assumed it.
- Cons: the provisioning account can assign realm roles; a second copy of authorization outside PostgreSQL.
- Why rejected: the provisioning account could grant it.

### A missing organization claim means "platform"

- Pros: one sign-in button.
- Cons: Keycloak omits the claim for anyone outside the requested organization.
- Why rejected: a missing claim identifies nobody.

### Super admins with tenant capabilities (the earlier §6 row)

- Pros: a super admin can fix a tenant's data directly.
- Cons: platform staff acting in tenants without a reason or a time box; every tenant route must allow a second kind of person.
- Why rejected: tenant data is reached only through support access, which records the reason in the tenant's own audit log.

## Consequences

**Positive**

- Making someone a super admin needs shell access to the host and leaves a platform audit row.
- Tenant routes never see a platform session (`wrong-authority`).

**Negative / costs we accept**

- Until F-40 builds support access, a super admin cannot look into a tenant at all.
- Revoking a super admin is a database change until F-39 provides a command or screen; the README advises at least two super admins.

**Follow-up work**

- F-39: the tenant screen on platform routes, and revoking a super admin.
- F-40: support access (time-boxed, with a reason, in the tenant's audit log).

## Revisit when

- F-40 designs support access: it decides how a super admin reaches tenant data.
- Platform staff need roles narrower than super admin.

## Amended by ADR-0040 (2026-12-16)

F-39 ([`docs/designs/F-39-super-admin-create-tenant.md`](../designs/F-39-super-admin-create-tenant.md), Technical Plan §1) changes the Decision bullet on `humanagi_platform`:

- A second, narrower login, `humanagi_provisioner`, now writes platform rows for tenant creation. It belongs to `provision-broker`, which runs the provisioning service for the console. It cannot read `app.platform_grants`, make super admins or end sessions.
- Both platform logins reach tenant tables only through the `app.prov_*` functions. `app.provision_tenant_admin` stays, with its grant to `humanagi_platform`, but nothing calls it since F-39.
- Making a super admin stays a host command with `humanagi_platform`. Revoking one, assigned to F-39 here, is deferred (ADR-0040).

## Note from F-11 (2026-12-19)

The design of F-11 ([`docs/designs/F-11-sensor-registry.md`](../designs/F-11-sensor-registry.md), Technical Plan §4.3) adds a second way for `humanagi_platform` into tenant tables. Besides the `app.prov_*` functions, it executes `app.platform_assign_sensor_kit` and `app.platform_withdraw_sensor_kit`, which write the tenant's sensor kit assignments and attachments and its audit chain, cross-anchored to the platform chain as ADR-0040's invitation function is. They are named outside `app.prov_*` on purpose: `humanagi_provisioner` cannot execute them, so the broker's narrow verb set does not grow. The catalog test checks both grants.

## References

- CLAUDE.md §6, design document Table 9 (roles)
- [`docs/designs/F-04-keycloak-login.md`](../designs/F-04-keycloak-login.md)
- [`docs/designs/RFC-m1-identity-tenancy.md`](../designs/RFC-m1-identity-tenancy.md), decision 7
- ADR-0026, ADR-0032, ADR-0037, ADR-0039
