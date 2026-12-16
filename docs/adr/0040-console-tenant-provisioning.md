# ADR-0040: Console tenant provisioning

- **Status:** Accepted
- **Date:** 2026-12-15
- **Decision log:** none of its own; refines D-31, D-33, D-34 and D-37 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-39 ([`docs/designs/F-39-super-admin-create-tenant.md`](../designs/F-39-super-admin-create-tenant.md), Technical Plan §1–§8; decisions D1–D6)
- **Supersedes in part:** the "no database login" clause of ADR-0034's F-31 amendment
- **Amends:** ADR-0031 (the `humanagi_platform` bullet), ADR-0033 (who may be invited by the platform), ADR-0037 (the role table)

## Context

F-39 lets the super admin create a tenant and its first tenant admin from the console, and re-invite that first admin. ADR-0034 put tenant provisioning in one resumable service, run until now only as a host command with the `humanagi_platform` login. F-31 (the ADR-0034 amendment) added `provision-broker`, which holds the Keycloak provisioning secret, has no database login, and serves invitation verbs to `api` only. It left open how F-39 would write platform rows.

`api` holds no login that can write platform rows or make super admins, and it must not get one: a compromised `api` would then hold the platform. The console still needs a tenant list, a create and a re-invite, each touching Keycloak and PostgreSQL in one resumable flow, with every step on the platform audit chain and the tenant's chain.

## Decision

The broker runs the provisioning service for the console with a second, narrow database login, `humanagi_provisioner`, and serves three more verbs to `api`.

- **The login.** `humanagi_provisioner` has `USAGE` on schema `app`, no table privileges, and `EXECUTE` only on:
  - `app.prov_tenants()`, `app.prov_tenant(id)`, `app.prov_tenant_by_org(org)`;
  - `app.prov_insert_tenant`, `app.prov_set_email_domains`, `app.prov_set_tenant_active`, `app.prov_open_tenant_chain`;
  - `app.prov_invite_check`, `app.prov_invite_tenant_admin`;
  - `app.prov_platform_audit_append`, the audit wrapper: it appends only the provisioning actions, with actor `system` or a `person` who holds a platform grant;
  - `app.upsert_person`.

  It cannot read `app.platform_grants`, make or end super admins, end sessions, call `app.provision_tenant_admin`, or append any other audit action. A catalog test pins this list. Its password is `PROVISIONER_DB_PASSWORD`.
- **The broker's database access.** The broker joins `postgres` on its own `provision` network, still with no published port. It keeps a transaction pool of 4 connections and a separate pool of 2 for session advisory locks, which are tried and never waited for: a held lock refuses with `in-progress`, and a full lock pool answers 503 with `Retry-After`. Its health check stays a liveness check, so a database outage does not take F-31's Keycloak-only verbs down.
- **The verbs.** `tenant.list`, `tenant.create` and `tenant.invite_admin`, over the same mutual TLS 1.3 as F-31's verbs. Each request carries `api`'s request ID (`X-Request-Id`), which becomes the audit request ID. Refusals answer `{ error: "refused", code }` with a stable code, which `api` maps to a problem type. `api` waits 30 s, then answers 504.
- **`api` names the actor.** The create and the re-invite carry the super admin's person ID, which `api` takes from a platform session with a fresh second factor. The broker does not verify the session. This is an accepted risk: a compromised `api` can act as any super admin on these three verbs, and only on them.
- **The first-admin re-invite (D2).** The super admin may invite a tenant admin only while the tenant has no active tenant admin. F-31's last-admin guard makes that possible only before anyone has signed in. Otherwise the re-invite is refused with `tenant-has-admins`, and the tenant's own admins invite. The optional reason is recorded on both chains. An email that holds a platform grant is refused.
- **Every tenant admin is invited.** The first admin, from the command line or the console, gets an `invited` membership for 7 days, and their first sign-in activates it (F-31 §7). F-04's active-at-once first admin is gone. An existing account is accepted without a code (D4), as for a tenant admin's own invitations.
- **A create never touches an active tenant (D5).** It refuses with `tenant-exists` when the alias belongs to a tenant that is not `provisioning`. Resuming a `provisioning` tenant with other domains refuses with `domains-differ`. Changing an active tenant's domains stays host-only (`tenant:set-email-domains`).
- **No domain belongs to two tenants (D6).** `prov_set_email_domains` refuses a domain another tenant lists with `domain-taken`, under one database-wide lock, for the console and the commands alike.
- **Tenant-chain actor.** The tenant's chain records these steps as actor `system`, with `platform_seq` pointing at the platform row that carries the super admin. The tenant chain gains no new actor kind.
- **One status transition.** `prov_set_tenant_active` moves only `provisioning` to `active`. A suspended tenant (F-28) cannot be reactivated through it.
- **Out of scope.** Revoking a super admin is deferred. A tenant admin who loses their password or authenticator is reset on the host with `person:reset-credentials`.

## Options considered

### Option A — a narrow login in the broker (chosen)

- Pros: `api` stays without platform write access. The broker already holds the Keycloak secret, so one flow covers Keycloak and PostgreSQL with no new container. The login's reach is pinned by a catalog test.
- Cons: one process now holds the Keycloak provisioning secret and a database login. `api` is trusted to name the super admin.

### Option B — give the broker `humanagi_platform`

- Why rejected: that login can make super admins and end sessions. A compromised broker would hold the platform.

### Option C — definer functions granted to `humanagi_api`

- Why rejected: `api` would write platform rows itself, which a compromised `api` could abuse beyond the three verbs.

### Option D — split brokers (a Keycloak broker and a platform broker)

- Why rejected: one more container and network, and a two-hop resumable flow across processes, for a small reduction in what one process holds.

### Option E — a queued create, run by a portless worker

- Why rejected: the code must be shown once to the person who asked for it, so the result would need a second channel back. That adds state that holds a secret.

### Option F — prove the super admin to the broker (signed step-up token, or a session-hash check)

- Why rejected for M1: it needs a signing key, or broker access to the session table. The actor check in the audit wrapper bounds the damage.

The design's "Alternatives Considered" section lists every option weighed.

## Consequences

**Positive**

- The super admin creates tenants from the console, and the command line runs the same service.
- Every console step is on the platform chain under `api`'s request ID, and on the tenant chain.
- A timeout, a partial failure or a repeat resumes rather than duplicating anything.

**Negative / costs we accept**

- A compromised `api` can create tenants and re-invite first admins as any super admin.
- A stolen super admin account can take over tenants still waiting for their first admin, and its own new tenants. Active tenants cannot be touched, and both chains record every action.
- The broker is a shared point of failure for F-31's invitations and for tenant creation. Compose restarts it.
- The rate limit (20 an hour per super admin) is per `api` process and resets on restart. It guards against mistakes, not attacks.

**Follow-up work**

- A command to revoke a super admin.
- Limiting `humanagi_provisioner` to the broker's address in `pg_hba.conf`, once Compose subnets are fixed.
- Storing the organization alias on the tenant row, to avoid listing Keycloak organizations on every request.

## Revisit when

- A customer or auditor needs the broker to verify who the super admin is.
- The number of tenants reaches about 1,000.
- F-28 (tenant suspension) or support access (F-40) needs more transitions or verbs.

## References

- [`docs/designs/F-39-super-admin-create-tenant.md`](../designs/F-39-super-admin-create-tenant.md): Technical Plan, Risks & Mitigations and Alternatives Considered
- ADR-0031, ADR-0033, ADR-0034, ADR-0035, ADR-0037
