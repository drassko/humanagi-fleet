# ADR-0034: Tenant provisioning across Keycloak and PostgreSQL: one idempotent service, a bootstrap command and the F-39 screen

- **Status:** Accepted
- **Date:** 2026-12-14
- **Decision log:** D-34 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-04 ([`docs/designs/F-04-keycloak-login.md`](../designs/F-04-keycloak-login.md), Technical Plan §8): the service, the bootstrap commands and the first super admin. The decision was taken in the M0/M1 brainstorm (decisions 6, 9 and 10 in [`docs/designs/RFC-m1-identity-tenancy.md`](../designs/RFC-m1-identity-tenancy.md)). F-31 adds invitations; F-39 adds the screen.

## Context

A tenant exists in two places: a Keycloak Organization (with its members) and rows in PostgreSQL (the tenant, its audit chain, the first admin's membership and grant). There is no transaction across the two. Constraints:

- A half-finished tenant must never let anyone sign in.
- The provisioning step needs rights in Keycloak (create users and organizations) and in PostgreSQL (platform tables), neither of which the running `api` should hold.
- The M0/M1 spike found the narrowest Keycloak rights that work: `manage-users` and `manage-organizations` on the realm, plus the `kc-admin-api` client scope; `realm-admin` is refused.
- Installs may be air-gapped; the first super admin must be created without a console (there is nobody to sign in yet).
- Every step must be audited (rule 16), on the platform chain.

## Decision

One provisioning service (`services/api/src/provision/`), resumable step by step, run from a one-shot container; F-39's screen reuses the same service.

- **Where it runs:** the one-shot container `provision` (Compose profile `tools`, the api image, its own client certificate) holds `PLATFORM_DB_PASSWORD` and `KEYCLOAK_PROVISIONER_CLIENT_SECRET`; `api` holds neither. It is never published on a port.
- **Commands** (`pnpm platform:create-super-admin`, `pnpm tenant:create`, `pnpm person:reset-credentials`; later in `humanagi`): each prints a sign-in link (no secret in it) and a one-time code once, on standard output only, or as JSON with `--json`. Exit codes: 0 done, 1 refused (an actionable message), 2 could not run.
- **Order for a tenant, so any half-finished state denies access:**
  1. the Keycloak organization, found by alias or created;
  2. the tenant row, status `provisioning`, with the organization's ID;
  3. its audit chain;
  4. the first admin's Keycloak user (tagged `humanagi.provisioned_for` = the tenant ID), a one-time code, organization membership;
  5. the person row, the code's expiry, the membership and `tenant_admin` grant (`app.provision_tenant_admin`, the platform role's only way into tenant tables);
  6. the tenant `active`.

  A rerun resumes from the first missing step and prints a new code. The callback accepts only `active` tenants.
- **The first super admin** comes from `platform:create-super-admin` in every environment, dev included (no seed): the Keycloak user, a one-time code, the person row and the `platform_grants` row (ADR-0031).
- **Outside effects** (Keycloak calls) go through F-05's `runOutsideEffect` on the platform transaction (`platformDb.platformTx`): a `requested` row before the call, then `succeeded` or `failed`. Actor `system` from the command line; F-39's screen supplies the super admin.
- **An existing Keycloak account** not created by this service is refused; F-31 handles existing accounts.
- **`person:reset-credentials`** ends every session of the person first, in its own transaction, before any Keycloak call; then sets a new temporary password, removes OTP credentials, clears a lockout and ends Keycloak's sessions.

## Options considered

### One resumable service in a one-shot container (chosen)

- Pros: half-finished states deny access; reruns are safe; the running API holds no provisioning secrets; one code path for the command and the later screen.
- Cons: the F-39 screen, which runs in `api`, must reach the service without giving `api` the secrets.

### A seed realm file and SQL for dev, the screen for production

- Pros: fast to start.
- Cons: two provisioning paths that drift; dev never exercises the real one.
- Why rejected: dev uses the same command (decision 10).

### A Keycloak event listener that creates the PostgreSQL rows

- Pros: Keycloak drives everything.
- Cons: a Java extension and a custom image; Keycloak would need database rights.
- Why rejected: a Java build and a second writer of tenant rows.

### Provisioning inside the running API with the secrets

- Pros: no extra container.
- Cons: every API request path then runs beside credentials that can create users and tenants.
- Why rejected: the secrets, not the code, must stay out of `api`.

## Consequences

**Positive**

- No tenant is usable before its last step; reruns converge.
- Every provisioning step is on the platform audit chain.
- The provisioning account cannot administer the realm or make a super admin.

**Negative / costs we accept**

- One-time codes are printed to the operator's terminal and must be handed over separately from the link.
- Organization names are unique in Keycloak: a second tenant with an existing name is refused.
- Keycloak's organization search matches names, not aliases, so the service lists organizations to find an alias (fine at M1 scale).

**Follow-up work**

- F-31: invitations reuse the credential step (ADR-0033).
- F-39: the create-tenant screen, and how `api` reaches provisioning without holding its secrets (a narrow internal call into a separate process, or a queued job the `provision` side runs; to decide in F-39).
- F-29: the commands in `humanagi`.

## Revisit when

- Tenants are created often enough that a person at a terminal is a bottleneck (F-39's screen).
- Keycloak adds alias search or changes organization membership calls.

## References

- [`docs/designs/F-04-keycloak-login.md`](../designs/F-04-keycloak-login.md), §8
- [`docs/designs/RFC-m1-identity-tenancy.md`](../designs/RFC-m1-identity-tenancy.md), decisions 6, 9 and 10, and the M0/M1 spike
- ADR-0026, ADR-0031, ADR-0033, ADR-0035, ADR-0037
