# F-31 Users, roles and sites admin

- **Author:** Dragan Stankovski
- **Status:** Approved (2026-12-15), built (2026-12-17)
- **Date:** 2026-12-15
- **Backlog item:** F-31 (Full), [`docs/backlog.md`](../backlog.md)
- **Implements:** UC-17 (manage users, roles and sites); the [architecture document](../architecture/architecture-design.md)'s "Tenancy, identity and roles" (its Table 9 is the roles table); decisions D-13 (Keycloak) and D-14 (tenancy by row-level security); [ADR-0026](../adr/0026-keycloak-shared-realm-organizations.md).
- **Writes:** [ADR-0033](../adr/0033-invitations-temporary-password-and-code.md) (invitations, site-manager delegation) in full, and an amendment to [ADR-0034](../adr/0034-tenant-provisioning-keycloak-postgresql.md) (how the API reaches provisioning).
- **Source decisions:** [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md) (the M0/M1 brief; "RFC decision n" below means its numbered decisions); the F-31 brainstorm and drafting sessions with the author (2026-12-15); this design's Stage 5 and Stage 7 reviews.

## Terms and references

- **Rules** are [CLAUDE.md](../../CLAUDE.md) §2's numbered rules: rule 3 (the platform Stop is a software request, not an E-stop), rule 15 (no secrets in logs, URLs or errors), rule 16 (every change audited), rule 18 (contracts change only additively within a version).
- **T2** is [ADR-0037](../adr/0037-database-roles-and-tenant-context.md)'s rule that the API reaches platform tables (`persons`, `tenants`) only through narrow `SECURITY DEFINER` functions answering for the caller's own person or for people in the current tenant; an exception is a "recorded relaxation".
- **Database roles:** `humanagi_owner` owns the schema and the definer functions; `humanagi_tenant_rw` is the role a tenant transaction runs as, under row-level security; `humanagi_api` is the API's login role.
- **`db.tx` / `request.tenantTx`:** the API's only way into tenant tables: a transaction that switches to `humanagi_tenant_rw`, sets the tenant and person, and appends the queued audit rows before commit ([ADR-0035](../adr/0035-audit-hash-chain.md)); `request.tenantTx` also checks the route's declared capability.
- **The route registry** checks every route's `auth` declaration at startup and refuses a route whose capability only a tenant admin holds unless it declares the second factor ([ADR-0032](../adr/0032-mfa-step-up-for-admin-roles.md)).
- **`runOutsideEffect`** ([F-05](F-05-audit-log.md)) records a change outside the database as an audit row with stage `requested` before the outside call, then `succeeded` or `failed` after it, each in its own transaction.
- **Sessions and sign-in** are F-04's ([`F-04-keycloak-login.md`](F-04-keycloak-login.md), [ADR-0039](../adr/0039-console-session-backend-for-frontend.md)): the API is the console's sign-in client and keeps a session row per browser.
- **Owned by the tenant:** a Keycloak account the broker may change or delete for a tenant: it carries the tag `humanagi.provisioned_for = invitation:<tenantId>` for that tenant (or, for first admins made by F-04's `tenant:create`, the bare tenant ID that ADR-0034 wrote) and is a member of no organization other than that tenant's. **Used:** an account is unused only while both hold: the required action `UPDATE_PASSWORD` is pending, and its password credential's creation time equals `humanagi.code_set_at`, an attribute (editable by admins only) written only by the shared module's code-setting step (served by the broker, and run in process by `tenant:create`) each time it sets a code. Any later password write (by the person, by `person:reset-credentials`, by an admin in Keycloak) gives the credential a new creation time, so the account counts as used from then on; `person:reset-credentials` also removes the attribute. Accounts without the attribute (F-04's first admins) count as used.
- **Basic roles** are operator, analyst and viewer. **A code** is a Keycloak temporary password that the person must replace at their first sign-in.
- The architecture document is [`architecture-design.md`](../architecture/architecture-design.md).
- **M1** is the backlog milestone "Identity, tenancy and audit" (F-03 to F-05, F-31, F-39). **Platform operator** means the person who runs the install on the host. **Second factor** means the authenticator code (TOTP); "step-up" means asking for it.

--------------------------------------------------------------------------------

## Overview

After F-04, a tenant has one admin, created on the host with `pnpm tenant:create`. It has no sites, nobody else can be added, and roles change only by editing the database. F-31 gives the people who run a customer's plants the tools to set up and maintain their own tenant from the console:

- **Tenant admins** create, edit and delete sites; invite people; grant and revoke roles, narrowed to sites; suspend, reactivate and remove people.
- **Site managers** edit their own sites; invite operators, analysts and viewers to their own sites, grant and revoke those roles there, and reissue invitations that carry only those roles.

An invitation is a link that carries no secret plus a one-time code, shown once to the person who invites, who sends the two separately (no application email in M1). The invited person's membership waits as `invited` and becomes `active` at their first sign-in to the tenant, within 7 days. Every change is audited. Grant and membership changes take effect on the person's next request. Tenant data stays isolated by row-level security. Keycloak changes go through a provisioning broker, which holds the provisioning secret; the API does not hold it. The broker sets codes on, or deletes, only unused accounts owned by the tenant.

F-31 builds on F-04's sign-in (sessions created at sign-in, the outcome table, the one-time-code step, the second factor for admins) and [F-05](F-05-audit-log.md)'s audit log.

### Inherited decisions

| Decision | Source | Effect here |
| --- | --- | --- |
| Invitations: a link without a secret plus a Keycloak temporary password as the one-time code; no application email in M1 | RFC decisions 3 and 8; ADR-0033 (reserved; its mechanism part written in F-04) | The invitation building block; ADR-0033 written in full here |
| Site managers delegate within their own sites | RFC decision 13 | Narrowed (decision 9 below) |
| One credential step, its code's expiry on the person (`persons.code_expires_at`), memberships created `active` by the bootstrap commands | F-04 (ADR-0033 mechanism part) | The credential step is reused; invitations keep their expiry on the membership instead (decision 6) |
| Provisioning runs in a one-shot container; `api` holds no provisioning secret | ADR-0034 | A broker keeps that rule while `api` needs Keycloak changes; recorded as an ADR-0034 amendment |
| The second factor for tenant admins; routes declare it; startup refuses an admin-only capability without it | ADR-0032 | New capabilities are split so every tenant-admin-only action declares it |
| Grants and membership read under row-level security on every request | ADR-0037, ADR-0039 | Suspend, revoke and remove take effect on the next request |
| Every change audited in the same transaction; outside effects through `runOutsideEffect` | ADR-0035, F-05 | Every new route audits; Keycloak steps write intent and outcome rows |
| Items a role cannot use are hidden, not disabled | CLAUDE.md §6 | The console's Sites and Users pages show only allowed actions |

### Decisions taken in this design

Each in its final form, with where it was taken (B = brainstorm, D = drafting, R = reconciliation against the brief; S5 and S7 = this design's EGM review, Stage 5 (initial zoom-out) and Stage 7 (critic review); all 2026-12-15, author Dragan Stankovski):

1. **A provisioning broker** holds the provisioning secret and offers six verbs; it sets codes or deletes only unused accounts owned by the calling tenant, and it trusts `api` for which tenant and organization a call concerns (B, S7). Recorded as an ADR-0034 amendment; F-39 may extend it (creating organizations); how F-39 writes platform rows stays open, as ADR-0034's follow-up says.
2. **Activation at sign-in:** an `invited` membership becomes `active` only when the sign-in creates a session, after the second factor where one is needed, in an audited transaction; a new refusal `invitation_expired` (B).
3. **A fixed step order** across Keycloak and PostgreSQL, with an invitation ID as the idempotency key so a retry resumes. `tenant:create` uses the same Keycloak module in process; its first admin's membership stays `active` as in F-04 (B, R).
4. **The last active tenant admin** is protected in the database: a deferred trigger takes a per-tenant lock and refuses a commit that leaves no active tenant admin; the API answers 409 `last-admin`. Invited admins do not count (B, S7).
5. **Only empty sites can be deleted:** the grant-to-site foreign key becomes RESTRICT (B).
6. **One expiry, on the membership:** `invited_until`, 7 days, for every invitation. An invitation's code needs no expiry of its own; `persons.code_expires_at` stays for the bootstrap and reset commands only (B, R, S7).
7. **Existing accounts are invited by tenant admins only;** the account-existence signal this gives is accepted and recorded in ADR-0033 (B).
8. **No credential reset from the console; codes only for unused accounts.** A code is set only on an unused account owned by the tenant. For a used account, inviting again or reissuing renews the invitation's expiry and sends no code: the person signs in with the password they chose, and a forgotten password is the platform operator's `person:reset-credentials`. A compromised `api` can therefore set codes only on accounts nobody uses (B, S7: the author chose codes only for unused accounts over keeping codes for used accounts or adding an acceptance step).
9. **Site managers** edit their own sites and invite, grant, revoke and reissue only operator, analyst and viewer on their own sites; everything else is the tenant admin's and requires the second factor, with split capabilities (B, R).
10. **Authenticator setup** is required only of invitees who receive a tenant-admin grant (B).
11. **Separate routes per level:** tenant-admin routes and site routes under `/v1/sites/:siteId/…` (D).
12. **Invitation state as columns on the membership** (D).
13. **One "invite again" operation:** inviting an email that already has an `invited` membership is a reissue, under the same guard as Reissue; Retry is the same call with the same invitation ID (S7).
14. **Cancelling** an invitation is removing the `invited` membership; tenant admins only; it also deletes the Keycloak account if it is unused and owned by the tenant (B, S7).
15. **Suspend and remove end the person's sessions** for this tenant at once (B).
16. **A `forbidden` answer refreshes `/v1/me`** in the console (B).
17. **Rate limits:** an in-memory counter per inviting person, shared by the invitation and reissue routes, 30 invitations an hour per inviting person per API process; at most 500 outstanding invitations per tenant (S7).
18. **The code:** never logged or stored by the API or the broker; answered once with `Cache-Control: no-store`; masked in test traces (B).
19. **Email domains per tenant:** a tenant lists the email domains its new accounts may use, set by the platform operator (`tenant:create`, and `tenant:set-email-domains` to change it). An invitation creates a new account only for an email in those domains; an email outside them can be invited only if the account already exists, by a tenant admin. Users cannot change their own email: the realm script makes the user-profile `email` attribute editable by admins only ([ADR-0036](../adr/0036-keycloak-realm-provisioning-script.md)), so an existing account cannot move into another tenant's domain. The platform operator is responsible for listing only domains the customer owns; `tenant:create` and `tenant:set-email-domains` print that reminder, and the operator guide says so. This limits identity squatting across tenants to the domains the platform operator lists (residual risk: shared domains, see Risks; S7, author's choice among refusing cross-tenant joins, domains, or accepting the risk). ADR-0026's email domains, which route people to a tenant's own sign-in provider, belong to F-40, which may reuse this column; F-31 uses it only to allow new accounts.
20. **A repair step for leftovers:** every 6 hours, under a single-runner lock, the API reconciles each tenant's Keycloak state with its membership rows and removes what a half-finished step left behind; it also makes expired codes stop working and deletes invitations expired for more than 30 days (S7, author's choice over no cleanup).

## The Problem

A customer buying HumanAGI Fleet needs to add their own staff and organize them by site without waiting for the platform operator. Today they cannot:

- **No people beyond the first admin.** Only the platform operator, on the host, can create a person (`pnpm tenant:create`, for the first admin only). A tenant admin has no way to add a colleague, a site manager or an operator.
- **No sites.** The `sites` table exists (F-03) but nothing writes it. Every later item (robots, maps, missions) belongs to a site.
- **No way to change access.** Granting, narrowing, revoking or suspending access, or removing someone who left, needs SQL on the host.
- **Keycloak cannot help on its own.** Its organization invitations need email (SMTP), which M1 does not have, and it holds no roles (ADR-0026).

**Constraints:**

- An invitation spans Keycloak and PostgreSQL with no shared transaction; a half-finished one must not leave a person who can never sign in, or one who can sign in without a membership.
- People belong to several tenants (integrators). One tenant's action must never change another tenant's access, or the person's Keycloak sign-in.
- Delegation to site managers must not let them reach other sites, grant roles above their own, or lock out the tenant's admins.
- The tenant must never be left without an active tenant admin.

## Goals

1. **Sites.** A tenant admin creates a site (name, IANA timezone, optional address) and deletes it while it is empty; the database refuses to delete a site that any grant points at. A tenant admin, or a site manager of that site, edits it.
2. **Invitations without email.** A tenant admin invites a person by email with one or more grants; a site manager invites with operator, analyst or viewer grants on their own sites. The console shows a link (no secret) and, for an unused account (see Terms and references), a one-time code, once. The invited person's first sign-in within 7 days activates the membership; after 7 days the sign-in is refused with `invitation_expired`, and the inviter can reissue.
3. **Grants.** A tenant admin grants any role on all sites or on chosen sites, and revokes any grant; a site manager grants and revokes operator, analyst and viewer on their own sites only and never sees grants on other sites, except the all-sites grants of the people they list, shown read-only. Every grant is at or below the granter's own role and scope.
4. **Suspend, reactivate, remove.** A tenant admin suspends a person (their grants are kept), reactivates them (the kept grants apply again), and removes a person (membership, grants and this tenant's organization membership deleted; the Keycloak account is deleted only when it is unused and owned by the tenant; the person's other tenants are untouched). Suspension and removal end the person's sessions for the tenant at once.
5. **Never without an admin.** No demotion, suspension or removal leaves the tenant without an active tenant admin, even when two admins act at the same moment; nobody suspends or removes themselves.
6. **No provisioning secret in the API.** The API makes account and organization changes in Keycloak only through the broker's six verbs (it remains Keycloak's sign-in client, F-04), and those verbs set codes on, or delete, only unused accounts owned by the tenant.
7. **Audited and contained.** Every change writes its audit rows in the same transaction (Keycloak steps with intent and outcome rows); every new route has cross-tenant and permission-matrix tests and declares the second factor where only a tenant admin may act.
8. **The console.** The Sites and Users pages move from dev previews to production, built from design-system components, in both themes, keyboard-reachable, with axe passing; actions a role cannot use are hidden.
9. **One onboarding, end to end.** A browser test on the dev stack: a tenant admin creates two sites, invites a second tenant admin and a site manager; the site manager invites an operator for their site; each first sign-in works with its code; a revoke, a suspend and a removal take effect on the next request.

## Non-Goals

- **Resetting a member's password or authenticator from the console.** `person:reset-credentials` on the host stays the recovery path.
- **Application email** and Keycloak's own email invitations; the inviter sends the link and code.
- **Archiving sites** or deleting a site that is in use; a later item adds archiving when robots and maps exist.
- **Showing people's names in audit history**, support access and per-tenant identity providers (F-40).
- **Escalation contacts** on sites (F-22) and integration credentials (F-21, F-24).
- **Creating tenants from the console** (F-39), although the invitation building block and the broker are built to be reused there.
- **Editing a person's name or email.** Both come from Keycloak at each sign-in.
- **Bulk import** of people or sites.

## Open Questions

None. The two questions left after the Stage 7 review were decided by the author on 2026-12-15 (decisions 19 and 20).

## Critical User Journeys (CUJs)

### CUJ 1: A tenant admin sets up sites

- **Given**: a tenant admin signed in with the second factor; the tenant has no sites.
- **When**: they open Sites, create "Plant North" (Europe/Skopje) and "Plant South" (Europe/Belgrade), then rename one.
- **Then**: both sites are listed with their timezones; each change is in the tenant's audit log; a duplicate name or an unknown timezone is refused with the field named.

### CUJ 2: A tenant admin invites a new person

- **Given**: a tenant admin, sites created; the invitee has no account on the platform.
- **When**: they invite `mira@plant.example` as site manager of Plant North.
- **Then**: the console shows a link and a one-time code once, with a reminder to send them separately; Users lists Mira as invited, with the date the invitation expires. Mira opens the link, signs in with the code, sets a password, and reaches the console with Plant North's site-manager capabilities; she is listed as active.

### CUJ 3: A site manager invites an operator, and adds a colleague

- **Given**: Mira, site manager of Plant North; Olga, already an active operator at Plant South.
- **When**: Mira invites a new operator for Plant North, then invites Olga's email as an analyst at Plant North.
- **Then**: Mira sees only Plant North in the site choice and only operator, analyst and viewer in the role choice; she never sees grants on Plant South. The new operator's first sign-in activates the membership. For Olga, the analyst grant on Plant North is added at once, without a code.

### CUJ 4a: An unused invitation expires and is reissued

- **Given**: an invitation that expired before the invitee ever signed in; the repair step has since made its code stop working (§8).
- **When**: the invitee tries the old code and it is refused as a wrong password; they ask the inviter, who chooses Reissue.
- **Then**: Reissue shows a new code and a new expiry; the next sign-in with the new code activates the membership. (A sign-in with the old code in the up to 6 hours between expiry and the repair pass sets the password, is refused as expired, and becomes CUJ 4b.)

### CUJ 4b: An invitee who chose a password signs in too late

- **Given**: an invitee who set a password with the code, did not finish signing in (for example the authenticator setup), and whose invitation has now expired.
- **When**: they sign in with their password, then ask the inviter, who chooses Reissue.
- **Then**: the sign-in is refused as expired; Reissue renews the expiry and shows no code, with the sentence "This person already chose a password; ask them to sign in with it"; their next sign-in activates the membership. If they forgot the password, the platform operator runs `person:reset-credentials`.

### CUJ 5: Someone leaves

- **Given**: an active tenant admin, Tara; an operator, Omar, signed in.
- **When**: Tara suspends Omar, then removes him.
- **Then**: the suspension signs Omar out; when he signs in again he sees No access. After removal he is gone from Users and from the tenant's Keycloak organization, while his account and any other tenant he belongs to are unchanged.

### CUJ 6: An integrator who already has an account

- **Given**: Ivan, who already signs in to another tenant.
- **When**: a tenant admin invites him by email.
- **Then**: the console shows the link and no code (his existing credentials apply); his next sign-in to this tenant within 7 days activates the membership. His other tenant is not affected. A site manager trying to invite Ivan is told that only a tenant admin can invite this person.

### CUJ 7: Two admins demote each other

- **Given**: two active tenant admins, Tara and Tom.
- **When**: each revokes the other's tenant-admin grant at the same moment.
- **Then**: exactly one change succeeds; the other is refused with "a tenant must keep an active tenant admin" (409 `last-admin`).

## Technical Plan (Architecture)

### What F-31 guarantees, and against whom

| Who | What they could try | What stops it |
| --- | --- | --- |
| A site manager | Grant site manager or tenant admin, reach another site, see grants on other sites, suspend or remove someone, reissue an invitation that carries any grant beyond basic roles on their own sites | Their routes live under `/v1/sites/:siteId/…`, declare site-level capabilities that only cover operator, analyst and viewer, and check every target grant is on that site (§1, §6) |
| A tenant admin of tenant A | Change anything in tenant B | Every route runs in the caller's tenant transaction under row-level security; suspend changes only this tenant's rows; remove deletes this tenant's membership and organization membership, and deletes the Keycloak account only when it is unused and owned by the tenant (§4, §5) |
| A tenant admin of tenant A | Take over an account tenant B is waiting on, or one a person already uses | The broker sets codes only on unused accounts owned by the calling tenant; an unused account pending elsewhere is refused (`pending-elsewhere`); a used account never gets a code (§3) |
| Two tenant admins acting at once | Demote, suspend or remove each other until no admin is left | The database's deferred check takes the admin lock and refuses the second commit (§2, §5) |
| Someone who stole a site manager's password | Create accounts with codes they know, or give an existing member basic roles on the manager's sites | Only operator, analyst and viewer, only on the manager's own sites, only new accounts within the tenant's email domains or existing members of the tenant; everything else needs a tenant admin with a second factor (§1). What remains: they can create basic-role accounts on those sites until the platform operator runs `person:reset-credentials` or a tenant admin suspends the site manager (a password change alone does not end existing sessions); each is audited with the site manager as actor |
| A bug or attacker inside `api` | Use the provisioning account to change any user in the realm | `api` holds no provisioning secret; the broker never sets a code on, or deletes, an account a person has used (a password set by anyone but the broker makes it used for good; Terms and references), and acts only for the tenant `api` names. It trusts `api` for which tenant and organization a call concerns, so a compromised `api` can still add or remove organization memberships, list organization members and tagged accounts, and set codes on unused accounts (Risks) |
| An inviter inside the tenant (or a stolen site-manager password) | Invite an unused address in the tenant's own domains (for example a colleague's) and set up that account with the code | The Users page shows each person's inviter and "joined with a code"; granting `tenant_admin` to someone who joined with a code asks for a confirmation naming the inviter; F-40 must never link a sign-in-provider identity to a broker-created account by email. The remaining risk is recorded in ADR-0033 |
| Anyone reading logs, caches or traces | Collect one-time codes | The code is returned once with `Cache-Control: no-store`, redacted by exact key in the API and broker logs, and never written to the database or the audit log (§4) |

### Parts and how they connect

```text
 console ──/v1/sites…, /v1/people…, /v1/invitations…──▶ api ──db.tx (RLS, audit)──▶ postgres
                                                         │
                                                         └──HTTPS, mutual TLS 1.3──▶ provision-broker ──Admin API──▶ keycloak
                                                                                     (holds the provisioner secret; six verbs)
 provision (one-shot, tenant:create) ── same invitee module, in process ──────────────────────────────▶ keycloak
```

`tenant:create` calls the shared module in its own process and does not go through the broker.

### 1. Capabilities and the delegation rules

The capability vocabulary only grows (rule 18). `sites.manage` and `users.manage` stay as the navigation capabilities for the two pages. F-31 adds capabilities per action, so each route declares exactly what it needs and the route registry's startup check enforces the second factor for admin-only ones:

| Capability | Tenant admin | Site manager | Level | Admin-only (second factor) |
| --- | --- | --- | --- | --- |
| `sites.manage`, `users.manage` (open the Sites and Users pages) | tenant and site level | site level, own sites | both | yes at tenant level |
| `sites.create`, `sites.delete` | tenant level | – | tenant | yes |
| `sites.edit` | site level, every site | site level, own sites | site | no |
| `users.invite` (also invite again and reissue), `users.grant` (also revoke), `users.suspend` (also reactivate), `users.remove` (also cancel) — any role, any scope, existing accounts | tenant level | – | tenant | yes |
| `users.invite_basic` (also invite again and reissue), `users.grant_basic` (also revoke) — operator, analyst, viewer on one named site; new accounts or existing members of the tenant | site level, every site | site level, own sites | site | no |

A capability is admin-only at a level when only the tenant admin role holds it there; `ADMIN_ONLY_CAPABILITIES` is derived from the role map, so the registry refuses any route using a tenant-level capability in the table above without the second factor. Site-level capabilities are shared with site managers and are not admin-only. Site routes need no second factor for anyone: they are limited to basic roles on one named site, and a tenant admin using them acts within the same limits.

A grant with no site is an all-sites grant. A `tenant_admin` grant never carries a site (400 if one is given); the last-admin trigger counts only all-sites `tenant_admin` grants. An all-sites `site_manager` grant still yields only site-level capabilities, so the admin-only derivation does not change (tested). A `site_manager` grant with no site makes a person site manager of every site: they pass every site route, still for basic roles only, and still create and revoke only grants on one named site.

The delegation rules, shared by the API and the console:

| Actor | Action | Target | Allowed when |
| --- | --- | --- | --- |
| Tenant admin | invite, grant, revoke | any role, any scope | always (second factor), except: never a person holding a platform grant (§4); a `tenant_admin` grant never carries a site (above); never leaving the tenant without an active tenant admin (§2) |
| Tenant admin | suspend, reactivate, remove, cancel | any member except themselves | the tenant keeps an active tenant admin |
| Site manager | invite, grant | operator, analyst, viewer | on a site they manage |
| Site manager | revoke | a basic grant | the grant is on a site they manage |
| Site manager | invite again / reissue | an invitation | every pending grant is a basic grant on a site they manage |
| Site manager | see | grants | only grants on sites they manage, plus all-sites grants of the people listed, shown read-only and marked "all sites" |
| Site manager | create or revoke | an all-sites grant (no site) | never: only a tenant admin |
| Anyone | invite | a person holding a platform grant (super admin) | never |

### 2. Data model

One forward-only migration, following ADR-0037:

- **`app.memberships`** gains the invitation state: `invitation_id uuid` (the idempotency key of the current invitation), `invited_until timestamptz`, `invited_by uuid` (person), `account_created boolean NOT NULL DEFAULT false` (the Keycloak account was created for this tenant's invitation: "joined with a code"), `code_voided_at timestamptz` (set by the repair step when it voids an expired invitation's code, cleared by Reissue). CHECK: `status = 'invited'` exactly when `invitation_id` and `invited_until` are set. `invited_by` and `account_created` stay after activation (the console shows them); a new invitation of the same person overwrites both. Bootstrap memberships stay `active`, as F-04 made them.
- **`app.tenants`** gains `email_domains text[] NOT NULL DEFAULT '{}'` (lower-case domains), written only by the provisioning commands as `humanagi_platform`.
- **`app.role_grants`**: the foreign key to `sites` becomes `ON DELETE RESTRICT`. Grants may point at an `invited` membership; they take effect only once it is `active`, because `app.current_grants()` already joins active memberships.
- **The last active tenant admin:** a deferred constraint trigger on `role_grants` and `memberships` runs at commit for any change that removes, demotes or suspends a tenant admin: it takes the tenant's **admin lock** (an advisory lock on a key derived from the tenant ID, used for nothing else), then counts the tenant's active tenant admins as committed plus this transaction's own changes, and raises if none is left. Because the lock is taken before counting, the second of two concurrent transactions waits, then sees the first's commit and fails if no active tenant admin would remain. This needs READ COMMITTED, the API's isolation level, so that the count takes a new snapshot after the lock; the trigger raises if it runs at a higher level. The trigger function is `SECURITY INVOKER`: it runs as `humanagi_tenant_rw` under row-level security, which shows it exactly the current tenant's rows it counts. It raises `P0001` with the hint `humanagi:last-admin`, which the API maps to 409 `last-admin`, and it keeps no lock or count in the API. The lock key is `hashtextextended('humanagi.last-admin:' || tenant_id, 0)`, a namespace no other lock uses.
- **New definer functions** (`SECURITY DEFINER`, owned by `humanagi_owner`, fixed `search_path`, each with its own test and in the catalog test; T2 relaxations recorded in the ADR-0037 note). The four tenant functions are called inside tenant transactions and granted to `humanagi_tenant_rw`; the two platform functions are called from the pool and granted to `humanagi_api`:
  - tenant: `app.tenant_people()` → person ID, name and email for persons with a membership in `app.current_tenant()` (within T2);
  - tenant: `app.session_delete_for_member(person_id)`: deletes the person's sessions for `app.current_tenant()` only;
  - tenant: `app.tenant_email_domains()` → the current tenant's `email_domains` (within T2: the caller's own tenant);
  - tenant: `app.tenant_member_subjects()` → the Keycloak subjects of the current tenant's members (within T2);
  - platform: `app.repair_tenants()` → tenant ID and Keycloak organization ID of every active tenant, for the repair step only (a recorded relaxation, granted to `humanagi_api`, like `app.audit_chains()`).
  - platform: `app.platform_grant_for_email(email)` → whether a person with that email (lower-cased, exact) holds a platform grant, to refuse inviting a super admin; a recorded relaxation (it answers one boolean about a person outside the tenant), granted to `humanagi_api`.
  - F-04's `app.upsert_person` is reused, through the API's existing pool method `upsertPerson` (as `humanagi_api`, outside the tenant transaction, as at sign-in), to insert an invitee's person row from the broker's answer; the tenant role gains no new grant; it now also trusts a subject the broker returned, not only one from a verified ID token (recorded in the ADR-0037 note).

### 3. The provisioning broker (ADR-0034 amendment)

A long-running container `provision-broker`, from the api image, on the internal network only, with no port published:

- **Secrets:** `KEYCLOAK_PROVISIONER_CLIENT_SECRET` only. No database login. `api` holds neither.
- **Transport:** HTTPS with TLS 1.3 and a server certificate for `provision-broker` from the internal CA ([ADR-0030](../adr/0030-tls-on-internal-hops.md)); it requires a client certificate and accepts only `api`'s.
- **Availability:** a health check; `api` calls it with a 10 s timeout; when the broker or Keycloak cannot be reached, inviting, inviting again and reissuing answer 503 `service-unavailable` and the console offers Retry; a removal still succeeds (§4) and the repair step finishes the removal's Keycloak part.
- **The ownership rule**, applied by every verb that sets a code or deletes an account: the account is owned by the calling tenant and unused (both defined in Terms and references). New accounts are tagged `invitation:<tenantId>`; `tenant:create` writes that format from F-31 on. Whenever the shared module sets a code (for the broker, or in process for `tenant:create`) it writes the new password credential's creation time to `humanagi.code_set_at`; no other path writes it. A first admin made by `tenant:create` is unused until their first sign-in; the API never reissues for an `active` membership, so that state needs nothing more.
- **Email is read-only for users:** the realm script makes the user-profile `email` attribute editable by admins only, so nobody can move their account into another tenant's email domain (decision 19).
- **Tenant scope:** the broker cannot read PostgreSQL, so it trusts `api` for which tenant and organization a call concerns, as `runOutsideEffect` trusts its caller. It enforces the account side through the ownership rule.
- **Shared module:** the verbs' Keycloak steps live in one module; the broker serves them, and `tenant:create` calls the same module in process for its first admin (its membership stays `active`, as in F-04).
- **Why long-running:** the code must come back to the inviter in the same request; the one-shot `provision` container cannot answer a request.
- **Verbs** (JSON `POST`, each idempotent, each call logged with its tenant ID, and the invitation ID where there is one, never the code). Users are found by email with an exact match on the lower-cased address.

| Verb | Does | Refuses or answers without change |
| --- | --- | --- |
| `invitee.ensure` `{ tenantId, orgId, email, firstName, lastName, admin, allowNew, allowExisting }` | No user, with `allowNew`: creates it with the tag, sets a one-time code (required action `UPDATE_PASSWORD`, plus `CONFIGURE_TOTP` when `admin`), adds it to the organization; answers `{ subject, kind: "new", code, name, email }`. An unused user owned by this tenant (with `allowNew` or `allowExisting`): sets a fresh code, adds it to the organization; answers `kind: "new"` with the code. Any used user (owned or not), with `allowExisting`: adds it to the organization; answers `{ subject, kind: "existing", name, email }` with Keycloak's stored name and email | No user without `allowNew` (`kind: "not-found"`, nothing changed); an unused account tagged for another tenant, or tagged for this tenant but in another organization (`pending-elsewhere`, nothing changed); any used user without `allowExisting` (`kind: "existing"`, nothing changed); an email Keycloak rejects. Every branch that answers a subject leaves the account in the organization (idempotent) |
| `invitee.reissue` `{ tenantId, orgId, subject, admin, discard }` | Sets a new temporary password on an unused account; the account stays unused; with `discard` (the repair step) the broker throws the code away and answers none | An account the calling tenant does not own, or one that was used (`used`: the API renews the expiry without a code) |
| `member.leave` `{ tenantId, orgId, subject }` (the tenant ID for logging) | Removes the user from the organization (not a member counts as done) | – |
| `invitee.discard` `{ tenantId, orgId, subject }` | Deletes the Keycloak account | An account the calling tenant does not own, or one that was used |
| `tenant.tagged_accounts` `{ tenantId }` | Lists the accounts tagged for the tenant: subject, email, whether used, whether in another organization, created at (for the repair step) | – |
| `org.members` `{ tenantId, orgId }` (the tenant ID for logging) | Lists the organization's members: subject and email (for the repair step) | – |

### 4. Inviting, inviting again, cancelling and removing

**Invite** (`POST /v1/invitations` for tenant admins, `POST /v1/sites/:siteId/invitations` for basic roles). The console generates `invitationId` (a UUID) and sends it with the request, so Retry is the same invitation. In order:
1. Try the **email lock** (below), held until step 3 ends. Check that the email belongs to no person holding a platform grant (`app.platform_grant_for_email`, from the pool). Then a tenant transaction: check delegation (§1) and the outstanding cap. Then by the email's current state in this tenant:
   - **an active member:** a tenant-admin invitation answers 409 `already-member` (use Grant); a site-route invitation adds the basic grant on that site (idempotent), writes `users.role_grant.granted` and answers `200` without a code, and stops here;
   - **suspended:** 409 `member-suspended` (use Reactivate);
   - **already invited:** this is invite again, handled as Reissue below;
   - **otherwise:** check whether the email's domain is in `app.tenant_email_domains()` (decision 19: the email's domain, lower-cased, converted to its ASCII (IDNA) form and with a trailing dot removed, equals a listed domain; subdomains do not match). Outside the domains, a site-route invitation answers 403 `email-domain-not-allowed`, and a tenant-admin invitation continues with `allowNew` off. Then queue `users.invitation.created` stage `requested` (details: invitation ID, roles and site IDs; no email).
2. Broker `invitee.ensure`, with `allowExisting` only on the tenant-admin route and `allowNew` only for an email in the tenant's domains. `kind: "not-found"` (no account, and `allowNew` off) stops: 403 `email-domain-not-allowed`. A site route that gets `kind: "existing"` stops: 403 `invite-needs-admin`. `pending-elsewhere` stops: 409 with a sentence saying the person has a pending invitation from another organization. Each writes the `failed` row.
3. The person row from the broker's answer, inserted through `upsertPerson` if missing (from the pool; never updated from the inviter's input). Then the outcome transaction: the membership as `invited` (`invitation_id`, `invited_until = now + 7 days`, `invited_by`, `account_created` for `kind: "new"`); its grants; the `succeeded` row and one `users.role_grant.granted` per grant.
4. Answer `201` with `Cache-Control: no-store`: `{ membershipId, invitedUntil, link, code? }`. The link is `<PUBLIC_ORIGIN>/v1/auth/login?intent=tenant&org=<alias>&login_hint=<email>`, where `<alias>` is the tenant's organization alias, plus `&step_up=1` when a grant is `tenant_admin` (so the first sign-in sets up the authenticator at once).

**The email lock** is a session-level advisory lock on the key `humanagi.invite:<tenantId>:<lower-cased email>`, tried and never waited for: when another request or the repair step holds it, the request answers 409 `invitation-in-progress` at once and the console offers Retry. It is held on a connection from a separate lock pool of `INVITATION_LOCK_CONNECTIONS` connections (default 4, also used by the repair step), so the operation's transactions use the main pool as usual, one at a time, and at most that many invitations, reissues and removals run at once in a process; when the lock pool has no free connection within 1 s, the request answers 503 `service-unavailable` with `Retry-After`. The main pool is therefore never held by more than that many slow broker calls. An invitation runs three short transactions (step 1, the `requested` row, and the outcome with step 3's writes) around one broker call (10 s timeout). Reissue, invite again, cancel and remove take the same lock.

A failure after step 2 writes `failed`; the console offers Retry with the same `invitationId`, and the broker recognises the unused account it tagged and issues a fresh code. If step 3 committed but the answer was lost, a Retry with the same `invitationId` finds the membership already carrying that ID and is handled as a reissue that keeps the ID.

**Invite again and Reissue** (`…/invitations/:membershipId/reissue`, or a new invitation for an email already `invited`): for an `invited` membership only; under the email lock (step 1 above); the guard of §1 (a site route only when every pending grant is a basic grant on a site the caller manages); a new `invitation_id` and `invited_until`; `invited_by` set to the person reissuing; new grants replace the pending ones when given; `code_voided_at` cleared; for an unused account owned by the tenant, broker `invitee.reissue` gives a new code, so the old one stops working; for a used account, no code is set and the console says the person already chose a password (CUJ 4b). Audited as `users.invitation.reissued` (requested, then succeeded or failed).

**Cancel and remove** (`DELETE /v1/people/:personId`, tenant admins only): in reverse order.
Steps 1 and 2 run under the person's email lock (as for an invitation, §4 step 1), so an invitation of the same email answers 409 `invitation-in-progress` until the Keycloak part is done.
1. Tenant transaction: delete the membership (its grants cascade, as today); `app.session_delete_for_member`; `users.membership.removed` stage `requested` (details: person ID, the deleted grants' roles and site IDs). The last-admin trigger checks the commit.
2. Broker `member.leave`; for a still-invited membership with `account_created`, `invitee.discard`.
3. The outcome row. If the broker or Keycloak fails, the removal has still succeeded: access is already gone (the person has no membership row and is refused at sign-in with `no_membership`), and the repair step (§8) finishes the Keycloak part.

**Rate limit and cap:** one in-memory counter per inviting person, shared by the two invitation routes and the two reissue routes and checked after authentication, 30 an hour (429 `rate-limited` with `Retry-After`); at most 500 pending, unexpired `invited` memberships per tenant (409 `invitation-limit`; the cap is checked per transaction, so concurrent invitations of different emails can overshoot it by the number in progress at once, which is accepted: the per-person limit is the spam control). The limiter's counts live in each API process's memory: the limit is per process and resets on restart. Settings: `INVITATION_RATE_PER_PERSON_HOUR`, `INVITATION_MAX_OUTSTANDING`, `INVITATION_LOCK_CONNECTIONS`, `USERS_REPAIR_INTERVAL_H`.

**The code:** redacted by exact key in the API's and the broker's logs; shown in the design system's shown-once secret field and the component discards its copy when the dialog closes; masked in the stack test's traces.

### 5. Grants, suspend and the last tenant admin

- **Grant** (`POST /v1/people/:personId/grants` for admins; `POST /v1/sites/:siteId/people/:personId/grants` for basic roles): the person must be a member (active or invited); an existing identical grant answers 200 without a new row; granting `tenant_admin` to a person who joined with a code asks for a confirmation in the console naming the inviter (§10); `users.role_grant.granted`.
- **Revoke** (`DELETE /v1/grants/:grantId` for admins; `DELETE /v1/sites/:siteId/grants/:grantId` for a basic grant on that named site; an all-sites grant only through the admin route): `users.role_grant.revoked` (details: role, site ID, person ID).
- **Suspend and reactivate** (`POST /v1/people/:personId/suspend`, `/reactivate`, admins): status `suspended` keeps the grants; `app.session_delete_for_member` ends the person's sessions for this tenant at once; reactivation makes the kept grants apply again; `users.membership.suspended` / `reactivated`. An invited membership cannot be suspended (cancel it instead).
- **The last active tenant admin:** enforced by the deferred trigger (§2); the API maps its error to 409 `last-admin`. Invited admins do not count. Nobody suspends or removes themselves (403 `not-on-self`); demoting oneself is allowed while another active admin remains.
- **Effect:** grants and membership are read on every request (ADR-0039), so a grant change applies on the person's next request.

### 6. Routes

Every route declares `auth` and `audit`; tenant routes run in `request.tenantTx`.

| Route | Auth | Audit |
| --- | --- | --- |
| `GET /v1/sites` | tenant session (sites the caller may see) | none |
| `POST /v1/sites` | `sites.create`, tenant, second factor | `sites.site.created` |
| `PATCH /v1/sites/:siteId` | `sites.edit`, site | `sites.site.updated` |
| `DELETE /v1/sites/:siteId` | `sites.delete`, tenant, second factor | `sites.site.deleted` (409 `site-in-use` from the RESTRICT key) |
| `GET /v1/people` | `users.manage`, tenant, second factor | none |
| `GET /v1/sites/:siteId/people` | `users.grant_basic`, site | none |
| `POST /v1/invitations` | `users.invite`, tenant, second factor | `users.invitation.created` |
| `POST /v1/sites/:siteId/invitations` | `users.invite_basic`, site | `users.invitation.created` (or `users.role_grant.granted` for an existing member) |
| `POST /v1/invitations/:membershipId/reissue` | `users.invite`, tenant, second factor | `users.invitation.reissued` |
| `POST /v1/sites/:siteId/invitations/:membershipId/reissue` | `users.invite_basic`, site | `users.invitation.reissued` |
| `POST /v1/people/:personId/grants` | `users.grant`, tenant, second factor | `users.role_grant.granted` |
| `POST /v1/sites/:siteId/people/:personId/grants` | `users.grant_basic`, site | `users.role_grant.granted` |
| `DELETE /v1/grants/:grantId` | `users.grant`, tenant, second factor | `users.role_grant.revoked` |
| `DELETE /v1/sites/:siteId/grants/:grantId` | `users.grant_basic`, site | `users.role_grant.revoked` |
| `POST /v1/people/:personId/suspend`, `/reactivate` | `users.suspend`, tenant, second factor | `users.membership.suspended`, `…reactivated` |
| `DELETE /v1/people/:personId` | `users.remove`, tenant, second factor | `users.membership.removed` |

New problem types: `last-admin` (409), `site-in-use` (409), `name-taken` (409), `already-member` (409), `member-suspended` (409), `pending-elsewhere` (409), `invitation-limit` (409), `invitation-in-progress` (409), `invite-needs-admin` (403), `email-domain-not-allowed` (403), `not-on-self` (403). Existing types reused: `rate-limited`, `service-unavailable`, `forbidden`. Lists use opaque cursor pagination (CLAUDE.md §5.3).

### 7. Sign-in changes (F-04's outcome table)

F-04's sign-in may take two legs at Keycloak for a tenant admin: the password, then (as a second redirect, the "step-up leg") the second factor; a session is created only at the end of the leg that completes the sign-in. A link with `step_up=1` asks for the second factor in the first leg.

- `sessionFromTokens` reads the membership's status and `invited_until` and the person's grants directly from `role_grants` (not `app.current_grants()`, which counts only active memberships), so the step-up decision sees an invitee's pending `tenant_admin` grant.
- The table's membership rows become, in order: `active`, or `invited` before `invited_until` → continue; `invited` after `invited_until` → `invitation_expired` (new); otherwise → `no_membership`. Invitees have no `persons.code_expires_at`, so `code_expired` never applies to them.
- **Activation:** when the sign-in creates a session, a tenant transaction with the `person` actor sets the membership `active`, clears `invitation_id` and `invited_until` (keeping `invited_by` and `account_created`) and appends `users.membership.activated`. The callback stays in `NO_AUDIT_ROUTES` with its reason extended ("…; an accepted invitation writes `users.membership.activated` in its own transaction").
- The console's refusal sentence for `invitation_expired`: "Your invitation has expired. Ask the person who invited you to send a new one."
- `SIGN_IN_REFUSALS` gains `invitation_expired` (additive).

### 8. The repair step (leftovers)

Its own timer in the API process, like the session sweeper, every `USERS_REPAIR_INTERVAL_H` hours (default 6), run by one process at a time (`withExclusiveRun` with its own key, `humanagi.users.repair`). Each pass is idempotent, so a restart needs no record of the last run. For each active tenant, listed by `app.repair_tenants()` (tenant ID and organization ID; a recorded T2 relaxation, like `app.audit_chains()`):

1. **Expired codes:** for each `invited` membership with `account_created`, past `invited_until` and with no `code_voided_at`, broker `invitee.reissue` with `discard`, so the old code stops working in Keycloak and no code leaves the broker (an account already used answers `used`, which is final: nothing is left to void, so the step sets `code_voided_at` and writes `succeeded`). Under the lock the step re-reads the membership and skips it if `invitation_id` or `invited_until` changed or the invitation is no longer expired. On success it sets `code_voided_at`; a failure leaves it empty, so the next pass tries again. Each attempt is audited as `users.invitation.code_voided` (requested, then succeeded or failed).
2. **Expired invitations:** a tenant transaction with the `system` actor deletes `invited` memberships whose `invited_until` passed more than 30 days ago (`users.invitation.expired`, one row per membership).
3. **Accounts left behind:** broker `tenant.tagged_accounts` lists the accounts tagged for the tenant (subject, used or not, other organizations, created at). Each one that is unused, in no other organization, created more than an hour ago, and whose subject has no membership row in the tenant (`app.tenant_member_subjects()`) is deleted with `invitee.discard` (`users.invitation.discarded`, stage requested then succeeded or failed).
4. **Organization memberships left behind:** the step lists the organization's members (`org.members`), reads the member subjects and removes each member without a membership row with `member.leave` (`users.org_membership.removed`, stage requested then succeeded or failed). The opposite leftover, a membership row whose person is not in the organization, can only come from a hand edit in Keycloak; the step logs and counts it, and does not repair it. F-40 (per-tenant sign-in providers that may add organization members before a membership row exists) must revisit this step.

**Locking:** steps 1, 3 and 4 list accounts and organization members without a lock. Then, for each candidate account, the step tries that email's lock (§4) with `withExclusiveRun`: if an invitation, reissue or removal holds it, the step skips the candidate until the next pass. Holding it, the step re-reads the member subjects, makes its one broker call and releases the lock, so an operation in progress is never undone.

In steps 3 and 4, the candidates are already filtered by the broker's own listing (unused, in no other organization), so a refusal means the account changed in between; it is logged and audited as `failed`, and the next pass no longer lists it as a candidate. The step never reads the audit log to decide what to do. A pass logs its counts per tenant; those counts are the platform operator's signal for leftovers it could not remove. Used accounts left without a membership (an invitee who set a password but never activated, after the 30 days) are counted, not deleted: they give no access.

### 9. Audit actions

Added to the closed list (`<area>.<object>.<verb>`; tenant chain unless stated; details with IDs and fixed values only): `sites.site.created`, `sites.site.updated`, `sites.site.deleted`, `users.invitation.created` (requested, succeeded, failed), `users.invitation.reissued` (requested, succeeded, failed), `users.membership.activated`, `users.membership.suspended`, `users.membership.reactivated`, `users.membership.removed` (requested, succeeded, failed), `users.role_grant.revoked`, and for the repair step `users.invitation.expired`, `users.invitation.code_voided` (requested, succeeded, failed), `users.invitation.discarded` (requested, succeeded, failed), `users.org_membership.removed` (requested, succeeded, failed). `platform.tenant.email_domains_set` (platform chain, stage `done`). `users.role_grant.granted` widens its details from the fixed `tenant_admin` to any role and an optional site ID.

### 10. The console

- **Sites** (`/sites`, `sites.manage`): a table of sites (name, timezone, address); Create and Delete for tenant admins; Edit for whoever holds `sites.edit` on the row's site. Forms use the design system's Field component and its SiteForm composition story; Delete uses ConfirmDialog and explains `site-in-use`.
- **Users and roles** (`/users`, `users.manage`): a tenant admin sees everyone with their status and grants; a site manager sees only people with grants on their sites, and only those grants, plus those people's all-sites grants shown read-only and marked "all sites" (a person whose only grant is an all-sites basic grant is listed for every site manager). Invite (the InviteFlow composition story: email, names, role and sites; the result in the shown-once secret field with "Send the link and the code separately"); Grant and Revoke per row; Suspend, Reactivate and Remove for tenant admins (SuspendConfirmation story, ConfirmDialog); Reissue for invitations; Retry after a failure. Each person shows their inviter and, for someone who joined with a code, "joined with a code"; granting `tenant_admin` to such a person first shows a confirmation naming the inviter. The sentence for 403 `email-domain-not-allowed` says the platform operator must add the domain.
- Actions a role cannot use are hidden; the site manager's role choice offers only basic roles and their sites.
- Every call goes through `apiFetch`; a `forbidden` answer refreshes `/v1/me` and the page, so a person whose grants shrank sees the right navigation.
- The preview descriptors move to `productionFeatures` (the production list of console pages) with the same IDs, paths, capabilities and nav.

### 11. Tests

- **Shared:** the delegation table row by row; the new capabilities' admin-only derivation.
- **Database:** every new function, including that `session_delete_for_member` touches nothing outside the current tenant; the RESTRICT key; the last-admin trigger with two concurrent transactions and no API involved; the membership CHECK; the catalog test (which checks every function's security and grants).
- **API (integration, real Keycloak):** each route's happy path and refusals; cross-tenant through sessions; the permission matrix gains every new route × {no session, platform session, tenant admin, site manager of this site, site manager of another site, viewer, suspended}; CUJ 7 in parallel transactions; an invitation interrupted after the broker step and retried with the same ID; activation at sign-in, expiry with an injected clock, `invitation_expired`; an expired invitee who signed in, then a reissue; a site manager's invitation of an existing account refused and of an existing member granted; removal ending sessions and leaving another tenant untouched; the rate limit and the cap.
- **Broker:** the ownership rule for each verb, including the three-step takeover (A invites, B adds, A reissues: refused); `pending-elsewhere`; only `api`'s client certificate accepted. An account counts as used after the person sets a password, after `person:reset-credentials` and after an admin reset. A user cannot change their own email.
- **Console:** component tests for both pages by role; the shell end-to-end tests with stubbed `/v1/me` in both themes with axe; the stack journey of Goal 9 (one test) with the code masked in traces.
- **Repair:** an interrupted invitation's account discarded after the grace period and not before; an organization membership without a row removed; the repair skipping an account whose email lock an invitation holds; an expired invitation's code voided once (`code_voided_at`), retried after a failure, and voided again after a reissue expires; an expired invitation of a used account marked once and not retried; five concurrent invitations with a lock pool of four answering 503 for the fifth while sign-in still works; a second invitation of the same email answering 409 at once; expired invitations deleted after 30 days (injected clock); two API processes, one pass.
- **Console registration:** the pinned-list test of production features updated; the image CSP test hovers a nav tooltip (backlog F-31).
- **Domains and accounts:** domain matching (case, IDNA, trailing dot, no subdomains); a used account never gets a code, from inviting again, reissue or remove-and-invite; two concurrent invitations of one email, the second answering `invitation-in-progress`; all-sites grants refused on site routes; a `tenant_admin` grant with a site refused; remove and invite again leaving the account in the organization; a super admin's email refused.
- **Isolation:** `check-isolation.sh` probes that `provision-broker` answers only `api`'s certificate, publishes no port, and reaches nothing but Keycloak.

### 12. Documents changed in this item's PR

| Document | Change |
| --- | --- |
| [ADR-0032](../adr/0032-mfa-step-up-for-admin-roles.md) | A dated note: the split capabilities; site-level actions need no second factor because they are limited to basic roles |
| [ADR-0033](../adr/0033-invitations-temporary-password-and-code.md) | Written in full and Accepted: invitations (link plus code, one expiry on the membership, activation at sign-in, invite again and reissue, cancel, existing accounts by tenant admins only and the accepted account-existence signal, the replacement of RFC problem 6's "enter the code to accept"), site-manager delegation as narrowed, authenticator setup for tenant-admin invitees only, and email domains per tenant against identity squatting, with its residual risk for shared domains |
| [ADR-0034](../adr/0034-tenant-provisioning-keycloak-postgresql.md) | Amendment: the provisioning broker, its six verbs, the ownership rule and the trust it places in `api`; F-39 may extend it (its platform-row path stays F-39's open question); `tenant:create` takes the tenant's email domains, and `tenant:set-email-domains` changes them (audited `platform.tenant.email_domains_set`) |
| [ADR-0036](../adr/0036-keycloak-realm-provisioning-script.md) | A dated note: the realm script makes `email` and `humanagi.code_set_at` editable by admins only |
| [ADR-0037](../adr/0037-database-roles-and-tenant-context.md) | A dated note: the new definer functions, and `upsert_person` now also trusting a subject returned by the broker |
| Operator guide (`deploy/humanagi-cli` README) | `tenant:create --email-domains` and `tenant:set-email-domains`: list only domains the customer owns |
| CLAUDE.md §3, §15, the architecture document's container and data-model tables | `provision-broker` in the container table; the membership's invitation fields; the tenant's email domains |
| CLAUDE.md §6 and the architecture document's Table 9 | The site manager's rights narrowed to basic roles on their own sites (decision 9) |
| `docs/backlog.md` | F-31's lines reworded (no console reset; site-manager limits; the invitation's expiry is `invited_until` on the membership, replacing "expiry from the credential's creation date" and "one expiry per code, on the person"); F-39 may extend the broker; F-29 gains the broker's certificate and secret; F-40 gains three obligations: never link a sign-in-provider identity to a broker-created account by email, revisit the repair step's handling of organization members without a membership row, and decide whether its sign-in-provider routing domains reuse `tenants.email_domains` |
| `services/api/README.md`, `apps/console/README.md` | Inviting, the broker, the new routes and problem types |

--------------------------------------------------------------------------------

## Alternatives Considered

Rejections are by the author unless stated otherwise; dates are 2026-12-15 except where an RFC decision is cited.

### One route per action, with the delegation check in the handler

- **Pros**: about half the routes; one console call per action whatever the role.
- **Cons**: the second factor for admin-only parts would be enforced by handler code and tests instead of the registry's startup check; a handler that forgot the delegation call would be a privilege escalation.
- **Reason for Rejection**: separate routes per level keep the registry's guarantee that every admin-only action declares the second factor.

### A separate `invitations` table

- **Pros**: reissue history as rows; several invitations over time per person and tenant.
- **Cons**: one more tenant table with its policy, builder and cross-tenant test; the membership and the invitation row must agree.
- **Reason for Rejection**: one pending invitation per person and tenant is enough in M1, and its history is in the audit log.

### Giving `api` the provisioning secret, or a second realm-wide `manage-users` client in `api`

- **Pros**: no new container; one hop fewer.
- **Cons**: every request path of the API would run beside credentials that can create, change or delete any user in the realm.
- **Reason for Rejection**: ADR-0034 keeps the secret out of `api`; the broker sets codes on, or deletes, only unused accounts owned by the tenant.

### Keycloak fine-grained admin permissions for a client in `api`

- **Pros**: no new container; Keycloak itself would limit what the client may do.
- **Cons**: the credentials would still live in `api`'s process; the permissions are scoped by realm objects, not by our tenant tags, so "only accounts this tenant created and no other organization holds" cannot be expressed; a further Keycloak feature to configure and upgrade.
- **Reason for Rejection**: the ownership rule needs code that reads the tag and the account's organizations, and that code should not run beside `api`'s request paths.

### An outbox (a queued job) for Keycloak changes

- **Pros**: retries without the person waiting; no synchronous dependency on Keycloak.
- **Cons**: no job queue in M1; the one-time code must come back to the inviter in the same request, and a plain code cannot be queued (decision 18).
- **Reason for Rejection**: the code has to be shown at once.

### Our own invitation table and redemption page, a Keycloak authenticator plug-in, or Keycloak's email invitations (RFC options B, C, D)

- **Pros**: B gives full control; C keeps Keycloak as the only sign-in; D is Keycloak's built-in flow.
- **Cons**: B needs self-registration for new people; C is a Java artifact to rebuild on every Keycloak upgrade; D needs SMTP, which M1 does not have.
- **Reason for Rejection**: RFC decision 8, confirmed for F-31.

### Two invitation clocks (72 h for a code, 7 days for an existing account)

- **Pros**: the code from F-04 unchanged.
- **Cons**: the code's expiry would be cleared at the first sign-in attempt, so a failed first sign-in would leave an invitation that never expired; two tenants inviting one person would share `persons.code_expires_at`.
- **Reason for Rejection**: one clock on the membership covers both cases and leaves nothing on the shared person row.

### An acceptance code for existing accounts, or the same link and code for every invitation

- **Pros**: proof that the invited person is the account holder; no signal that an email already has an account.
- **Cons**: a second secret per invitation, stored hashed and checked at sign-in; more steps for integrators.
- **Reason for Rejection**: only tenant admins invite existing accounts, and the account-existence signal is accepted and recorded in ADR-0033.

### Console credential reset by tenant admins

- **Pros**: tenants recover lost passwords and authenticators without the platform operator.
- **Cons**: outside the backlog; deciding that a person belongs to no other tenant needs a cross-tenant read; resetting a fellow tenant admin hands the resetter a temporary password with the authenticator removed, which defeats ADR-0032.
- **Reason for Rejection**: `person:reset-credentials` on the host stays the recovery path for F-31.

### Issuing a temporary password to an account that has been used, or that another tenant also uses

- **Pros**: one path for every invitee; a person who forgot the password chosen during their invitation could be sent a new code by the inviter.
- **Cons**: it takes over the person's sign-in; a compromised `api` could do it to any account a tenant owns.
- **Reason for Rejection**: codes only for unused accounts owned by the tenant; a forgotten password is the platform operator's reset (S7).

### Suspending or removing by disabling the Keycloak user

- **Pros**: Keycloak itself refuses the person.
- **Cons**: it would lock the person out of every other tenant.
- **Reason for Rejection**: every action is scoped to the tenant.

### Activating an invitation at the person's first request instead of at sign-in

- **Pros**: no change to F-04's callback.
- **Cons**: every request would have to check for a pending activation; the activation would be detached from the second factor.
- **Reason for Rejection**: activation belongs with session creation, after the second factor, in one audited transaction.

### Checking "the site is empty" in the API only, over the cascading foreign key

- **Pros**: no migration of the key.
- **Cons**: any delete that skipped the check (a bug, a later item) would delete grants without audit rows.
- **Reason for Rejection**: the key becomes RESTRICT, so the database refuses.

### A last-admin lock in the API plus a separate check in the database

- **Pros**: a friendly answer from the API before any write.
- **Cons**: two mechanisms to keep in step; the database check alone, without the lock, would not stop two concurrent transactions.
- **Reason for Rejection**: one mechanism in the database (the deferred trigger takes the lock itself), with the API mapping its error (Stage 7).

### Rate limits counted from the audit log

- **Pros**: per-tenant hourly limits without a new table.
- **Cons**: a query on the hash-chained audit table for every invitation; three limits and four settings for a rare action.
- **Reason for Rejection**: an in-memory counter per inviting person and one cap on outstanding invitations bound invitations per inviter per hour (per API process) and pending invitations per tenant; while the broker is reachable, an expired invitation's account lasts at most 37 days and 6 hours after creation (S5, S7).

### Archiving sites

- **Pros**: a site in use could be retired.
- **Cons**: every list and later item must honour an archived state.
- **Reason for Rejection**: needed when robots and maps exist; only empty sites can be deleted now.

### A second factor for site managers, or step-up per capability for wider site-manager rights

- **Pros**: every person who manages people would have a second factor; site managers could keep granting `site_manager` and inviting existing accounts, with a step-up for those actions (proposed in S5).
- **Cons**: authenticators for site managers, or a step-up in the middle of an action with more console states; ADR-0032 decided step-up by role for tenant admins and super admins.
- **Reason for Rejection**: the actions that need the second factor stay with tenant admins (decision 9); site managers are limited to basic roles.

### Splitting F-31 into several backlog items

- **Pros**: smaller reviews.
- **Cons**: a backlog change; the delegation rules, the broker and the pages depend on each other.
- **Reason for Rejection**: one item and one design, built in phases, as F-04 was.

--------------------------------------------------------------------------------

## Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| A compromised `api` asks the broker to add a user to, or remove a user from, another tenant's organization, or to set codes on unused accounts, or lists any organization's members and any tenant's tagged accounts (a disclosure) | It cannot set a code on, or delete, any account a person uses; organization membership alone gives no access without a membership row (sign-in refuses with `no_membership`); a removal locks the person out of that tenant until re-invited; every broker call is logged with its tenant ID. Future: an organization attribute naming its tenant, checked by the broker |
| Identity squatting across tenants (an inviter sets up an account for someone else's email, which another tenant later adds) | New accounts only for the tenant's declared email domains; the platform operator is responsible for listing only domains the customer owns (the commands print a reminder; the operator guide says so); users cannot change their own email (decision 19). A tenant whose list includes a shared domain (for example a public mail provider) still allows squatting on that domain; the operator decides that when setting the list, and ADR-0033 records it |
| An invitation fails between Keycloak and PostgreSQL | The console retries with the same invitation ID; the broker recognises the account it tagged; the audit log shows `requested` without an outcome until the retry |
| Leftovers after a failure: an unused account without a membership; an organization membership without a membership row; a failed deletion | None gives access; the repair step removes them within 6 hours (§8); a refusal it cannot resolve is a `failed` audit row for the platform operator |
| The broker or Keycloak is down | Inviting, inviting again and reissuing answer 503 with Retry; removals succeed and the repair step finishes their Keycloak part; when only the broker is down, sign-in is unaffected; when Keycloak is down, sign-in fails as in F-04 |
| Squatting inside the tenant's own domains (an inviter sets up a colleague's unused address) | The inviter and "joined with a code" shown; a confirmation before granting `tenant_admin` to such a person; F-40 never links by email; accepted and recorded in ADR-0033 |
| A site manager abuses delegation | Limited to basic roles on their own sites (see the guarantees table and §1); every action audited with them as actor |
| A site manager learns that an email has an account (`invite-needs-admin`), or is a member of their own tenant | Accepted and recorded in ADR-0033 |
| Invitations hold a connection during the broker call (up to the 10 s timeout when Keycloak is slow) | The lock connection comes from a separate pool of 4, so the main pool, and sign-in with it, is never held by more than 4 slow broker calls; a full lock pool answers 503 with `Retry-After`; the lock is tried, never waited for |
| Admin changes in one tenant serialise on the trigger's lock | Only changes to a tenant admin (demote, suspend, remove) take the admin lock, and only at commit |
| The repair step and an operation on the same email meet | The repair step tries one email lock at a time and skips busy ones; nothing waits on it |
| A tenant ends up without an active tenant admin through a bug | The deferred trigger refuses the commit; `person:reset-credentials` and a host-side grant remain the platform operator's recovery |
| Invitation spam or Keycloak account flooding | The per-person rate limit and the cap on outstanding invitations |
| A one-time code leaks through a log, cache or trace | Exact-key redaction, `no-store`, masked traces; the code requires a new password at once; it works until the invitation expires plus at most one repair interval (6 hours) while the broker and Keycloak are reachable (after an outage, until the first pass that reaches them), when the repair step replaces it; a code redeemed in that time makes the account used, and the API still refuses the sign-in after expiry until an inviter reissues |
| Used accounts left without a membership | They give no access; the repair pass counts them per tenant |

## Non-Functional Requirements

- **Security:** no provisioning secret in `api` (§3); mutual TLS 1.3 to the broker (ADR-0030); every new route declares the second factor where only a tenant admin may act (ADR-0032); every change audited (rule 16); codes never logged or stored by the API or the broker (rule 15).
- **Tenancy:** every route under row-level security; cross-tenant and permission-matrix tests for each (CLAUDE.md §21).
- **Availability and scale:** the broker is a new dependency of invitations, the Keycloak part of removals and the repair step; `tenant.tagged_accounts` uses Keycloak's attribute search, which scans users, so a repair pass grows with the realm's size; the broker restarts like every container (`restart: unless-stopped`, health check); changes to a tenant's admins serialise on its admin lock; the people list is paged (cursor pagination), so each page has a fixed maximum size.
- **Effect time:** grant and membership changes apply on the person's next request; suspension and removal also end their sessions for the tenant at once.
- **Rollout:** one forward-only migration; existing memberships are `active` and need no change; re-creating the `role_grants` key takes a short exclusive lock on `role_grants`, which holds a few rows per tenant at F-31's release (F-04's bootstrap admins). Tenants created before F-31 have no email domains, so their new-person invitations answer 403 `email-domain-not-allowed` until the platform operator runs `tenant:set-email-domains`: the release notes say so, `tenant:create` requires `--email-domains`, and the dev setup and stack tests pass domains.

## Future Improvements

- **Console credential reset** for tenant admins, once a safe scope is designed (F-40 or later).
- **Site managers inviting existing accounts**, through a request a tenant admin approves.
- **Application email** for invitations, once SMTP exists ([ADR-0028](../adr/0028-per-container-egress-allow-list.md) already lets `exporter` send mail).
- **An organization attribute naming its tenant**, so the broker can check the tenant and organization pair it is given.
- **Archiving sites** when robots and maps belong to them.
- **Several pending invitations per person**, if a later need appears (a separate table).

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Build order

**The phase gate** (every phase ends with it): `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:db`, the shell and image e2e projects, `pnpm check:docs`, `tools/check-migrations-forward-only.sh` and `tools/check-audit-migrations.sh`, `deploy/compose/scripts/check-isolation.sh`; then a "Build notes" entry for the phase appended at the end of this design, and the author's go-ahead before the commit.

1. **Policy core:** capabilities, the delegation module, the migration and its functions, the database methods, the test fakes.
2. **Sites:** the sites routes and their tests.
3. **Grants, suspend and the last tenant admin.**
4. **The provisioning broker:** the invitee module, the broker container and its certificates, `tenant:create` moved onto the module.
5. **Invitations for new people and activation at sign-in.**
6. **Existing accounts, inviting again, reissue and the rate limit.**
7. **The repair step.**
8. **Remove and cancel.**
9. **The console pages.**
10. **The stack journey and the documents.**

**Every phase** (not repeated per item): the OpenAPI snapshot `services/api/openapi/v1.json` is updated first, before the routes it describes (CLAUDE.md §5.3), and `oasdiff breaking` passes; new audit actions go into `services/api/src/audit/actions.ts` and new problem types into `services/api/src/plugins/problem.ts` with the routes that use them (item 7 lists them); every new state-changing route gets its driver in `services/api/test/db/support/audit-drivers.ts` (item 8).

### Route contracts

All bodies are JSON with `additionalProperties: false`; IDs are UUIDs; times are RFC 3339 strings. Lists take `cursor` (opaque, base64url of the last row's sort key and ID) and `limit` (1–1,000, default 100) and answer `{ items, nextCursor }` (`nextCursor` is `null` on the last page). Errors are `application/problem+json` (§6).

**Shapes used below:**
- `Site` = `{ id, name, timezone, address: string | null, updatedAt }`.
- `Grant` = `{ grantId, role, siteId: string | null, readOnly: boolean }`. `readOnly` is true only on site routes, for all-sites grants.
- `Person` = `{ personId, name, email, status: "active" | "invited" | "suspended", invitedUntil: string | null, invitedBy: { personId, name: string | null } | null, joinedWithCode: boolean, grants: Grant[] }`. `invitedBy.name` is null when the inviter is no longer a member.
- `Invitation` = `{ membershipId, invitedUntil, link, code?: string, codeWithheld?: "used" }`. `code` is present only when a code was set. `codeWithheld` says why none was set.

| Route | Request body | Success | Response |
| --- | --- | --- | --- |
| `GET /v1/sites` | – (`cursor`, `limit`) | 200 | `{ items: Site[], nextCursor }`, ordered by name |
| `POST /v1/sites` | `{ name (1–200), timezone (IANA), address? (≤ 500) }` | 201 | `Site` |
| `PATCH /v1/sites/:siteId` | `{ name?, timezone?, address? (string or null) }`, at least one | 200 | `Site` |
| `DELETE /v1/sites/:siteId` | – | 204 | – |
| `GET /v1/people` | – (`cursor`, `limit`) | 200 | `{ items: Person[], nextCursor }`, ordered by name |
| `GET /v1/sites/:siteId/people` | – (`cursor`, `limit`) | 200 | `{ items: Person[], nextCursor }`: people with a grant on `:siteId` or an all-sites grant; their grants filtered by `visibleGrants` |
| `POST /v1/invitations` | `{ invitationId, email, firstName (1–100), lastName (1–100), grants: [{ role, siteId: string \| null }] (1–20) }` | 201 | `Invitation` |
| `POST /v1/sites/:siteId/invitations` | `{ invitationId, email, firstName, lastName, roles: basic role[] (1–3) }` (grants on `:siteId`) | 201, or 200 for an existing member | `Invitation`, or `{ personId, grants: Grant[] }` for an existing member |
| `POST /v1/invitations/:membershipId/reissue` | `{ invitationId, grants? }` (as above; replaces the pending grants) | 200 | `Invitation` |
| `POST /v1/sites/:siteId/invitations/:membershipId/reissue` | `{ invitationId, roles? }` | 200 | `Invitation` |
| `POST /v1/people/:personId/grants` | `{ role, siteId: string \| null }` | 201, or 200 for an identical grant | `Grant` |
| `POST /v1/sites/:siteId/people/:personId/grants` | `{ role: basic role }` | 201, or 200 | `Grant` |
| `DELETE /v1/grants/:grantId`, `DELETE /v1/sites/:siteId/grants/:grantId` | – | 204 | – |
| `POST /v1/people/:personId/suspend`, `/reactivate` | – | 200 | `Person` |
| `DELETE /v1/people/:personId` | – | 204 | – |

The console's Users page for a site manager calls `GET /v1/sites/:siteId/people` for each site they manage and merges the results by `personId`.

### Target Files to Create/Modify

#### Phase 1: policy core

##### 1. `packages/shared/src/access/capabilities.ts`, `packages/shared/src/access/access.test.ts` (Modify)

- **Type / Scope:** shared vocabulary.
- **Proposed changes:**
  - Add `sites.create`, `sites.edit`, `sites.delete`, `users.invite`, `users.grant`, `users.suspend`, `users.remove`, `users.invite_basic` and `users.grant_basic` to `CAPABILITIES`.
  - Extend `ROLE_CAPABILITIES` as in Technical Plan §1:
    - tenant admin: the tenant-level capabilities and every site-level one;
    - site manager: `sites.edit`, `users.invite_basic` and `users.grant_basic` at site level, beside its existing `sites.manage` and `users.manage`.
  - Tests:
    - `ADMIN_ONLY_CAPABILITIES.tenantLevel` now includes `sites.create`, `sites.delete`, `users.invite`, `users.grant`, `users.suspend` and `users.remove`, beside F-04's `sites.manage` and `users.manage`;
    - `siteLevel` stays empty; *(Changed later; see "Drift report (2026-12-17)" at the end.)*
    - an all-sites `site_manager` grant yields no tenant-level capability.

##### 2. `packages/shared/src/access/delegation.ts`, `packages/shared/src/access/delegation.test.ts` (Create); `packages/shared/src/access/index.ts` (Modify)

- **Type / Scope:** the delegation decision table (§1).
- **Proposed changes:**
  - `BASIC_ROLES`.
  - `canGrantAtSite(grants, role, siteId)` and `canRevokeAtSite(grants, grant, siteId)`.
  - `visibleGrants(grants, siteId, personGrants)`: the person's grants on `siteId`, plus their all-sites grants marked `readOnly`.
  - `canReissueAtSite(grants, pendingGrants)`: every pending grant is a basic grant on a site the caller manages, which is §1's rule.
  - `canInvite(grants, isPlatformPerson)`: never a person holding a platform grant.
  - Tests row by row from Technical Plan §1's table, including:
    - a site manager on another site;
    - an all-sites site manager, who manages every site's basic grants, sees all-sites grants read-only, and can neither create nor revoke an all-sites grant;
    - the tenant admin.

##### 3. `db/migrations/20261215100000_users_sites.sql` (Create)

- **Type / Scope:** migration (§2).
- **Proposed changes:**
  - **Membership columns:** add `invitation_id`, `invited_until`, `invited_by`, `account_created` and `code_voided_at` to `app.memberships`.
    - The CHECK: `status = 'invited'` exactly when `invitation_id` and `invited_until` are set.
    - The `status` default changes from `'invited'` to `'active'`, so a row inserted without invitation columns satisfies the CHECK.
  - **Site key:** the `role_grants` site key is re-created with `ON DELETE RESTRICT`, dropping F-03's constraint by its name, `role_grants_tenant_id_site_id_fkey`.
  - **Existing CHECK:** `role_grants_tenant_admin_tenant_wide` (a `tenant_admin` grant has no site) is kept.
  - **Last-admin trigger:** the deferred constraint trigger and its function. It is `SECURITY INVOKER` with a fixed `search_path`, as §2 describes:
    - it fires only when a change removes, demotes or suspends a tenant admin;
    - it takes `pg_advisory_xact_lock(hashtextextended('humanagi.last-admin:' || tenant_id, 0))`;
    - it raises if `current_setting('transaction_isolation')` is above `read committed`;
    - it counts the tenant's active all-sites `tenant_admin` grants;
    - it raises `P0001` with the hint `humanagi:last-admin`.
  - **`app.tenants.email_domains`.**
  - **Functions:**
    - definer functions granted to `humanagi_tenant_rw`: `app.tenant_people()`, `app.session_delete_for_member(person_id)`, `app.tenant_email_domains()` and `app.tenant_member_subjects()`;
    - definer functions granted to `humanagi_api`: `app.platform_grant_for_email(email)` and `app.repair_tenants()`;
    - each revokes `PUBLIC` and has a fixed `search_path`.
  - **Audit markers:** an `-- audit-reviewed:` marker on every line that names `app.audit_*` or `app.platform_audit_*` (the rule in `tools/check-audit-migrations.sh`).

##### 4. `services/api/src/db/index.ts` (Modify); `services/api/src/db/tenant-people.ts` (Create); `services/api/src/db/errors.ts`, `services/api/src/db/errors.test.ts` (Modify)

- **Type / Scope:** database methods.
- **Proposed changes:**
  - **New `Db` methods on the pool:**
    - `platformGrantForEmail(email): Promise<boolean>`;
    - `repairTenants(): Promise<{ tenantId, orgId }[]>`;
    - `withEmailLock<T>(key, fn): Promise<T | "busy">`. It takes a connection from a second `pg.Pool` of `INVITATION_LOCK_CONNECTIONS` connections with `connectionTimeoutMillis: 1000`, tries `pg_try_advisory_lock(hashtextextended(key, 0))`, runs `fn`, unlocks and releases the connection, and destroys it if unlocking fails.
  - **Lock pool errors:** when `connect()` times out, `withEmailLock` throws `LockPoolBusy`. `errors.ts` adds that class, and `plugins/problem.ts` maps it to 503 `service-unavailable` with `Retry-After: 5`. `errors.test.ts` covers the mapping.
  - **`tenant-people.ts`**, functions taking the transaction's `Query`, so each query is written once:
    - `listPeople(q, { siteId?, cursor, limit })`;
    - `memberByEmail(q, email)`;
    - `memberById(q, personId)`;
    - `membershipForUpdate(q, membershipId)`;
    - `expiredInvitations(q, now)`;
    - `insertInvitedMembership(q, …)`;
    - `replacePendingGrants(q, membershipId, grants)`.
  - **Last-admin rule:** it stays in the trigger only. The API maps the hint in `problem.ts` (item 7).

##### 5. Database tests and fixtures

Files:
- Create: `services/api/test/db/users-sites.int.test.ts`.
- Modify:
  - `services/api/test/db/catalog.int.test.ts`;
  - `services/api/test/db/fixtures/synthetic/tenants.ts`;
  - `services/api/test/db/functions.int.test.ts`;
  - `services/api/test/auth/sessions.int.test.ts`.

- **Type / Scope:** database tests and the existing tests the migration touches.
- **Proposed changes:**
  - **Function tests:**
    - every new function;
    - `session_delete_for_member`, the only writing function, touches nothing outside the current tenant;
    - the platform functions are refused to `humanagi_tenant_rw`, and the tenant functions are refused outside a tenant transaction.
  - **Key and trigger tests:**
    - the RESTRICT key refuses deleting a site that grants point to;
    - the trigger refuses the last admin's demotion, suspension or removal, and allows it while another active admin remains;
    - two concurrent transactions run on two superuser-free connections, exactly one fails;
    - the trigger raises under REPEATABLE READ;
    - the membership CHECK.
  - **Catalog test:** lists each new function's security mode and grantees.
  - **Fixture changes:**
    - `rowBuilders.memberships` sets `invitation_id` and `invited_until` for `invited` rows;
    - `functions.int.test.ts`'s `seedMembership(…, "invited")` does the same;
    - the tests in `sessions.int.test.ts` that suspend a tenant's only admin (around lines 386 and 529) seed a second active admin first.

##### 6. `services/api/src/testing/fakes.ts` (Modify)

- **Type / Scope:** the shared test fakes.
- **Proposed changes:**
  - `FakeDb` gains the new `Db` methods. Its `tx` accepts the `tenant-people.ts` queries through a programmable table of answers per function, instead of SQL matching.
  - A `FakeBroker`, implementing `BrokerClient` (item 14), records its calls and returns scripted answers.
  - A `FakeKeycloak` for the invitee module's unit tests.

#### Phase 2: sites

##### 7. `services/api/src/audit/actions.ts`, `services/api/src/plugins/problem.ts` (Modify)

- **Type / Scope:** the closed audit list (§9) and problem types (§6), each added in the phase whose routes first use it.
- **Proposed changes:** all actions are on the tenant chain unless stated. Every `details` object is closed, with IDs and fixed values only.
  - **Site actions** (`site` target): `sites.site.created`, `sites.site.updated` and `sites.site.deleted`, with `{ siteId }`.
  - **Invitation actions** (`membership` target):
    - `users.invitation.created`, `users.invitation.reissued`, `users.invitation.expired` and `users.invitation.code_voided`, with `{ invitationId, roles, siteIds }`;
    - `users.invitation.discarded`, with `{ subjectHash }`.
  - **Membership actions** (`membership` target): `users.membership.activated`, `users.membership.suspended`, `users.membership.reactivated` and `users.membership.removed`, with `{ personId, roles?, siteIds? }`.
  - **Grant actions:**
    - `users.role_grant.revoked` (`role_grant` target), with `{ personId, role, siteId }`;
    - `users.role_grant.granted` widens from the fixed `tenant_admin` to any role with an optional `siteId`.
  - **`users.org_membership.removed`** (`person` target), with `{ subjectHash }`.
  - **`platform.tenant.email_domains_set`** (platform chain, `tenant` target), with `{ command, domainCount }`.
  - **`Command` union:** gains `"tenant:set-email-domains"`.
  - **New `ProblemSlug` entries:**
    - `last-admin`, `site-in-use`, `name-taken`, `already-member`, `member-suspended`, `pending-elsewhere`, `invitation-limit` and `invitation-in-progress` (409);
    - `invite-needs-admin`, `email-domain-not-allowed` and `not-on-self` (403).
  - **Error mapping:** P0001 with the hint `humanagi:last-admin` maps to `last-admin`, and `LockPoolBusy` maps to 503.

##### 8. `services/api/test/db/support/audit-drivers.ts`, `services/api/test/db/audit-coverage.int.test.ts` (Modify)

- **Type / Scope:** audit coverage.
- **Proposed changes:**
  - **New harness methods:** `DriverHarness` gains `session(role, siteId?)`, which returns a cookie from `test/support/sessions.ts`, and `broker`, an in-process broker (item 17).
  - **Drivers:** one per new state-changing route (13 routes), each added in the phase of its route.

##### 9. `services/api/src/routes/sites.ts`, `services/api/src/routes/sites.test.ts` (Create); `services/api/src/server.ts` (Modify)

- **Type / Scope:** routes (§6), with the contracts above.
- **Proposed changes:**
  - **`GET /v1/sites`:** a tenant-wide grant sees all sites, others see the sites of their grants.
  - **`POST`, `PATCH` and `DELETE`.**
  - **Timezone:** checked against `Intl.supportedValuesOf("timeZone")`.
  - **Errors:** `name-taken` from the unique key (23505), and `site-in-use` from the RESTRICT key (23503).
  - **`server.ts`:** registers the route, and `ServerOptions` gains the `Db` additions.
  - **Unit tests:** over `FakeDb`.

##### 10. `services/api/test/users/sites.int.test.ts` (Create); `services/api/test/auth/sessions.int.test.ts` (Modify)

- **Type / Scope:** integration tests with real sessions.
- **Proposed changes:**
  - create, edit and delete, with their refusals and audit rows;
  - the permission matrix in `sessions.int.test.ts` gains every new route as each phase adds it, and a persona: a site manager of another site.

#### Phase 3: grants, suspend and the last tenant admin

##### 11. `services/api/src/routes/people.ts`, `services/api/src/routes/site-people.ts`, `services/api/src/routes/people.test.ts`, `services/api/src/routes/site-people.test.ts` (Create)

- **Type / Scope:** routes (§5, §6).
- **Proposed changes:**
  - `GET /v1/people`, and `GET /v1/sites/:siteId/people` through `visibleGrants`.
  - Grant and revoke on both levels. A `tenant_admin` grant with a site answers 400, and an all-sites grant on a site route answers 403 `forbidden`.
  - Suspend and reactivate, with `not-on-self`. Suspend also calls `app.session_delete_for_member`.

##### 12. `services/api/test/users/grants.int.test.ts` (Create)

- **Type / Scope:** integration tests.
- **Proposed changes:**
  - delegation refusals per role;
  - two tenant admins demoting each other in parallel, exactly one getting `last-admin`;
  - suspension refusing the next request and ending sessions;
  - another tenant untouched.

#### Phase 4: the provisioning broker

##### 13. The invitee module and the realm spec

Files:
- Create:
  - `services/api/src/provision/invitee.ts`;
  - `services/api/src/provision/invitee.test.ts`.
- Modify:
  - `services/api/src/provision/credential.ts`;
  - `services/api/src/provision/credential.test.ts`;
  - `services/api/src/keycloak/realm/spec.ts`;
  - `services/api/src/keycloak/realm/realm.test.ts`.

- **Type / Scope:** the Keycloak steps of an invitation (§3).
- **Proposed changes:**
  - **The verbs:** `ensureInvitee`, `reissueCode`, `leaveOrganization`, `discardInvitee`, `taggedAccounts` and `orgMembers`, over `KeycloakAdmin`, as in §3's verb table:
    - "owned" and "unused" as defined in Terms and references;
    - an exact, lower-cased email lookup;
    - the answer carries Keycloak's stored name and email.
  - **`setInviteeCode(kc, userId, admin)` in `invitee.ts`** is the only writer of `humanagi.code_set_at`:
    - it calls `setOneTimeCode`;
    - it reads the password credential's `createdDate`;
    - it writes the attribute with a get-then-put that keeps the user's other attributes.
  - **`setOneTimeCode`** takes whether to add `CONFIGURE_TOTP`.
  - **The realm spec:** the user-profile `email` and `humanagi.code_set_at` attributes become editable by admins only.

##### 14. The broker server, its client and the provisioning commands

Files:
- Create:
  - `services/api/src/provision/broker.ts`;
  - `services/api/src/provision/broker-client.ts`;
  - `services/api/src/provision/broker.test.ts`.
- Modify:
  - `services/api/src/provision/service.ts`;
  - `services/api/src/provision/cli.ts`;
  - `services/api/src/db/platform.ts`;
  - the root `package.json`.

- **Type / Scope:** the broker and `tenant:create`.
- **Proposed changes:**
  - **`broker.ts`:**
    - a Fastify server on port 8445 with TLS 1.3, `requestCert: true` and `rejectUnauthorized: true`;
    - it accepts only a client certificate with SAN `DNS:api` and `clientAuth` usage;
    - it serves the six verbs with JSON schemas;
    - its logger uses `withExactRedaction` (`packages/shared/src/logger.ts`) for `code`;
    - a plain-HTTP `GET /health` listens on `127.0.0.1:8446` only, for the container's health check.
  - **`broker-client.ts`:**
    - exports the `BrokerClient` interface, used by the routes and the repair step;
    - an mTLS implementation uses an undici agent with the API's client certificate and a 10 s timeout;
    - `inProcessBroker(kc)` calls the invitee module directly, for integration tests.
  - **`service.ts`:**
    - `createTenant` gains `emailDomains: string[]`;
    - the first admin's email must be inside those domains, otherwise `ProvisionRefused`;
    - it calls `ensureInvitee({ admin: true, allowNew: true, allowExisting: false })`; `existing` and `pending-elsewhere` raise `ProvisionRefused`, with a sentence saying to invite an existing account from the console;
    - a resumed run made before F-31 is matched through the bare tenant-ID tag, which the ownership rule accepts;
    - `resetCredentials` removes `humanagi.code_set_at` with a get-then-put after `setOneTimeCode`;
    - `createSuperAdmin` never writes it.
  - **`cli.ts`:**
    - `tenant:create` requires `--email-domains`, lower-cased and validated as domain names;
    - the new `tenant:set-email-domains --alias <a> --email-domains <d,…>` command;
    - both write `platform.tenant.email_domains_set` through `db/platform.ts`.
  - **Root `package.json`:** gains the script for the new command.

##### 15. `services/api/src/config.ts`, `services/api/src/config.test.ts`, `services/api/src/index.ts` (Modify)

- **Type / Scope:** configuration and wiring.
- **Proposed changes:**
  - **`loadBrokerConfig`**, for the broker:
    - `KEYCLOAK_URL`;
    - `KEYCLOAK_PROVISIONER_CLIENT_SECRET`;
    - `BROKER_TLS_CERT`, `BROKER_TLS_KEY` and `BROKER_TLS_CA`.
  - **The API's config:**
    - `PROVISION_BROKER_URL`;
    - `PROVISION_BROKER_CLIENT_CERT`, `PROVISION_BROKER_CLIENT_KEY` and `PROVISION_BROKER_CA`;
    - `INVITATION_RATE_PER_PERSON_HOUR` (default 30);
    - `INVITATION_MAX_OUTSTANDING` (default 500);
    - `INVITATION_LOCK_CONNECTIONS` (default 4);
    - `USERS_REPAIR_INTERVAL_H` (default 6).
  - **`index.ts`:** builds the broker client and the lock pool, and starts the repair timer (item 23).

##### 16. The stack

Files to modify:
- `deploy/compose/docker-compose.yml`;
- `deploy/compose/docker-compose.dev.yml`;
- `deploy/compose/.env.example`;
- `deploy/compose/scripts/dev-certs.sh`;
- `deploy/compose/scripts/check-isolation.sh`.

- **Type / Scope:** the stack.
- **Proposed changes:**
  - **A new `provision` network** (`internal: true`), with `api`, `keycloak` and `provision-broker` attached.
  - **The `provision-broker` service:**
    - the api image, running `node --import tsx src/provision/broker.ts`;
    - attached to the `provision` network only;
    - its health check is `node -e` fetching `http://127.0.0.1:8446/health`;
    - `restart: unless-stopped`;
    - mounts `./certs/provision-broker`;
    - `KEYCLOAK_PROVISIONER_CLIENT_SECRET`.
  - **`api`:** the broker settings, and `./certs/api` now holds `client.pem` and `client.key` as well.
  - **`api-test`:** the provisioner secret, for the in-process broker.
  - **`dev-certs.sh`:**
    - `issue()` takes an optional key-usage argument, default `serverAuth`;
    - it issues `provision-broker` (`DNS:provision-broker`, `serverAuth`);
    - it issues `api` `client.pem` and `client.key` (`DNS:api`, `clientAuth`).
  - **`.env.example`:** lists the four new settings.
  - **`check-isolation.sh`** probes that:
    - the broker refuses a connection without a client certificate, and one with a server-only certificate;
    - no broker port is published;
    - from the broker's namespace only `keycloak` and `api` resolve, and nothing outside is reachable.

##### 17. `services/api/test/provision/broker.int.test.ts` (Create); `services/api/test/provision/provision.int.test.ts`, `apps/console/e2e/auth/global-setup.ts` (Modify)

- **Type / Scope:** integration tests against Keycloak.
- **Proposed changes:**
  - **Each verb and refusal**, through `inProcessBroker`:
    - a reissued code makes the old one fail;
    - the exact email lookup;
    - the credential's creation time changes after the person sets a password, after `resetCredentials` and after an admin reset;
    - a user's own change of email is refused.
  - **Existing `tenant:create` callers:** `provision.int.test.ts` and `global-setup.ts` (lines 39 and 53) pass `--email-domains`, and the F-04 tests still pass.

#### Phase 5: invitations for new people and activation

##### 18. `services/api/src/audit/outside-effect.ts`, `services/api/src/audit/outside-effect.test.ts` (Modify)

- **Type / Scope:** the outside-effect helper (F-05).
- **Proposed changes:** an optional fifth argument `{ refused?(result): boolean, complete?(q, result): Promise<void> }`. Existing callers are unchanged.
  - **`refused`:** when it returns true, the outcome is `failed` and the result is returned to the caller.
  - **`complete`:** runs inside transaction 2, before the `succeeded` row, so step 3's writes and the outcome commit together. When `complete` is given and the outcome cannot be recorded after the three attempts, the helper throws `OutcomeUnrecorded`, which maps to 503. The console's Retry, with the same `invitationId`, then reissues.

##### 19. `services/api/src/routes/invitations.ts`, `services/api/src/routes/invitations.test.ts` (Create); `services/api/src/users/invitation-limit.ts` (Create)

- **Type / Scope:** routes (§4).
- **Proposed changes:**
  - **The route sequence:** `POST /v1/invitations` and `POST /v1/sites/:siteId/invitations` run in this order:
    1. `db.withEmailLock` (`busy` answers 409 `invitation-in-progress`);
    2. `platformGrantForEmail`;
    3. the step 1 tenant transaction, through `request.tenantTx`, where the early exits answer without any `requested` row;
    4. `runOutsideEffect`, with `call` = broker `ensureInvitee`, `refused` = `not-found`, `existing` on the site route, or `pending-elsewhere`, and `complete` = step 3;
    5. `upsertPerson` before the outcome transaction.
  - **Domain match:** `url.domainToASCII` on the lower-cased domain with any trailing dot removed, then an exact match.
  - **The answer:** `Cache-Control: no-store`, and the link carries `step_up=1` only for a `tenant_admin` grant.
  - **Logs:** the route's logger redacts `code` with `withExactRedaction`.
  - **`invitation-limit.ts`:** one in-memory counter per person ID, shared by the four invitation and reissue routes and checked after authentication. Over the limit it throws `RateLimitedError`.

##### 20. `services/api/src/auth/session.ts`, `services/api/src/auth/outcome.ts`, `services/api/src/auth/flow.test.ts`, `services/api/src/auth/outcome.test.ts`; `packages/shared/src/access/sign-in-outcomes.ts`, `packages/shared/src/access/access.test.ts`; `services/api/src/audit/no-audit-routes.ts` (Modify)

- **Type / Scope:** sign-in (§7).
- **Proposed changes:**
  - **Reads:** `sessionFromTokens` reads the membership's status and `invited_until`, and the person's grants directly from `role_grants`.
  - **The new refusal:** the `invitation_expired` row.
  - **Activation** happens inside `createSession`, which both the callback (through `sessionFromTokens`) and the step-up path call. It runs a tenant transaction with the `person` actor that sets the membership `active`, clears `invitation_id` and `invited_until`, and appends `users.membership.activated`.
  - **`SIGN_IN_REFUSALS`:** gains `invitation_expired`.
  - **The callback:** its `NO_AUDIT_ROUTES` reason is extended (§7).

##### 21. `services/api/test/users/invitations.int.test.ts` (Create); `services/api/test/support/sessions.ts` (Modify)

- **Type / Scope:** integration tests.
- **Proposed changes:**
  - **The sign-in test procedure:**
    1. invite through the route;
    2. take the returned subject;
    3. complete the code step as Keycloak would, with the Admin API: a non-temporary password, then the required actions cleared;
    4. sign in through `humanagi-test` and `sessionFromTokens`.
  - Step 3 makes the account used, so reissue tests use accounts that never sign in.
  - `sessions.ts` gains `completeCodeStep(admin, userId)`, and its step-up path goes through `createSession`, so admin invitees are activated the same way.
  - **Cases:**
    - activation and its audit row;
    - expiry with an injected clock;
    - an interrupted invitation retried with the same ID;
    - a retry after a lost answer handled as a reissue that keeps the ID;
    - two concurrent invitations of one email;
    - the domain matching cases;
    - a site manager's invitation limited to basic roles on their site;
    - a super admin's email refused.

#### Phase 6: existing accounts, inviting again, reissue and the rate limit

##### 22. `services/api/src/routes/invitations.ts`, `services/api/src/routes/invitations.test.ts`, `services/api/test/users/invitations.int.test.ts` (Modify)

- **Type / Scope:** routes and tests.
- **Proposed changes:**
  - **The invitation routes:** `allowExisting` on the tenant-admin route; `invite-needs-admin` on the site route; `pending-elsewhere`; an existing member granted from the site route.
  - **The reissue routes** (both levels): under the email lock; the site route checks `canReissueAtSite`; `invited_by` is set to the reissuer and `code_voided_at` is cleared. A code is set only for an unused owned account; for a used account the answer carries `codeWithheld: "used"`.
  - **The rate limit and the cap:** `invitation-limit`.
  - **Tests:**
    - an integrator in another tenant invited by a tenant admin and activated on their next sign-in, with the other tenant untouched;
    - a site manager refused an existing account;
    - a reissue invalidating the old code of an unused account;
    - CUJ 4b;
    - remove then invite never setting a code on a used account;
    - the three-step takeover refused;
    - the limit shared across the four routes;
    - the cap.

#### Phase 7: the repair step

##### 23. The repair step

Files:
- Create:
  - `services/api/src/users/repair.ts`;
  - `services/api/src/users/repair.test.ts`;
  - `services/api/test/users/repair.int.test.ts`.
- Modify: `services/api/src/index.ts`.

- **Type / Scope:** the repair step (§8).
- **Proposed changes:**
  - **`startRepair({ db, broker, logger, intervalMs, now })`:** a timer like the sweeper's, using `withExclusiveRun("humanagi.users.repair", …)`.
  - **The steps:** §8's steps 1 to 4, with each candidate tried under `withEmailLock` and skipped when the lock is busy. Each step's audit actions are as in item 7. `used` is final in step 1.
  - **`index.ts`:** starts the repair timer and stops it on shutdown.
  - **Tests**, the §11 repair list:
    - discard after the grace period and not before;
    - an organization membership with no membership row removed;
    - a busy email lock skipped;
    - void, then retry after a failure, then void again after a reissue expires;
    - an expired invitation of a used account marked once;
    - five concurrent invitations with a lock pool of four, the fifth answering 503 while sign-in still works;
    - deletion after 30 days with an injected clock;
    - two API processes running one pass.

#### Phase 8: remove and cancel

##### 24. `services/api/src/routes/people.ts`, `services/api/src/routes/people.test.ts` (Modify); `services/api/test/users/remove.int.test.ts` (Create)

- **Type / Scope:** removal (§4).
- **Proposed changes:** `DELETE /v1/people/:personId` in §4's order:
  1. Read the person's email in a tenant transaction through `memberById`.
  2. Take the email lock.
  3. In a tenant transaction: delete the membership, call `app.session_delete_for_member`, and queue `users.membership.removed` `requested`. The last-admin trigger checks the commit, and `not-on-self` applies.
  4. Call broker `member.leave`, plus `invitee.discard` for a still-invited membership with `account_created`.
  5. Write the outcome.
- **Tests:** removal ends sessions and leaves the person's other tenant and their used Keycloak account untouched; a broker failure leaves no access, and the repair step finishes the Keycloak part.

#### Phase 9: the console pages

##### 25. `apps/console/src/features.ts`, `apps/console/src/features.test.ts`, `apps/console/src/dev/preview-features.ts`, `apps/console/src/dev/preview-pages.tsx` (Modify)

- **Type / Scope:** registration.
- **Proposed changes:** the Sites and Users descriptors move to `productionFeatures` with real pages; the pinned list is updated; the previews keep only Tenants (F-39).

##### 26. The console pages

Files to create:
- `apps/console/src/pages/sites/`: `SitesPage.tsx`, `SiteDialog.tsx`, `SitesPage.test.tsx`.
- `apps/console/src/pages/users/`:
  - `UsersPage.tsx`, `InviteDialog.tsx`, `GrantDialog.tsx`, `PersonActions.tsx`;
  - `UsersPage.test.tsx`, `InviteDialog.test.tsx`.

- **Type / Scope:** pages (§10).
- **Proposed changes:**
  - **Data:** TanStack Query and `apiFetch`, with the contracts above. A site manager's list is merged from their sites' lists.
  - **Actions:** shown by capability and the delegation module.
  - **Invitations:** the shown-once code; Retry and Reissue, with the "already chose a password" sentence for `codeWithheld: "used"`.
  - **People:** the inviter and "joined with a code"; the confirmation before granting `tenant_admin` to someone who joined with a code; the sentence for `email-domain-not-allowed`.
  - **Tests:** component tests per role in both themes.

##### 27. `apps/console/src/shell/api.ts`, `apps/console/src/shell/api.test.tsx`, `apps/console/src/shell/states/states.tsx` (Modify)

- **Type / Scope:** shell.
- **Proposed changes:** a `forbidden` answer refreshes `/v1/me`; the `invitation_expired` sentence is added. The `code_expired` sentence is unchanged.

##### 28. `apps/console/e2e/shell/users.spec.ts`, `apps/console/e2e/shell/sites.spec.ts` (Create); `apps/console/e2e/image/csp.spec.ts` (Modify)

- **Type / Scope:** stubbed end-to-end tests in both themes with axe.
- **Proposed changes:** the pages' flows by role; the image CSP test hovers a nav tooltip (§11).

#### Phase 10: the stack journey and the documents

##### 29. `apps/console/e2e/auth/onboarding.spec.ts` (Create); `apps/console/e2e/auth/stack.ts` (Modify)

- **Type / Scope:** the journey of Goal 9 against the dev stack, with the real Keycloak code step in the browser and the code masked in traces.

##### 30. The ADRs

Files to modify:
- `docs/adr/0032-mfa-step-up-for-admin-roles.md`;
- `docs/adr/0033-invitations-temporary-password-and-code.md`;
- `docs/adr/0034-tenant-provisioning-keycloak-postgresql.md`;
- `docs/adr/0036-keycloak-realm-provisioning-script.md`;
- `docs/adr/0037-database-roles-and-tenant-context.md`;
- `docs/adr/README.md`.

- **Type / Scope:** ADRs (§12).
- **Proposed changes:** as in §12's table.

##### 31. The other documents

Files to modify:
- `CLAUDE.md`;
- `docs/architecture/architecture-design.md`;
- `docs/backlog.md`;
- `docs/designs/README.md`;
- `services/api/README.md`;
- `apps/console/README.md`;
- `deploy/humanagi-cli/README.md`.

- **Type / Scope:** documents (§12).
- **Proposed changes:** as in §12's table. `pnpm check:docs` passes. The author makes the same edits by hand in the claude.ai original of the architecture document.

### Verification Plan

*   **The phase gate** (Build order) after every phase.
*   **Unit tests:**
    - the delegation table;
    - the routes over `FakeDb` and `FakeBroker`;
    - the invitee module over `FakeKeycloak`;
    - `runOutsideEffect`'s new hooks;
    - the console pages.
*   **Database and integration** (`pnpm test:db`):
    - functions, grants, the key and the trigger;
    - every route with real sessions, the permission matrix and audit coverage;
    - the broker verbs against Keycloak;
    - the repair step.
*   **End-to-end:** the shell and image projects, and `pnpm test:stack` with the onboarding journey.
*   **Isolation:** `check-isolation.sh` with the broker probes.
*   **Contract:** the OpenAPI snapshot and `oasdiff breaking`.

### Unverified assumptions

*   **[⏳ ACK]** Setting a new temporary password replaces the previous one, so a reissued code invalidates the old (item 17).
*   **[⏳ ACK]** Keycloak's `GET users?email=<e>&exact=true` finds a user by email exactly. Storing a password gives the password credential a new creation time even though Keycloak keeps its ID, so `humanagi.code_set_at` reliably marks an account never used. Both are checked on the pinned 26.8.2 (item 17).
*   **[⏳ ACK]** F-03's generated constraint name is `role_grants_tenant_id_site_id_fkey` (item 3's migration names it, and fails loudly if it differs).
*   **[⏳ ACK]** The deferred trigger, as `SECURITY INVOKER` in the tenant transaction, sees at commit every committed and own row of the current tenant under row-level security, which is all it counts (item 5).
*   **[⏳ ACK]** The Admin API can complete a code step (a non-temporary password, then the required actions cleared) so that `humanagi-test`'s password grant succeeds (item 21).

### Build notes

#### Phase 1: policy core (2026-12-16)

- **Built:** items 1–6. The capabilities and delegation module are in `packages/shared`. The migration is `20261215100000_users_sites.sql`. `Db` gains `platformGrantForEmail`, `repairTenants` and `withEmailLock`; `withEmailLock` runs on a lazily created lock pool. Also new: `LockPoolBusy`, `isLastAdminError`, `src/db/tenant-people.ts` and the `FakeDb` extensions.
- **Migration, forced row-level security:** validating the new foreign keys reads tenant rows as the owner, and forced row-level security refuses that without a tenant. The migration lifts `FORCE` on `memberships`, `role_grants` and `sites` for its structural statements and restores it before the functions, all in its one transaction. The catalog test confirms that `FORCE` is set again.
- **Migration, the invitation CHECK:** it is `NOT VALID`, so dev rows written before F-31 are not checked; every new row is.
- **The trigger:**
  - A membership `UPDATE` counts only when the person holds an all-sites `tenant_admin` grant.
  - A membership `DELETE` is checked through the grant trigger, since the grants cascade.
  - Without this, suspending an operator in a tenant that had no admin, as in the F-03 seed, would have been refused.
- **Problem types:** all of them are added in phase 1, with their mappings: `last-admin` (P0001 with the hint `humanagi:last-admin`), and `LockPoolBusy` to 503 with `Retry-After: 5`. The plan had them arriving with each phase.
- **Contract change:** `Person.invitedBy.name` may be null when the inviter is no longer a member. The route contracts above are updated.
- **Deferred:** `FakeBroker` and `FakeKeycloak` (item 6) arrive in phase 4, together with the `BrokerClient` interface they implement.
- **Existing tests changed:**
  - The console's `registry.test.ts` expects the new capabilities.
  - `sessions.int.test.ts` seeds a second admin before suspending one.
  - The membership fixtures write the invitation columns for `invited` rows.
- **Gate:**
  - Passed: lint, typecheck, `pnpm test`, `pnpm test:db` (210 tests), the shell end-to-end tests, `check:docs`, `check:workspaces`, both migration checks and `check-isolation.sh`.
  - Not run locally: the image end-to-end project, which needs the production console image. Phase 1 changes no console runtime code; CI runs it.

#### Phase 2: sites (2026-12-16)

- **Built:** items 7–10.
  - `src/routes/sites.ts` and `src/routes/schemas.ts`, the schemas shared by the F-31 routes.
  - Every F-31 audit action and the `Command` addition (item 7), added in this phase. Details use snake_case keys, like F-04's.
  - Site drivers in `audit-drivers.ts`.
  - The permission matrix gains the site routes and an `otherSiteManager` persona. It now substitutes route parameters and sends a body per route.
- **New in tests:**
  - `test/users/harness.ts` (beyond the plan) is the integration harness for phases 2–8. It writes session rows directly, as the audit drivers do. Real sign-in stays covered by `sessions.int.test.ts`.
  - `fakeTenantSession` in `fakes.ts` is the unit-test equivalent.
- **Request schemas:** a nullable field lists `Null` first. Fastify's validator coerces types and would otherwise turn `null` into `""`, as the integration test caught for `address`. `SiteIdOrAll` follows the same rule.
- **`GET /v1/sites`:** it declares no capability. Every tenant member lists the sites their grants cover; a member with an all-sites grant lists every site.
- **Refusals:** an invalid IANA time zone or cursor answers 400 `validation`.
- **Gate:**
  - Passed: lint, typecheck, `pnpm test` (265 API tests), `pnpm test:db` (214), the shell end-to-end tests, the docs and migration checks, and isolation.
  - The OpenAPI snapshot was updated by `openapi:update` and is additive only. `oasdiff` is not installed locally; CI runs it.

#### Phase 3: grants, suspend and the last tenant admin (2026-12-16)

- **Built:** items 11–12.
  - `src/routes/people.ts`: the tenant level, and the helpers `grantToMember`, `revokeGrant`, `grantById` and `personResponse` shared with the site level.
  - `src/routes/site-people.ts`.
  - `src/routes/people.test.ts` covers both levels (the plan named two unit-test files).
  - `test/users/grants.int.test.ts`.
  - Audit drivers for the six new state-changing routes.
  - The permission matrix gains all eight routes, on a target member with all-sites and site grants.
- **Suspend and reactivate:**
  - Both answer the person and are idempotent: a member already in the target state answers 200 with no audit row.
  - For an `invited` membership they answer 400 `bad-request` ("cancel it instead"); the plan named no problem type for this.
- **Grants:**
  - An identical grant answers 200 with no audit row.
  - A grant on a site outside the tenant answers 404.
  - An all-sites grant revoked through a site route answers 403 `forbidden`.
- **Two admins demoting each other** (`grants.int.test.ts`): the loser answers either 409 `last-admin`, from the trigger at commit, or 403, when the winner committed before the loser's capability check. Either way, exactly one admin remains.
- **Gate:**
  - Passed: lint, typecheck, `pnpm test` (274 API tests), `pnpm test:db` (221), the shell end-to-end tests, the docs and migration checks, and isolation.
  - OpenAPI snapshot: additive only (1,367 lines added, none removed).

#### Phase 4: the provisioning broker (2026-12-17)

- **Built:** items 13–17.
  - The invitee module: six verbs, the ownership rule and `setInviteeCode`.
  - The realm profile: `email` and `humanagi.code_set_at` editable by admins only.
  - `broker.ts`: Fastify, mutual TLS 1.3, verbs at `POST /v1/<verb>`, and a health endpoint on 127.0.0.1:8446.
  - `broker-client.ts`: the `BrokerClient` interface, the mTLS client and `inProcessBroker`.
  - `tenant:create` moved onto `ensureInvitee` with `--email-domains`, plus `tenant:set-email-domains`.
  - The `provision-broker` container on its own `provision` network, the certificates, `.env.example`, and the isolation probes.
  - `FakeKeycloak` and `FakeBroker` (item 6, deferred from phase 1).
  - `src/users/domains.ts`: the matching rule, shared with phase 5.
- **Keycloak 26.8.2, checked on the stack** (the plan's acknowledged assumptions):
  - A reissued code replaces the old one.
  - The email lookup is exact.
  - An admin's password write gives the credential a new creation time.
  - The right temporary code gives the password grant "Account is not fully set up"; a wrong one gives "Invalid user credentials".
  - A non-temporary password set by an admin clears `UPDATE_PASSWORD`.
  - Two failed password grants within a second trip the brute-force check, after which even the right password reads as invalid. Tests make at most one failed attempt.
- **`tenant:create` behaviour:**
  - It refuses any existing account, including one it created whose admin has since set a password: the operator runs `person:reset-credentials`, so a used account never gets a printed code.
  - The first admin's email must be in `--email-domains`.
  - Setting or changing the domains writes `platform.tenant.email_domains_set`, and both commands print a reminder to list only domains the customer owns.
- **Stack details:**
  - `provision-broker` declares the api image's build section, so Compose never tries to pull `humanagi/api`.
  - The isolation probes test client certificates with `node` inside `api`, which holds them, instead of the curl container.
  - The stack end-to-end setup adds a synthetic "keeper" admin before suspending the second tenant's only admin, because the last-admin trigger refuses that.
  - Run the stack end-to-end tests locally with `STACK_TRUST_ANY_CERT=1`.
- **Wiring:** the API now loads the broker settings and sizes the lock pool. The broker client is wired into routes in phase 5.
- **Gate:**
  - Passed: lint, typecheck, `pnpm test` (301 API tests), `pnpm test:db` (228), the shell end-to-end tests, `pnpm test:stack` (21), `check-isolation.sh` with the broker probes, and the docs and migration checks.
  - The OpenAPI snapshot is unchanged; this phase adds no route.

#### Phase 5: invitations for new people and activation (2026-12-17)

- **Built:** items 18–21, plus the route code of item 22.
  - `src/routes/invitations.ts` holds all four invitation and reissue routes; one flow serves invite, invite again, retry and reissue.
  - The existing-account path.
  - `src/users/invitation-limit.ts`.
  - The broker client wired into the server: the `users` server option, `NO_BROKER` (which answers 503) for servers built without a broker, and `createBrokerClient` in `index.ts`.
  - Phase 6 therefore holds the tests of item 22 only.
- **New migration** (beyond the plan): `20261217100000_tenant_org.sql` adds `app.tenant_org_id()`, a tenant-scoped definer function. The broker needs the tenant's Keycloak organization, and a tenant transaction could not read it.
- **`runOutsideEffect` hooks:** `refused` and `complete`, as planned. With `complete`, an unrecorded outcome throws `OutcomeUnrecorded`.
- **New error mappings:**
  - `BrokerUnavailable` and `OutcomeUnrecorded` answer 503 with `Retry-After`.
  - `InviteeRefused` answers 400.
  - `RateLimitedError` sets `Retry-After` itself when no plugin has set it.
  - A super admin's email answers 403 `forbidden`.
- **Sign-in:**
  - It reads grants from `role_grants`.
  - An invited membership signs in until `invited_until`; after that it is refused with `invitation_expired`.
  - Activation happens in `createSession`, through the pending session's `activateInvitation`, in an audited tenant transaction.
  - The console has the new refusal sentence.
- **A lock counts as a change:** `FOR UPDATE` inside a transaction without an audit entry is refused by the audited-transaction check. Lookup transactions therefore read without a lock (`membershipById`), and the lock is taken in the outcome transaction, which writes the audit row.
- **Tests:**
  - The expiry tests move `invited_until` into the past in the database, because moving the clock would also expire the ID token.
  - The integration harness prints server errors to stderr.
  - The audit-coverage server uses `FakeBroker`, and seeded tenant A gets the email domain `example.test`.
- **Gate:**
  - Passed: lint, typecheck, `pnpm test` (323 API tests), `pnpm test:db` (241), the shell end-to-end tests, `pnpm test:stack` (21), isolation, and the docs and migration checks.
  - OpenAPI snapshot: additive only (626 lines added).

#### Phase 6: existing accounts, inviting again, reissue and the rate limit (2026-12-17)

- **What phase 5 already covered:** the routes of item 22 were built in phase 5, and its integration tests already cover:
  - the integrator from another tenant;
  - a site manager refused an existing account;
  - reissue invalidating an unused account's code;
  - CUJ 4b;
  - the three-step takeover;
  - the cap.
- **Added:** a unit test that the per-person limit is shared by the invitation and reissue routes.
- **Moved:** "remove, then invite, never sets a code on a used account" needs the removal route, so it is tested in phase 8.
- **Gate:** lint, typecheck and `pnpm test` (324 API tests). No integration, stack or contract surface changed since phase 5's full gate.

#### Phase 7: the repair step (2026-12-17)

- **Built:** item 23.
  - `src/users/repair.ts` (`createRepair`, `startRepair`) runs §8's steps 1–4, each candidate under its email lock, skipping busy ones.
  - Step 1's re-read is in the `requested` transaction; it skips an invitation that changed.
  - The pass runs under `withExclusiveRun("humanagi.users.repair")`.
  - `index.ts` starts the timer every `USERS_REPAIR_INTERVAL_H` hours and stops it on shutdown.
  - `ExpiredInvitation` now carries the email, for the lock key.
  - `FakeDb` gains `repairTenants` and `withExclusiveRun`.
- **Counted, not repaired:** used accounts without a membership (`usedLeftovers`), and membership rows whose person is not in the organization (`missingFromOrganization`).
- **Failures:**
  - A failure on one candidate is counted, logged, and retried on the next pass.
  - A failure in one tenant is logged; the pass goes on with the next tenant.
- **Tests:** `test/users/repair.int.test.ts` covers §11's repair list:
  - void, then retry after a failure, then void again after a reissue expires;
  - a used account marked once;
  - a busy email lock skipped;
  - the 30-day deletion;
  - an account discarded after the grace period;
  - an organization leftover removed, and the opposite counted;
  - one pass at a time;
  - the lock pool answering 503 beyond its connections while `GET /v1/sites` still works.
- **Gate:** passed lint, typecheck, `pnpm test` (326 API tests), `pnpm test:db` (249), the shell end-to-end tests, isolation, and the docs and migration checks.

#### Phase 8: remove and cancel (2026-12-17)

- **Built:** item 24.
  - `DELETE /v1/people/:personId` in `people.ts`.
  - `peopleRoutes` now takes `db`, `broker` and `logger`.
- **Order of a removal:**
  1. Read the member (the email for its lock).
  2. Take the email lock.
  3. In the `requested` transaction: delete the membership (its grants cascade) and call `session_delete_for_member`.
  4. Broker `leaveOrganization`, plus `discardInvitee` for an invitation whose account the tenant created.
  5. Write the outcome.
- **Keycloak failures:** a failure in step 4 is caught and recorded as `failed` through the `refused` hook, and the route answers 204. The repair step's step 4 then finishes the organization part, as the integration test shows.
- **No last-admin test through this route:** only a tenant admin may remove, and nobody removes themselves, so a removal through it can never leave the tenant without an active admin. The trigger's own tests (phase 1) cover the database rule.
- **Tests:**
  - The permission matrix runs the removal of its target after every other route but logout.
  - The audit driver removes a fresh invitee, so later drivers keep their people.
  - `remove.int.test.ts` covers:
    - removal ending sessions, leaving the person's other tenant and their used account untouched;
    - Keycloak down;
    - cancelling an invitation deleting the unused account;
    - remove, then invite again, setting no code on the used account (moved from phase 6).
- **Gate:**
  - Passed: lint, typecheck, `pnpm test` (330 API tests), `pnpm test:db` (255), the shell end-to-end tests, isolation, and the docs and migration checks.
  - OpenAPI snapshot: additive only (26 lines).

#### Phase 9: the console pages (2026-12-17)

- **Built:** items 25–28.
  - Sites and Users move to `productionFeatures`; the previews keep only Tenants.
  - `src/pages/people-api.ts`: the typed client, `ApiError`, one sentence per refusal (`refusalText`), and `refreshOnForbidden`.
  - The Sites page and `SiteDialog`.
  - The Users page with `InviteDialog`, `GrantDialog`, `PersonActions` and `InvitationResult`.
- **Contract addition** (additive): `Person.membershipId`. The reissue route needs it, and the plan's Person shape lacked it.
- **Deviations from the plan:**
  - Item 27's "a `forbidden` answer refreshes `/v1/me`" lives in the pages (`refreshOnForbidden` invalidates the `me` query), not in `apiFetch`.
  - A site manager's list is each managed site's list, merged by person (`mergePeople`).
  - An invitation past `invitedUntil` shows as Expired.
- **Retry:** the invitation ID is kept across a Retry after a 503 and renewed after a refusal.
- **Tests:**
  - Component tests for both pages by role in both themes.
  - Stubbed end-to-end specs `sites.spec.ts` and `users.spec.ts`, with axe in both themes.
  - The image CSP spec hovers a collapsed-nav tooltip. It counts the label, because the popup has no tooltip role.
- **Existing specs changed:**
  - The keyboard, theme, states and first-load specs now use the operator persona: a tenant admin's landing page is now Sites, not Start.
  - `expectAccessible` waits for running animations, such as a dialog fading in, and names the elements it flags.
  - The shell tests use `productionFeatures` plus `previewFeatures`.
- **Gate:**
  - Passed: lint, typecheck, `pnpm test`, the console component tests (60), `pnpm test:db` (255), the shell end-to-end tests (35), the image project (9), the bundle budget, isolation, and the docs and migration checks.
  - The image project must run on a user-defined Docker network, as CI's does; on the default bridge, Nginx's lookup of `api` hangs `api-down.spec.ts`.
  - OpenAPI snapshot: additive only.

#### Phase 10: the stack journey and the documents (2026-12-17)

- **Built:** items 29–31.
  - `e2e/auth/onboarding.spec.ts`: Goal 9's journey on the dev stack, through the console and Keycloak's real pages. It records no trace, screenshot or video, so the codes it reads never reach disk.
  - ADR-0033 written in full and Accepted.
  - Dated F-31 sections in ADR-0032, ADR-0034 (the amendment), ADR-0036 and ADR-0037; the ADR index updated.
  - CLAUDE.md and the architecture document updated together: the container table, the firewall table (architecture document), the Membership and Tenant rows, the roles table, and D-33 in the decision log.
  - The backlog: F-31's lines; F-39, F-40 and F-29 follow-ups.
  - The operator guide, and the API and console READMEs.
- **Journey deviation:** the site manager is invited with "All sites", because the invite form's sites field starts at "all". They then invite the operator onto one named site, through the site picker the site manager's form shows.
- **Manual step for the author:** copy the architecture document's edits (F-04, F-05 and F-31) into its claude.ai original.
- **Status:** F-31 was marked `done` once CI was green.
- **Gate:** passed lint, typecheck, `pnpm test`, `pnpm test:stack` (22, including the onboarding journey), `check:docs`, `check:workspaces` and both migration checks.

--------------------------------------------------------------------------------

*Drafted with EGM*

## Drift report (2026-12-16)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `9a1fe75`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Fixed in code:** the invitation routes' logger now redacts `code` by exact key (`invitationLog` in `src/routes/invitations.ts`, with a unit test), as the plan for `routes/invitations.ts` says.
- **Corrected:**
  - **Settings.** The broker and the API read their TLS files from `TLS_DIR` (`tls.pem`, `tls.key` and `ca.pem` for the broker; `client.pem`, `client.key` and the CA for the API's client), and the broker reaches Keycloak at `OIDC_INTERNAL_URL`. `KEYCLOAK_URL`, `BROKER_TLS_*` and `PROVISION_BROKER_CLIENT_*` do not exist.
  - **`visibleGrants(siteId, personGrants)`** marks as `readOnly` every grant a site route cannot change: all-sites grants, and non-basic grants on the site itself.
  - **Repair-step audit rows.** `users.invitation.code_voided` and `users.invitation.expired` carry only `invitation_id`, and `users.invitation.discarded` uses a `person` target, because the account has no membership row.
  - **A third reissue answer.** Reissuing an invitation whose account this tenant did not create (`account_created = false`) does not call the broker. The answer carries neither `code` nor `codeWithheld`, and the console shows "No code needed".

## Drift report (2026-12-17)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `fabee5f`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected (Medium):** site-level capabilities can be admin-only. F-07 added `robots.enroll`, which only the tenant admin holds at site level. So `ADMIN_ONLY_CAPABILITIES.siteLevel` is `["robots.enroll"]`, and the routes under `/v1/sites/:siteId/robots/:robotId/enrollment-token` need a recent second factor. Every other site route still needs none.

  Site managers also hold `robots.manage` (F-07) and `fleet.view` (F-09). Operators, analysts and viewers hold `fleet.view`; before F-09 they held no capability. The role-to-capability source is `packages/shared/src/access/capabilities.ts`.
- **Corrected:** "only empty sites can be deleted" now also means no active robot. `robots` has a RESTRICT key to `sites`, so a site with an active robot answers `site-in-use`. A retired robot no longer points at its site (F-07 §1).

## Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. F-39 changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected: the provisioning broker.** It now holds a database login, `humanagi_provisioner` (`PROVISIONER_DB_PASSWORD`), limited to the provisioning functions, and `postgres` is on the `provision` network (F-39, ADR-0040). "No database login" and "reaches nothing but Keycloak" no longer hold.
- **Corrected: `tenant:create`'s first admin.** The first admin is invited (an `invited` membership for 7 days, through `prov_invite_tenant_admin`), not made `active`, and an existing account is accepted, inside or outside the tenant's domains, with no code for a used one (F-39 D4 and item 13).
- **Corrected: the "unused" rule.** An account that carries the platform's tag, has no password credential and no identity-provider link also counts as unused (F-39 item 25a; ADR-0033, "The 'unused' rule, widened").
- **Accepted: where the invitee's person row is written.** The invitation route writes it with `upsertPerson` inside the outcome transaction's `complete` hook, on a second pool connection, not before the transaction. The call is idempotent, so a retried outcome transaction writes the same row; the cost is one extra connection while an invitation completes.

## Drift report (2026-12-28)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `ac22266`. The text above is kept as approved.

- **Corrected: capabilities per role.** Operators hold `fleet.view`, `robots.command` (F-08) and `routes.plan` (F-16); tenant admins and site managers also hold `robots.command`, `maps.manage` (F-13) and `routes.plan` at site level. `packages/shared/src/access/capabilities.ts` stays the source. Site-level admin-only is still only `robots.enroll`, so the second-factor rule is unchanged.

## Drift report (2026-12-29)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `54c7cb0`. The text above is kept as approved.

- **Corrected: capabilities per role.** Tenant admins and site managers also hold `routes.edit` at site level (F-17a F17-D9, ADR-0059); operators do not. The console hides New route, Validate and Publish without it.
