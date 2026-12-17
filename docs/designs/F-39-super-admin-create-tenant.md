# F-39 Super admin: create tenant and first tenant admin

- **Author:** Dragan Stankovski
- **Status:** Done (built in six phases; CI green 2026-12-16)
- **Date:** 2026-12-15
- **Backlog item:** F-39 (Full), [`docs/backlog.md`](../backlog.md)
- **Implements:** UC-19 (create part) from the [architecture document](../architecture/architecture-design.md)'s use cases, and its "Tenancy, identity and roles" section; [ADR-0026](../adr/0026-keycloak-shared-realm-organizations.md), [ADR-0031](../adr/0031-platform-admin-path.md), [ADR-0034](../adr/0034-tenant-provisioning-keycloak-postgresql.md).
- **Writes:** a new ADR, "Console tenant provisioning" (ADR-0040). It supersedes the "no database login" clause of ADR-0034's F-31 amendment, and amends ADR-0031, ADR-0033 and the ADR-0037 role table.
- **Source decisions:**
  - [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md), decision 9: two entry points over one provisioning service.
  - The F-39 brainstorm with the author, 2026-12-15. Its brief is not committed; every decision it took is restated under "Decisions" and "Alternatives Considered" below.
  - This design's review (Stages 5–7, 2026-12-15).

## Terms and references

- **Decisions:** "D1"–"D6" are this document's own decisions, listed under Overview. "RFC decision n" refers to the RFC above. "Rules" are [CLAUDE.md](../../CLAUDE.md) §2's numbered rules.
- **Items:** F-04 is [Keycloak login](F-04-keycloak-login.md), which built `tenant:create`. F-05 is the [audit log](F-05-audit-log.md). F-31 is [users, roles and sites](F-31-users-roles-sites.md). F-28 (licences) and F-40 (support access) are later backlog items ([`backlog.md`](../backlog.md)).
- **Platform rows** are the rows in platform tables that no tenant owns: `tenants`, `persons`, `platform_grants` and the platform audit chain.
- **`humanagi_platform`** is the database login that only the one-shot `provision` container holds ([ADR-0031](../adr/0031-platform-admin-path.md), [ADR-0037](../adr/0037-database-roles-and-tenant-context.md)). It can write every platform table, including `platform_grants`, which makes a person a super admin.
- **The provisioning broker** (`provision-broker`, built in F-31) is a long-running process that holds the Keycloak provisioning secret. It answers only `api`'s client certificate, over mutual TLS 1.3, on its own `provision` network. Today it has no database login.
- **A definer function** is a PostgreSQL function marked `SECURITY DEFINER`. It runs with its owner's rights, so a caller who may execute it gains exactly what the function does.
- **T2** is ADR-0037's rule that `api` reaches platform tables only through narrow definer functions about the caller's own person or the current tenant.
- **Chains** are [ADR-0035](../adr/0035-audit-hash-chain.md)'s audit hash chains: one platform chain, and one per tenant. Each row holds the hash of the previous row, so a row cannot be changed or removed without breaking the chain. A row in one chain can record the sequence number of a row in another chain (a cross-anchor).
- **`runOutsideEffect`** is F-05's helper for a change outside the database, such as a Keycloak call:
  1. It commits a `requested` audit row.
  2. It makes the call.
  3. It commits a `succeeded` or `failed` row that points at the `requested` row's sequence number.

  Two optional hooks (F-31):
  - `refused(result)`: records an answered refusal as `failed`;
  - `complete(q, result)`: makes database writes in the same transaction as the `succeeded` row, so they commit together.
- **An invitation** is F-31's mechanism ([ADR-0033](../adr/0033-invitations-temporary-password-and-code.md)). It consists of:
  - a membership with status `invited` and an `invited_until` time 7 days ahead (F-31's `INVITATION_DAYS`);
  - a link that carries no secret;
  - a one-time code (a Keycloak temporary password), shown once to the person who invites.

  The membership becomes `active` at the invitee's first sign-in to the tenant. F-31's repair step removes leftovers: unused accounts tagged for the tenant without a membership, and invitations expired for 30 days.
- **Second factor / step-up** are [ADR-0032](../adr/0032-mfa-step-up-for-admin-roles.md)'s: platform routes require an authenticator code entered within `AUTH_MFA_MAX_AGE_S`.
- **Console session:** [ADR-0039](../adr/0039-console-session-backend-for-frontend.md). `api` is the console's sign-in client, and the platform keeps verified claims, never tokens.
- **Super admin** is ADR-0031's platform role. It acts on the platform only: tenants, licences, the sensor catalogue, creating tenants and inviting their admins. It has no authority inside a tenant.
- **Console registry:** F-02's `productionFeatures` lists the pages built for production. `previewFeatures` lists placeholder pages shown in development builds only. A test pins the preview list.

--------------------------------------------------------------------------------

## Overview

Today a tenant can be created only on the host, with `pnpm tenant:create`, which runs in the one-shot `provision` container. F-39 adds a **Tenants** page to the console. On it a super admin can:

- see every tenant: its name, alias, email domains, status and creation time;
- create a tenant: name, alias, email domains and the first tenant admin;
- re-invite a tenant's first admin while nobody in the tenant has signed in yet: the code was lost, the invitation expired, or the wrong person was named.

Each tenant admin is invited with F-31's mechanism. The super admin sees the link and the code once and passes them on separately. There is no application email in M1.

The page runs in `api`, which holds neither the platform database password nor the Keycloak provisioning secret, and F-39 keeps it that way. `api` asks the provisioning broker. The broker gains a new, narrow database login, `humanagi_provisioner`, which can only call the definer functions listed in §1. It cannot make a super admin, touch sessions or read tables.

The broker runs the same provisioning service code as `pnpm tenant:create`. The console request carries the super admin's identity to the audit log. `humanagi_platform` stays with the command line.

The command keeps working, with two changes:
- the first tenant admin it creates is invited, with the 7-day membership expiry, instead of being active at once, so the command and the page produce the same kind of tenant;
- it refuses to touch a tenant that is already active.

Once a tenant has an active tenant admin, F-31's guard keeps it so: the last active tenant admin cannot be suspended, demoted or removed. From then on the tenant's own admins invite everyone else (F-31). A tenant admin who has lost their password or authenticator is reset on the host with `person:reset-credentials`.

### Inherited decisions

| Decision | Source | Effect here |
| --- | --- | --- |
| Tenant creation has two entry points over one provisioning service | RFC decision 9 | The page and `tenant:create` share `service.ts` |
| The super admin acts on the platform only, with no tenant authority | ADR-0031 | Platform routes only; no tenant data is shown |
| Invitations: a link and a shown-once code, one expiry on the membership | ADR-0033 | Every tenant admin, including the first, is invited this way |
| One provisioning service, run outside `api`, which holds no provisioning secrets | ADR-0034 and its F-31 amendment | The broker runs the service; superseded in part by ADR-0040 |
| Audit hash chains, platform and per tenant, written by database functions | ADR-0035 | §5 |
| A tenant always keeps an active all-sites tenant admin once it has one (`app.guard_last_tenant_admin`) | F-31 | The platform invite applies only before anyone has signed in (D2) |
| Database roles; T2 | ADR-0037 | §1 adds `humanagi_provisioner`; T2 unchanged |
| Session claims only, never tokens | ADR-0039 | No signed tokens are passed to the broker |

### Decisions taken in this design (approved 2026-12-15)

- **D1. Rate limit.** A separate instance of F-31's in-process limiter (`createInvitationLimit`), keyed by person: `PLATFORM_ACTIONS_PER_HOUR = 20` creates and re-invites together. It responds with 429 `rate-limited` and `Retry-After`. It is a constant, not a setting, and is counted per `api` process (reset on restart). It is a guard against mistakes, not a security boundary.
- **D2. The platform invite is a re-invite of the first admin.**
  - Because no email is sent and the inviter sees the code, any platform invite could give the inviter a working tenant admin sign-in. So the super admin may invite a tenant admin only while the tenant has no active tenant admin (an all-sites `tenant_admin` grant on an `active` membership). F-31's last-admin guard (`app.guard_last_tenant_admin`) makes that state possible only before anyone has signed in.
  - Otherwise the invite is refused with `tenant-has-admins`, and the tenant's own admins invite (F-31).
  - The reason is optional. When given it is recorded on both chains. After a 504 the console fills it in.
  - An email that holds a platform grant is refused on both routes, with F-31's `forbidden` ("This person cannot be invited."), checked in `api`.
  - No cooling-off period or second approver in M1.

  The residual risk is in Risks & Mitigations.
- **D3. Tenants stuck in `provisioning`.**
  - The list shows them as "Setting up since <time>", with a "Finish setup" action. It repeats the create with the stored name, alias and domains, which are read-only, and asks for the first admin again, who is not stored before step 5.
  - There is no automatic repair sweep. The broker logs `provision.tenant_stuck` when a list finds a `provisioning` tenant older than one hour.
- **D4. An admin email that already has an account.** The create and the re-invite both accept an existing account, inside or outside the tenant's domains, as F-31 does for tenant admins. No code is issued: the person signs in with their own password, and only the link is shown. A new account must be inside the tenant's domains. ADR-0033 is amended to extend "tenant admins" to the super admin's platform action.
- **D5. A create never touches an active tenant.**
  - Create refuses with `tenant-exists` when a tenant with that alias exists and its status is not `provisioning`.
  - Resuming a `provisioning` tenant with stored domains refuses a different list with `domains-differ`; empty stored domains are filled.
  - Changing an active tenant's domains stays host-only (`tenant:set-email-domains`).
- **D6. No domain belongs to two tenants.** `prov_set_email_domains` refuses with `domain-taken` a domain that another tenant lists, for the page and the commands alike. Without this rule, a stolen account could create a tenant listing `acme.example`, create an account for `x@acme.example`, and have F-31 accept that used account into Acme later without a code. The check runs under one database-wide lock, so two creates cannot claim the same domain at once.

## The Problem

ADR-0031 limits the super admin to platform work, and creating tenants is the main platform task in M1. Today that task needs a shell on the host, the platform database password and the Keycloak provisioning secret. A person who looks after customers should not need any of these. The backlog commits F-39 to a console screen (UC-19). F-28 (licences) and F-40 (support access) build on the same page.

Five things stand in the way, and this design answers each:

1. **Where the privileged writes run.** Creating a tenant writes platform rows and opens the tenant's audit chain. `api` must not hold the password that allows this. ADR-0034 left "how the screen writes platform rows" to F-39. Handing the broker `humanagi_platform` would solve it, but that login can also write `platform_grants`. A long-running network service could then make super admins, which breaks ADR-0031's promise that this needs the host.
2. **Who the audit log says acted.** The provisioning code assumes every actor is `system`, the command line. A person cannot be recorded in `platformTx`, `PLATFORM_APPEND`, `openTenantChain`, `app.provision_tenant_admin` or the audit `command` field. A super admin's action must name the super admin. Audit rows are never migrated, so the shape chosen now is permanent.
3. **Two kinds of first admin.** F-04's `tenant:create` makes the first admin's membership active at once, with a code that expires per person. F-31 invites everyone else with an `invited` membership and a 7-day expiry. A screen that used both models would give the first admin and later admins different rules for the same role.
4. **Failure behaviour over a network hop.** The command runs to completion in one process. The page waits on `api`, which waits on the broker, which waits on Keycloak and PostgreSQL. Today the broker reports every refusal (for example "alias taken") as an outage. When `api` gives up after 10 s, the broker keeps working, so a retry can race the first attempt and silently replace the code it issued.
5. **A create is also a resume.** `tenant:create` resumes any tenant whose name and alias match, so it can rewrite an active tenant's domains and add an admin to it. On a screen reachable over the network, that is a takeover path.

## Goals

- **G1.** A super admin with a fresh second factor creates a tenant from the console: name, alias, email domains and the first tenant admin. The first admin's link and code are shown once, separately. The result matches what `pnpm tenant:create` produces.
- **G2.** A super admin re-invites the first tenant admin of a tenant where nobody has signed in yet, optionally with a reason. The list reveals one tenant fact: whether the tenant is still awaiting its first admin. No other tenant data is read.
- **G3.** A super admin sees the list of tenants with their status. A tenant left in `provisioning` by a failed attempt is visible and can be finished from the page or the command.
- **G4.** `api` holds neither `PLATFORM_DB_PASSWORD` nor `KEYCLOAK_PROVISIONER_CLIENT_SECRET`. The broker never holds `humanagi_platform`. Its new login cannot write `platform_grants`, sessions or tenant tables directly, or append arbitrary platform audit rows, and a catalog test checks its grants.
- **G5.** The command and the page run one provisioning code path. The caller passes the actor and request ID explicitly; nothing defaults to `system`.
- **G6.** Every step is audited:
  - on the platform chain, with the super admin as actor and the console request's ID;
  - on the tenant's own chain, with actor `system` and a cross-anchor to the platform row.

  Keycloak calls go through `runOutsideEffect`.
- **G7.** Creation is idempotent across Keycloak and PostgreSQL, and fails closed: a tenant whose status is not `active` lets nobody sign in. A create never changes an active tenant (D5). Concurrent attempts on the same alias do not race. A permanent refusal is reported as a refusal (4xx), not as an outage (503 or 504).
- **G8.** The Tenants preview descriptor moves into `productionFeatures` with a real page, and the pinned preview-list test is updated.

## Non-Goals

- **Suspending, deleting or renaming tenants, and licences.** These belong to F-28. Tenants carry no licence fields until then.
- **Looking inside a tenant.** F-40's support access covers this. The Tenants page shows platform metadata only.
- **Inviting an admin to a tenant that has an active admin.** The tenant's own admins do that (F-31). See D2.
- **Recovering a locked-out active tenant admin from the console.** `person:reset-credentials` on the host does that.
- **Creating or revoking super admins from the console.** ADR-0031 assigned revocation to F-39; ADR-0040 defers it. Making a super admin stays a host command (`humanagi_platform` only).
- **Editing an active tenant's email domains from the console.** Domains are set at creation (D5). Later changes stay with `pnpm tenant:set-email-domains`; see the alternative "Email domain editing on the screen".
- **Resetting a person's credentials from the console.** `person:reset-credentials` stays a host command.
- **Emailing the link or code.** There is no SMTP in M1; revisit with the phase 2 relay.
- **Proving to the broker who the super admin is.** The broker trusts `api` to name the person. ADR-0040 records this as an accepted risk (see Risks & Mitigations). Signed step-up tokens are not built.

## Open Questions

None.

## Critical User Journeys (CUJs)

### CUJ 1: A super admin creates a tenant

- **Given:** a super admin signed in with platform authority and a second factor entered within `AUTH_MFA_MAX_AGE_S`. The broker, Keycloak and PostgreSQL are up.
- **When:** they open Tenants, choose "Create tenant", and enter:
  - name "Acme Chemicals";
  - alias `acme`;
  - email domains `acme.example`;
  - the first admin: Ana Ruiz, ana@acme.example.
- **Then:**
  - The page shows the sign-in link and the one-time code in two separate boxes, each with a copy button, once.
  - The tenant appears in the list as `active`. Ana's membership is `invited` until seven days from now.
  - The platform chain records the request and each step, with the super admin as actor. The tenant's chain opens with actor `system` and records Ana's invitation, pointing to the platform row.
  - When Ana signs in with the code, she sets a password and an authenticator, and her membership becomes `active` (F-31's activation at sign-in).

### CUJ 2: Creation fails halfway and is finished later

- **Given:** Keycloak stops answering after the organization and the tenant row were written.
- **When:** the super admin submits the create form.
- **Then:**
  - The page says the setup did not finish and offers "Try again" (503) or "Refresh" (504). No code is shown.
  - The list shows "Acme Chemicals" as "Setting up since 10:42", with a "Finish setup" action. Nobody can sign in to it.
  - "Finish setup" shows the name, alias and domains read-only and asks for the first admin again. It resumes the remaining steps. The code shown is new; no earlier code was ever shown.
  - Running `pnpm tenant:create` with the same name and alias on the host does the same.

The quoted refusal sentences below are the console's (`apps/console/src/pages/tenants/labels.ts`, corrected after the 2026-12-16 drift report); the API's problem detail carries the code's plain message (`refusalMessage`).

### CUJ 3: Two super admins submit the same alias at once

- **Given:** two super admins submit `acme` within a second of each other.
- **When:** both requests reach the broker.
- **Then:** one runs. The other gets "The same change is already running. Wait a moment, then refresh the list." (409 `provisioning-in-progress`). No duplicate organization, tenant row or code appears.

### CUJ 4: The first admin's invitation expired

- **Given:** tenant `acme` was created ten days ago. Its first admin, Ana, never signed in, so her invitation expired and no member of Acme is active.
- **When:** the super admin chooses "Re-invite first admin" on Acme's row, which shows the action because Acme is awaiting its first admin. They enter Ben Okafor, ben@acme.example, and the reason "Ana left before starting; requested by Acme IT, ticket 4411".
- **Then:**
  - The page shows Ben's link and code once.
  - The platform chain records the invitation with the reason and the super admin as actor. Acme's chain records Ben's `invited` membership and tenant_admin grant as actor `system`, with the reason and the platform row's sequence number.
  - Entering Ana again instead renews her invitation with a new code.
  - If ben@acme.example already has an account (for example, he is an admin of another tenant), no code is issued. Only the link is shown, and he signs in with his own password.
  - Once Ben has signed in, Acme has an active admin. The action disappears from its row, and a crafted request is refused with "This tenant already has an active tenant admin, who invites others." (409 `tenant-has-admins`).

### CUJ 5: A refusal is not an outage

- **Given:** alias `acme` belongs to an existing organization with another name.
- **When:** a super admin submits a new tenant "Acme Holdings" with alias `acme`.
- **Then:** the page shows "Another tenant already uses this alias." next to the alias field (409 `alias-taken`). Nothing is written, and the page does not offer "Try again".

### CUJ 6: A create repeats an active tenant

- **Given:** tenant "Acme Chemicals", alias `acme`, is active with domain `acme.example`.
- **When:** someone submits a create with name "Acme Chemicals", alias `acme`, domain `attacker.example` and an admin at that domain.
- **Then:** the request is refused with "This tenant is already set up. Refresh the list." (409 `tenant-exists`). The broker checks this before any Keycloak write. Acme's domains, members and chain are unchanged.

## Technical Plan (Architecture)

### What F-39 guarantees, and against whom

| Attacker or fault | What they can do | What they cannot do |
| --- | --- | --- |
| A person with no platform grant, or a tenant session | Nothing on the platform routes | Reach `/v1/platform/*`: the routes declare platform authority, and a tenant session never carries it (ADR-0031) |
| A stolen super admin account (password and authenticator) | Create a tenant of their own. Invite themselves as tenant admin of a tenant where nobody has signed in yet (D2), within its domains or with an existing account. Every action names the stolen account on the platform chain | Invite into a tenant that has an active tenant admin; change an active tenant's domains or claim another tenant's domain (D5, D6); read tenant data; make a super admin |
| A compromised `api` | Everything a super admin can do on these verbs, naming any super admin as actor (accepted risk, ADR-0040) | Hold the platform password or the provisioning secret; make a super admin; end sessions; write tenant tables outside the verbs |
| A compromised broker | Call the `humanagi_provisioner` functions with any arguments: create tenants, re-invite first admins, and append the provisioning audit actions naming `system` or a real super admin. Plus everything F-31's broker could already do in Keycloak | Write `platform_grants`, sessions or any table directly; read tenant data; append other platform actions or name a person without a platform grant; change or remove audit rows |
| A network fault or timeout between `api` and the broker | Leave a tenant in `provisioning` | Make a half-created tenant usable: sign-in needs status `active`, which is the last step |

### Parts and how they connect

```text
 browser ──HTTPS──> nginx ──> api  (platform session, step-up, rate limit,
                                    platform-grant check, problem+json; waits 30 s)
                               │  mutual TLS 1.3, X-Request-Id
                               ▼
                        provision-broker  ── Keycloak provisioning secret ──> keycloak
                        (provisioning service: one code path with the CLI;
                         separate lock and transaction pools)
                               │  TLS 1.3, login humanagi_provisioner
                               ▼  (EXECUTE on the §1 functions only)
                           postgres

 host shell ──> provision (one-shot) ── humanagi_platform ──> postgres
                 same service, same prov_* functions; actor system
```

What changes in the deployment:

- `postgres` joins the `provision` network, so the broker can reach it. The broker does not join `internal`, so it still cannot reach objectstore or nginx.
- The broker gets `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER=humanagi_provisioner`, `PROVISIONER_DB_PASSWORD`, the database CA, and `PUBLIC_ORIGIN`.
- `db-provision` sets the new login's password from `PROVISIONER_DB_PASSWORD`.
- `api` still has neither password nor secret. nginx's default upstream read timeout (60 s) is above `api`'s 30 s, so no nginx change is needed.

### 1. The `humanagi_provisioner` login and its functions

A migration creates `humanagi_provisioner`, without login, like the other roles. It has `USAGE` on schema `app` and no table privileges. The same `statement_timeout` (30 s) and `idle_in_transaction_session_timeout` (60 s) apply as for `humanagi_platform`.

New definer functions, owned by `humanagi_owner`, with `EXECUTE` granted to `humanagi_platform` and `humanagi_provisioner` (argument lists are in item 1 of the implementation plan):

| Function | Contract |
| --- | --- |
| `app.prov_tenants()` | Every tenant's ID, name, organization ID, status, email domains, creation time, and whether it is awaiting its first admin (no active tenant admin). Platform metadata, plus that one flag |
| `app.prov_tenant(id)`, `app.prov_tenant_by_org(org)` | The same for one tenant, or for one organization; or nothing |
| `app.prov_insert_tenant(name, org)` | Inserts a tenant with status `provisioning` and returns its ID. The unique key on `keycloak_org_id` stays the guard |
| `app.prov_set_email_domains(tenant, domains)` | Takes a database-wide lock, refuses with `domain-taken` if another tenant lists any of the domains (D6), then sets them and returns whether they changed. Domains arrive normalized |
| `app.prov_set_tenant_active(tenant)` | Moves `provisioning` to `active` and answers whether it did. Any other status is left alone and answers false, so a later suspension (F-28) cannot be lifted here |
| `app.prov_open_tenant_chain(tenant, request_id)` | Opens the tenant's chain if it is not open, through `app.audit_open_tenant_chain` with actor `system` (see the alternative "Record a `person` or `support` actor in the tenant chain"), and answers whether it did |
| `app.prov_invite_check(tenant)` | Returns `ok`, `tenant-not-found`, `tenant-not-active` or `tenant-has-admins`, checked in that order |
| `app.prov_invite_tenant_admin(…)` | Writes the person's `invited` membership (`invited`), or renews an `invited` one with a new invitation ID and expiry (`renewed`), and adds the all-sites `tenant_admin` grant. Appends `users.tenant_admin.platform_invited`, carrying the reason, and `users.role_grant.granted` to the tenant's chain as actor `system`, with `platform_seq`. An active or suspended membership cannot exist in a tenant awaiting its first admin; if one does, the function raises an internal error and writes nothing |
| `app.prov_platform_audit_append(…)` | Appends one platform audit row, only for the provisioning actions (`platform.tenant.requested`, `.registered`, `.created`, `.email_domains_set`, `platform.tenant_admin.invited`, `platform.person.provisioned`). The actor kind must be `system` or `person`; a `person` must hold a platform grant |

Also granted to `humanagi_provisioner`: the existing `app.upsert_person(text, text, text)`.

Not granted to `humanagi_provisioner`:
- any table, including `app.platform_grants`;
- `app.session_delete_by_person` and `app.provision_tenant_admin`;
- `app.audit_open_tenant_chain` called directly;
- `app.audit_append` and the raw `app.platform_audit_append`.

A catalog test checks this list exactly, so an added grant fails the test until someone updates it on purpose.

`app.provision_tenant_admin` and its grant to `humanagi_platform` stay. Nothing in F-39 calls it, but an image rolled back to before F-39 still does.

### 2. The provisioning service: one code path, explicit context

`services/api/src/provision/service.ts` changes as follows:

- **Explicit context.** Every exported function takes a `PlatformContext`:
  - `requestId`;
  - `actor`: a `PlatformActor`, either `{ kind: "system" }` or `{ kind: "person", id }`.

  The service also passes its source, one of the four CLI commands or `"console:create-tenant"` or `"console:invite-tenant-admin"`, into each audit row's `details.command`, as it does today. The command line passes `system` and a `cli:` request ID; the broker passes the person and the request ID it got from `api`.
- **`platformTx` accepts a person actor** with a non-null ID; `on_behalf_of` stays NULL. The broker's platform database appends through `app.prov_platform_audit_append`. The command line's appends through the raw function, because it also writes the super admin and credential-reset actions.
- **Database helpers.** The helpers that `createTenant`, `inviteTenantAdmin`, `listTenants` and `setEmailDomains` use call the §1 functions, so the same calls work under both logins. `createSuperAdmin` and `resetCredentials` keep their direct SQL, because they run only as `humanagi_platform`.
- **Locks.** A lock never waits.
  - If the key is held, the run is refused with `in-progress`.
  - If the broker's lock pool, which is separate from its transaction pool, has no free connection, the run stops with `LockPoolBusy`, and the broker responds with 503 and `Retry-After`.
  - Keys:
    - `humanagi.tenant-create:<alias>`;
    - F-31's email key, `humanagi.invite:<tenantId>:<lower-cased email>`, so a tenant admin's invite and a super admin's re-invite of the same email exclude each other.
- **Refusals carry a stable code.** §3 has the table. Messages no longer mention command-line flags; `cli.ts` adds the flag hint when it prints them.

`createTenant(ctx, { name, alias, emailDomains, admin })` runs under the alias lock. Before any Keycloak write it:
1. checks the alias format;
2. reads the organization with that alias;
3. reads its tenant row: a row whose status is not `provisioning` is refused with `tenant-exists` (D5);
4. refuses an organization with another name with `alias-taken`.

The organization it found is passed into step 1, so the organizations are listed once per create. It then keeps F-04's six resumable steps, with steps 2, 4 and 5 changed:

1. **Keycloak organization:** found above, or created (`runOutsideEffect`, `platform.tenant.requested`).
2. **Tenant row:** `prov_insert_tenant`, or found by organization. Then the email domains:
   - stored empty: set them;
   - stored equal: no change;
   - stored different: refuse with `domains-differ`.

   `domain-taken` comes from the function.
3. **Tenant chain:** `prov_open_tenant_chain`.
4. **The first admin in Keycloak** (`runOutsideEffect`, `platform.tenant_admin.invited`), with `ensureInvitee({ admin: true, allowNew: <the email is within the domains>, allowExisting: true })`:
   - a new account, or an unused one this tenant owns, gets a new code;
   - an existing used account gets none (D4).

   The `refused` hook treats `not-found` (a new account outside the domains) and `pending-elsewhere` as refusals, recorded as `failed` and refused with `email-domain-not-allowed` and `pending-elsewhere`. Keycloak refusing the address (`InviteeRefused`) is refused with `email-invalid`.
5. **Person and membership,** in the `complete` hook, which runs only for a new or existing account:
   1. `upsert_person` from the broker's answer;
   2. `prov_invite_tenant_admin`, with a new invitation ID, `invited_until` = now + 7 days, no reason, and `platform_seq` = the sequence of step 4's `requested` row;
   3. `platform.person.provisioned`.
6. **Activation:** `prov_set_tenant_active`, then `platform.tenant.created`.

`runOutsideEffect` gains two additive changes:
- `OutsideEffect` takes an optional `reason`, written on the `requested` row;
- the `complete` hook gains a third argument, the `requested` row's sequence number. The tenant chain's `users.tenant_admin.platform_invited` row can therefore point at a platform row that has already committed.

F-31's callers ignore both.

The function returns `{ email, personId, tenantId, link, code: string | null, invitedUntil }`. The link is the tenant sign-in link for the alias, as today.

`inviteTenantAdmin(ctx, { tenantId, admin, reason })`:
1. Takes the email lock.
2. Calls `prov_invite_check`. Anything but `ok` is refused with that code, before any Keycloak call.
3. Reads the tenant's organization from Keycloak by its ID, for the alias the link needs (`intent=tenant`, `org=<alias>`, `login_hint=<email>`).
4. Runs step 4 with `allowNew` = the email is within the tenant's domains. An unused account this tenant owns, for example the first admin's own, gets a new code, as on create.
5. Runs step 5 with the reason. When given, the reason goes into the `reason` column of the platform `requested` row and of the tenant chain's `users.tenant_admin.platform_invited` row.

Activation of a tenant admin is not under the email lock. If the first admin activates between the check and step 5, the re-invite still completes, adding a second invited admin who has not signed in. The window is seconds, and both people were invited by the platform.

`listTenants()` returns `prov_tenants()`, with each tenant's alias from one paginated pass over Keycloak's organizations, 100 per page (a `listOrgs()` helper shared with the alias lookup). It returns tenant rows only. An organization without a tenant row, left by a create that failed in step 1, is not listed; repeating the create with the same name and alias, from the page or the command, resumes it.

`cli.ts` changes:
- `tenant:create` prints the link, the code when there is one, and `Invited until <time>`. With `--json` it prints `{ email, personId, tenantId, link, code, invitedUntil }`, with `code` null for an existing account. It refuses an active tenant with `tenant-exists`.
- `tenant:set-email-domains` goes through `prov_set_email_domains`, so `domain-taken` applies to it too.
- `AUTH_CODE_TTL_S` still applies to `platform:create-super-admin` and `person:reset-credentials`.

### 3. The broker: three new verbs, and the refusal codes

| Verb | Body | Returns |
| --- | --- | --- |
| `POST /v1/tenant.list` | `{}` | `[{ tenantId, name, alias, status, emailDomains, createdAt, awaitingFirstAdmin }]` |
| `POST /v1/tenant.create` | `{ actorId, name, alias, emailDomains[], admin: { email, firstName, lastName } }` | `{ tenantId, personId, link, code, invitedUntil }` |
| `POST /v1/tenant.invite_admin` | `{ actorId, tenantId, reason, admin: {...} }`, with `reason` a string or null | `{ membershipId, personId, link, code, invitedUntil }` |

A refusal responds with `{ error: "refused", code }`. `api` maps each code to a problem type, reusing F-31's types where the meaning is the same:

| Code | Verbs | Broker status | API problem type | API status |
| --- | --- | --- | --- | --- |
| `alias-taken` | create | 409 | `alias-taken` (new) | 409 |
| `name-taken` | create | 409 | `name-taken` (existing) | 409 |
| `tenant-exists` | create | 409 | `tenant-exists` (new) | 409 |
| `domains-differ` | create | 409 | `domains-differ` (new) | 409 |
| `domain-taken` | create | 409 | `domain-taken` (new) | 409 |
| `email-domain-not-allowed` | create, invite | 403 | `email-domain-not-allowed` (existing) | 403 |
| `pending-elsewhere` | create, invite | 409 | `pending-elsewhere` (existing) | 409 |
| `tenant-has-admins` | invite | 409 | `tenant-has-admins` (new) | 409 |
| `tenant-not-active` | invite | 409 | `tenant-not-active` (new) | 409 |
| `tenant-not-found` | invite | 404 | `not-found` (existing) | 404 |
| `in-progress` | create | 409 | `provisioning-in-progress` (new) | 409 |
| `in-progress` | invite | 409 | `invitation-in-progress` (existing) | 409 |
| `email-invalid` | create, invite | 422 | `validation` (existing) | 400 |
| `alias-invalid`, `name-invalid`, `domains-required` | create | 422 | not reached: the route's schema responds with 400 `validation` first. These reach only the command line | — |
| `account-exists`, `person-not-found`, `person-ambiguous` | bootstrap commands only | 422 | not reached from the console; a route that receives one answers 500, as for any refusal on the list | 500 |

Other broker behaviour:
- `LockPoolBusy` responds with 503 and `Retry-After: 5`. Other errors respond with 502, as F-31's do.
- Every request on the new verbs carries `X-Request-Id` from `api`, matching the shared request-ID pattern. The broker uses it as the platform context's request ID, and logs it with the verb, the actor ID and any refusal code (logged as `refusal`, because the broker redacts any field named `code`).
- Codes stay redacted from logs, as today.
- The loopback health endpoint stays a liveness check and does not query the database, so a PostgreSQL outage does not mark F-31's Keycloak-only verbs unhealthy.

`broker-client.ts` gains the three calls:
- it maps `refused` responses to a `ProvisionRefusedError` carrying the code, and keeps `BrokerUnavailable` for everything else;
- platform verbs use `PLATFORM_VERB_TIMEOUT_MS` (30 s); F-31's verbs keep 10 s;
- a timeout throws `BrokerTimeout`, which the problem handler maps to 504 before it maps `BrokerUnavailable`.

### 4. The API routes

The new file `services/api/src/routes/platform-tenants.ts` holds three routes, each declaring `{ authority: "platform", mfa: true }`.

| Route | Does |
| --- | --- |
| `GET /v1/platform/tenants` | Calls `tenant.list`. Responds with the list sorted by name |
| `POST /v1/platform/tenants` | Normalizes each domain (`normalizeDomain`) and refuses duplicates. Refuses an admin email that holds a platform grant (403 `forbidden`). Takes a rate token, then calls `tenant.create`. Responds with 201 |
| `POST /v1/platform/tenants/{tenantId}/admins` | Takes an optional reason of up to 500 characters. Same email and rate checks, then calls `tenant.invite_admin`. Responds with 201 |

- The two POST routes declare `audit: "none"`, listed in `audit/no-audit-routes.ts` with the reason "The provisioning broker writes the platform and tenant rows in its own transactions (F-39)". Their integration test checks those rows end to end.
- Refusals map per §3. An unreachable broker or a full lock pool responds with 503 `provisioning-unavailable`, with `Retry-After` when the broker gave one. An `api` timeout responds with 504 `provisioning-timeout` ("The setup may still be running. Refresh the list before trying again.").
- Responses with a code set `Cache-Control: no-store`.
- `api` writes no audit rows for these routes; the broker's platform transactions record every change. A refused request writes nothing, except a refusal after a Keycloak call, which `runOutsideEffect` records as `failed`.

### 5. Audit

| Action | Chain | Actor | Stage | When |
| --- | --- | --- | --- | --- |
| `platform.tenant.requested` | platform | the request's actor: the super admin, or `system` from the CLI | requested → succeeded/failed | Keycloak organization (create) |
| `platform.tenant.registered` | platform | the request's actor | done | Tenant row or chain written |
| `audit.tenant_chain.opened` | platform | `system` | done | Inside `prov_open_tenant_chain` |
| `audit.chain.opened` | tenant | `system` | done | Row 1, with `opened_seq` |
| `platform.tenant.email_domains_set` | platform | the request's actor | done | Domains changed (create, or `tenant:set-email-domains`) |
| `platform.tenant_admin.invited` | platform | the request's actor | requested → succeeded/failed | Keycloak account and code, for the first admin and for a re-invite. `reason` on the `requested` row, when given |
| `platform.person.provisioned` | platform | the request's actor | done | Person row written in the outcome transaction |
| `users.tenant_admin.platform_invited` (new) | tenant | `system` | done | Membership invited or renewed. Details: `invitation_id`, `person_id`, `platform_seq`, `outcome`. `reason` copied, when given |
| `users.role_grant.granted` | tenant | `system` | done | tenant_admin grant added |
| `platform.tenant.created` | platform | the request's actor | done | Status set to `active` |

`details.command` keeps its name for compatibility; its closed list gains the two console values, an additive change. All rows of one console request share `api`'s request ID.

### 6. Failures and retries

| Where it stops | State left | What the user sees | How it finishes |
| --- | --- | --- | --- |
| Before step 1's call | Nothing | 503 | Try again |
| After the organization (step 1) | Organization only; not listed | 503 or 504 | Try again with the same name and alias, or the command |
| After steps 2–3 | Tenant `provisioning`, chain open | 503 or 504; the list shows "Setting up since …" | "Finish setup", or the command |
| After step 4's Keycloak call, before step 5 commits | An account whose code nobody saw; a `failed` outcome row, or none | Same | The resumed run finds the unused account this tenant owns and sets a new code. An account left behind because "Finish setup" used a different email is removed by F-31's repair step once the tenant is active |
| After step 5 | `invited` membership; tenant `provisioning` | Same | The resumed run renews the membership (`renewed`: new invitation ID, expiry and code), then activates |
| A second request while the first runs | — | 409 `provisioning-in-progress` | Wait and refresh |
| `api` times out (30 s) while the broker finishes | Tenant `active`, first admin `invited`, a code nobody saw | 504 `provisioning-timeout` | Refresh. The tenant is awaiting its first admin, so "Re-invite first admin" applies. The banner opens it with the reason "Recover the first admin's code after a timeout" filled in, and it issues a new code |

A tenant whose status is not `active` denies every sign-in (F-04). If the first admin's invitation expires before they sign in, the re-invite applies (CUJ 4).

### 7. The console

- `apps/console/src/pages/tenants/`:
  - `TenantsPage` is a DataTable with name, alias, domains, status and created time. Status is a neutral chip with icon and word, not a robot status colour; a `provisioning` row shows "Setting up since <time>".
  - Each row has a "Finish setup" button while `provisioning`, or a "Re-invite first admin" button while `active` and awaiting its first admin. Other rows have no action.
  - `CreateTenantDialog` and `InviteTenantAdminDialog` are forms with Field components. They show the link and the code in F-31's shown-once panel (`InvitationResult`, whose prop is narrowed to the link and code fields): separate read-only fields with copy buttons, and the text "This code is shown once. Send the link and the code separately."
  - `tenants-api.ts` holds the queries and mutations, through `people-api.ts`'s `call()`, now exported.
- The Tenants descriptor moves from `previewFeatures` to `productionFeatures`, with the same id, path, capability and nav. The preview list becomes empty, and its pinned test is updated.
- Refusal codes map to field errors where there is a field (`alias-taken` → alias; `domain-taken` → domains; `email-domain-not-allowed` → email) and to a banner otherwise. 503 shows "Try again" and 504 shows "Refresh"; refusals show neither.

### 8. ADR-0040 and the documents changed

- **ADR-0040 "Console tenant provisioning" (new).** It records:
  - the `humanagi_provisioner` login and its exact function list, including the audit wrapper;
  - the broker's database access, its separate lock pool, and its network;
  - the accepted risk that `api` names the actor;
  - the first-admin re-invite (D2) and its residual risk;
  - the invited model for every tenant admin;
  - D5 and D6;
  - the tenant-chain actor `system` with `platform_seq`;
  - `prov_set_tenant_active`'s single transition, which F-28 inherits;
  - that revoking a super admin is deferred, and that a locked-out tenant admin is reset on the host.

  It supersedes the "no database login" clause of ADR-0034's F-31 amendment.
- **ADR-0031,** Decision section, the bullet on `humanagi_platform`: an "Amended by ADR-0040" note. A second, narrower login (`humanagi_provisioner`) now writes platform rows for tenant creation. The platform roles reach tenant tables through the `prov_*` functions; `provision_tenant_admin` stays but is unused.
- **ADR-0033:** the super admin's first-admin re-invite may invite existing accounts, as a tenant admin can, and the first admin is invited.
- **ADR-0037:** `humanagi_provisioner` is added to the role table.
- **CLAUDE.md and the architecture document:** the `provision-broker` row (it now has a database login) and the ADR list. The Membership row needs no change. Run `pnpm check:docs`, which compares the two documents.
- **Also:**
  - the backlog: F-39 status, and the reworded invite line;
  - the operator guide: `tenant:create`'s output, the `tenant-exists` and `domain-taken` refusals, `person:reset-credentials` for a locked-out tenant admin, and `PROVISIONER_DB_PASSWORD`;
  - `deploy/compose/.env.example`: `PROVISIONER_DB_PASSWORD`;
  - the `services/api` README.

### 9. Acceptance criteria trace

| Backlog line | Where |
| --- | --- |
| Creates a tenant: organization and first admin's invitation (F-31's building block) | §2 steps 1–6, CUJ 1 |
| May extend the broker; how the screen writes platform rows | §1, §3, ADR-0040 |
| Idempotent, fails closed, can be retried | §2, §6, CUJ 2, 3 and 6 |
| The platform path never reads tenant data | §1: no table grants. The list holds platform columns plus the "awaiting first admin" flag (G2) |
| Invite an additional tenant admin | §2 `inviteTenantAdmin` (re-invite of the first admin, D2), §4, CUJ 4 |
| Platform chain and the new tenant's chain; Keycloak calls through `runOutsideEffect` | §5 |
| Tenants moves to `productionFeatures`; pinned-list test | §7 |

The backlog asks for "an additional tenant admin to an existing tenant" without limits. D2 narrows it to tenants where nobody has signed in yet, which F-31's last-admin guard makes the only tenants without an active admin. The backlog line is reworded to match, and ADR-0040 records why.

--------------------------------------------------------------------------------

## Alternatives Considered

### Give the broker `humanagi_platform` (the brainstorm's first default)

- **For:** the least code. The broker runs the provisioning service exactly as the CLI does, with no new role or functions.
- **Against:** `humanagi_platform` can insert into `platform_grants`, end any person's sessions and update `persons`. A long-running process reachable on the network could then make super admins, which ADR-0031 reserves for the host. One process would hold both the Keycloak provisioning secret and that password.
- **Rejected by author:** the gain in simplicity does not justify moving the power to make super admins off the host.

### Definer functions granted to `humanagi_api`

- **For:** the simplest wiring. `api` calls the platform functions itself, and the broker keeps only its Keycloak role.
- **Against:** a compromised `api` reaches the same things as in the chosen design. But the platform password would no longer be the only gate to platform writes, and `api` would hold platform write functions beside tenant access, which breaks T2.
- **Rejected by author:** it puts platform writes in the most exposed process.

### Split brokers: Keycloak broker plus a separate platform broker

- **For:** no process holds both the Keycloak secret and a database login.
- **Against:**
  - one more container, certificate pair and network;
  - `api` would coordinate the two and repair half-finished states between them;
  - both brokers trust the same `api` certificate, so a compromised `api` reaches the same things.
- **Rejected by author:** an extra container and cross-broker repair, for protection only against a broker compromised on its own.

### Create, then reveal: a queued job run by a portless worker

- **Mechanism:** `api` enqueues the request; a worker with the platform login and no listening port runs it; the code is fetched later with `invitee.reissue`.
- **For:** the process holding the database password receives no network traffic.
- **Against:** the screen has to poll, a worker process must run all the time, and the code is not returned with the request.
- **Rejected by author:** the polling and the always-on worker. A synchronous variant (create without a code, then a short reveal call) was also weighed in review. The first-admin re-invite covers the lost-code case with one verb fewer.

### Signed step-up token checked by the privileged process

- **Mechanism:** `api` forwards the super admin's fresh Keycloak ID token. The broker checks its signature, its age (`auth_time`), the OTP method and a single-use ID bound to the request, so every action would need a live second factor.
- **For:** a compromised `api` could no longer act as a super admin who is not signing in at that moment.
- **Against:** ADR-0039 says the platform never keeps tokens. The broker would need Keycloak's signing keys and a store of used token IDs. `api` could still swap the request the token approves.
- **Rejected by author:** it conflicts with ADR-0039, and the protection is partial.

### Session-hash check by the broker

- **Mechanism:** `api` forwards the session hash, and the broker confirms a live platform session with a fresh second factor.
- **For:** cheap, and uses existing session rows.
- **Against:** `api` writes the session rows, so a compromised `api` can forge one.
- **Rejected by author:** it adds a check without adding protection.

### `app.platform_tenants()` granted to `humanagi_api` for the list

- **For:** the list works even when the broker is down.
- **Against:** it is a recorded relaxation of T2. "Called only from platform routes" cannot be enforced in the database.
- **Rejected by author:** keeping T2 intact matters more than showing the list during a broker outage, when nothing can be created anyway.

### Email domain editing on the screen

- **For:** the super admin would not need the host for a domain change.
- **Against:** it is not in the acceptance criteria, and `tenant:set-email-domains` exists. Widening an active tenant's domains to a domain the attacker controls would let a stolen account create new accounts there. D2's first-admin-only re-invite and D6 limit the rest of the takeover path.
- **Rejected by author:** a second write path to tenant domains for little gain.

### Any additional-admin invite, a general rescue, or a second approver

- **For:** an unrestricted invite matches the backlog wording. A "rescue" for a tenant that lost its admin sounds useful. A second super admin's approval would keep the unrestricted invite while limiting a single stolen account.
- **Against:**
  - An unrestricted invite gives a stolen super admin account a working tenant admin sign-in to every tenant, because the inviter sees the code.
  - A general rescue cannot apply: F-31's last-admin guard means a tenant never loses its last active admin, and a locked-out admin is reset on the host.
  - A second approver needs an approval flow and a pending state, and an install with one super admin cannot use it.
- **Rejected by author:** a re-invite of the first admin only (D2). Tenants with an active admin invite their own.

### Keep F-04's active-at-once first admin

- **For:** no change to `tenant:create`, and the existing `app.provision_tenant_admin` is reused.
- **Against:** the first admin and later admins would follow two models, and an unused code would leave an active membership. The backlog's acceptance criteria and ADR-0033 both say F-39 uses F-31's invitation.
- **Rejected by author:** one model for every tenant admin.

### Record a `person` or `support` actor in the tenant chain

- **For:** the tenant's own log would name the super admin directly.
- **Against:** `support` with `on_behalf_of` belongs to F-40. Naming a person who has no membership in the tenant conflicts with ADR-0031. Audit rows are permanent, so a premature actor kind cannot be undone.
- **Rejected by author:** actor `system`, with `platform_seq` pointing at the platform row that names the person, and the reason copied.

### No screen; commands only

- **For:** no new trust boundary.
- **Against:** it contradicts acceptance criteria 1–5, and F-28 and F-40 build on the Tenants page.
- **Rejected by author:** the backlog commits to the screen.

--------------------------------------------------------------------------------

## Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| A compromised `api` acts as any super admin on these verbs | Accepted (ADR-0040). `api` checks the session and second factor. The audit wrapper accepts only real super admins as actors, and the broker's login cannot make super admins |
| A stolen super admin account takes over a tenant | Only tenants where nobody has signed in yet can be re-invited (D2). Create cannot touch an active tenant (D5), and domains cannot be claimed from another tenant (D6). Every action is on both chains. Residual: tenants still awaiting their first admin, and the attacker's own new tenants. Accepted in ADR-0040 |
| A compromised broker | Its login reaches only the §1 functions. It cannot make super admins or read tenant data, and it can append only provisioning actions naming `system` or a real super admin. It keeps F-31's Keycloak reach |
| One process holds the Keycloak secret and a database login | The narrow login (§1). The broker is on the `provision` network only, with no published port. Split brokers were rejected (Alternatives) |
| The broker is a shared point of failure for F-31's invites and tenant creation | Compose restarts it. Health stays a liveness check, so a database outage does not take F-31's Keycloak verbs down |
| A code is issued that nobody sees (timeout) | The first-admin re-invite issues a new code; the console offers it after a 504 (§6) |
| The first admin's invitation expires | The re-invite (CUJ 4) |
| A tenant admin loses their password or authenticator | `person:reset-credentials` on the host (operator guide) |
| Lock or connection starvation in the broker | A separate lock pool and transaction pool; a full lock pool responds with 503. 6 connections out of PostgreSQL's 100 |
| The rate limit is per `api` process and resets on restart | Accepted: it guards against mistakes, not attacks (D1) |
| Keycloak organization paging on every list and create | One page per 100 organizations, listed once per request. Revisit at 1,000 tenants, for example by storing the alias on the tenant row (Future Improvements) |
| `pg_hba.conf` does not limit `humanagi_provisioner` to the broker's address | Compose subnets are not fixed. The role's grants are the limit; see Future Improvements |
| Accounts left behind by a "Finish setup" with a different email | F-31's repair step removes unused tagged accounts without a membership, once the tenant is active |

## Non-Functional Requirements

- **Security:**
  - `api` keeps no platform password or provisioning secret.
  - The broker's new login is limited to the §1 functions, and the catalog test checks that list.
  - Codes are shown once, never logged (the broker's redaction), and sent with `Cache-Control: no-store`.
  - The platform routes need platform authority and a fresh second factor; ADR-0031 requires this even for the list.
- **Performance:**
  - A create makes about 10 Keycloak calls: the organization scan (one page per 100 organizations), organization create, and user lookup, create, code and organization membership. It also makes 5 short transactions.
  - `api` waits 30 s for a platform verb.
- **Rollout:**
  - The migration adds a role and functions; it removes no grant.
  - An image rolled back to before F-39 keeps working; the new functions and role are then unused.
  - The command line's change to the invited model applies only to tenants created after the upgrade; existing first admins stay active.
  - Existing tenants whose domains overlap are not changed. D6 applies from the next write.

## Future Improvements

- Revoking a super admin from the host, with its own command (deferred by ADR-0040).
- Suspending, deleting and licensing tenants (F-28). Support access (F-40) builds on the Tenants page.
- Emailing invitations, once the phase 2 SMTP relay exists.
- Storing the alias on the tenant row, so the list and create stop paging Keycloak.
- Restricting `humanagi_provisioner` to the broker's address in `pg_hba.conf`, once Compose networks have fixed subnets.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Build order

**The phase gate.** These rules apply to every phase and are not repeated in the items:
- `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm test:db` pass.
- The shell and image end-to-end projects pass. These are the console's Playwright projects against the preview build and against the Nginx image.
- `pnpm check:docs`, `tools/check-migrations-forward-only.sh`, `tools/check-audit-migrations.sh` and `deploy/compose/scripts/check-isolation.sh` pass.
- New audit actions go into `services/api/src/audit/actions.ts`, and new problem types into `services/api/src/plugins/problem.ts`, in the same change as the code that uses them.
- A route change regenerates the OpenAPI snapshot in the same change, with `pnpm --filter @humanagi/api openapi:update`; the snapshot is built from the registered routes. CI runs `oasdiff breaking` on it.
- A "Build notes" entry for the phase is appended at the end of this design.
- The author gives the go-ahead before the commit.

The phases:
1. **Database and its wiring:** the migration, the provisioner login and its password in Compose and the tests, the `prov_*` helpers, the platform actor in `platformTx`, the audit wrapper, and the shared lock helper.
2. **Service:** explicit context, refusal codes, `createTenant` on the invited model with D5, `inviteTenantAdmin` for the first admin, `listTenants`, the broker client's interface and the fakes, and the CLI.
3. **Broker:** its database login, pools, verbs, request IDs, network, and the HTTP client; and the "unused" rule for an account whose code step failed (item 25a).
4. **API routes:** problem types, the routes, wiring, OpenAPI.
5. **Console:** the Tenants page and its tests.
6. **Stack journey and documents:** the end-to-end test, ADR-0040, ADR notes, CLAUDE.md, the architecture document, the backlog and the guides.

### Route contracts

All bodies are JSON with `additionalProperties: false`. Nulls come first in unions, because ajv would otherwise turn `null` into `""` (an F-31 build note). Errors are `application/problem+json`.

- `Admin` = `{ email (3–254), firstName (1–100), lastName (1–100) }`, using the email and name schemas exported from `routes/schemas.ts`.
- `TenantSummary` = `{ tenantId, name, alias: string | null, status: "provisioning" | "active" | "suspended", emailDomains: string[], createdAt, awaitingFirstAdmin: boolean }`.
- `Issued` = `{ link, code?: string, invitedUntil }`. `code` is present only when a code was set.
- `alias` is null when the tenant's Keycloak organization cannot be read (Phase 2 and Phase 4 build notes).

| Route | Request body | Success | Response | Problems |
| --- | --- | --- | --- | --- |
| `GET /v1/platform/tenants` | – | 200 | `{ items: TenantSummary[] }`, sorted by name | 503 `provisioning-unavailable`; 504 `provisioning-timeout` |
| `POST /v1/platform/tenants` | `{ name (1–200), alias (pattern `^[a-z0-9][a-z0-9-]{0,62}$`), emailDomains: string[] (1–20), admin: Admin }` | 201 | `Issued & { tenantId }` | 400 `validation`; 403 `forbidden`, `email-domain-not-allowed`; 409 `alias-taken`, `name-taken`, `tenant-exists`, `domains-differ`, `domain-taken`, `pending-elsewhere`, `provisioning-in-progress`; 429 `rate-limited`; 503 `provisioning-unavailable`; 504 `provisioning-timeout` |
| `POST /v1/platform/tenants/:tenantId/admins` | `{ admin: Admin, reason: string (1–500) \| null }` | 201 | `Issued & { membershipId }` | 400 `validation`; 403 `forbidden`, `email-domain-not-allowed`; 404 `not-found`; 409 `tenant-not-active`, `tenant-has-admins`, `pending-elsewhere`, `invitation-in-progress`; 429 `rate-limited`; 503 `provisioning-unavailable`; 504 `provisioning-timeout` |

The broker's refusal codes map to these problem types as in Technical Plan §3.

### Target Files to Create/Modify

#### Phase 1: database and its wiring

##### 1. `db/migrations/20261218100000_console_provisioning.sql` (Create)

- **Type / Scope:** forward-only migration.
- **Proposed changes**, in this order:
  1. **As `postgres`,** which runs migrations:
     - an idempotent `DO` block, as in `20261213000000_database_roles.sql`, that creates `humanagi_provisioner` with `NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`; `db-provision` gives it a login;
     - `ALTER ROLE humanagi_provisioner SET search_path = app, public`, `SET statement_timeout = '30s'` and `SET idle_in_transaction_session_timeout = '60s'`.
  2. **`SET LOCAL ROLE humanagi_owner`,** then:
     - `GRANT USAGE ON SCHEMA app TO humanagi_provisioner`;
     - the functions below, all `SECURITY DEFINER` with `SET search_path = pg_catalog, app, pg_temp`.
  3. **`RESET ROLE`.**
- **The functions:**
  - **The tenant reads:**
    - `prov_tenants()` returns `(out_id uuid, out_name text, out_org_id text, out_status text, out_email_domains text[], out_created_at timestamptz, out_awaiting_first_admin boolean)`. The flag is true when no `active` membership holds an all-sites `tenant_admin` grant. It sets `app.tenant_id` per row, because the membership tables have forced row-level security, and restores the setting afterwards.
    - `prov_tenant(p_id uuid)` and `prov_tenant_by_org(p_org text)` return the first six columns.
  - **`prov_insert_tenant(p_name text, p_org text) RETURNS uuid`** does what today's insert in `db/platform.ts` does.
  - **`prov_set_email_domains(p_tenant uuid, p_domains text[]) RETURNS boolean`:**
    - takes `pg_advisory_xact_lock(hashtextextended('humanagi.tenant-domains', 0))`;
    - raises P0001 with hint `humanagi:domain-taken` if another tenant's `email_domains && p_domains`;
    - otherwise updates the domains when they differ, and returns whether they did.
  - **`prov_set_tenant_active(p_tenant uuid) RETURNS boolean`:** `UPDATE … SET status = 'active' WHERE id = p_tenant AND status = 'provisioning'`; returns whether a row changed.
  - **`prov_open_tenant_chain(p_tenant uuid, p_request_id text) RETURNS boolean`:** if the `audit.tenant_chain.opened` platform row is missing, it calls `app.audit_open_tenant_chain(p_tenant, 'system', NULL, p_request_id)`. Returns whether it opened the chain.
  - **`prov_invite_check(p_tenant uuid) RETURNS text`:** returns `tenant-not-found`, `tenant-not-active`, `tenant-has-admins` or `ok`, in that order. It sets and restores `app.tenant_id` for the grant check.
  - **`prov_invite_tenant_admin(p_tenant uuid, p_person uuid, p_invitation_id uuid, p_invited_until timestamptz, p_invited_by uuid, p_account_created boolean, p_request_id text, p_platform_seq bigint, p_reason text) RETURNS TABLE (out_membership_id uuid, out_outcome text)`:**
    - sets `app.tenant_id`, `app.actor_kind = 'system'`, `app.actor_id = ''` and `app.request_id`, as `provision_tenant_admin` does;
    - with no membership: inserts an `invited` one with every invitation column, outcome `invited`;
    - with an `invited` membership: updates `invitation_id`, `invited_until` and `invited_by`, clears `code_voided_at`, outcome `renewed`;
    - with an `active` or `suspended` membership: raises P0001 with hint `humanagi:member-exists`, an internal error that D2 makes unreachable;
    - inserts the all-sites `tenant_admin` grant if it is missing;
    - appends `users.tenant_admin.platform_invited` (details `invitation_id`, `person_id`, `platform_seq`, `outcome`; `p_reason` in the reason column) and, for a new grant, `users.role_grant.granted`, both with `audit_append`;
    - restores `app.tenant_id`.
  - **`prov_platform_audit_append(p_action text, p_stage text, p_correlates_seq bigint, p_target_kind text, p_target_id uuid, p_reason text, p_details jsonb, p_actor_kind text, p_actor_id uuid, p_request_id text) RETURNS TABLE (out_seq bigint, out_hash bytea)`:**
    - raises P0001 with hint `humanagi:audit-refused` when:
      - `p_action` is not one of `platform.tenant.requested`, `platform.tenant.registered`, `platform.tenant.created`, `platform.tenant.email_domains_set`, `platform.tenant_admin.invited`, `platform.person.provisioned`;
      - `p_actor_kind` is not `system` or `person`;
      - a `person` actor has no `app.platform_grants` row;
    - otherwise calls `app.platform_audit_append` with `on_behalf_of` NULL.
- **Audit marker:** every line that matches `app\.(platform_)?audit_` carries `-- audit-reviewed: F-39 provisioning function`, because `tools/check-audit-migrations.sh` flags each such line.
- **Grants:**
  - `REVOKE ALL … FROM PUBLIC` on each new function, with the argument types above;
  - `GRANT EXECUTE` on each to `humanagi_platform, humanagi_provisioner`;
  - `GRANT EXECUTE ON FUNCTION app.upsert_person(text, text, text) TO humanagi_provisioner`.
  - The grants on `app.provision_tenant_admin` and `app.platform_audit_append` are unchanged.

##### 2. `deploy/compose/postgres/provision-roles.sql` (Modify)

- **Type / Scope:** database login script (`db-provision`).
- **Proposed changes:**
  - `\getenv provisioner_password PROVISIONER_DB_PASSWORD`, with the same "not set" and "empty" checks as the other two.
  - `ALTER ROLE humanagi_provisioner LOGIN PASSWORD :'provisioner_password'`.
  - The echo line names all three logins.

##### 3. `deploy/compose/docker-compose.yml`, `deploy/compose/.env.example` (Modify)

- **Type / Scope:** Phase 1 wiring, so `pnpm dev` and `pnpm test:db` keep working.
- **Proposed changes:**
  - `db-provision` and `api-test` gain `PROVISIONER_DB_PASSWORD: ${PROVISIONER_DB_PASSWORD:?PROVISIONER_DB_PASSWORD is required}`.
  - `.env.example` gains a comment line, then a separate `# secret` line, then `PROVISIONER_DB_PASSWORD=change-me`. This is the two-line form that `dev-secrets.sh` reads (line 20) to generate a value; the script appends new keys to an existing `.env`.

##### 4. `services/api/src/db/platform.ts` (Modify)

- **Type / Scope:** platform transaction and helpers.
- **Proposed changes:**
  - **The actor.** Add `PlatformActor = { kind: "system" } | { kind: "person"; id: string }`; `PlatformContext.actor` uses it. The tenant `Actor` in `db/index.ts` is unchanged. `platformTx` checks a person's ID with `isUuid`, and the append passes it as `actor_id`.
  - **Options.** `createPlatformDb(cfg, options)` takes:
    - `max` (default 2);
    - `lockMax` (default 0, meaning no lock pool);
    - `applicationName` (default `humanagi-provision`);
    - `append`: `"raw"` (default), which uses `app.platform_audit_append`, or `"provisioning"`, which uses `app.prov_platform_audit_append`.
  - **Locks.** `withLock(key, fn)` uses `tryAdvisoryLock` (item 5) on the lock pool. It throws if `lockMax` is 0.
  - **Helpers.** These wrap the `prov_*` functions:
    - `findTenantByOrg`, `insertTenant`, `setTenantEmailDomains`, `setTenantActive`, `chainOpened` and `openTenantChain` are replaced by `prov_*` wrappers;
    - new: `listTenants`, `tenantById`, `inviteCheck(q, tenantId)` and `insertPlatformInvitation(q, args)`, which returns `{ membershipId, outcome }`.

    A P0001 with hint `humanagi:domain-taken` becomes `ProvisionRefused("domain-taken")`.
  - **Unchanged:** `provisionTenantAdmin` stays exported but unused. `setCodeExpiry` stays for the super admin and the credential reset.

##### 5. `services/api/src/db/locks.ts` (Create), `services/api/src/db/index.ts` (Modify)

- **Type / Scope:** shared lock helper.
- **Proposed changes:**
  - `tryAdvisoryLock(pool, key, fn)`:
    - takes a connection from `pool`; a failed connect throws `LockPoolBusy`;
    - runs `pg_try_advisory_lock(hashtextextended(key, 0))`, and returns `"busy"` if the lock is held;
    - otherwise runs `fn` and unlocks in `finally`, discarding the connection if the unlock fails.
  - `withEmailLock` calls it, with no change in behaviour.
  - `withExclusiveRun` is unchanged: it waits for a connection from the main pool and returns `null` when busy.

##### 6. `services/api/test/db/support/connections.ts` (Modify)

- **Type / Scope:** test support.
- **Proposed changes:** add `humanagi_provisioner` to `TestRole`, and `humanagi_provisioner: "PROVISIONER_DB_PASSWORD"` to `PASSWORD_VARIABLE`. The password comes from the `api-test` environment (item 3).

##### 7. `services/api/test/db/provisioner.int.test.ts` (Create)

- **Type / Scope:** database integration test (`pnpm test:db`).
- **Proposed changes:** tests run as `humanagi_provisioner` unless stated otherwise.
  - **Refused:**
    - `SELECT` on `app.tenants`, `app.persons`, `app.platform_grants`, `app.memberships` and `app.console_sessions`;
    - `INSERT` on `app.platform_grants`;
    - executing `app.session_delete_by_person`, `app.provision_tenant_admin`, `app.audit_append`, `app.audit_open_tenant_chain` and `app.platform_audit_append`.
  - **The tenant functions:**
    - insert, then find;
    - setting the same domains twice returns `true`, then `false`;
    - another tenant's domain raises `humanagi:domain-taken`;
    - two concurrent transactions claiming one domain: one succeeds;
    - opening the chain twice returns `true`, then `false`;
    - `prov_set_tenant_active` returns `true` for a `provisioning` tenant, `false` for an `active` one, and `false` for a `suspended` one (set by the superuser), leaving that status unchanged.
  - **`prov_invite_check`:** each of its four results. `tenant-has-admins` appears only with an active all-sites admin; an `invited` admin does not count.
  - **`prov_tenants`:** `out_awaiting_first_admin` is true before activation and false after it.
  - **`prov_invite_tenant_admin`:** `invited`, then `renewed`. An active member raises `humanagi:member-exists` and writes nothing. The tenant chain shows actor `system`, the request ID, `platform_seq` and the reason.
  - **`prov_platform_audit_append`:**
    - refuses an action outside the list, actor kind `support`, and a `person` without a platform grant;
    - accepts `system`, and a person with a grant.
  - **Cross-tenant:** an invitation into tenant A writes no row under tenant B, and B's chain head is unchanged.
  - **Chains:** `audit_verify` passes on both chains after every case.

##### 8. `services/api/test/db/catalog.int.test.ts` (Modify)

- **Type / Scope:** catalog test.
- **Proposed changes:**
  - Add `humanagi_provisioner` to `RUNTIME_ROLES` (line 14) and to the expected login-capable roles (lines 135-137), so the role-flags test covers it.
  - Add it to the `upsert_person` grantees (line 289).
  - Extend the timeouts test (line 401) to it.
  - Pin the exact set of functions it may execute, and check that it has no table privileges.
  - Add the new functions to `humanagi_platform`'s expected grants.

##### 9. `services/api/test/db/identity.int.test.ts` (Modify)

- **Type / Scope:** the `platformDb.platformTx` tests (lines 278-331).
- **Proposed changes:**
  - Update the `PlatformContext` literals to the new actor type.
  - A person actor appends `actor_kind = 'person'` and the actor ID.
  - A non-UUID person ID is refused before `BEGIN`.
  - With `append: "provisioning"`, an action outside the list fails the commit.

#### Phase 2: the provisioning service

##### 10. `services/api/src/audit/actions.ts` (Modify)

- **Type / Scope:** audit vocabulary.
- **Proposed changes:**
  - Add `"console:create-tenant"` and `"console:invite-tenant-admin"` to the TypeBox `Command` union.
  - Export `type CommandSource = Static<typeof Command>`, the single type for an audit source.
  - Add `users.tenant_admin.platform_invited`: target `membership`, stage `done`, details `{ invitation_id: Uuid, person_id: Uuid, platform_seq: Digits, outcome: "invited" | "renewed" }`.
  - The entry check already allows a reason on any action (`audit/entry.ts:69`), so the reason needs no change.

##### 11. `services/api/src/audit/outside-effect.ts` (Modify)

- **Type / Scope:** F-05 helper.
- **Proposed changes:**
  - `OutsideEffect` gains `reason?: string`, written on the `requested` row only.
  - `complete(q, result, requestSeq: bigint)`.
  - `refused` is unchanged.
  - Update the doc comment.

##### 12. `services/api/src/users/invitations.ts` (Create), `services/api/src/routes/invitations.ts`, `services/api/src/routes/people.ts`, `services/api/src/users/repair.ts` (Modify)

- **Type / Scope:** shared invitation constants.
- **Proposed changes:**
  - `users/invitations.ts` exports `INVITATION_DAYS`, moved from `routes/invitations.ts`, and `emailKey(tenantId, email)`, moved from `users/repair.ts:62`. `emailKey` builds F-31's lock key and lower-cases the email.
  - The two routes and the repair step import both, which replaces their three inline copies of the key.

##### 13. `services/api/src/provision/service.ts` (Modify)

- **Type / Scope:** provisioning service.
- **Proposed changes:**
  - **Types:**
    - rename the local `Command` to `CliCommand` (the four CLI values);
    - audit details use `CommandSource` from item 10;
    - export `RefusalCode`, the codes of the §3 table plus `domains-required`;
    - `ProvisionRefused` takes a `code`.
  - **Signatures:** every exported function takes `ctx: PlatformContext` first; remove the private `context()`. `ProvisionDeps`:
    - `codeTtlS` becomes optional (only `createSuperAdmin` and `resetCredentials` need it);
    - `logger` becomes a full `Logger`, for `provision.tenant_stuck`.
  - **Organizations:** factor `orgByAlias`'s paging loop into `listOrgs()`, used by `orgByAlias` and `listTenants`.
  - **`createTenant`:** Technical Plan §2 gives the order of checks, the steps and the hooks. Notes:
    - the lock is `withLock("humanagi.tenant-create:" + alias)`, and `"busy"` refuses with `in-progress`;
    - an empty domain list refuses with `domains-required`;
    - F-04's early check that the admin's email is within the domains is removed. `allowNew` takes its place, and an existing account outside the domains is accepted (D4);
    - it returns the `TenantIssued` type: `{ email, personId, tenantId, link, code: string | null, invitedUntil }`.
  - **`inviteTenantAdmin`:**
    - runs under `withLock(emailKey(tenantId, email))`, and `"busy"` refuses with `in-progress`;
    - follows Technical Plan §2, reading the alias through `GET /organizations/{orgId}`;
    - returns `{ membershipId, personId, link, code: string | null, invitedUntil }`.
  - **`listTenants`:** `prov_tenants()` joined to the aliases from `listOrgs()`. It logs `provision.tenant_stuck` (tenant ID and age) for each `provisioning` tenant older than one hour.
  - **`setEmailDomains`** uses `prov_set_email_domains`.
  - **Messages** lose their CLI flag text.

##### 14. `services/api/src/provision/cli.ts` (Modify)

- **Type / Scope:** bootstrap commands.
- **Proposed changes:**
  - `COMMANDS` and `FLAGS` are keyed on `CliCommand`.
  - Each command builds `{ requestId: "cli:<command>:<uuid>", actor: { kind: "system" } }` and passes it.
  - Export `print` and `main` for the tests. `print` handles `Issued` and `TenantIssued`:
    - the human-readable output gives the link, the code when present, and "Invited until <time>";
    - without a code it says the person signs in with their existing password;
    - `--json` prints `{ email, personId, tenantId, link, code, invitedUntil }`, with `code` null when there is none.
  - Refusal codes map to messages with flag hints (`--email-domains`, `--alias`). `tenant-exists` reads: "This tenant is already active. If no one has signed in yet, re-invite the first admin from the console's Tenants page."
  - Exit codes are unchanged: 1 for a refusal, 2 for a failure.

##### 15. `services/api/src/provision/broker-client.ts` (Modify: interface and errors)

- **Type / Scope:** the `BrokerClient` interface. It moves into Phase 2 so the fakes can use it.
- **Proposed changes:**
  - `BrokerClient` gains `listTenants()`, `createTenant(requestId, body)` and `inviteTenantAdmin(requestId, body)`.
  - New errors: `ProvisionRefusedError { code }`, and `BrokerTimeout extends BrokerUnavailable`.
  - `inProcessBroker(kc, provisioning?)` takes the service as an optional argument. Without it, the three new methods throw. F-31's callers (`test/users/{invitations,remove,repair}.int.test.ts`) need no change.

##### 16. `services/api/src/testing/fakes.ts`, `services/api/src/testing/fake-keycloak.ts` (Modify)

- **Type / Scope:** test doubles.
- **Proposed changes:**
  - The fake broker client gains the three methods, with scripted refusals and delays.
  - The fake Keycloak gains `GET /organizations` (paged) and `GET /organizations/{id}`, which it lacks today.

##### 17. `services/api/test/provision/provision.int.test.ts` (Modify)

- **Type / Scope:** service integration test against the dev stack's Keycloak and the test database.
- **Proposed changes:**
  - **Recording `fetchImpl`.** `provisioner()` wraps `fetchImpl` in a recorder, so a test can check that a refusal made no Keycloak write (no POST, PUT or DELETE).
  - **Rewrites of existing tests:**
    - lines 104-146: the first admin's membership is `invited`, with `invitedUntil` 7 days ahead and no `code_expires_at`, and the platform actions are, in order:
      - `platform.tenant.requested` (requested, then succeeded);
      - `platform.tenant.registered`;
      - `platform.tenant.email_domains_set`;
      - `platform.tenant_admin.invited` (requested, then succeeded);
      - `platform.person.provisioned`;
      - `platform.tenant.created`.

      The tenant chain shows `audit.chain.opened`, `users.tenant_admin.platform_invited` and `users.role_grant.granted`, as `system`.
    - lines 181-183: repeating the create on the active tenant refuses with `tenant-exists`, makes no Keycloak write, and leaves the tenant unchanged (CUJ 6);
    - lines 187-200: an existing used account is invited without a code;
    - lines 230-250: aligned with the same rules.
  - **New create cases:**
    - a resume with different domains refuses with `domains-differ`;
    - `domain-taken` across tenants;
    - resume after a failure at each step of Technical Plan §6;
    - two concurrent creates of one alias give one `in-progress`;
    - a full lock pool throws `LockPoolBusy`.
  - **Actors:** a person actor on the platform rows, `system` on the tenant rows, and `platform_seq` equal to the `requested` row's sequence.
  - **`inviteTenantAdmin`:**
    - `tenant-has-admins`, `tenant-not-found` and `tenant-not-active` refuse with no Keycloak write;
    - the first admin re-invited gets `renewed` and a new code;
    - a replacement email gets `invited`;
    - the reason appears on both chains;
    - F-31's email lock held refuses with `in-progress`.
  - **Both append modes.** The create and invite cases run twice:
    - as `humanagi_platform` with `append: "raw"`;
    - as `humanagi_provisioner` with `append: "provisioning"`.

##### 18. `services/api/src/provision/service.test.ts`, `services/api/src/provision/cli.test.ts` (Create)

- **Type / Scope:** unit tests.
- **Proposed changes:**
  - Refusal codes for each validation path, against fakes.
  - `print` output in human-readable and `--json` forms, for a code, no code, and `tenant-exists`.

##### 19. `services/api/test/auth/sessions.int.test.ts` (Modify)

- **Type / Scope:** existing test (lines 446-461).
- **Proposed changes:** call `resetCredentials(ctx, email)` with a system context.

#### Phase 3: the broker

##### 20. `services/api/src/config.ts`, `services/api/src/config.test.ts` (Modify)

- **Type / Scope:** configuration.
- **Proposed changes:**
  - Factor `loadProvisionConfig`'s database block into `dbFromEnv(env, user, passwordVariable)`.
  - `BrokerConfig` gains:
    - `db = dbFromEnv(env, "humanagi_provisioner", "PROVISIONER_DB_PASSWORD")`;
    - `publicOrigin`, from `PUBLIC_ORIGIN`.
  - Named constants, not settings: `PLATFORM_VERB_TIMEOUT_MS = 30_000`, `PLATFORM_ACTIONS_PER_HOUR = 20`, `BROKER_DB_CONNECTIONS = 4` and `BROKER_LOCK_CONNECTIONS = 2`.
  - Tests cover a missing and an empty password.

##### 21. `services/api/src/provision/broker.ts` (Modify)

- **Type / Scope:** broker server.
- **Proposed changes:**
  - **The service.** `BrokerOptions` gains `provisioning`: the service on `createPlatformDb(cfg.db, { max: BROKER_DB_CONNECTIONS, lockMax: BROKER_LOCK_CONNECTIONS, applicationName: "humanagi-broker", append: "provisioning" })`.
  - **Routes.** A separate `PLATFORM_VERBS` map, with its own registration loop, serves `tenant.list`, `tenant.create` and `tenant.invite_admin` and dispatches to `provisioning`. F-31's `VERBS` loop is unchanged.
  - **Requests:**
    - Bodies use the same field limits as the routes, with `actorId` a UUID.
    - `X-Request-Id` is required and must match the shared `CORRELATION_ID_PATTERN` (`packages/shared/src/logger.ts`); otherwise the broker responds with 400.
  - **Responses:**
    - `ProvisionRefused` responds with `{ error: "refused", code }`, with the status from the §3 table;
    - `InviteeRefused` responds with `email-invalid`;
    - `LockPoolBusy` responds with 503 and `Retry-After: 5`;
    - other errors respond with 502.
  - **Logs** carry `request_id`, `actor_id` and `refusal`. F-31's six verbs are unchanged.
  - **Health is unchanged.**
  - **The header comment** says the broker now has a database login, limited to the provisioning functions.

##### 22. `services/api/src/provision/broker-client.ts` (Modify: HTTP client)

- **Type / Scope:** `api`'s HTTP broker client.
- **Proposed changes:**
  - A `PLATFORM_VERBS` path map.
  - The three calls send `X-Request-Id` and use `PLATFORM_VERB_TIMEOUT_MS`.
  - Error mapping:
    - `refused` → `ProvisionRefusedError`;
    - 503 → `BrokerUnavailable`, carrying `retryAfter`;
    - timeout → `BrokerTimeout`.

##### 23. `services/api/src/provision/broker.test.ts`, `services/api/test/provision/broker.int.test.ts` (Modify)

- **Type / Scope:** broker tests.
- **Proposed changes:** for each new verb:
  - a valid body;
  - an unknown property refused;
  - a missing or malformed `X-Request-Id` refused;
  - refusals with the §3 status and code;
  - `LockPoolBusy` → 503 with `Retry-After`;
  - a Keycloak failure → 502;
  - the request ID used as the audit request ID;
  - no code in the logs.

##### 24. `deploy/compose/docker-compose.yml` (Modify)

- **Type / Scope:** deployment.
- **Proposed changes:**
  - `postgres.networks: [internal, provision]`.
  - `provision-broker` gains:
    - `depends_on: postgres` (healthy);
    - `PROVISIONER_DB_PASSWORD`, `PUBLIC_ORIGIN`, `DB_HOST`, `DB_PORT` and `DB_NAME`.
  - The comments on the broker and on the `provision` network list "api, provision-broker, keycloak and postgres". `dev.sh` already runs `db-provision` before `up`, so it needs no change.

##### 25. `deploy/compose/scripts/check-isolation.sh` (Modify)

- **Type / Scope:** isolation check.
- **Proposed changes:**
  - Replace the broker's postgres curl probe with a TCP connect from inside the broker, which must succeed: `docker exec "$broker" node -e 'require("net").connect(5432,"postgres").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1))'`.
  - Keep the probes that it cannot reach objectstore or nginx.
  - Add a grant probe: `docker exec "$pg" psql -U humanagi_provisioner -d <db> -c 'select 1 from app.platform_grants'` over the local socket (`trust`, `pg_hba.conf:5`). It must fail with "permission denied".

##### 25a. `services/api/src/provision/invitee.ts`, `services/api/src/testing/fake-keycloak.ts`, `services/api/src/provision/invitee.test.ts`, `services/api/test/provision/provision.int.test.ts` (Modify)

Added to Phase 3 by the author on 2026-12-16, after the Phase 2 finding.

- **Type / Scope:** F-31's "unused" rule, for an account whose code step failed.
- **The gap:** `ensureInvitee` creates the account, then sets the code. If setting the code fails, the account has no password and no `humanagi.code_set_at`, so the rule counts it as used. A resumed create, or a re-invite, then joins it without a code, and the admin can never sign in.
- **Proposed changes:**
  - `isUnused` also counts as unused an account that:
    - has no password credential;
    - carries a `humanagi.provisioned_for` tag, so this platform created it;
    - has no identity-provider link (`GET /users/{id}/federated-identity` is empty).

    Nobody can have signed in to such an account. An account that signs in through single sign-on has no tag; one that was later linked to an identity provider has a link.
  - Ownership is unchanged: `owned` still requires the calling tenant's tag, and no other organization.
  - The fake Keycloak answers `GET /users/{id}/federated-identity`.
  - **Tests:**
    - unit tests: a tagged account with no password gets a code; an untagged one, and a tagged one with a link, count as used;
    - the integration test's resume cases include a failure at the code step.

#### Phase 4: the API routes

##### 26. `services/api/src/routes/schemas.ts`, `services/api/src/routes/invitations.ts`, `services/api/src/provision/broker.ts` (Modify)

- **Type / Scope:** shared schemas.
- **Proposed changes:**
  - Move the email and person-name schemas, defined today in `routes/invitations.ts:65-66` and `broker.ts:26-27`, into `routes/schemas.ts`.
  - All three files import them.

##### 27. `services/api/src/routes/platform-tenants.ts` (Create)

- **Type / Scope:** Fastify routes.
- **Proposed changes:**
  - The three routes of "Route contracts", each with `config.auth = { authority: "platform", mfa: true }`. The two POST routes have `config.audit = "none"`.
  - **Input:** the admin email is lower-cased. Each domain goes through `normalizeDomain`; a failure or a duplicate responds with 400 `validation`.
  - **Checks, in order:**
    1. `db.platformGrantForEmail(email)` → 403 `forbidden` ("This person cannot be invited.");
    2. `limit.take(personId)` → 429 `rate-limited`;
    3. the broker call, with `request.id` as the request ID and `request.principal.personId` as `actorId`.
  - **Responses:**
    - `ProvisionRefusedError` → the §3 problem type (`in-progress` maps per route);
    - other errors go to the problem handler (item 29);
    - a 201 with a code sets `Cache-Control: no-store`.

##### 28. `services/api/src/audit/no-audit-routes.ts` (Modify)

- **Type / Scope:** reviewed list of routes that write no audit rows themselves.
- **Proposed changes:** add `POST /v1/platform/tenants` and `POST /v1/platform/tenants/:tenantId/admins`, with the reason "The provisioning broker writes the platform and tenant rows in its own transactions (F-39)."

##### 29. `services/api/src/plugins/problem.ts` (Modify)

- **Type / Scope:** problem types and the error handler.
- **Proposed changes:**
  - **Added types:**
    - 409: `alias-taken`, `tenant-exists`, `domains-differ`, `domain-taken`, `tenant-has-admins`, `tenant-not-active`, `provisioning-in-progress`;
    - 503: `provisioning-unavailable`;
    - 504: `provisioning-timeout`.
  - **Reused types:** `name-taken`, `forbidden`, `not-found`, `validation`, `rate-limited`, `email-domain-not-allowed`, `pending-elsewhere` and `invitation-in-progress`.
  - **The handler:**
    - maps `BrokerTimeout` to `provisioning-timeout`, before its existing `BrokerUnavailable` case;
    - maps `BrokerUnavailable` raised on a `/v1/platform/` route to `provisioning-unavailable`, with `Retry-After` when present.

##### 30. `services/api/src/server.ts` (Modify)

- **Type / Scope:** wiring.
- **Proposed changes:** register `platformTenantRoutes({ db, broker, limit: createInvitationLimit(PLATFORM_ACTIONS_PER_HOUR, now), logger })`. With `NO_BROKER`, every route responds with 503.

##### 31. `services/api/openapi/v1.json` (Modify)

- **Type / Scope:** contract snapshot.
- **Proposed changes:** regenerate in the same change as item 27 (see the phase gate). The change is additive only.

##### 32. `services/api/test/users/harness.ts` (Modify)

- **Type / Scope:** test harness.
- **Proposed changes:** add `platformSession(personId, { mfaAt })`. It creates a platform-authority session row and returns its cookie, mirroring the tenant session helper (lines 141-156).

##### 33. `services/api/src/routes/platform-tenants.test.ts`, `services/api/test/users/platform-tenants.int.test.ts` (Create)

- **Type / Scope:** route tests. The unit tests use the fake broker. The integration tests use `inProcessBroker(kc, provisioning)`, with a provisioner platform database and `append: "provisioning"`.
- **Proposed changes:**
  - **Access:**
    - a tenant session gets 403;
    - a platform session without a fresh step-up gets the step-up problem;
    - no session gets 401.
  - **Checks:**
    - an admin email with a platform grant gets 403 `forbidden`;
    - the 21st call in an hour gets 429 with `Retry-After`;
    - a duplicate or invalid domain gets 400.
  - **Error mapping:**
    - each refusal maps to its §3 problem, and `in-progress` maps per route;
    - a broker timeout gets 504, and the broker being down gets 503.
  - **Codes:**
    - a create returns a code with `no-store`;
    - an existing account returns no code.
  - **The list:** platform columns plus `awaitingFirstAdmin`.
  - **End-to-end audit** (this replaces an audit-coverage driver, because the routes declare `audit: "none"`):
    - the platform chain shows the super admin as actor and `api`'s request ID;
    - the tenant chain shows `system`, `platform_seq` and the reason;
    - CUJ 6 leaves the tenant unchanged;
    - a re-invite after activation gets `tenant-has-admins`.

#### Phase 5: the console

##### 34. `apps/console/src/pages/people-api.ts`, `apps/console/src/pages/users/InvitationResult.tsx` (Modify)

- **Type / Scope:** reuse.
- **Proposed changes:**
  - Export `call()` from `people-api.ts`.
  - Narrow `InvitationResult`'s prop to `Pick<Invitation, "link" | "code" | "codeWithheld">`, in place. F-31's `InviteDialog` still passes an `Invitation`.

##### 35. `apps/console/src/pages/tenants/tenants-api.ts` (Create)

- **Type / Scope:** TanStack Query hooks.
- **Proposed changes:**
  - `useTenants()`, `useCreateTenant()` and `useInviteTenantAdmin(tenantId)`, through `call()`.
  - Mutations invalidate the list on success, on 409 `provisioning-in-progress` or `invitation-in-progress`, and on 504.
  - No `refreshOnForbidden`: platform routes never respond with `forbidden` for a session change.

##### 36. `apps/console/src/pages/tenants/TenantsPage.tsx`, `CreateTenantDialog.tsx`, `InviteTenantAdminDialog.tsx`, `labels.ts` (Create)

- **Type / Scope:** page and dialogs.
- **Proposed changes:**
  - **The page:** the DataTable and actions of Technical Plan §7. "Re-invite first admin" appears only when `awaitingFirstAdmin` is true.
  - **"Finish setup"** opens `CreateTenantDialog` with the name, alias and domains filled in and read-only, and the admin fields empty.
  - **`InviteTenantAdminDialog`** takes the admin and an optional reason. After a 504 on a create, the "Refresh" banner offers "Recover the first admin's code", which opens this dialog for the tenant with that reason filled in.
  - **Results** use `InvitationResult`.
  - **The status chip** uses neutral tokens with icon and word: `loader` with "Setting up", `check` with "Active", `ban` with "Suspended" (`pause` is the Paused robot status's reserved icon, CLAUDE.md §20.5). It uses no status or severity colour.
  - The page and dialogs use design tokens only, render in both themes, and are fully keyboard reachable.

##### 37. `apps/console/src/features.ts`, `apps/console/src/dev/preview-features.ts`, `apps/console/src/features.test.ts`, `apps/console/src/shell/Shell.test.tsx`, `apps/console/src/shell/registry.test.ts` (Modify); `apps/console/src/dev/preview-pages.tsx` (Delete)

- **Type / Scope:** feature registry.
- **Proposed changes:**
  - Move the Tenants descriptor to `productionFeatures`, with the same id, path, capability `tenants.manage` and nav, loading `TenantsPage`.
  - `previewFeatures` becomes empty.
  - Delete `preview-pages.tsx`, which holds only `TenantsPreview`.
  - Update the pinned-list test, and the "Tenants preview" comments at `Shell.test.tsx:10` and `registry.test.ts:10`.

##### 38. `apps/console/src/pages/tenants/TenantsPage.test.tsx`, `CreateTenantDialog.test.tsx`, `InviteTenantAdminDialog.test.tsx` (Create)

- **Type / Scope:** component tests (Vitest browser mode, both themes, axe).
- **Proposed changes:**
  - **The list:** all three statuses. The re-invite action shows only when the tenant awaits its first admin. "Finish setup" fills in and locks the stored fields.
  - **Codes:** the code is shown once and gone after closing.
  - **Errors:**
    - refusals map to field errors or a banner;
    - 503 shows "Try again";
    - 504 shows "Refresh" with the recovery action.
  - **Accessibility:** axe passes in dark and light themes.

##### 39. `apps/console/e2e/shell/tenants.spec.ts`, `apps/console/e2e/support/tenants.ts` (Create)

- **Type / Scope:** shell end-to-end test against a mocked API, modelled on `e2e/support/people.ts`.
- **Proposed changes:**
  - A super admin sees Tenants in the nav, and a tenant admin does not.
  - The create flow with a mocked 201.
  - axe on the page and dialogs.

#### Phase 6: the stack journey and documents

##### 40. `apps/console/e2e/auth/global-setup.ts`, `apps/console/e2e/auth/stack.ts`, `apps/console/e2e/auth/onboarding.spec.ts` (Modify)

- **Type / Scope:** stack end-to-end test.
- **Proposed changes:**
  - **`global-setup.ts`:** each run uses its own domains, `${run}.stack.example.test` for tenant A and `${run}-b.stack.example.test` for tenant B, with matching admin emails. D6 refuses shared domains, and the setup reruns on an existing stack. The admins are invited until their first sign-in, which the setup already performs.
  - **`stack.ts`:** `bootstrap()` parses the new `--json` shape; `Issued.code` becomes `string | null`.
  - **`onboarding.spec.ts`,** a new journey with its own domain:
    1. The super admin signs in with a step-up, creates a tenant on the page, and copies the link and code.
    2. The new admin signs in with the code, sets a password and an authenticator, and lands as an active tenant admin.
    3. The tenant's row no longer offers "Re-invite first admin".

##### 41. `docs/adr/0040-console-tenant-provisioning.md` (Create)

- **Type / Scope:** ADR.
- **Proposed changes:** the content of Technical Plan §8 in the ADR template, including the accepted risks from Risks & Mitigations. Its status becomes Accepted when the design is approved.

##### 42. `docs/adr/0031-platform-admin-path.md`, `docs/adr/0033-invitations-temporary-password-and-code.md`, `docs/adr/0034-tenant-provisioning-keycloak-postgresql.md`, `docs/adr/0037-database-roles-and-tenant-context.md`, `docs/adr/README.md` (Modify)

- **Type / Scope:** ADR notes. Accepted ADRs are not rewritten. Each gets a dated "Amended by ADR-0040" note with the text of Technical Plan §8.
- **Proposed changes:**
  - **ADR-0031:** its Decision section's `humanagi_platform` bullet.
  - **ADR-0033:** the first-admin re-invite of existing accounts, and the invited first admin.
  - **ADR-0034:** the "no database login" clause.
  - **ADR-0037:** the role table.
  - **README:** list ADR-0040.

##### 43. `CLAUDE.md`, `docs/architecture/architecture-design.md` (Modify)

- **Type / Scope:** source documents.
- **Proposed changes:**
  - The `provision-broker` container row: it now also holds the provisioning database login (`humanagi_provisioner`, limited to the provisioning functions) and reaches `postgres` on its network.
  - The ADR list: ADR-0040 was written in F-39.
  - The Membership row lists statuses only and needs no change.
  - Remind the author to copy the architecture document's edits into the claude.ai original.

##### 44. `docs/backlog.md` (Modify)

- **Type / Scope:** backlog.
- **Proposed changes:**
  - Set F-39 to `approved` at approval, `building` during the build and `done` at the end.
  - Reword its invite line to: "The super admin can re-invite a tenant's first admin until someone has signed in (design D2); an active tenant's admins invite others (F-31); a locked-out admin is reset on the host with `person:reset-credentials`."

##### 45. `deploy/humanagi-cli/README.md`, `services/api/README.md` (Modify)

- **Type / Scope:** operator and developer guides.
- **Proposed changes:**
  - **CLI README:**
    - `tenant:create` invites the first admin for 7 days, and may print no code for an existing account;
    - it refuses with `tenant-exists` and `domain-taken`;
    - the console Tenants page does the same;
    - `person:reset-credentials` recovers a locked-out tenant admin;
    - `PROVISIONER_DB_PASSWORD` is new.
  - **API README:** the broker's database login, and the platform routes.

##### 46. `docs/designs/F-39-super-admin-create-tenant.md` (Modify)

- **Type / Scope:** this design. It is updated at approval, and "Build notes" are appended per phase.

### Verification Plan

- **Build:**
  - `pnpm install`;
  - `pnpm typecheck`;
  - `pnpm --filter console build`, with the bundle budget check (`check:budget`).
- **Unit tests:** `pnpm test`, covering items 18, 23, 33 and 38.
- **Database tests:** `pnpm test:db`, covering items 7–9, 17 and 33, including `audit_verify` on both chains.
- **Static checks:**
  - `pnpm lint`;
  - `tools/check-migrations-forward-only.sh`;
  - `tools/check-audit-migrations.sh` (the `audit-reviewed` markers);
  - `pnpm check:docs`;
  - `oasdiff breaking` in CI.
- **Isolation:** `deploy/compose/scripts/check-isolation.sh` (item 25).
- **End to end:**
  - the shell and image projects, with axe on the new page and dialogs in both themes;
  - `pnpm test:stack`, with `STACK_TRUST_ANY_CERT=1` locally (item 40).

### Build notes

#### Phase 1: database and its wiring (2026-12-16)

- **Built:** items 1–9.
  - The migration is `20261218100000_console_provisioning.sql`.
  - `db-provision`, `api-test` and `.env.example` carry `PROVISIONER_DB_PASSWORD`.
  - `PlatformActor`, the `createPlatformDb` options and `withLock` are in `db/platform.ts`.
  - The shared lock helper is `db/locks.ts`, and `withEmailLock` now calls it.
- **Moved forward from Phase 2:** `users.tenant_admin.platform_invited` is added to `audit/actions.ts` now (item 19's entry), because the migration writes it and the phase gate puts an action in the same change as the code that writes it.
- **`ProvisionRefused`:** it moved to `provision/refused.ts`, so `db/platform.ts` can raise it for `humanagi:domain-taken` without importing the service. `service.ts` re-exports it. For now it carries only a message; Phase 2 adds the refusal codes.
- **Helpers:**
  - `setTenantActive` and `openTenantChain` now answer whether they changed anything. `chainOpened` is removed, because `prov_open_tenant_chain` checks for itself.
  - `TenantRow` gains `orgId`, `emailDomains` and `createdAt`.
  - `service.ts` is adapted to the new return values; its behaviour is unchanged.
- **Function details the plan left open:**
  - `prov_tenants` is not `STABLE`, because it sets `app.tenant_id` per row.
  - `prov_platform_audit_append` also refuses a `system` actor that has an ID.
  - `prov_invite_tenant_admin` requires the invitation ID, expiry, platform sequence and request ID.
  - Its `users.role_grant.granted` row uses F-31's detail form (`person_id`, `role`, `site_id`), with no `tenant_id`.
- **Tests:** in `provisioner.int.test.ts`, every created tenant also has its chain opened, because the verifier that runs after each case reports a tenant without one.
- **Gate:**
  - Passed: lint, typecheck, `pnpm test` (330 tests), `pnpm test:db` (the full run, plus a re-run of the three changed files after one test fix), the shell end-to-end tests, `check:docs`, both migration checks, `check-isolation.sh`, and `docker compose config` with `.env.example`.
  - Not passed locally: the image end-to-end project. Run against the dev stack's Nginx (`humanagi/nginx-dev`), 5 of its 9 tests fail on the dev image's CSP and because the API is running. Phase 1 changes no console or Nginx code; CI's console-image job runs it against the production image.

#### Phase 2: the provisioning service (2026-12-16)

- **Built:** items 10–19.
  - `users/invitations.ts` holds `INVITATION_DAYS` and `emailKey`.
  - `service.ts` takes the platform context everywhere, and adds `inviteTenantAdmin`, `listTenants` and `listOrgs`.
  - The command line prints the invitation form.
  - The broker client interface and errors are in place, along with the fakes.
- **Where the audit source comes from:** `details.command` follows the actor. `system` writes the command-line value; a person writes the console value. `inviteTenantAdmin` always writes `console:invite-tenant-admin`, because it has no command.
- **Refusal codes:** `RefusalCode` and the messages are in `provision/refused.ts`. Besides the §3 codes and `domains-required`, it holds three codes that only the bootstrap commands reach: `account-exists`, `person-not-found` and `person-ambiguous`. `ProvisionRefused` takes a code and an optional message.
- **Broker client:**
  - `listTenants` takes a request ID, because §3 has every request on the new verbs carry one.
  - The platform verbs' types carry times as ISO strings, as on the wire.
  - Until Phase 3, the HTTP client's three platform methods reject with `BrokerUnavailable`.
- **F-31 tests changed:** `test/users/invitations.int.test.ts` and `remove.int.test.ts` build their broker object by hand, so each gained three delegating lines. The plan expected no change.
- **The tenant summary:** `alias` is `string | null`; null means the organization is missing from Keycloak. Phase 4 decides how the route shows it.
- **The command line:** its platform database has one lock connection, for the alias lock.
- **Finding, not fixed:** F-31's invitee rule counts an account as unused only when it has its code marker. If setting the code fails after the account is created, the account has no password and no marker, so a resumed run, or a re-invite, treats it as used and issues no code. The resume test leaves that step out. This needs the author's decision, because it changes F-31's ownership rule.
- **Stack tests, brought forward from Phase 6 (item 40):** CI's console-stack job failed on the Phase 1 push. The stack setup gave two tenants one domain, which D6 refuses. Fixed now:
  - `global-setup.ts` gives each tenant its own domain per run (`${run}.stack.example.test` and `${run}-b.stack.example.test`) and records tenant A's in `people.json`;
  - `onboarding.spec.ts` invites at that domain;
  - `stack.ts`'s `Issued.code` is `string | null`, and `pages.spec.ts` narrows the super admin's code.

  The new console journey in item 40 stays in Phase 6, because it needs the Tenants page.
- **Gate:**
  - Passed: lint, typecheck, `pnpm test` (351 tests), `pnpm test:db` (315 tests, the full run), the shell end-to-end tests (35), `pnpm test:stack` (22 tests), `check:docs`, `check:workspaces`, both migration checks, `check-isolation.sh`, and a run of two command-line refusals through the `provision` container.
  - Not run locally: the image end-to-end project, as in Phase 1.

#### Phase 3: the broker (2026-12-16)

- **Built:** items 20–25 and 25a.
  - The broker serves `tenant.list`, `tenant.create` and `tenant.invite_admin` over the `humanagi_provisioner` login.
  - `api`'s HTTP client calls them with `X-Request-Id`, a 30 s timeout and the §3 error mapping.
  - `postgres` joins the `provision` network, and the isolation check probes the new route and the login's lack of table rights.
- **CI after Phase 2:** green, including console-stack.
- **Broker details the plan left open:**
  - Without a provisioning service, the platform verbs answer 503. Only the unit tests build a broker without one.
  - The three command-line-only refusal codes answer 422 if they ever reach the broker.
  - `tenant.list` runs as `system`, because its body names no actor.
  - A person without the platform grant is refused by `prov_platform_audit_append` when the first audit row is written. That surfaces as a 502, with nothing written; the integration test checks it.
- **Client:** `BrokerClientConfig.platformTimeoutMs` is optional and defaults to `PLATFORM_VERB_TIMEOUT_MS`. It exists so the client test can check the `BrokerTimeout` mapping without waiting 30 s. A new `broker-client.test.ts` runs against a local plain-HTTP server.
- **Item 25a:** `isUnused` also counts as unused an account that carries the platform's tag, has no password, and has no identity-provider link. This costs one more Keycloak read for an account with no password. Accounts listed by F-31's repair step follow the same rule, so the repair can now discard such an account once its invitation expires.
- **Operations note:** moving `postgres` onto the `provision` network recreates the container. Keycloak answered 500 to the broker's sign-in until it reconnected to the database, about 20 seconds later. `humanagi upgrade` restarts the stack, so only a hand-run `docker compose up -d postgres` shows this.
- **Gate:**
  - Passed: lint, typecheck, `pnpm test` (386 tests), `pnpm test:db` (319 tests, the full run), the shell end-to-end tests (35), `pnpm test:stack` (22), `check:docs`, `check:workspaces`, both migration checks, `docker compose config` with `.env.example`, and `check-isolation.sh` against the recreated stack.
  - Also checked: a live `tenant.list` from `api` over mutual TLS.
  - Not run locally: the image end-to-end project, as before.

#### Phase 4: the API routes (2026-12-16)

- **Built:** items 26–33. `routes/platform-tenants.ts` holds the three routes, which are registered in `server.ts` with their own rate limit of `PLATFORM_ACTIONS_PER_HOUR`. The changes:
  - nine new problem types;
  - the handler maps `BrokerTimeout` to 504, and `BrokerUnavailable` on `/v1/platform/` to 503 `provisioning-unavailable`;
  - two entries in the reviewed no-audit list;
  - a regenerated OpenAPI snapshot (316 lines, additions only);
  - the shared `Email` and `PersonName` schemas in `routes/schemas.ts`.
- **Details the plan left open:**
  - **Problem details:** each refusal answers with the plain message of its code. `refused.ts` now exports `refusalMessage`.
  - **Codes that should never arrive:** a refusal the routes should never see answers 500. That covers the command-line-only codes, and any refusal on the list.
  - **Domains:** they are normalized after the schema check, and a failure names the index, for example "emailDomains/1 is a duplicate."
  - **`TenantSummary.alias`:** it is `string | null` in the response schema, because the broker answers null when the tenant's organization cannot be read. The route contract left the type unstated.
  - **Empty reason:** Fastify's type coercion reads `reason: ""` as `null`, like F-31's null-first unions. The unit test pins this.
  - **Timeout logging:** `api` logs a timeout as `platform.tenant.timeout`, with the request ID and the route.
- **Tests:**
  - `fakePlatformSession` was added to `testing/fakes.ts`, and `platformSession` to the users harness.
  - The session permission matrix lists the three routes: tenant sessions get 403 and no session gets 401. The super admin gets 503, because the matrix server has no broker.
  - The integration test activates the first admin the way the sign-in does, by clearing the invitation fields, to cover `tenant-has-admins`.
- **Gate:**
  - Passed: lint, typecheck, `pnpm test` (404 API tests), `pnpm test:db` (324 tests, the full run), the shell end-to-end tests (35), `pnpm test:stack` (22), `check:docs`, `check:workspaces`, both migration checks, and `check-isolation.sh`.
  - Also checked: the running dev `api` answers 401 on `GET /v1/platform/tenants` through Nginx.
  - Not run locally: `oasdiff breaking`, which is not installed here (CI runs it), and the image end-to-end project, as before.

#### Phase 5: the console (2026-12-16)

- **CI after Phase 4:** the `node` job failed on one design-system story, Select's Keyboard story in the light run. It is a timing race that Phase 4 did not cause: the story pressed ArrowDown to reopen the list while it was still closing, and the key was lost. The story now waits for the list to close and for focus to return to the trigger. Fixed in this commit.
- **Built:** items 34–39.
  - `people-api.ts` exports `call()`, and `InvitationResult` takes only the link and code fields.
  - `pages/tenants/` holds `tenants-api.ts`, `labels.ts`, `TenantsPage`, `CreateTenantDialog` and `InviteTenantAdminDialog`.
  - Tenants moved to `productionFeatures`, `previewFeatures` is empty, and `preview-pages.tsx` is deleted.
- **Deviation:** the Suspended status uses the `ban` icon, not `pause`. CLAUDE.md §20.5 reserves `pause` for the Paused robot status. Setting up uses `loader` and Active uses `check`, as planned.
- **Details the plan left open:**
  - The status chip is drawn in `TenantsPage` with the account `Tag`'s neutral classes. A tenant being set up shows "Setting up" and "since <time>".
  - Times use the format "2026-12-16 10:42", 24-hour, in the browser's time zone, because a platform page has no site.
  - Email domains are typed as one field, separated by commas or spaces. The API normalizes them.
  - The 504 banner lives on the page, not in the dialog. The dialog closes and hands over the alias; the banner offers "Refresh". Once the refreshed list shows that tenant active and awaiting its first admin, it offers "Recover the first admin's code", which opens the re-invite dialog with the recovery reason filled in.
  - "Finish setup" leaves the alias editable only when the list has none (an unreadable organization).
  - The re-invite dialog's button reads "Send again" after a 504, because a resend issues a new code.
- **Accessibility:** the console's component tests (Vitest browser mode) do not run axe, as in F-31. axe runs in the shell end-to-end tests: the page, the create dialog with its result, and the re-invite dialog, each in both themes. The component tests cover behaviour in both themes.
- **Gate:**
  - Passed: lint, typecheck, `pnpm test` (49 console tests), `pnpm test:e2e` (stories 182, design-system components 1, console components 76 including the 16 new ones, Playwright 41 including the 6 new ones), `check:budget`, `pnpm test:db` (324), `pnpm test:stack` (22), `check:docs`, `check:workspaces`, both migration checks, and `check-isolation.sh`.
  - Not run locally: the image end-to-end project, as before.

#### Phase 6: the stack journey and documents (2026-12-16)

- **Built:** items 40–45; item 46 is these notes.
  - **Item 40:** `onboarding.spec.ts` has a second journey. The super admin opens the Tenants page and creates a tenant with its own domain, `${run}-c.<run domain>`. A step-up runs first if the console asks for one. The super admin copies the link and the code. The new admin signs in with the code, sets a password and an authenticator, and `/v1/me` shows them as the tenant's admin. After a reload, the row no longer offers "Re-invite first admin". The setup parts of item 40 came in Phase 2.
  - **Item 41:** ADR-0040.
  - **Item 42:** dated "Amended by ADR-0040" notes on ADR-0031, ADR-0033, ADR-0034 and ADR-0037, and ADR-0040 in the ADR index.
  - **Item 43:** CLAUDE.md and the architecture document: the `provision-broker` row and the ADR list. The architecture document's egress table also gains the broker's `postgres` reach.
  - **Item 44:** the backlog's invite line is reworded.
  - **Item 45:** the CLI and API guides.
- **ADR-0040 has no decision ID.** It refines D-31, D-33, D-34 and D-37, so the ADR index shows "—" in its decision column. The drift check (`tools/check_doc_drift.py`) assumed one decision ID per accepted ADR, and failed on "—". It now compares only cells that are `D-nn`. Two new tool tests cover the skip, and an unknown ID still failing. CLAUDE.md §17 and the design document's Table 24 are unchanged.
- **ADR-0033's note** also records item 25a's widened "unused" rule.
- **Not done here:**
  - F-39 stays `building` until this push's CI is green and the EGM drift report on `docs/designs/` is clean (definition of done). Then it becomes `done`.
  - The author copies the architecture document's edits into the claude.ai original. That covers this phase's two rows and the earlier ones.
- **CI after Phase 5:** the story fix held; the `node` job passed.
- **Gate:**
  - Passed: lint, typecheck, `pnpm test`, `pnpm test:stack` (23 tests, including the new journey), `check:docs`, the tool tests (21), `check:workspaces`, and both migration checks.
  - Not re-run: `pnpm test:db`, `pnpm test:e2e` and `check-isolation.sh`. They passed at the Phase 5 gate, and this phase changes no code they cover.

#### Drift report (2026-12-16)

`/egm:egm-drift-report` on `docs/designs/` found six Low differences for this design, none Medium or High.
- **Corrected here:**
  - the CUJ refusal sentences now quote the console's wording;
  - item 36 names `ban` for Suspended;
  - the route contract allows a null `alias`;
  - the §3 table lists the codes only the command line reaches.
- **Accepted as built** (Phase 5 build notes):
  - axe runs in the shell end-to-end spec, not in the component tests;
  - the 504 banner sits on the Tenants page, and offers recovery once the refreshed list shows the tenant awaiting its first admin.
- **F-39 is done:** CI is green on `9a1fe75`, and the drift report has no open item for this design.

## Drift report (2026-12-17)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `fabee5f`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Accepted:** `createPlatformDb` takes a fifth option, `onAfterCommitError`, which logs errors from after-commit callbacks (F-09). The broker and the provisioning command pass it, and the command builds its logger before the platform database.
