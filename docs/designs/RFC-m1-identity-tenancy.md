# M0 + M1: log in and do real work (F-01, F-02, F-03, F-05, F-04, F-31, create tenant)

* **Author:** Dragan Stankovski
* **Date:** 2026-12-13
* **Status:** RFC, published 2026-12-13 (Goldfish review and Keycloak spike done; all decisions answered). Not an approved design: item designs cite the permanent homes below, not this RFC.

## Overview

At the end of milestone M1, two people can log in to the HumanAGI Fleet console and do real work.

- A **super admin** creates a tenant: its Keycloak Organization and its first tenant admin.
- That **tenant admin** manages sites and users: invite, give a role and a site scope, suspend.
- Both work in the console shell (F-02). The shell shows only what their role may use, in the dark or light theme, and is built only from the design-system components F-01 delivers for these screens.

Login is Keycloak OIDC with PKCE, behind Nginx. On every request the API maps the token's organization to a tenant, checks the person's RoleGrant, and sets the PostgreSQL row-level-security (RLS) context. Every change is written to the append-only, hash-chained audit log.

Invitations are a link that carries no secret, plus a one-time code shown once to the admin. The admin sends the two separately. No application email exists in M1.

This brief settles decisions shared by the six backlog items. Each item still gets its own draft, review and saved design in `docs/designs/`.

## Analysis

The goal is the right size. The plan as first stated could not be drafted, for three reasons:
1. It conflicts with accepted sources: the roles table, ADR-0026, and the backlog criteria of F-01, F-04, F-28, F-29 and F-31.
2. Two mechanisms had no workable answer.
3. Its scope was wrong in places: some parts were too much, others too little.

Seven reviewers worked independently; most findings below were raised by four or more of them. Almost nothing exists in code yet:
- the API is a log line;
- the console renders one heading;
- the design-system package is empty;
- the database has one migration (extensions);
- Compose has no `api` service, and Nginx has no `/v1` route;
- the dev realm has no client, role, MFA flow or service account.

M1 therefore builds foundations, not extensions.

### Blocking problems

**1. MFA cannot be tied to a role Keycloak does not know.**
- ADR-0026 says Keycloak holds no roles, yet enforces MFA "by a conditional flow on role". Roles live only in PostgreSQL (RoleGrant), and one person can be an admin in one tenant and a viewer in another.
- Options:
  - (a) MFA for every user;
  - (b) mirror an "MFA required" flag from PostgreSQL into Keycloak;
  - (c) API step-up: the API refuses admin actions unless the token shows a second factor, and the console re-authenticates with a stronger login level.
- In every option the API checks the token's second-factor claim itself.
- Needs a new ADR amending ADR-0026.

**2. "The super admin never reaches tenant data" contradicts the roles table.**
- CLAUDE.md §6 and design document Table 9 give the super admin "Yes" on users, sites, integrations and robot registration. F-04's criteria include support access, and screen 07 shows tenant navigation for a super admin.
- Creating the first tenant admin itself writes rows into tenant tables. The platform path must list exactly what it may write: the tenant and its organization, and issuing, reissuing or revoking the first admin's invitation.
- Both roles tables must change in one PR (the drift check compares them). Needs an ADR on the platform admin path.

**3. Row-level security is bypassed with today's database roles.**
- Migrations run as the `postgres` superuser, and there is no application database user. Superusers and table owners skip RLS, so policies would pass their tests and protect nothing.
- Needed:
  - a migration/owner role;
  - an `api` runtime role that owns nothing and cannot bypass RLS;
  - a platform role limited to platform tables;
  - `FORCE ROW LEVEL SECURITY` on every tenant table;
  - new `# secret` variables for the passwords.
- Open: who creates the roles and passwords. dbmate migrations cannot hold passwords, and init scripts run only on an empty volume.

**4. One request-context contract must exist before F-03, F-04 and F-05 diverge.**
- Order:
  1. request ID
  2. verify the JWT
  3. organization claim
  4. resolve the tenant
  5. begin the transaction and set `app.tenant_id`, `app.user_id`, `app.request_id`
  6. look up the RoleGrant under RLS; none means 403
  7. role and site-scope checks
  8. handler
- ADR-0026 lists the grant check before setting the context. That order is wrong, because the RoleGrant table is itself under RLS.
- One database entry point (`db.tx(ctx, fn)`), with no raw pool exported.
- An unset tenant must raise an error, not silently return zero rows. A reused pooled connection returns an empty string, not NULL.
- Resolving the tenant from the organization needs either an un-RLS'd `tenants` table the API can only read, or a narrow lookup function.
- Site scope is enforced in the API, as ADR-0014 says.

**5. Tenant admin actions must stay inside the tenant.**
- Disabling a Keycloak user, resetting a password or changing an email affects every tenant that person belongs to, as with the integrator case in ADR-0026.
- Defined at tenant scope:
  - **Suspend:** a membership status in PostgreSQL.
  - **Revoke role:** delete one grant.
  - **Remove:** delete the membership and grants, and leave the organization.
- Realm-wide actions belong to the super admin or the person themselves.
- Suspend takes effect on the next request, because grants are checked on every request with no cache. Open WebSockets close on a grant change.

**6. Stock Keycloak cannot issue invitations without email.**
- Organization invites and "execute actions" links both need SMTP, and the Admin API never returns a link.
- Options:
  - **(A)** The API creates the Keycloak user with a temporary password, which is the one-time code. Required actions: set a password, plus configure an authenticator for admins. The link is the login page with the username filled in. Keycloak hashes and checks the code and detects brute force.
    - Gaps: temporary passwords may not expire, so the API enforces the expiry. The code must meet the password policy.
  - **(B)** Our own invitation table and redemption page. A brand-new person still needs a credential, which means opening self-registration.
  - **(C)** A custom Keycloak extension (Java SPI) to maintain with every Keycloak upgrade.
  - **(D)** Keycloak's email invites, later, once SMTP exists.
- A person who already has an account (an integrator) gets no new credential. They log in and enter the code to accept the membership.
- Grants bind to the Keycloak subject at acceptance, never to an unverified email address.
- Needs an ADR on invitations.

**7. The plan conflicts with backlog acceptance criteria.**
- F-01 still lists all 16 components.
- F-04 requires SSO (LDAP tested in CI, Entra ID) and support access.
- F-31 requires per-tenant identity-provider links.
- F-28 (M10) owns tenant management, and F-29 (M10) owns install-time bootstrap.
- The backlog must change before drafting, or F-04 and F-31 can never be "done".

**8. Creating a tenant spans Keycloak and PostgreSQL with no shared transaction.**
- Each step is idempotent, and the tenant row moves from `provisioning` to `active`.
- Write order fails closed:
  - on grant: Keycloak membership first, RoleGrant last;
  - on revoke: RoleGrant first.
  - Any half-finished state therefore denies access.
- A "Retry" action and a reconcile command cover failures. The job queue (pg-boss) does not exist in M1, so retries run inside the API.
- Needs an ADR on provisioning.

**9. The dev realm lacks everything M1 needs, and realm import never updates an existing realm.**
- Missing:
  - a public PKCE console client;
  - an audience mapper;
  - a least-privilege API service account;
  - a platform role and a super admin user;
  - an MFA or step-up flow;
  - brute-force detection and a password policy;
  - user and admin events.
- `--import-realm` skips an existing realm, so changes never reach existing volumes or upgraded installs.
- Option: realm configuration as code, applied on every start by a one-shot container that F-29 reuses.

**10. The organization claim is unverified, and F-03's schema depends on it.**
- A short spike against Keycloak 26.8.2 (documents only) must settle:
  - the claim shape for a user in two organizations;
  - the audience;
  - which admin roles the organization endpoints need;
  - the temporary-password invitation;
  - step-up by login level;
  - MANAGED versus UNMANAGED membership;
  - whether Keycloak asks which organization at login.
- The dev seed uses MANAGED membership, which ties a user's lifecycle to one organization. That suits neither integrators nor suspend.

**11. An invited/active/suspended badge would break rule 22.**
- The natural colours (green, amber, red, blue) are reserved for robot status and alarm severity.
- Use a new neutral component: a Tag with neutral tokens, a word and a non-reserved icon, plus an "invite expired" state. "Suspended" is not red.

**12. "Built only from F-01 components" fails with the proposed component list.**
- The M1 screens also need:
  - Dialog and ConfirmDialog
  - Select and multi-select (role, sites, timezone)
  - Checkbox
  - Tooltip (Button.md requires one on disabled buttons)
  - TopBar with an avatar menu (theme, sign out)
  - an inline notice for API errors with the request ID
  - EmptyState
  - cursor Pagination
  - a "shown once" secret field with Copy
- `docs/design-system/components.css` already has token-only styles for buttons, fields, tables, tabs and navigation to build on.

**13. Person, membership and RoleGrant are undefined.**
- A Keycloak subject is global, but the data model puts User under Tenant. Definitions:
  - **Person:** keyed by subject, platform level, minimal personal data refreshed at login.
  - **Membership:** per tenant, under RLS, holds invited/active/suspended.
  - **RoleGrant:** tenant, person, role, site scope.
- "All sites" is explicit and includes future sites. A tenant-admin grant is always tenant-wide.
- New entities (Invitation, Membership, possibly UserPreference) go into both data-model tables in the same PR, because the drift check compares them.

### Keycloak 26.8.2 spike results (2026-12-13)

A throwaway Keycloak 26.8.2 (`start-dev`) answered the open technical questions. Full evidence: `docs/designs/RFC-m1-keycloak-spike.md`. Not tested: production mode, TLS, the PostgreSQL backend, SMTP, identity-provider brokering, passkeys and recovery codes.

| Question | Result | What it settles |
| --- | --- | --- |
| Organization claim | An array of aliases by default. With the mapper options "add organization ID" and "add organization attributes" it becomes an object keyed by alias, with the organization `id`. `organization:<alias>` and `organization:*` work. A request for an organization the user is not in still logs in, with no claim. | F-03 stores the organization ID. The API rejects tokens without the claim. |
| Audience | An audience mapper adds `humanagi-api` to `aud`. | The API checks `aud` and `azp`. |
| Least-privilege admin | `manage-users` + `manage-organizations` covers create organization, create user with temporary password, add or remove member, delete; `manage-realm` is not needed. The service-account client also needs the `kc-admin-api` scope, or every call returns 401. | Blocking problem 8: the provisioning account's rights. |
| Temporary password as invitation code | Works. A direct grant is refused ("Account is not fully set up"). The browser flow shows "Update password" and authenticator setup, then issues a code. `login_hint` skips the username step. The password policy applies. There is no built-in expiry, but the credential's `createdDate` can be used. | Blocking problem 6: option A is viable; the API enforces expiry. |
| Step-up MFA | `acr` is present by default. An AMR mapper exists, once each authenticator has a reference value (`pwd`, `otp`). With a level-of-authentication flow, `acr_values=mfa` forces the OTP step; within an existing session only the OTP is asked; a user without OTP is sent to set one up. The client setting `minimum.acr.value` forces MFA for everyone on that client. | Blocking problem 1: options (a) and (c) both work. The custom flow drops Keycloak's default "OTP if configured". |
| Membership type | Members added through the Admin API are always UNMANAGED. Removing a member or deleting an organization keeps the user and their other memberships. Keycloak's own invite endpoints fail with 500 without SMTP. | Blocking problem 10: use UNMANAGED. The dev seed's MANAGED members must change. |
| Organization at login | Login is identity-first. A user in two organizations sees "Select an organization to proceed" and gets a token for the chosen one. `organization:<alias>` switches silently within the session; refresh keeps the choice. | Tenant switching later needs no re-login. |
| Brute force | Off by default; when enabled, it locks after the set number of failures with the same generic message, and an admin call unlocks. Wrong OTP codes count. | Realm provisioning enables it and sets a password policy. |
| Events | User and admin events can be enabled and listed through the Admin API: LOGIN, UPDATE_PASSWORD, UPDATE_TOTP, UPDATE_CREDENTIAL, and organization membership changes. | F-05 can import credential events into the audit chain, or scope them out. |

### Other significant findings

- **Audit chain (F-05):**
  - Layout: one chain per tenant plus a separate platform chain, cross-anchored when a tenant is created.
  - Ordering: a lock on a per-chain head row, a gapless sequence, and the hash computed in the database so application code cannot skip it.
  - Hashing: a fixed field order (microsecond timestamps, not text), and a hash-version column.
  - Append-only: UPDATE, DELETE and TRUNCATE revoked.
  - Verification: a verifier command now, with tests for edited, deleted, reordered and forged rows.
  - Known limit: a database owner can rewrite the chain unless head hashes are anchored outside the database.
  - Keycloak logins and password changes are credential changes under rule 16. Either import them or scope them out with a reason.
- **Platform path in the database:** the platform role may execute one `provision_tenant` function and nothing else on tenant tables, and is tested to read zero tenant rows. The super admin knows the first admin's link and code. Document this, and recommend that the new admin invites a second admin.
- **Recovery without email:** a lost password or authenticator needs an admin-issued reset code, following the same pattern as invitations.
- **Login in the browser:**
  - Nginx has no OIDC client. The console is a public PKCE client, and the API verifies JWTs.
  - The issuer URL (browser-facing) and the key URL (`https://keycloak:8443`, internal) are two separate settings.
  - The OIDC `?code=` lands in Nginx access logs: change the log format or use the fragment response mode.
  - The logger's redaction list misses `code`.
  - F-03 also has to build the `api` container, its TLS certificate, the Nginx `/v1` route and new isolation probes.
- **Console shell (F-02):**
  - Two separate gates: role visibility, and which features exist yet.
  - `GET /v1/me` returns capabilities from one role-to-capability map shared by API and console; F-02 uses a fixture, and F-04 swaps in the real source. (Refined by F-02: `/v1/me` returns grants; both sides compute capabilities from them with the shared functions.)
  - Delegation rules: grant only at or below your own role and scope; the last tenant admin cannot be suspended; no self-suspension.
  - The Keycloak login and MFA pages must be themed from the design tokens (rule 23).
  - Defer the tenant switcher; nobody has two tenants in M1.
- **F-01 shrink:**
  - Keep in F-01: tokens (imported from `docs/design-system/tokens.css`, not copied), self-hosted fonts, the gallery, the contrast check and the no-hex lint.
  - The no-hex lint needs a CSS linter; ESLint does not read CSS.
  - Each moved component gets a home item: RobotCard, KpiTile and Telemetry → F-10; MapMarkers → F-14; StopButton → F-18; AlarmRow and ThresholdBar → F-22; PoiProgress and CaptureCard → F-12/F-23.
  - Reviewers disagree on StatusChip and SeverityBadge: keep them in F-01 so nobody hand-rolls reserved colours, or move them.
  - A contribution contract every later component follows.
  - Gallery "composition stories" (invite flow, user table, suspend confirmation) stand in for the missing reference screens.
- **Tests:**
  - A catalog test: every tenant table has RLS enabled and forced, a policy, and no public grant.
  - Per-endpoint cross-tenant tests with two organizations' tokens, and platform-token negative tests.
  - Integration tests run where PostgreSQL exists (the `compose-stack` job).
  - Playwright needs a seeded TOTP secret for MFA.
- **Backlog structure:**
  - Add a new item, F-39 "Super admin: create tenant and first tenant admin", at the end of M1; F-28 keeps licences and the sensor catalogue.
  - Move SSO, LDAP-in-CI, identity-provider links and support access to a named later item (for example F-04b, before the pilot).
  - Add the missing dependency edges: F-04 → F-02; F-31 → F-01, F-02.
  - F-03 tests RLS with an injected context; token-based tests move to F-04.

## Goals vs. Non-Goals

* **In-scope goals**
  - Super admin creates a tenant and its first tenant admin (console screen or command, see decision 4).
  - Tenant admin manages sites (name, IANA timezone) and users: invite, role, site scope, suspend, remove.
  - Keycloak OIDC login with PKCE, MFA for the admin group, step-up or equivalent.
  - The request context, database roles and RLS, enforced fail-closed and tested across tenants.
  - Hash-chained audit for every M1 change, with a verifier.
  - The console shell with capability-driven navigation, both themes, and the F-01 components these screens use.
  - Realm and database configuration that reaches existing installs.
* **Out-of-scope non-goals**
  - SSO with customer identity providers (Entra ID, LDAP) and identity-provider links.
  - Time-boxed super admin support access.
  - Application email; robots, maps, fleet data.
  - Robot, alarm and map components; the tenant switcher UI.
  - Licences and the sensor catalogue (F-28).

## Alternatives Weighed

- **Invitation as a link carrying the secret.** Rejected by author: rule 15 forbids secrets in URLs; link plus separate code chosen.
- **Invitation link with the secret in the URL fragment.** Rejected by author: the secret still sits in browser history and chat previews.
- **All 16 design-system components in F-01.** Rejected by author: props would be guessed before any screen uses them.
- **Six separate brainstorms, one per item.** Rejected by author: the items share the request context, session and role model, and their per-item designs would diverge.
- **A custom Keycloak authenticator extension for invitations** (option C above). Not chosen by reviewers: a Java artifact to maintain on every Keycloak upgrade. Awaiting author decision.
- **Keycloak-side role mirroring for MFA** (option b above). Weighed by reviewers: a second copy of authorization that can drift. Awaiting author decision.

## Key Decisions & Staging for Next Steps

**Decided by the author**
1. M0 and M1 are designed together; each item still gets its own design file.
2. End-state personas: super admin (creates tenants) and tenant admin (users and sites).
3. Invitations: a link with no secret plus a one-time code, sent separately.
4. F-01 delivers only the components M0 and M1 use.
5. MFA: step-up for the super admin and tenant admin roles. The API refuses their admin actions unless the token shows a second factor (`acr`/`amr`), and the console then requests `acr_values=mfa`. Other roles log in with a password in M1. Recorded in a new ADR amending ADR-0026; a route-level test proves every admin route checks the second factor.
6. The spike-based defaults are accepted: organization ID as the tenant key; UNMANAGED memberships; a provisioning account with `manage-users`, `manage-organizations` and the `kc-admin-api` scope; `organization:<alias>` requests with tokens rejected when the organization claim or the `humanagi-api` audience is missing; brute-force detection, a password policy, and user and admin events enabled.
7. The super admin is narrowed to the platform: tenants, licences, the sensor catalogue and sensor-unit assignment, plus creating a tenant and inviting its first or an additional tenant admin. Everything inside a tenant changes from "Yes" to "Through support access" (time-boxed, with a reason, in the tenant's audit log; F-40). Both roles tables (CLAUDE.md §6, Table 9) change in one PR, recorded in the platform-admin-path ADR.
8. Invitation mechanism: a Keycloak temporary password is the one-time code, with required actions (set password; authenticator setup for admins); the link is the login page with `login_hint`; the API enforces expiry from the credential's `createdDate`. Recorded in the invitations ADR.
9. Tenant creation has two entry points over one provisioning service: a bootstrap command first (`pnpm tenant:create` in dev, later part of `humanagi`), and the console screen in F-39. The command prints the first admin's link and code once. It can create the tenant and its organization as soon as F-04 exists, and invites the first admin from F-31 on (F-31 owns the invitation building block).
10. The first super admin comes from the same bootstrap command (`pnpm platform:create-super-admin`, later part of `humanagi install`): it creates the Keycloak user with the platform role, a temporary password and required authenticator setup, and prints the link and code once. Dev uses the same command (no seed shortcut). Every run is written to the platform audit chain.
11. Realm configuration is applied by our own idempotent provisioning script (Admin API, in a one-shot container next to the bootstrap command), run on every `pnpm dev` and later every `humanagi upgrade`. It creates or updates only what the platform owns (clients, mappers, flows, service account, policies, events) and never deletes what it does not own; `--import-realm` is retired. Guard against scope creep: no generic diff engine.
12. No licence fields in M1. The M1 tenant table holds only what M1 uses (name, Keycloak organization ID, status, timestamps). F-28 adds the licence columns with defaults and assigns licences to existing tenants; anything needing retention or storage limits before F-28 reads an install-wide default from configuration.
13. Site managers delegate within their own sites: they invite people and grant operator, analyst, viewer or site manager for their own sites only, and revoke grants they could have given. They never grant tenant admin, never suspend or remove a person (tenant-wide actions stay with the tenant admin), and never see grants on other sites.
14. StatusChip and SeverityBadge stay in F-01, as the only sanctioned use of the reserved status and severity colours (rule 22), built to CLAUDE.md §20.4 and shown in the gallery. F-10 and F-22 no longer add them.
15. Per-user settings (theme, collapsed navigation) live on the server in a per-person settings table keyed by the Keycloak subject (platform level, like Person; global for the person, not per tenant), returned by `/v1/me` and written through one endpoint. The browser keeps a cache so the login page avoids a wrong-theme flash. The new entity goes into both data-model tables in one PR. F-02 uses browser storage until F-04 delivers the server side.
16. Audit (F-05):
    - Chain heads are anchored outside the database from the start: each chain's latest hash, sequence number and time go to the structured log every few minutes and on every verifier run. Signing anchors with the ADR-0027 signing key comes later.
    - Keycloak's own events (logins, password changes, authenticator setup) are scoped out of the hash chain: Keycloak's event store, enabled by the realm script, is the record for credential changes made inside Keycloak, and platform-side changes are chained. Because this narrows rule 16, the audit ADR's PR amends CLAUDE.md §2 rule 16 and the design document together, stating the scope exactly.

**Open decisions (author)**
1. ~~MFA approach~~ decided (decision 5).
2. ~~Super admin rights~~ decided (decision 7); support access and SSO moved to F-40 in the backlog.
3. ~~Invitation mechanism~~ decided (decision 8).
4. ~~Tenant creation entry points~~ decided (decision 9).
5. ~~First super admin~~ decided (decision 10).
6. ~~Realm configuration~~ decided (decision 11).
7. ~~Licence fields~~ decided (decision 12).
8. ~~Site-manager delegation~~ decided (decision 13).
9. ~~StatusChip and SeverityBadge~~ decided (decision 14).
10. ~~Settings storage~~ decided (decision 15).
11. ~~Audit anchoring and Keycloak events~~ decided (decision 16).

All open decisions are answered.

**Permanent homes of the decisions**

| Decision | Permanent home | Owning item |
| --- | --- | --- |
| 1, 2, 4 (scope, personas, component scope) | `docs/backlog.md` M0/M1 items | F-01 … F-39 |
| 5 (MFA step-up) | ADR-0032 (reserved) | F-04 |
| 6 (spike defaults) | ADR-0034 and ADR-0036 (reserved); `docs/designs/RFC-m1-keycloak-spike.md` evidence in this RFC | F-03, F-04 |
| 7 (super admin narrowed to the platform) | ADR-0031 (reserved); CLAUDE.md §6 and Table 9 | F-04 |
| 3, 8 (invitations) | ADR-0033 (reserved) | F-31 |
| 9, 10 (bootstrap command, tenant provisioning) | ADR-0034 (reserved) | F-04, F-31, F-39 |
| 11 (realm provisioning script) | ADR-0036 (reserved) | F-04 |
| 12 (no licence fields in M1) | `docs/backlog.md` F-03, F-28 | F-03, F-28 |
| 13 (site-manager delegation) | ADR-0033 (reserved); `docs/backlog.md` F-31 | F-31 |
| 14 (StatusChip, SeverityBadge in F-01) | `docs/backlog.md` F-01 | F-01 |
| 15 (server-side settings) | `docs/backlog.md` F-04; CLAUDE.md §15 and Table 19 | F-04 |
| 16 (audit anchoring, Keycloak events, rule 16) | ADR-0035 (reserved); CLAUDE.md §2 rule 16 | F-05 |

**Settled by the spike (accepted 2026-12-13, decision 6)**
- F-03 stores the Keycloak organization ID, not the alias.
- Memberships are UNMANAGED; the dev seed changes accordingly.
- The provisioning service account has `manage-users` and `manage-organizations` plus the `kc-admin-api` scope, and no `manage-realm`.
- The console requests `organization:<alias>`; the API rejects tokens without the organization claim or without `humanagi-api` in `aud`.
- Realm provisioning enables brute-force detection, a password policy, and user and admin events.

**Proposed staging**
0. ~~A Keycloak 26.8.2 spike (documents only)~~ done: `docs/designs/RFC-m1-keycloak-spike.md`.
1. Backlog edits: F-01 component list, F-04/F-31 SSO and support access moved out, new F-39, dependency edges.
2. ADRs reserved: platform admin path, MFA enforcement, audit chain, invitations, tenant provisioning; optionally console session model and realm configuration as code.
3. Build order: F-01 and F-03 in parallel → F-02 → F-05 → F-04 → F-31 → F-39; drift report after F-39.
4. This brief is published as `docs/designs/RFC-m1-identity-tenancy.md`. Each item design opens with an "Inherited decisions" table that cites the permanent home (an ADR, a doc section or a backlog line), not this brief.
