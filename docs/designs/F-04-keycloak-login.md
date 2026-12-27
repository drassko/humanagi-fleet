# F-04 Keycloak login and roles

- **Author:** Dragan Stankovski
- **Status:** Done (built in seven phases, CI green 2026-12-15). Approved (EGM review stages 5–9 resolved, 2026-12-14; Stage 7 ended at its five-round cap with the round 5 fixes applied; Stage 8 led to the simplifications recorded in Alternatives and Risks; Stage 9 was concluded after two rounds by the author, with remaining detail decided during the build and recorded in the build notes)
- **Date:** 2026-12-14
- **Backlog item:** F-04 (milestone M1; designed in the full workflow of CLAUDE.md §5.1: brainstorm, draft, multi-stage review)
- **Implements:** CLAUDE.md §6 (tenancy, identity and roles) and the design document's "Tenancy, identity and roles" section and Table 9; design document Table 8 (User identity, Authorization); NFR-13 (every request checked for user, role and tenant); D-13; [ADR-0026](../adr/0026-keycloak-shared-realm-organizations.md). Writes the reserved [ADR-0031](../adr/0031-platform-admin-path.md), [ADR-0032](../adr/0032-mfa-step-up-for-admin-roles.md), [ADR-0034](../adr/0034-tenant-provisioning-keycloak-postgresql.md) and [ADR-0036](../adr/0036-keycloak-realm-provisioning-script.md); writes the mechanism part of the reserved [ADR-0033](../adr/0033-invitations-temporary-password-and-code.md); adds ADR-0039 (console session).
- **Background:** [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md) (the M0/M1 brief, decisions 5–11 and 15–16), [`RFC-m1-keycloak-spike.md`](RFC-m1-keycloak-spike.md) (Keycloak 26.8.2 evidence), the F-04 brainstorm held with the author on 2026-12-14, and the Goldfish review of that brainstorm the same day (seven independent reviewers; its findings and the author's decisions on them are recorded in this document, mainly under Alternatives Considered). "The review" below means that review.
- **References:** Rule numbers refer to [CLAUDE.md](../../CLAUDE.md) §2. "The tenant entry point" is `db.tx` in `services/api/src/db` (F-03, [ADR-0037](../adr/0037-database-roles-and-tenant-context.md)). "ADR-0037 T2" is its rule that platform lookups go through narrow `SECURITY DEFINER` functions; "T6" is its rule that migrations create objects as `humanagi_owner` and run data steps as `postgres` afterwards. The four database roles (ADR-0037): `humanagi_owner` owns the schema and never logs in; `humanagi_tenant_rw` is the only role with rights on tenant tables, entered only inside `db.tx`, and never logs in; `humanagi_api` is the API's login; `humanagi_platform` is the login for platform-level work (provisioning and tests). "Runtime roles" in this design are the two login roles and `humanagi_tenant_rw`. "Lite" is the shorter EGM workflow for small backlog items (CLAUDE.md §5.1). Terms: **BFF** (backend-for-frontend) is the pattern where the API, not the browser, holds the sign-in; **MFA** is multi-factor authentication; **the window** is `AUTH_MFA_MAX_AGE_S`, how long a second factor counts. The **authorization code** is the short-lived OIDC code Keycloak hands back after sign-in; the **one-time code** is the temporary password a bootstrap command prints for a person's first sign-in. "Sign in" is the act ("login" appears only in route and cookie names); the **second factor** is the requirement and **OTP** its method. **Step-up** means only the immediate second redirect inside one sign-in, sent without `prompt=login`, that asks for the OTP after a level-1 password sign-in. Asking for the second factor in a sign-in's first request (`acr_values=mfa`, always with `prompt=login`) is a **second-factor sign-in**; `step_up=1` on `/v1/auth/login` requests one. The login cookie counts step-ups only. Internal references read "Technical Plan §n"; inside the Technical Plan a bare "§n" means the same.

--------------------------------------------------------------------------------

## Overview

F-04 lets people sign in to the console with Keycloak, and makes every non-public API request run as a known person with a known authority. It delivers:

- **Sign-in through the API (a backend-for-frontend).**
  - The API, not the browser, runs the OpenID Connect sign-in with Keycloak (authorization code with PKCE), as a confidential client.
  - The API checks the tokens once, when the sign-in completes, and keeps only the facts it needs in a server-side session: the person, the authority, the tenant, when the second factor was given, Keycloak's session ID and the deadlines.
  - The browser holds one opaque, httpOnly cookie. No token ever reaches browser JavaScript.
- **One authority per session.** A session is either:
  - a **platform session**: the person asked to sign in to the platform and holds the super admin grant; platform pages only; or
  - a **tenant session**: the person asked to sign in to one tenant, Keycloak's token names that tenant's organization, and the person's grants in that tenant, read under row-level security on every request, decide what they may do.

  Nothing else gives a session. A sign-in that does not match gives "No access".
- **No silent sign-in.** Every sign-in asks Keycloak for the password (`prompt=login`), so a Keycloak session left behind in a shared browser cannot sign anyone in.
- **A second factor for admins.** Platform sign-ins, the printed bootstrap links and `step_up=1` sign-ins ask Keycloak for the OTP in the first request; any other sign-in by a person holding a tenant admin grant gets the OTP step (step-up) right after the password. Admin routes refuse a session without it. By default it lasts for the whole session.
- **The realm as code.** An idempotent script configures the Keycloak realm on every `pnpm dev`, and later on every `humanagi install` and `upgrade`: clients, mappers, the step-up login flow, the provisioning account, brute-force protection, the password policy, Keycloak's event store, and the login theme. It replaces the one-time realm import.
- **Bootstrap commands.**
  - `pnpm platform:create-super-admin` creates a super admin.
  - `pnpm tenant:create` creates a tenant, its Keycloak organization, its audit chain and its first tenant admin.
  - Each new person gets a one-time code (a temporary password with required setup steps), printed once with a sign-in link. The link carries no secret.
- **Keycloak's pages match the console's sign-in layout and style**, in both themes, from the console's own style files.
- **`GET /v1/me`, settings on the server, and sign-out** replace the console's development stand-ins. The persona switcher is removed: development uses real Keycloak users.
- **Documents:** the super admin is narrowed to the platform in both roles tables, four reserved ADRs are written, ADR-0033's mechanism is written, ADR-0039 is added, and F-02's and F-05's open lines for F-04 are closed.

Inviting further users, the create-tenant screen, single sign-on with customer identity providers and support access come later (F-31, F-39, F-40).

## Inherited decisions

| Decision | Permanent home | How F-04 uses it |
| --- | --- | --- |
| Keycloak for identity (OIDC, SSO, MFA), roles from day one | [ADR-0013](../adr/0013-identity-keycloak.md) (D-13) | The only identity provider for people |
| One shared realm; each tenant is a Keycloak Organization; the organization in the token maps to the tenant; RoleGrant decides access | [ADR-0026](../adr/0026-keycloak-shared-realm-organizations.md) (D-26) | Kept. Amended by ADR-0039 (the API, not the console, gets the token; it is checked once at sign-in) and by ADR-0031 (super admin) and ADR-0032 (MFA) |
| Four database roles; tenant data only through `db.tx`; platform lookups only through narrow `SECURITY DEFINER` functions (T2); policies fail closed | [ADR-0037](../adr/0037-database-roles-and-tenant-context.md) (D-37) | Sessions, settings, persons and platform grants are reached through new definer functions; the person is resolved at sign-in, not on every request (a note in ADR-0037) |
| Every state-changing route declares `config.audit`; tenant changes commit only with an audit entry; outside effects use an intent row and an outcome row | [ADR-0035](../adr/0035-audit-hash-chain.md) (D-35), [`F-05-audit-log.md`](F-05-audit-log.md) §5–§6 | Auth routes declare their audit; the bootstrap commands write the platform chain; Keycloak calls use `runOutsideEffect` |
| MFA by step-up for the super admin and tenant admin; the API checks the token's second factor | RFC decision 5; [ADR-0032](../adr/0032-mfa-step-up-for-admin-roles.md) (reserved) | Written in this item, with the timing rules of this design |
| Organization ID as the tenant key; UNMANAGED memberships; provisioning account with `manage-users`, `manage-organizations` and the `kc-admin-api` scope; tokens without the organization claim or the `humanagi-api` audience refused for tenant sessions | RFC decision 6; ADR-0034 and [ADR-0036](../adr/0036-keycloak-realm-provisioning-script.md) (reserved) | Kept, except the `humanagi-api` audience: under the backend-for-frontend the API never uses an access token, so the audience check returns with the bearer adapter (F-21, F-24) |
| The super admin is narrowed to the platform; everything inside a tenant goes through support access (F-40) | RFC decision 7; [ADR-0031](../adr/0031-platform-admin-path.md) (reserved) | Written in this item; both roles tables change in this item's PR |
| Invitation = a link with no secret plus a Keycloak temporary password as the one-time code; the API enforces expiry | RFC decision 8; [ADR-0033](../adr/0033-invitations-temporary-password-and-code.md) (reserved, F-31) | The mechanism is written and built here for the first tenant admin (author, 2026-12-14); F-31 adds the rest |
| Tenant creation and the first super admin through bootstrap commands over one provisioning service; every run audited | RFC decisions 9–10; [ADR-0034](../adr/0034-tenant-provisioning-keycloak-postgresql.md) (reserved) | Written and built here |
| Realm configuration by our own idempotent script; `--import-realm` retired | RFC decision 11; [ADR-0036](../adr/0036-keycloak-realm-provisioning-script.md) (reserved) | Written and built here |
| Per-person settings on the server, returned by `/v1/me`, cached in the browser | RFC decision 15 | Built here |
| Keycloak's sign-in and credential events are recorded by Keycloak's event store, kept at least 12 months | ADR-0035; CLAUDE.md rule 16 | The realm script sets the retention |
| `/v1/me` returns grants; console and API compute capabilities with the shared functions; reserved colours only in `tones.ts`; themes never mixed | [`F-02-console-shell.md`](F-02-console-shell.md); [ADR-0038](../adr/0038-console-components-shadcn-tailwind.md); rules 21–23 | `/v1/me` built on `MeResponseSchema`; Keycloak's pages follow the tokens in both themes |
| TLS 1.3 with verification on every internal hop; outbound access only for `exporter` and `keycloak` | [ADR-0030](../adr/0030-tls-on-internal-hops.md), [ADR-0028](../adr/0028-per-container-egress-allow-list.md) | The API reaches Keycloak inside the network; there is no Keycloak → API hop in M1 (back-channel logout is deferred) |

## The Problem

The platform has a database that refuses tenant data without a tenant and an audit log that refuses changes without an actor, but nothing yet tells it who is asking:

- **No one can sign in.** Keycloak runs, but its dev realm has no client, no mapper, no login flow and no password policy. The API has no login and no token check. The console answers `/v1/me` from synthetic personas chosen in a menu, and its sign-out only clears a cache.
- **The realm cannot change.** The dev realm is a JSON file imported once; Keycloak skips the import when the realm exists, so no change reaches an existing volume, and an install would have no way to receive one. The seed also uses MANAGED memberships, which tie a user to one organization, while the platform needs UNMANAGED ones (one person, several tenants).
- **Tokens in the browser can be stolen.** The M0/M1 brief assumed the console holds tokens and sends them as a bearer header, where any script that runs in the console's page could take them. The author does not accept that risk.
- **The super admin is too broad, and nothing stores who is one.** The roles tables give the super admin "Yes" on users, sites and integrations inside every tenant, which the M0/M1 brief narrowed to the platform. No table or realm setting records the super admin role today. And a token without an organization claim cannot stand for "platform": Keycloak issues exactly such a token to anyone who asks for an organization they are not in.
- **Admins need a second factor, but Keycloak does not know who is an admin.** Roles live in PostgreSQL and differ per tenant. ADR-0026's "conditional flow on role" cannot work.
- **No tenant can be created, and no first person exists.** Creating a tenant spans Keycloak and PostgreSQL with no shared transaction, and the platform role cannot write tenant rows. Without email, Keycloak cannot invite anyone.
- **Every request and audit row must name a real person.** F-03's tenant entry point and F-05's audit log take the person and the actor from a context that, until now, only tests fill in.
- **Keycloak's pages would break the console's look.** Its default pages use their own styles, colours and fonts, in one theme, which rule 23 does not allow beside the console.
- **Open lines are waiting on F-04.** F-02 deferred five decisions to it (No access, a 401 from `/v1/me`, platform and tenant authority in one session, `frame-ancestors`, Keycloak's theme). F-05 left the realm's event retention, the person actor, a platform transaction helper and tenant-chain opening to it.

F-31 (users and sites), F-39 (create tenant) and every later item that a person uses need F-04.

## Goals

1. **Sign-in and sign-out through the API, with no token in the browser.**
   - The API runs the OpenID Connect authorization-code flow with PKCE as a confidential Keycloak client, with the response sent as a form post so no code appears in a URL or a log.
   - At the callback it checks the ID token (issuer, audience, signature, expiry, nonce) once, and stores verified claims only: no access or refresh token is kept.
   - The browser gets an opaque, random session cookie (httpOnly, Secure, SameSite=Strict). Short-lived, separate login cookies carry each sign-in's state between the start and the callback.
   - Sign-out ends the session, then sends the browser to Keycloak's own logout, so Keycloak's session ends too.
   - Sessions end after 30 minutes without user activity and after 10 hours at most (both configurable); Keycloak's session lengths are set from the same values.
2. **Every request runs as one principal.**
   - One `authenticate` step turns the cookie into a principal: person, authority (platform, or one tenant), tenant ID, and the time of the second factor.
   - Tenant routes run `db.tx` with the person as actor; the person's grants are read under row-level security on every request, so a revoked grant or a suspended membership applies on the next request.
   - The same step takes a bearer adapter later (workers, integrations; F-21, F-24) without changing the routes.
3. **One authority per session, from what the sign-in asked for.**
   - A sign-in states its authority: `platform`, or `tenant` with the organization alias.
   - Platform: the person must hold the super admin grant, stored in PostgreSQL: created only by `platform:create-super-admin`, audited; the provisioning account cannot grant it.
   - Tenant: the token must name that organization, which must map to an active tenant where the person has an active membership.
   - Every other outcome is a named refusal (the outcome table, Technical Plan §2), shown on the console's No access page.
4. **A second factor for every admin session.**
   - Platform sign-ins, the printed bootstrap links and `step_up=1` sign-ins ask for the OTP in the first authorization request; a tenant sign-in by a person holding a `tenant_admin` grant is sent back to Keycloak for the OTP right after the password. A person without an authenticator is sent to set one up.
   - The API records when the second factor was given, at its own callback, instead of relying on Keycloak's `auth_time`; because every sign-in is fresh, a level-2 token always means an OTP typed in this sign-in.
   - Admin routes declare it in their route configuration; the API refuses to start if an admin route does not, and answers a stable problem type when the factor is missing or too old.
   - By default it lasts for the session; a setting can shorten it.
5. **The realm configured by code, on every start.**
   - An idempotent script creates or updates only what the platform owns, marked as ours: the realm, clients, mappers, the step-up flow, the provisioning account, brute-force protection, the password policy, the event store (at least 12 months), session lengths, and the login theme.
   - Running it twice changes nothing; it reads back what it wrote; the dev realm file and `--import-realm` are removed.
6. **Bootstrap commands that create the first people.**
   - `pnpm platform:create-super-admin` and `pnpm tenant:create` run over one idempotent provisioning service.
   - `tenant:create` creates the tenant (status `provisioning`, then `active`), its organization, its audit chain and its first tenant admin; any half-finished state denies access and can be resumed.
   - Each new person gets a one-time code (a policy-compliant temporary password with required actions: set a password; set up an authenticator, because both are admins), printed once with a sign-in link that carries no secret. After a set time Keycloak still accepts the one-time code, but the API refuses the session (`code_expired`), so the person reaches nothing. A person who already has an account not created by the command is refused until F-31.
   - Every run is written to the platform audit chain; each Keycloak call uses an intent row and an outcome row.
   - An audited command, `person:reset-credentials`, gives a person a new one-time code with a new expiry and ends their sessions, so a super admin who loses their authenticator, or a first admin whose code expired, can be recovered without master-realm rights.
7. **`/v1/me`, settings and the console's real session.**
   - `GET /v1/me` returns the person, the platform roles or the tenant with its grants, and the person's settings, on the strict schema.
   - `PUT /v1/me/settings` stores the theme and the collapsed navigation per person; the browser keeps a cache.
   - The console signs in through the API, sends a person with a 401 to sign in again, shows No access for the refusals, and signs out for real. The persona switcher is removed.
8. **Keycloak's pages match the console's sign-in layout and style (the author's bar: indistinguishable), in both themes.**
   - A stylesheet-only theme loads the console's own tokens, component styles, fonts and theme script from the same origin, in both themes.
   - Every page a person can meet in M1 is listed; each is checked with axe and contrast in both themes and has a screenshot test that guards Keycloak upgrades.
   - The author's bar is measured by a recorded side-by-side review, by the author, of the console's signed-out page and each listed Keycloak page in both themes, before phase 6 of the Detailed Implementation Plan (settings and the theme) is approved.
9. **Tests that sign in as real people.**
   - Cross-tenant tests and the audit coverage drivers run through sessions created from real Keycloak tokens.
   - An end-to-end test signs in through Keycloak's pages, including the OTP step.
10. **Documents aligned.**
    - ADR-0031, ADR-0032, ADR-0034 and ADR-0036 written; ADR-0033's mechanism written; ADR-0039 added; ADR-0026 and ADR-0037 noted.
    - Both roles tables narrow the super admin; the data-model tables gain the new entities; the backlog, CLAUDE.md and the design document say the same about sessions.
    - F-02's five deferred items and F-05's F-04 lines are each answered.
    - The OpenAPI breaking-change check that F-03 deferred to F-04 runs in CI.

## Non-Goals

- **Inviting further people.** Invitations after the first tenant admin, reissue, accepting an invitation with an existing account, and the users and sites screens are F-31's.
- **The create-tenant screen.** F-39 builds it on the same provisioning service.
- **Single sign-on with customer identity providers and support access** (F-40).
- **A tenant switcher.** Nobody holds two tenants in M1; signing in to another tenant replaces the session.
- **Bearer tokens for workers and integration clients** (F-21, F-24); only the seam in the `authenticate` step.
- **WebSocket authentication** (F-10, which adds an Origin check for the cookie).
- **Application email**, and with it password reset by email.
- **A kiosk session type for wall screens.** Wall screens sign in again after the idle time; ADR-0039 (the console session) records this as a reason to revisit.
- **Recovery codes and passkeys.** OTP is the only second factor in M1.

## Open Questions

No design decision is open. The author decided the following in the brainstorm and after the review on 2026-12-14:
- one item, built in phases, with the theme and settings built last;
- a backend-for-frontend, storing verified claims only;
- one authority per session;
- the platform role in PostgreSQL;
- the second factor asked in the first request for platform sign-ins and bootstrap links, and right after the password otherwise, lasting for the session by default and shortenable by a setting;
- every sign-in fresh (`prompt=login`), with no silent single sign-on (round 2 of Stage 7, the EGM critic review of this design);
- the first tenant admin created by `tenant:create`, with its one-time code's expiry;
- wall screens sign in again after the idle time;
- a stylesheet-only Keycloak theme, plus one template override for the page frame (confirmed by the author when the draft was reconciled with the brief);
- the persona switcher removed.

### Facts to confirm by the phase-1 spike

A short test on Keycloak 26.8.2 before the build, recorded in the build notes (the same list as Detailed Implementation Plan item 1; "the M0/M1 spike" means the earlier evidence in `RFC-m1-keycloak-spike.md`):
- with the level-2 maximum age set to 0, every request with `acr_values=mfa` asks for the OTP, even a second sign-in minutes after the first;
- `prompt=login` with `acr_values=mfa` asks for the password and the OTP even inside an existing Keycloak session; `acr_values=mfa` without `prompt=login`, right after a level-1 sign-in, asks only for the OTP;
- `prompt=login` inside a live Keycloak session gives a new `auth_time` (confirmed; the earlier `max_age=0` fallback was dropped after the spike showed it does not force a sign-in in 26.8.2), and the immediate step-up leg's `auth_time` is no earlier than the sign-in's start;
- `amr` contains `otp` after a first enrolment (fallback if not: the warning described in Technical Plan §3);
- `acr_values=mfa` sent while the `CONFIGURE_TOTP` required action is pending returns `acr` level 2 after the setup;
- the login cookie arrives at the callback's form post;
- Keycloak's logout with `client_id` and `post_logout_redirect_uri` and no `id_token_hint` shows its confirmation and returns to the signed-out page;
- `response_mode=form_post` posts to the API through Nginx;
- the CSP violations, if any, of every page in Technical Plan §11 under the target policy;
- the stylesheet-only theme can load files from the console's stable path, and which pages Keycloak shows in the M1 flows.

### Decided by later items

- **F-31:** invitations after the first admin; reissue; the existing-account case; whether a 403 refreshes `/v1/me`.
- **F-39:** the create-tenant screen over the same provisioning service.
- **F-40:** identity providers per tenant, and support access as a third authority.
- **F-10:** WebSocket authentication with the session cookie.

## Critical User Journeys (CUJs)

### CUJ 1: The first super admin signs in

- **Given:** a new install (or a fresh `pnpm dev`) where the realm script has run and no super admin exists.
- **When:** the operator runs `pnpm platform:create-super-admin` with an email, opens the printed link, signs in with the printed one-time code, sets a password and sets up an authenticator.
- **Then:** the console opens on the platform pages in the default dark theme. The person holds the super admin grant. The platform audit chain holds the creation. The one-time code no longer works, because Keycloak replaced it with the password they set.

### CUJ 2: A tenant and its first admin are created

- **Given:** an operator at the install's command line (no one is signed in; the command's audit rows name the actor `system`).
- **When:** they run `pnpm tenant:create` with a name, an alias and the first admin's email.
- **Then:** the tenant is `active`, its organization exists in Keycloak, its audit chain is opened, the first admin is a member with the `tenant_admin` grant, and a sign-in link and one-time code are printed once. If Keycloak fails halfway, the tenant stays `provisioning`, nobody can sign in to it, and running the command again finishes the job.

### CUJ 3: A tenant admin signs in and is asked for the second factor

- **Given:** the first tenant admin from CUJ 2.
- **When:** they open the link, sign in with the one-time code, set a password and an authenticator.
- **Then:** the console opens for their tenant. The link asked for the second factor in its first request, so Keycloak ran the password change, the authenticator setup and the OTP in one pass; admin pages work without another prompt for the rest of the session (with the default window). On later sign-ins, the API sends them back for the OTP right after the password, because they hold an admin grant.

### CUJ 4: A person with no access signs in

- **Given:** a Keycloak user who is not a member of the tenant they ask for, or a person who asks for the platform without the super admin grant.
- **When:** they complete the Keycloak sign-in.
- **Then:** no session is created with any authority; the console shows No access with the reason and a sign-out button. Nothing in the API treats them as a super admin.

### CUJ 5: A session ends

- **Given:** a signed-in tenant user.
- **When:** they sign out; or they stay idle for 30 minutes; or an operator runs `person:reset-credentials` for them.
- **Then:** the next request answers 401, and the console sends them to sign in again. The next sign-in asks for the password, because every sign-in is fresh (`prompt=login`, checked by `auth_time`). (A session ended only inside Keycloak, for example a user disabled by hand in its admin console, lasts until our idle or maximum limit in M1.)

### CUJ 6: A tenant admin's grant is revoked

- **Given:** a signed-in tenant admin.
- **When:** their membership is suspended or their grant removed (by a test now, by F-31 later).
- **Then:** their next request answers with the reduced rights or 403, without waiting for the session to end.

### CUJ 7: Keycloak is upgraded

- **Given:** a Keycloak upgrade on an install.
- **When:** `humanagi upgrade` (F-29) reruns the realm script.
- **Then:** the script reapplies everything the platform owns and prints what it created; the screenshot tests of Keycloak's pages, run before the release, show whether the theme still matches.

## Technical Plan (Architecture)

### What F-04 guarantees, and against whom

| Who | What they could try | What stops it |
| --- | --- | --- |
| A script running in the console's page (an XSS bug) | Steal a token | There is none to steal: the browser holds only an httpOnly cookie. The script can still act as the person while the page is open (the CSP limits what can run) |
| Another site the person visits | Make the browser call the API with the cookie (CSRF) | The session cookie is SameSite=Strict, and every state-changing route requires `Sec-Fetch-Site: same-origin` (or, without that header, a matching `Origin`) and a JSON body (§4) |
| A person with a Keycloak account but no access | Get a platform session by asking for an organization they are not in (Keycloak then issues a token without an organization claim) | A platform session needs the stated intent `platform` and the super admin grant in PostgreSQL; a missing claim never means platform (§2) |
| The provisioning account (or a bug in code that holds it) | Make someone a super admin | The grant is a PostgreSQL row created only by `platform:create-super-admin`, audited; nothing in Keycloak confers it (§6) |
| A person whose grant was revoked or membership suspended | Keep acting until the session ends | Grants and membership are read under row-level security on every request (§4) |
| A tenant admin without a second factor | Use admin routes | Admin routes declare the requirement, the API refuses to start otherwise, and the session must carry a second factor no older than the window (§3) |
| Someone who reads Nginx or API logs | Collect authorization codes, one-time codes, emails or session IDs | The authorization code arrives in a form post body; one-time codes are printed only to the operator's terminal (§8); Nginx logs no query strings, so `login_hint` emails stay out; the API logs only hashed session IDs and redacts the OIDC fields by exact name (§12) |
| Anyone who sends a person a crafted sign-in link | Send the person to another site after sign-in (open redirect) | `return_to` is accepted only as a path on the console's own origin, by the exact rule in §2 |
| Anyone who knows a person's email | Lock the account by failing passwords (Keycloak locks per user) | An Nginx rate limit per client IP on Keycloak's sign-in form; `person:reset-credentials` clears a lockout (§8, Risks) |

Rule 3 is untouched: nothing here changes what a Stop (the console's software stop request to a robot) does.

### Parts and how they connect

```text
 browser ──cookie──▶ nginx :443 ──/v1/──▶ api :8443 ──db.tx / definer functions──▶ postgres
    │                   │                    │  ▲
    │                   └──/auth/──▶ keycloak :8443 (login pages, logout page)
    │                                        ▲
    └────────── login pages (theme) ─────────┘
 api ──token exchange, discovery, keys (internal URL https://keycloak:8443/auth)──▶ keycloak

 one-shot containers (profile "tools"), from the api image:
   realm-provision : realm-admin client ──Admin API──▶ keycloak
   provision       : provisioning client ──Admin API──▶ keycloak ; humanagi_platform ──▶ postgres
```

**Signing in (tenant, with step-up):**
1. The console gets 401 from `/v1/me` and sends the browser to `GET /v1/auth/login?return_to=/`.
2. The API writes a sealed login cookie (state, nonce, PKCE verifier, intent, `return_to`) and redirects to Keycloak's authorization endpoint with `response_mode=form_post`.
3. The person signs in on Keycloak's themed pages. Keycloak posts the authorization code to `POST /v1/auth/callback`.
4. The API checks the state, exchanges the authorization code over the internal URL, verifies the ID token, resolves the person, the tenant and the grants, and decides the outcome (§2).
5. The person holds `tenant_admin` and the token shows no second factor: the API updates the login cookie and redirects to Keycloak again with `acr_values=mfa` (without `prompt=login`: the first leg completed seconds ago at level 1, so Keycloak asks only for the OTP) and posts back.
6. The API creates the session from that level-2 token, records the step-up time, sets the session cookie and redirects to `return_to`.

### 1. The session

**What it stores** (author, 2026-12-14: verified claims only). A row in `app.console_sessions` (§6):

| Field | Meaning |
| --- | --- |
| `id_hash` | SHA-256 of the cookie value (32 random bytes, base64url). The cookie value itself is never stored or logged |
| `person_id` | `persons.id` |
| `authority` | `platform` or `tenant` |
| `session_tenant_id` | The tenant for a tenant session; null for platform. Not named `tenant_id`, because this is a platform table looked up before any tenant is known (§6) |
| `session_org_alias` | The organization alias from the token's claim (null for platform), returned by `/v1/me` so the console can sign in again to the same tenant |
| `kc_sid` | Keycloak's session ID (`sid` claim). Logged only as a hash, to join our logs with Keycloak's events |
| `step_up_at` | When the API received a token showing the second factor; null if none |
| `created_at`, `last_active_at`, `expires_at` | Deadlines (below) |

No access or refresh token is kept. When the session ends, the person signs in again (see Lifetimes for when Keycloak asks for the password).

**Cookies.**
- **Session cookie** `__Host-hf_session`: httpOnly, Secure, SameSite=Strict, Path=/, no `Domain`, no `Max-Age` (it ends with the browser or the session). `__Host-` forces Path=/ and no Domain, so a sibling host cannot set it.
- **Login cookie** `__Secure-hf_login` (not `__Host-`, which would force `Path=/`; `__Secure-` allows the narrower path below): one per browser, for the sign-in in progress. Only one tab signs in at a time, because a 401 shows the signed-out view instead of redirecting (§10); a second sign-in started in the same browser replaces the first one's cookie, and the first then ends in `login_expired`.
  - Attributes: httpOnly, Secure, SameSite=Lax, Path=/v1/auth/, Max-Age 600 s.
  - Why Lax: the callback is a form post from Keycloak's page on the same origin, so a Strict cookie would also arrive today. Lax is chosen so it keeps arriving when F-40 adds identity-provider sign-in, where the person can reach the callback after a cross-site redirect chain; F-40 verifies that case. A Lax cookie that is sent reveals nothing, because it is sealed. The phase-1 spike checks that the cookie arrives at the callback.
  - Contents, encrypted as a JWT with `jose` (`EncryptJWT`, `dir` with `A256GCM`, under `AUTH_COOKIE_KEY`, a new `# secret`; `jwtDecrypt` also checks its `exp`): the state, nonce, PKCE verifier, intent, `return_to`, `started_at` (when the sign-in started; the step-up rewrite keeps it unchanged, and the freshness check in §2 reads it), whether `acr_values=mfa` was sent, whether this sign-in has made its step-up, and, during step-up, the first callback's person and organization.
  - Every callback clears the cookie. Replay is stopped by Keycloak's single-use authorization code and the nonce. No database row is written for a sign-in that never completes.
- A new session ID is issued at every completed sign-in, including after step-up, so a cookie planted before sign-in is useless.

**Lifetimes** (one set of values, used by the API and pushed into Keycloak by the realm script, §7):

| Setting | Default | Meaning |
| --- | --- | --- |
| `AUTH_SESSION_IDLE_S` | 1800 | A session with no user activity for this long ends |
| `AUTH_SESSION_MAX_S` | 36000 | A session ends this long after it was created |
| `AUTH_MFA_MAX_AGE_S` | = `AUTH_SESSION_MAX_S` | How long the second factor counts. May be lower, never higher (startup refuses a higher value) |
| `AUTH_CODE_TTL_S` | 259200 (72 h) | How long a one-time code, from a bootstrap command or `person:reset-credentials`, can be used (§8) |

Keycloak gets: SSO session idle = `AUTH_SESSION_IDLE_S`, SSO session max = `AUTH_SESSION_MAX_S`, and the browser flow's level-2 maximum age = 0, so every request that sends `acr_values=mfa` makes Keycloak ask for the OTP; the API alone keeps the window (`step_up_at`, `AUTH_MFA_MAX_AGE_S`). Keycloak's session is never reused: every authorization request that starts a sign-in carries `prompt=login`, so Keycloak always asks for the password (and the OTP when `acr_values=mfa` is sent). The only request without it is the immediate step-up inside one sign-in (§3). Switching authority and a new sign-in after the window therefore ask for the password again.

**Activity.** A request counts as activity unless it carries `X-HF-Background: 1`. The console sets that header on its periodic `/v1/me` refresh, so an open tab with nobody at it times out. `last_active_at` is written at most once a minute per session.

**Expired sessions** are deleted by an in-API timer every 10 minutes (the same pattern as F-05's anchor runner, a timer inside the API process that verifies the audit log every 5 minutes), which logs the count.

### 2. Signing in and the callback outcome

**Routes** (all three are public, so they work without a session; sign-in start and callback are rate-limited per client IP with the existing rate-limit plugin):
- `GET /v1/auth/login?intent=…&org=<alias>&return_to=<path>&login_hint=<email>&step_up=1`
  - `intent`: `auto` (default), `tenant` (needs `org`), or `platform`.
  - `step_up=1`: a second-factor sign-in: the authorization request carries `acr_values=mfa`, and, like every first request, `prompt=login`. `intent=platform` always does, and so do the links the bootstrap commands print (§8), so a first sign-in sets up the authenticator and reaches level 2 in one pass. Every request that starts a sign-in also carries `prompt=login` (§1). A sign-in that creates a session replaces the current one, whatever it was; a refusal leaves it untouched.
  - `return_to`: the raw value is refused if it contains `\`, a control character, or an encoded `/` or `\` (`%2F`, `%5C`); otherwise it is resolved against `PUBLIC_ORIGIN` with the URL parser, and kept only if the result has the same origin, a path not under `/v1/` or `/auth/`, and no query other than the console's own parameters. Anything else becomes `/`. Each bypass form has a test. After a sign-in that creates a session, the callback appends `signed_in=1` to the path it redirects to (§10).
  - Scopes sent to Keycloak: `auto` → `openid organization` (Keycloak shows its organization picker to a person in several organizations); `tenant` → `openid organization:<alias>`; `platform` → `openid` (no organization).
- `POST /v1/auth/callback` (the form post from Keycloak).
- `POST /v1/auth/logout` (§5): works with or without a session, so the No access page can offer it.

Audit declarations: `GET /v1/auth/login` writes nothing; `POST /v1/auth/callback` declares `"none"` in `NO_AUDIT_ROUTES` with the reason "creates a session and refreshes the person; Keycloak records the sign-in" (it writes no tenant row); `POST /v1/auth/logout` declares `"none"` with the reason "ends a session; Keycloak records the sign-out".

**The callback**, in order:
1. Open the login cookie named by the posted `state`; if it is missing, expired or does not match, the outcome is `login_expired`. Clear the cookie.
2. If the form post carries Keycloak's `error` (for example the person cancelled), the outcome is `login_error`.
3. Exchange the authorization code with the PKCE verifier and the client secret at the token endpoint (internal URL). If Keycloak cannot be reached or refuses, the outcome is `idp_unavailable`.
4. Verify the ID token: signature (Keycloak's keys, cached), `iss` (the public issuer), `aud` contains `humanagi-console`, `azp`, `exp`, `nonce`, and freshness: `auth_time` must be no earlier than the login cookie's `started_at` minus 5 s of clock skew, else `stale_authentication`. This makes `prompt=login` enforced, not trusted: a browser that strips it from the redirect still cannot reuse an earlier Keycloak session. The immediate step-up leg passes, because its `auth_time` belongs to this sign-in. Read `sub`, `sid`, `acr`, `amr`, `organization`, `name`/`preferred_username`, `email`. The access token is not used and not kept.
5. Resolve the person: `app.upsert_person(sub, name, email)` returns the person's ID and `code_expires_at` (§6). If a one-time code is pending and not past its expiry, clear it now with `app.person_code_used` (the person has necessarily changed the password to get here), whatever the outcome; if it is past, the outcome is `code_expired` and it stays pending until an operator runs `person:reset-credentials`.
6. Read what the table needs: `app.resolve_tenant(org_id)` (tenant and status, for `tenant_unavailable`); then, in one `db.tx` with that tenant and a `person` actor, the person's membership status and `app.current_grants()`; or `app.platform_grant_of` for the platform. Decide the authority and the outcome from the table below; its rows are checked in the order listed, and the first that matches decides.
7. If the session needs a second factor and the token lacks it, step up (§3) before creating the session.
8. Create the session row, set the cookie, redirect (303) to `return_to`.

**The outcome table** (the closed list of outcomes; its reason codes are shared with the console):

| Situation | Outcome | Console page |
| --- | --- | --- |
| Login cookie missing, expired or not matching `state` | No session; `login_expired` | No access, with "Sign in again" |
| Keycloak's form post carries `error` (cancelled, access denied) | No session; `login_error` | No access, with "Sign in again" |
| Keycloak unreachable, or the authorization code refused | No session; `idp_unavailable` | No access, with "Try again" |
| The ID token's `auth_time` is older than this sign-in's start (`prompt=login` was not honoured) | No session; `stale_authentication` | No access, with "Sign in again" |
| The person's one-time code is pending and past its expiry (`code_expires_at`: they are signing in with a code from a bootstrap command or `person:reset-credentials` after its expiry), for any intent | No session; `code_expired` | No access |
| `acr_values=mfa` was sent (first request or step-up) and the token is still below level 2 (at most one step-up per sign-in) | No session; `step_up_failed` | No access |
| After a step-up, a different person or organization | No session; `step_up_mismatch` | No access |
| `intent=platform`, person holds an active super admin grant | Platform session | Platform pages (the platform shell; it has no page of its own until F-39 adds Tenants) |
| `intent=platform`, no super admin grant | No session; `no_platform_access` | No access |
| `intent=auto` or `tenant`, no organization claim (whatever grants the person holds) | No session; `no_organization` | No access, with "Sign in to the platform" offered |
| Claim with more than one organization | No session; `ambiguous_organization` | No access |
| `intent=tenant` and the claim's alias differs from `org` | No session; `organization_mismatch` | No access |
| Organization ID unknown, or tenant not `active` | No session; `tenant_unavailable` | No access |
| No membership, or a membership that is not `active` | No session; `no_membership` | No access |
| Membership `active` but no grants | Tenant session (the console shows No access from `/v1/me`, as today) | No access |
| Membership `active` with grants | Tenant session | Tenant pages |

Refusals redirect to the console's `/no-access?reason=<code>` (no personal data in the URL), create no session and leave any current session untouched.

**One session cookie per browser.** A sign-in replaces the session in every tab. On a shared browser, another person may sign in to another tenant (or to the platform) while an old tab is still open. So that such a tab cannot write into the new session, the console sends `X-HF-Context: tenant:<id>` or `X-HF-Context: platform` on every request, as loaded; the API refuses a request whose context does not match the session with 409 `session-changed`, and the tab reloads.

**Answers F-02's deferred items:** which sign-in outcome shows No access (the table above); a 401 from `/v1/me` shows the signed-out view with "Sign in" (§10); platform and tenant authority never share a session (ADR-0031); `frame-ancestors 'none'` stays, because the sign-in is a top-level redirect and Keycloak's pages get the same header (§11); Keycloak's pages take the person's theme (§11).

### 3. The second factor

**Who needs it.** A platform session always (every super admin). A tenant session when the person holds a `tenant_admin` grant in that tenant. Other roles sign in with a password only in M1 (RFC decision 5).

**When it is asked.**
- `intent=platform` and the printed bootstrap links ask for it in the first authorization request (`acr_values=mfa`, with `prompt=login`), so Keycloak runs the password, the authenticator setup if needed, and the OTP in one pass.
- Otherwise, at the callback: if the session will need it and the token's `acr` is not level 2 (`mfa` or `2`; both mean level 2, see below), the API redirects to Keycloak again with `acr_values=mfa` and without `prompt=login`, with a new state, nonce and PKCE verifier (the login cookie is rewritten and keeps `started_at`), the first leg's scope, and `login_hint` set to the first leg's `preferred_username`. The first leg completed seconds ago at level 1, so Keycloak asks only for the OTP; a person without an authenticator is sent to set one up.
- One sign-in makes at most one step-up. The callback after any request that sent `acr_values=mfa` must be level 2 (else `step_up_failed`); the second callback of a sign-in must also name the same person and organization as the first (else `step_up_mismatch`, its only meaning).
- The realm script sets Keycloak's OTP policy so a code cannot be reused within its 30-second window.

**How old it may be.** A session that needs the second factor is created only from a level-2 token of this sign-in, and `step_up_at` is that callback's time. Because every sign-in is fresh (§1), a level-2 token always means an OTP typed in this sign-in. `auth_time` is not used for the second factor's age; it is used only for the freshness check (§2). An admin route answers 403 `step-up-required` when `step_up_at` is null or older than `AUTH_MFA_MAX_AGE_S`; the console then sends the person to `/v1/auth/login?intent=…&step_up=1&return_to=<current path>`, which signs them in afresh with the password and the OTP. With the default, the window equals the session's maximum, so this happens only if a grant became admin during the session.

Keycloak's level-2 maximum age is 0 (§1), and the API accepts a level-2 token only when this sign-in sent `acr_values=mfa` (in its first request or its step-up); a level-2 token on a sign-in that did not ask for it is treated as level 1. The phase-1 spike confirms Keycloak's behaviour on 26.8.2 (its list is under Open Questions). One end-to-end test signs in twice in a row with `acr_values=mfa` and expects the OTP page both times; the window itself is tested in the API tests with the injectable clock (§14).

**`acr` values.** The realm maps `pwd` = 1 and `mfa` = 2 (`acr.loa.map`). The API accepts `mfa` or `2` as level 2; `acr` is authoritative. `amr` without `otp` on a level-2 token is logged as a warning, not refused.

**Route declarations.** Every route declares an `auth` entry in its configuration, checked at startup by the existing route registry, beside `audit`:
- `"public"`: no session (auth routes, health);
- `{ authority: "any" }`: any session (`/v1/me`, settings);
- `{ authority: "platform", mfa: true }`: platform routes (none in F-04 besides the test-only routes registered by the API tests; F-39 adds the first real ones);
- `{ authority: "tenant", capability?: <name>, mfa?: true }`: tenant routes. A route whose capability only a `tenant_admin` grant gives (today `users.manage` at tenant level; `capabilities.ts` marks such capabilities admin-only) must set `mfa: true`; the registry refuses it otherwise.

The registry refuses a route without `auth`, a platform route without `mfa: true`, and an unknown capability.

### 4. Every request: the `authenticate` step

A Fastify hook, after the request-ID hook, for every route whose `auth` is not `"public"`:
1. Read `__Host-hf_session`; if missing → 401 `unauthenticated`.
2. `app.session_get(sha256(value))` → the row, or nothing (§6). Nothing, idle past `AUTH_SESSION_IDLE_S`, or past `expires_at` → delete it if found, clear the cookie, 401.
3. Touch `last_active_at` if the request is not background and the last touch is over a minute old.
4. Build the principal: `{ personId, authority, tenantId?, stepUpAt }`. Check the route's `authority` (`platform` route with a tenant session → 403 `wrong-authority`, and the reverse), and the `X-HF-Context` header (§2) → 409 `session-changed`. A state-changing request without the header is refused the same way; a GET without it is served (links opened in a new tab carry no header).
5. For a tenant session, the route's handler runs in `request.tenantTx(fn)`, which opens `db.tx` with `{ tenantId, personId, actor: { kind: "person" } }`; `app.current_grants()` is read inside that transaction, and the capability and `mfa` checks run on it. A suspended membership yields no grants, so the next request is refused. The tenant's name and status are read on every request too (`app.tenant_summary(id)`); a tenant that is no longer `active` ends the session (401).
6. For a platform session, `app.platform_grant_of(person)` is read on every request, as grants are for tenant sessions; a grant that is gone ends the session (401). The handler then calls platform definer functions with the person ID.

The step is one function with a cookie adapter. F-21 and F-24 add a bearer adapter that produces the same principal.

**CSRF guard.** *(Changed later; see "Drift report (2026-12-17)" at the end.)* A hook on POST, PUT, PATCH and DELETE (except `/v1/auth/callback`, which checks the login cookie's state): the request must carry `Sec-Fetch-Site: same-origin`, or, if the header is absent, an `Origin` equal to `PUBLIC_ORIGIN`; the body must be `application/json` (or empty). Refusal: 403 `cross-site`. A registry test lists every state-changing route and fails if one is outside the guard and is not the exception.

**New problem types** (all `urn:humanagi:problem:<name>`, `application/problem+json` with the request ID):

| Name | Status | When |
| --- | --- | --- |
| `unauthenticated` | 401 | No session, or it has ended |
| `wrong-authority` | 403 | A platform session on a tenant route, or the reverse |
| `step-up-required` | 403 | An admin route without a recent enough second factor (§3) |
| `cross-site` | 403 | The CSRF guard refused the request |
| `session-changed` | 409 | The tab's `X-HF-Context` does not match the session |

### 5. Signing out

- **`POST /v1/auth/logout`** (console button): deletes the session row, clears the cookie, and answers 200 with Keycloak's logout URL: `<PUBLIC_ORIGIN>/auth/realms/humanagi/protocol/openid-connect/logout?client_id=humanagi-console&post_logout_redirect_uri=<PUBLIC_ORIGIN>/signed-out`. Neither value is a secret. The console navigates there; Keycloak shows its themed "Log out?" confirmation (no `id_token_hint` is sent, because the session keeps no token), ends its session and returns to the signed-out page. If the person closes the tab instead, our session is already gone; Keycloak's session stays until its idle limit but cannot sign anyone in, because every sign-in asks for the password (§1). Without a session, the route still answers the logout URL, so No access can offer "Sign out".
- **Ending a person's sessions from the platform:** `person:reset-credentials` (§8) deletes every session of that person (`app.session_delete_by_person`) first, in the transaction that records the request, before any Keycloak call, so a Keycloak failure cannot keep them alive; it then ends their sessions in Keycloak.
- **Not in M1: back-channel logout.** The platform's own controls end sessions directly (`person:reset-credentials`), and, once F-31 and F-39 provide suspension, a suspended membership or tenant is refused on the next request. What M1 does not cover: a user disabled by hand in Keycloak's admin console keeps their session of ours until its idle or maximum limit (Risks). Back-channel logout, which would close that gap, is a future improvement.
- **Several browser profiles:** a person signed in to the platform in one browser profile and to a tenant in another has two sessions of ours and two of Keycloak's; signing out in one does not end the other.

### 6. Database

One forward-only migration (`db/migrations/<timestamp>_identity.sql`), following ADR-0037 T6.

**New platform tables** (no `tenant_id`). `humanagi_api` and `humanagi_tenant_rw` have no grants on them and reach them only through definer functions. `humanagi_platform` keeps direct table grants on `tenants` and `persons` (F-03), gains them on `platform_grants`, and has no grant on the other two; it is used only from the provisioning container. The catalog test checks exactly this split (below):
- `app.console_sessions` (§1). Indexes on `id_hash` (primary key), `person_id`, `expires_at`.
- `app.platform_grants`: `person_id` (primary key, references `persons`), `role` (`super_admin`, CHECK), `created_at`.
- `app.person_settings`: `person_id` (primary key), `theme` (`dark` or `light`), `nav_collapsed` (boolean), `updated_at`.

**Changes to F-03 tables:**
- `app.tenants` gains the status `provisioning` beside `active` and `suspended`. No alias column: the callback compares the alias from the token's organization claim with the `org` it asked for, and the printed link carries the alias.
- `app.persons` gains `code_expires_at`: the expiry of the person's one-time code, set by every command that issues one (`platform:create-super-admin`, `tenant:create`, `person:reset-credentials`). A one-time code is a Keycloak temporary password, so any sign-in with it must pass Keycloak's required password change; a callback while the column is set is therefore the sign-in that used the code: past the expiry it is refused (`code_expired`), otherwise the column is cleared at that callback, whatever its outcome (§2, step 5). One expiry per credential, as RFC decision 8 expected; memberships and the platform grant are created `active`.

**Functions** (all `SECURITY DEFINER`, owned by `humanagi_owner`, `search_path = pg_catalog, app, pg_temp`, EXECUTE revoked from PUBLIC, each with its own test):

| Function | Granted to | Does |
| --- | --- | --- |
| `app.upsert_person(subject, name, email)` → `(id, code_expires_at)` | `humanagi_api`, `humanagi_platform` | Inserts or refreshes the person by Keycloak subject; returns the ID and the pending one-time code's expiry. Name and email only, from the verified token |
| `app.person_code_used(person_id)` | `humanagi_api` | Clears `code_expires_at` at the first verified callback within its expiry, whatever that callback's outcome (§2 step 5) |
| `app.tenant_summary(tenant_id)` → `(name, status)` | `humanagi_api` | The tenant's name and status, read on every request of a tenant session and for `/v1/me` |
| `app.platform_grant_of(person_id)` → `boolean` | `humanagi_api` | Whether the person holds the super admin grant |
| `app.session_create(…)`, `app.session_get(id_hash)`, `app.session_touch(id_hash)`, `app.session_delete(id_hash)`, `app.session_sweep()` | `humanagi_api` | The session table; nothing else reads it |
| `app.session_delete_by_person(person_id)` | `humanagi_platform` | Ends every session of a person; used by `person:reset-credentials` |
| `app.settings_get(id_hash)`, `app.settings_put(id_hash, theme, nav_collapsed)` | `humanagi_api` | The settings of the person whose session this is; the person is found inside the function, never passed in |
| `app.provision_tenant_admin(tenant_id, person_id, request_id)` | `humanagi_platform` | Sets the tenant for its own scope, inserts the `active` membership and the `tenant_admin` grant (or finds them on a resumed run), and appends `users.membership.created` and `users.role_grant.granted` to the tenant's chain. The only way the platform role touches tenant tables (F-39's "reads zero tenant rows" test moves here). Actor `system` |

Platform-role writes to `tenants`, `persons` and `platform_grants` happen in the provisioning container through the platform transaction helper (§8).

**One recorded relaxation.** ADR-0037 T2 says a definer function never takes an arbitrary person ID unchecked. `upsert_person`, `person_code_used` and `platform_grant_of` take the subject or person the API has just read from an ID token it verified at the callback (or from the session afterwards); the API is trusted for that value, as F-05 trusts it for audit content. Recorded in the ADR-0037 note, with a test per function that it reads or writes nothing else.

**Catalog test:** extended to the three platform tables (no grants to `humanagi_api` or `humanagi_tenant_rw`; `humanagi_platform` only on `platform_grants`, besides its F-03 grants on `tenants` and `persons`; RLS not required because there is no `tenant_id`), and to the new functions (definer, fixed `search_path`, no PUBLIC execute).

### 7. The realm script

`services/api/src/keycloak/realm/` (TypeScript), run by the one-shot container `realm-provision` on every `pnpm dev`, later on every `humanagi install` and `upgrade`.

**Its credential.** On its first run it signs in with Keycloak's bootstrap admin (`KEYCLOAK_ADMIN_USER`/`PASSWORD`, already in `.env`) and creates the master-realm service client `humanagi-realm-admin` with the secret `KEYCLOAK_REALM_ADMIN_CLIENT_SECRET`. That client gets the master realm role `create-realm`, and, once the realm exists, the roles of the `humanagi-realm` client in the master realm that manage it (`manage-realm`, `manage-users`, `manage-clients`, `manage-authorization`, `manage-events`, and their `view-` and `query-` counterparts; the exact list is in ADR-0036). After signing in with the new client and checking that it works, the script deletes the bootstrap admin user. `KEYCLOAK_ADMIN_PASSWORD` stays in `.env`, because Compose passes it to Keycloak and Keycloak creates the bootstrap admin only when the master realm is new: on an existing volume the password opens nothing, and a fresh volume repeats the first run. If the client is ever lost, Keycloak's own `kc.sh bootstrap-admin service` creates a new temporary admin.

**What it owns** (named in the script; everything else in the realm is left alone):
- The realm `humanagi`: organizations enabled, `sslRequired: all`, login theme `humanagi`, brute-force detection (5 failures; wait 60 s, growing to at most 900 s; failures less than 1 s apart lock for 60 s; no permanent lockout), password policy `length(14) and notUsername and notEmail and passwordHistory(3)`, SSO session idle and max (§1), events on with user events and admin events kept 400 days (`eventsExpiration` and the admin-events attribute, in seconds), `browserSecurityHeaders` with `frameAncestors 'none'` and our CSP for the login pages (§11), the OTP policy (TOTP, 6 digits, 30 s, an OTP not reusable), the user profile (Keycloak 26 drops attributes it does not declare: `humanagi.provisioned_for` is declared as viewable and editable by admins only, other unmanaged attributes are disabled, and first and last name are required so the provisioning commands, which supply them, never trigger the update-profile page), and default roles without `manage-account` and `view-profile`; the `account-console` client is disabled, so the account console offers nothing.
- Clients:
  - `humanagi-console`: confidential, standard flow with PKCE (S256), redirect URI `<PUBLIC_ORIGIN>/v1/auth/callback`, post-logout redirect URI `<PUBLIC_ORIGIN>/signed-out`, secret `KEYCLOAK_CONSOLE_CLIENT_SECRET`.
  - `humanagi-provisioner`: service account only, roles `manage-users` and `manage-organizations`, the `kc-admin-api` scope, secret `KEYCLOAK_PROVISIONER_CLIENT_SECRET`.
  - `humanagi-test` (only when `KEYCLOAK_TEST_CLIENT=1`, set by the dev override and CI): direct grants, for tests (§14).
- Client scopes and mappers: the organization mapper with "add organization ID"; the AMR mapper on the `acr` scope.
- The flow `humanagi-browser-v1`: the step-up flow from the M0/M1 spike (level 1 password, level 2 OTP, with maximum ages from §1), AMR reference values `pwd` and `otp`, and `acr.loa.map = {"pwd":1,"mfa":2}`; bound as the realm's browser flow. M1 builds only this version; ADR-0036 states how a later change is made (a new version, bound, then the old one deleted).

**Rules.** On every run it writes the full representation of every owned object (the Admin API's PUTs are idempotent), so a manual change to an owned object is overwritten and two runs leave the same state. It removes `humanagi-test` by name when the flag is off, and touches nothing it does not name. It has no drift mode, no comparison and no state tracking (RFC decision 11: no generic diff engine). Exit codes: 0 applied, 2 could not run, 3 an old seed realm was found (nothing written). It prints one line per object it created.

**Retired:** `deploy/compose/fixtures/synthetic/realm-dev.json`, `--import-realm` in the dev override, and `SEED_PASSWORD_TENANT_A/B`. `pnpm dev` detects a realm with the old seed (MANAGED members, which the Admin API cannot convert) and stops with the instruction to run `pnpm dev:down -v`.

### 8. Provisioning and the bootstrap commands

`services/api/src/provision/` (TypeScript), run by the one-shot container `provision` (profile `tools`, the api image, its own certificate folder) with `PLATFORM_DB_PASSWORD` and `KEYCLOAK_PROVISIONER_CLIENT_SECRET`. The `provision` container holds both; the `api` container holds neither. F-39's create-tenant screen runs in `api`, so F-39 must decide how it reaches provisioning (recorded in ADR-0034 and F-39's backlog entry).

**Commands** (`pnpm <name> -- …`, wrapping `docker compose run --rm provision …`):
- `platform:create-super-admin --email <e> --first-name <f> --last-name <l>`
- `tenant:create --name <n> --alias <a> --admin-email <e> --admin-first-name <f> --admin-last-name <l>`

The Keycloak username is the email.
- `person:reset-credentials --email <e>`: through `runOutsideEffect` (`platform.credentials.reset`). Its first transaction ends every session of the person (`app.session_delete_by_person`) and sets `persons.code_expires_at` to now plus `AUTH_CODE_TTL_S`, together with the `requested` row, before any Keycloak call. Then Keycloak: a new temporary password with required actions, the person's OTP credentials removed, a brute-force lockout cleared, their Keycloak sessions ended; then the `succeeded` or `failed` row. Printed once. Its link uses `intent=platform` for a super admin and `intent=auto` otherwise, so it needs no alias.

Each prints the sign-in link and the one-time code once on standard output (or as JSON with `--json`, for tests), never to the structured log. The link carries no secret: `<PUBLIC_ORIGIN>/v1/auth/login?intent=platform&login_hint=<email>&step_up=1` for a super admin, `<PUBLIC_ORIGIN>/v1/auth/login?intent=tenant&org=<alias>&login_hint=<email>&step_up=1` for a tenant admin.

**One credential step**, shared by all three, which also sets `persons.code_expires_at`: generate a one-time code that meets the password policy (20 characters from an unambiguous alphabet), set it as a temporary password with the required actions `UPDATE_PASSWORD` and `CONFIGURE_TOTP` (both bootstrap roles are admins), and return it once. F-31 reuses it for further invitations.

**F-05's `runOutsideEffect`** changes: it takes a transaction runner instead of `db.tx` and a tenant context, so provisioning can run it on `platformDb.platformTx` (the command line has no tenant for `create-super-admin`).

**The platform transaction helper** (`platformDb.platformTx` in `src/db`, the F-05 line): runs as `humanagi_platform`, refuses to commit when it wrote a row and queued no platform audit entry (the same check as `db.tx`), and appends queued entries through `app.platform_audit_append`. Only the provisioning container uses it.

**Order, so any half-finished state denies access** (tenant creation):
1. Keycloak (through `runOutsideEffect` on `platformDb.platformTx`, action `platform.tenant.requested`): find the organization by alias, or create it.
2. Platform transaction (`platform.tenant.registered`): insert the tenant `provisioning` with the organization's ID, or find it by that ID on a rerun.
3. In the same transaction, `app.audit_open_tenant_chain`, unless the chain is open (a SELECT on `app.platform_audit_events` for `audit.tenant_chain.opened` with this tenant as target).
4. Keycloak (through `runOutsideEffect`, `platform.tenant_admin.invited`): if a user with the admin email exists and carries the attribute `humanagi.provisioned_for` = this tenant's ID, reuse it (a resumed run); if it exists without it, refuse (F-31 handles existing accounts); otherwise create the user with that attribute. Then set a new one-time code (a resumed run always prints a new one) and add the user as an UNMANAGED member.
5. Platform transaction: `upsert_person` and `code_expires_at = now() + AUTH_CODE_TTL_S` (`platform.person.provisioned`), then `app.provision_tenant_admin`.

> **Changed by F-31 and F-39** (see "Drift report" at the end): the first admin is now invited, an existing account is accepted without a code, steps 2, 3 and 6 go through the `app.prov_*` functions, and a rerun on an active tenant is refused with `tenant-exists`.
6. Platform transaction: tenant `active`, `platform.tenant.created`.

A tenant still `provisioning` gets no session at sign-in: `app.resolve_tenant` returns its status, and the callback accepts only `active` (the `tenant_unavailable` outcome), so nobody can sign in to it. Running `tenant:create` again with the same alias resumes from the first missing step; with a different name for an existing alias it refuses.

`create-super-admin` follows the same pattern: the Keycloak user (attribute `humanagi.provisioned_for` = `platform`) and one-time code through `runOutsideEffect` (`platform.super_admin.invited`), then a platform transaction with `upsert_person` and `code_expires_at` (`platform.person.provisioned`) and the `platform_grants` row (`platform.super_admin.granted`). Every platform transaction of the three commands queues at least one entry, so `platformDb.platformTx`'s commit check never refuses them.

**Errors** say what to do: Keycloak unreachable ("Is the stack running? `pnpm dev`"); realm not provisioned ("run `pnpm dev`"); the email already has an account; the alias exists.

### 9. `/v1/me` and settings

- `GET /v1/me` (`auth: { authority: "any" }`): for a platform session, `{ person, platform: { roles: ["super_admin"] }, tenant: null, settings }`; for a tenant session, `{ person, platform: { roles: [] }, tenant: { id, name, alias, grants }, settings }` (the name from `app.tenant_summary`, the alias from the session row; the alias lets the console sign in again to the same tenant). It never returns platform roles and a tenant together.
- **Schema changes in `MeResponseSchema`** (before any external consumer, so not a breaking change under rule 18): `person.email` becomes nullable (the column is, and identity providers in F-40 may not supply one); `settings: { theme, navCollapsed }` and `tenant.alias` are added. `person.name` falls back to `preferred_username`.
- `PUT /v1/me/settings` with a strict body `{ theme, navCollapsed }`: stores them; answers 204. Not audited: a display preference is not a configuration change under rule 16; listed in `NO_AUDIT_ROUTES` (F-05's reviewed list of state-changing routes allowed to declare no audit action, each with its reason) with that reason.
- **First sign-in:** when the person has no settings row, the console uploads its cached values once; afterwards the server wins and the browser value is a cache.

### 10. The console

- **Removed:** the persona picker, its store, the dev `/v1/me` source and the "no persona chosen" redirect. The console's own personas are deleted; the single set lives in `packages/shared` (`@humanagi/shared/access/fixtures`), which the console tests and `e2e/support/me.ts` import. The preview-feature pages and the dev-hooks seam stay (F-31 and F-39 move their previews later).
- **Sign-in:** a 401 from `/v1/me` shows the signed-out view, with "Sign in" for the authority the tab was loaded with (`intent=platform`, or `intent=tenant&org=<alias>`; `/v1/me` returns the tenant's alias for this) and `return_to=<current path>`, and with "Sign in to the platform". It does not redirect by itself, so a person with several idle tabs signs in once. When a tab completes a sign-in (it lands with `signed_in=1`, which the console strips), it posts `{ type: "signed-in" }` on `BroadcastChannel("humanagi.session")`, and the other tabs reload. A tab with nothing loaded (after a browser restart) offers "Sign in" with `intent=auto`.
- **No access:** reads `reason` and shows a sentence per code, with "Sign out" and "Sign in again"; for `no_organization` it also offers "Sign in to the platform".
- **Context header:** every request carries `X-HF-Context` as loaded (§2); a `session-changed` problem reloads the tab.
- **Step-up:** a `step-up-required` problem sends the browser to sign in with `step_up=1` and the current path.
- **Sign-out:** `signOut()` posts to `/v1/auth/logout`, clears the query cache and shows the signed-out page.
- **Settings:** written through `PUT /v1/me/settings`; `humanagi.settings.v1` becomes the cache read by `theme-init.js`.
- **Background refresh:** the 5-minute `/v1/me` refresh sends `X-HF-Background: 1`.

### 11. Keycloak's pages

A theme `humanagi` (login type only) in `deploy/compose/keycloak/themes/humanagi/login/`, mounted read-only into Keycloak; no Java build and no custom image:
- `theme.properties`: parent `keycloak.v2`; our stylesheet; our script.
- `resources/css/login.css`: imports one compiled stylesheet of the console, `/assets-stable/keycloak-theme.css` (the design system's tokens, theme, Base UI styles and fonts, built by the console's Vite build with fixed names and served by Nginx from the console build), and maps Keycloak's page classes and PatternFly variables to our tokens only (no raw hex; Stylelint covers the folder).
- `template.ftl` (one override): the page frame (logo area, card, footer) in the console's sign-in layout, and `theme-init.js` loaded as an external script before the first paint, reading `humanagi.settings.v1` (same origin) to set `data-theme`. A first visit on a new device is dark, the default.
- **The pages covered in M1:** sign in (username; password), organization picker, OTP, OTP setup, update password, update profile (in case Keycloak shows it), error, "page expired", logout confirmation, and brute-force lockout. Each has an axe and contrast check in both themes and a Playwright screenshot test; a Keycloak upgrade that changes one fails the screenshot test, and any CSP violation on a page fails its test.
- Keycloak's account console is not available: the realm removes the roles that open it and disables its client, and Nginx refuses its path (§7, §12).
- The login pages' headers, set by the realm script: `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and a CSP. The target is `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`. Keycloak sets one static header for every page, so no per-request nonce is possible, and `keycloak.v2`'s pages and the form-post response may use inline scripts or styles. The phase 1 spike records the violations on every listed page; the realm then uses the strictest policy under which all of them run, and the build notes record each loosening (for example `style-src-attr 'unsafe-inline'`) with its reason.

### 12. Network, configuration and logs

- **API configuration** (`config.ts`, from `.env`): `PUBLIC_ORIGIN` (the browser-facing origin, read by Keycloak and the API; Nginx keeps `localhost` and `HTTPS_PORT` in M1, and an install hostname for Nginx is F-29's), `OIDC_INTERNAL_URL` (`https://keycloak:8443/auth`), `KEYCLOAK_CONSOLE_CLIENT_SECRET`, `AUTH_COOKIE_KEY`, and the lifetimes of §1. The issuer is `<PUBLIC_ORIGIN>/auth/realms/humanagi`.
- **Keycloak:** `KC_HOSTNAME` from `PUBLIC_ORIGIN`; `KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true`, so requests from `api` to `keycloak:8443` get internal endpoint URLs while `iss` stays public. The API's HTTP client to Keycloak uses TLS 1.3 and the internal CA.
- **Nginx:**
  - a `log_format` that logs the path without the query string, attached by an `access_log` line in each server block;
  - `/auth/admin/`, `/auth/realms/master/` and `/auth/realms/humanagi/account` refused from outside (404); the realm script talks to `keycloak:8443` directly;
  - a rate limit per client IP on `/auth/realms/humanagi/login-actions/` (Keycloak's sign-in form posts), so one source cannot keep a person locked out;
  - `/assets-stable/` served from the console build for the theme (§11).
- **Login when Keycloak is down:** `/v1/auth/login` answers 503 `service-unavailable` with `Retry-After`; existing sessions keep working (no Keycloak call per request). The API starts and is ready without Keycloak; it fetches Keycloak's discovery document and keys at first use and caches them.
- **Logs:** one line per login start, callback outcome, step-up and logout, with the request ID, a hash of the session ID, a hash of Keycloak's `sid` (to join with Keycloak's events), the authority, the tenant ID and the outcome code; never the subject, email or name. The auth module logs through a child logger that redacts `code`, `code_verifier`, `state`, `nonce`, `sid`, `id_token` and `login_hint` by exact key; the shared logger is unchanged, so other modules' `state` and `err.code` stay visible.
- **Isolation check:** `check-isolation.sh` gains probes for the refused paths, for `api` → `keycloak:8443` with verified TLS 1.3, and for the absence of any port on the provisioning containers. There is no Keycloak → API hop in M1.

### 13. Audit

| Change | Where it is recorded |
| --- | --- |
| Super admin invited and granted; tenant requested, created; first admin invited (membership, grant); credentials reset | Platform chain from the provisioning container (`platformDb.platformTx`), and the tenant chain for the membership and grant (`app.provision_tenant_admin`). Keycloak calls through `runOutsideEffect` (table below). The actor is `system` (no one is signed in), with the command's name in `details` and the request ID `cli:<command>:<uuid>` |
| Sign-in, sign-out, password and authenticator changes | Keycloak's event store, 400 days (rule 16) |
| Person name and email refreshed at sign-in; a one-time code marked used; sessions; settings | Not audited: the person refresh and the code's use copy what Keycloak's events already record; sessions are not changes to the platform; settings are display preferences. Each reason is written beside the function or route |

New actions in the closed list (ten):

| Action | Chain | Stages | Written for |
| --- | --- | --- | --- |
| `platform.tenant.requested` | Platform | `requested`, `succeeded`, `failed` | Finding or creating the Keycloak organization (§8 step 1) |
| `platform.tenant.registered` | Platform | `done` | The `provisioning` tenant row and its chain (§8 steps 2–3) |
| `platform.tenant.created` | Platform | `done` | The tenant becomes `active` (step 6) |
| `platform.tenant_admin.invited` | Platform | `requested`, `succeeded`, `failed` | Creating the first admin's Keycloak user, setting the one-time code, adding the membership (step 4) |
| `platform.super_admin.invited` | Platform | `requested`, `succeeded`, `failed` | Creating the super admin's Keycloak user and setting the one-time code |
| `platform.super_admin.granted` | Platform | `done` | The platform grant row |
| `platform.credentials.reset` | Platform | `requested`, `succeeded`, `failed` | `person:reset-credentials` (the `requested` transaction also ends the sessions and sets the code's expiry) |
| `platform.person.provisioned` | Platform | `done` | The person row and code expiry written by a bootstrap command |
| `users.membership.created` | Tenant | `done` | The first admin's membership |
| `users.role_grant.granted` | Tenant | `done` | The first admin's `tenant_admin` grant |

The audit coverage test's drivers authenticate with test sessions (§14).

### 14. Tests

- **Test sessions from real tokens.** With `KEYCLOAK_TEST_CLIENT=1` (dev and CI only), the realm script creates `humanagi-test`, a public client with direct grants. A test helper creates Keycloak users (without required actions, `code_expires_at` empty), gets tokens with the password grant, and passes them to the same `sessionFromTokens` function the callback uses, with `humanagi-test` as the expected client and no nonce, so the session is built from verified Keycloak tokens. The second factor in these tests is set by a direct UPDATE of `step_up_at` over the superuser test connection the database tests already use, because the password grant cannot run the OTP step; no function for it exists in the migration, and the catalog test fails if one does. The real OTP is covered by the end-to-end test. A test proves the realm script does not create `humanagi-test` without the flag.
- **Database tests:** every new function; the catalog test; `provision_tenant_admin` reads zero tenant rows other than its own inserts; the platform role still has no rights on tenant tables.
- **API tests:**
  - two tenants, two sessions: neither reads the other's rows (cross-tenant, through sessions);
  - a platform session on a tenant route and the reverse are refused;
  - an admin route without the second factor answers `step-up-required`, and with a second factor older than `AUTH_MFA_MAX_AGE_S` too (injectable clock); the registry refuses an admin route without `mfa: true`;
  - the CSRF guard registry test; the cross-site refusal;
  - idle and maximum expiry with an injectable clock; `person:reset-credentials` ends the person's sessions; a platform session ends on the next request when the super admin grant is gone;
  - a suspended membership is refused on the next request;
  - the permission matrix: every route × {no session, platform, tenant admin, site manager, viewer, suspended};
  - every outcome-table row, each a test (including `stale_authentication`, `code_expired` for every intent, `step_up_failed`, `step_up_mismatch`); each `return_to` bypass form; `session-changed` for a stale tab and for a state-changing request without the header; a tenant no longer `active` ending the session;
  - the OpenAPI document equals the committed snapshot, and CI's `oasdiff breaking` finds no breaking change against `main` (Goal 10).
- **Realm script:** two runs leave the same state; a manual change to an owned object is overwritten by the next run; `humanagi-test` is removed when the flag is off.
- **Provisioning:** `tenant:create` interrupted after each step and run again ends `active` with one organization, one chain, one member, and prints a new one-time code; an existing account not created by the command is refused; nobody can sign in while it is `provisioning`; the one-time code is refused after its expiry, and `person:reset-credentials` gives a new one; `person:reset-credentials` ends the person's sessions even when Keycloak is unreachable.
- **End-to-end (Playwright, against the dev stack):** global setup runs the bootstrap commands with `--json`, signs each person in once through Keycloak's pages (setting a password, and an authenticator by reading the secret Keycloak shows in manual mode and computing the OTP), and saves the browser state for the other tests. Scenarios: super admin first sign-in; tenant admin first sign-in with step-up; No access for a person without membership; sign-out ends Keycloak's session; a sign-in started from a cross-site link; with several tabs open, a 401 shows the signed-out view in each, and one sign-in reloads them all; two sign-ins in a row with `acr_values=mfa` show Keycloak's password page and then its OTP page both times; a sign-in whose redirect has `prompt=login` removed is refused with `stale_authentication`; a first-request sign-in while authenticator setup is pending ends at level 2. When the setup signs a person in again within 30 seconds, it waits for the next TOTP step, because a code cannot be reused. Every Keycloak page test fails on a CSP violation. The first-load test runs with a saved session against the real `/v1/me`. The console's layout tests keep their `/v1/me` stubs. Keycloak's pages: axe, contrast and screenshots in both themes.

### 15. Documents changed in this item's PR

| Document | Change |
| --- | --- |
| ADR-0039 (new, "Console session: backend-for-frontend") | §1–§5; amends ADR-0026 (the API gets the token; it is checked once at sign-in; switching tenant is a new sign-in); refines ADR-0037 (the person is resolved at sign-in); revisit when wall screens need a kiosk session |
| [ADR-0031](../adr/0031-platform-admin-path.md) (reserved → Accepted) | The platform authority: the super admin narrowed to the platform, the grant in PostgreSQL, intent-based platform sessions (§2, §6); amends ADR-0026 on super admins |
| [ADR-0032](../adr/0032-mfa-step-up-for-admin-roles.md) (reserved → Accepted) | The second factor: who needs it, second-factor sign-ins and the immediate step-up, `step_up_at`, the window, route declarations (§3); amends ADR-0026's conditional flow |
| [ADR-0034](../adr/0034-tenant-provisioning-keycloak-postgresql.md) (reserved → Accepted) | Provisioning: the bootstrap commands, the resumable order, the provisioning account's rights, where F-39 must reach it (§8) |
| [ADR-0036](../adr/0036-keycloak-realm-provisioning-script.md) (reserved → Accepted) | The realm script: its credential, what it owns, its rules, lifetimes pushed into Keycloak (§7) |
| [ADR-0033](../adr/0033-invitations-temporary-password-and-code.md) (reserved) | The mechanism part (§8's credential step and link), marked as written in F-04; F-31 completes it |
| ADR-0026 | "Amended by ADR-0031, ADR-0032, ADR-0039" |
| ADR-0037 | A dated note: the new definer functions, the person resolved at sign-in, and the T2 relaxation (§6) |
| [ADR-0033](../adr/0033-invitations-temporary-password-and-code.md), addition | One expiry per one-time code, on the person (`code_expires_at`); F-31 adds a per-membership invitation expiry only if its invitations without a code need one |
| ADR index, CLAUDE.md §17, design document decision log | D-31, D-32, D-34, D-36 and D-39 added; the reserved sentence becomes "D-33 is reserved" |
| CLAUDE.md §6 and design document Table 9 | The super admin narrowed to the platform (ADR-0031) |
| CLAUDE.md §15 and design document Table 19 | New entities: PlatformGrant, ConsoleSession, PersonSettings |
| CLAUDE.md §16, design document interface table and Table 8 | Console: "session cookie (backend-for-frontend)" instead of "Keycloak tokens"; User identity row: "MFA by step-up for admins" |
| `docs/backlog.md` | F-04's lines reworded for the BFF ("sessions created from real Keycloak tokens"); F-31's first-admin line moves to F-04; F-39's provisioning function line moves to F-04; F-29 depends on F-04 |
| `docs/designs/F-02-console-shell.md` | The deferred items marked answered, pointing to this design; its line saying `super_admin` comes in the token corrected (held in PostgreSQL, ADR-0031); a dated note on CUJ 4: a wall screen idle for 30 minutes now lands on sign-in instead of coming back by itself (author decision, ADR-0039) |
| `docs/designs/F-05-audit-log.md` | A dated note: its F-04 lines answered (realm events kept 400 days; the `person` actor from sessions; `platformDb.platformTx`, with no `auditExempt` outside tests; the bootstrap commands open tenant chains); provisioning from the command line uses actor `system` until F-39's screen supplies the super admin; `runOutsideEffect` takes a transaction runner, so provisioning can run it on `platformDb.platformTx` (§8) |
| `services/api/README.md` | "Sign-in and sessions" and "Bootstrap" sections, including keeping at least two super admins |
| `deploy/compose/fixtures/synthetic/README.md` | The realm file entry removed |

`pnpm check:docs` must show no drift.

--------------------------------------------------------------------------------

## Alternatives Considered

### Tokens in the browser (a public PKCE client; the API checks a bearer token on every request)

- **Pros:** what the M0/M1 brief, ADR-0026 and the backlog first described; no session table; the API is stateless per request.
- **Cons:** any script running in the console's page can read the tokens; a reload loses an in-memory token, so each reload is a redirect through Keycloak, which adds to the first load (NFR-01); the console needs a token library; WebSocket authentication must send a token itself.
- **Reason for rejection:** a script in the page could read the tokens; the author ranked keeping tokens out of the browser first (brainstorm, 2026-12-14).

### A backend-for-frontend that keeps encrypted access and refresh tokens

- **Pros:** the API could call Keycloak for the person later; a refresh would notice a user disabled in Keycloak within one access-token lifetime.
- **Cons:** parallel requests race the refresh-token rotation; tokens at rest must be encrypted under one more key and still land in backups; the API needs nothing from Keycloak after sign-in.
- **Reason for rejection:** the refresh race and token encryption cost more than they buy, because the API needs nothing from Keycloak after sign-in; the author chose verified claims only after the review. A change made only inside Keycloak takes effect at the session's end.

### A missing organization claim means "platform"

- **Pros:** no stated intent; one sign-in button.
- **Cons:** Keycloak issues a token without the claim to anyone who asks for an organization they are not in, or asks without the organization scope (spike Q1, Q7).
- **Reason for rejection:** a missing claim does not identify a super admin; a platform session needs the intent `platform` and the super admin grant.

### The super admin role as a Keycloak realm role

- **Pros:** in the token; the role mapper exists; ADR-0026 assumed it.
- **Cons:** the provisioning account (`manage-users`) can assign realm roles (the M0/M1 spike's probe assigned one with it); a second copy of authorization outside PostgreSQL.
- **Reason for rejection:** the provisioning account could grant it; the grant lives in PostgreSQL, created only by `platform:create-super-admin`, audited (author, after the review).

### One session carrying platform and tenant authority

- **Pros:** a super admin who is also a tenant member switches without signing in again.
- **Cons:** every check must decide which authority applies; a mixed-permission case to design and test on every route; ADR-0026 keeps super admins out of organizations.
- **Reason for rejection:** every check would have to choose an authority, and the mixed case multiplies the tests; the author chose one authority per session. Switching is a fresh sign-in with the password (Technical Plan §1).

### Asking for the second factor only when an admin route is first used

- **Pros:** an admin who only looks is never asked for the OTP.
- **Cons:** the redirect loses what the person typed on the page that triggered it; the console must handle a step-up in the middle of any action.
- **Reason for rejection:** lost form input and step-ups in the middle of any action; the author chose step-up right after sign-in for every admin, with the per-route check as the guarantee.

### MFA for every user (`minimum.acr.value` on the client), or mirroring an "MFA required" flag into Keycloak

- **Pros:** Keycloak enforces it without the API; no step-up redirects.
- **Cons:** every operator and viewer needs an authenticator; a mirrored flag is a second copy of roles that can drift.
- **Reason for rejection:** rejected in the M0/M1 brief (decision 5): step-up by role.

### Keycloak's `auth_time` as the age of the second factor

- **Pros:** in every token; no state of our own.
- **Cons:** it is the time of the original Keycloak sign-in and does not move on a step-up, so a fresh OTP in an older Keycloak session would count as old.
- **Reason for rejection:** it does not measure the second factor; the API records the time of the callback that requested and received level 2.

### A 12-hour default for the second factor

- **Pros:** covers a full working day with one OTP.
- **Cons:** longer than the 10-hour session, so it never applies.
- **Reason for rejection:** it can never apply, because the session ends first; the author replaced it with "once per session" by default, shortenable.

### Keycloakify (React login pages in a theme JAR)

- **Pros:** our React components on Keycloak's pages; the closest match.
- **Cons:** a Java and Maven build step (an [ADR-0025](../adr/0025-monorepo-layout-and-tooling.md) tooling change), a custom Keycloak image to sign and track in the SBOM, and a coupling to every Keycloak upgrade, the objection the M0/M1 brief raised against a Java extension.
- **Reason for rejection:** a Java build and a custom image to maintain on every Keycloak upgrade; a stylesheet theme with one template override and screenshot tests is expected to reach the same look, which the author's recorded side-by-side review measures (author, after the review).

### Hand-written FreeMarker templates for every login page

- **Pros:** full control over markup; no Java build.
- **Cons:** about 30 templates to write and to re-check on every Keycloak upgrade; none of our components reused.
- **Reason for rejection:** about 30 templates to re-check on every upgrade; one template override (the page frame) plus stylesheets covers the layout.

### CSS on Keycloak's stock pages only

- **Pros:** the smallest change.
- **Cons:** the layout and markup stay Keycloak's, so the pages are recognisably not ours.
- **Reason for rejection:** the layout must match the console's sign-in layout, which CSS alone on Keycloak's structure cannot do (author's bar: indistinguishable).

### Keeping the persona switcher as an opt-in dev mode

- **Pros:** fast UI work as any role without Keycloak.
- **Cons:** a second way into the console that production never has; tests and dev drift apart.
- **Reason for rejection:** a second way into the console that production never has lets dev and tests drift from real sign-in; the author chose real Keycloak users in dev.

### Leaving the first tenant admin to F-31, with a dev-only seed

- **Pros:** F-04 smaller; ADR-0033 stays whole in F-31.
- **Cons:** after F-04 nobody can sign in to a tenant in dev; a seed is a second provisioning path.
- **Reason for rejection:** without it nobody can sign in to a tenant in dev, and a seed would be a second provisioning path; the author pulled the first admin into `tenant:create`, with the one-time code's expiry.

### Splitting F-04 into two items

- **Pros:** smaller reviews; the theme and settings could use the Lite workflow.
- **Cons:** a backlog change; the theme and settings share `humanagi.settings.v1` with the sign-in work.
- **Reason for rejection:** the theme and settings share `humanagi.settings.v1` with the sign-in work, and a split means a backlog change; the author kept one item, with the theme and settings as its last code phases.

### Sign-in state in a database row instead of a sealed cookie

- **Pros:** no cookie key.
- **Cons:** a row for every anonymous `GET /v1/auth/login`, which anyone can call; a sweep for abandoned logins.
- **Reason for rejection:** anyone could make the platform write rows by starting sign-ins; a sealed, short-lived cookie under its own key writes nothing.

### The realm script using Keycloak's bootstrap admin on every run

- **Pros:** no extra client.
- **Cons:** Keycloak 26 treats the bootstrap admin as temporary; it would become the most powerful credential in use on every start.
- **Reason for rejection:** the most powerful credential would be in use on every start; the script creates its own narrower `humanagi-realm-admin` client on the first run and uses only that.

### Client authentication by the API's internal certificate (`tls_client_auth`) instead of a secret

- **Pros:** no client secret in `.env`; reuses ADR-0030's certificates.
- **Cons:** Keycloak's mutual TLS client authentication needs its HTTPS listener to request client certificates, which changes how Nginx and every other caller reach it.
- **Reason for rejection:** a generated `# secret`; rotating it means changing `.env` and running the realm script, which writes the client's secret on every run; certificate authentication is a future improvement.

### keycloak-config-cli for the realm configuration

- **Pros:** a maintained tool that imports a declarative realm file idempotently, with optional state tracking of what it created.
- **Cons:** a Java image to pin, sign and track in the SBOM; a second configuration language beside our TypeScript; secrets and lifetimes still have to be templated into its file; its import covers the whole realm, so "only what we own" depends on its state settings.
- **Reason for rejection:** a Java image and a second configuration language for a realm we configure in TypeScript anyway; RFC decision 11 chose our own idempotent script, which has no diff engine and no state tracking.

### `private_key_jwt` client authentication instead of a secret

- **Pros:** no shared secret; the API signs a short assertion with its own key.
- **Cons:** a key pair per client to generate, store and rotate, and its public key to register in Keycloak, for one client in M1.
- **Reason for rejection:** a key pair to manage for a single client costs more than a generated `# secret` in M1; `private_key_jwt` or certificate authentication is a future improvement.

### A separate workspace and image for the realm script and the bootstrap commands

- **Pros:** the api image would hold no provisioning code.
- **Cons:** another workspace, Dockerfile and signed image; no isolation gain, because the secrets, not the code, are what the running `api` must not hold.
- **Reason for rejection:** the separation that matters is of secrets, not code; two one-shot containers from the api image, each given only its own secrets, achieve it without another image.

--------------------------------------------------------------------------------

## Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| A script injected into the console acts as the person while the page is open | The CSP allows only our own scripts; tokens are not reachable; admin actions need a second factor; sessions end after 30 minutes idle |
| A user disabled by hand in Keycloak's admin console keeps a session | Accepted for M1: it ends at the idle or maximum limit. The platform's own control applies at once: `person:reset-credentials` ends every session (suspension and grant removal apply on the next request once F-31 and F-39 provide them). Back-channel logout is a future improvement |
| Keycloak issues level 2 without an OTP being typed | Every sign-in carries `prompt=login` (enforced by the `auth_time` check), Keycloak's level-2 maximum age is 0, and level 2 counts only when the sign-in asked for it; the phase-1 spike checks this; the end-to-end test of §14 signs in twice with `acr_values=mfa` and expects the OTP page both times |
| A shared browser: someone closes the tab at Keycloak's "Log out?" page | Our session is already gone, and the next sign-in asks for the password (`prompt=login`) |
| The realm script and a person editing Keycloak's admin console disagree | Owned objects are overwritten on every run; the ADR says so |
| A Keycloak upgrade changes a login page's markup | The screenshot tests fail before the release; the theme overrides one template only |
| A half-finished `tenant:create` leaves a tenant someone can sign in to | The tenant is `provisioning` until the last step, and the callback accepts only `active` tenants (`tenant_unavailable`) |
| A one-time code leaks (a terminal log, a chat) | It opens only one sign-in (a first sign-in, or the first after a reset), which must set a new password and an authenticator at once; Keycloak still accepts it after its expiry, but the API then refuses the session (`code_expired`); `person:reset-credentials` replaces it |
| A person without the super admin grant chooses "Sign in to the platform" | Keycloak asks them to set up an authenticator (the platform request asks for the second factor) before the API refuses them (`no_platform_access`); accepted, because the button is offered only on the signed-out page and for `no_organization` |
| A one-time code expires before first use | `person:reset-credentials` sets a new one with a new expiry |
| A compromised or departed person | The M1 control is `person:reset-credentials` (ends every session; replaces password and authenticator). Disabling the user in Keycloak is possible only with `kcadm` inside the `keycloak` container, because Nginx refuses the admin console from outside. Revoking a super admin and suspending members as commands or screens come with F-39 and F-31 |
| Someone who knows a person's email locks the account by failing passwords (Keycloak locks per user; OTP failures count too) | Nginx rate-limits the sign-in form per client IP; the lockout lasts at most 900 s; `person:reset-credentials` clears it; a locked-out operator can still use the robot's own E-stop (rule 3) |
| The only super admin loses their authenticator | `person:reset-credentials`, run by the operator on the host; the README advises at least two super admins |
| Authorization codes, one-time codes or emails in logs | Authorization codes arrive in a form post; one-time codes are printed only to the operator's terminal, never to the structured log; Nginx logs no query strings (so no `login_hint`); exact-key redaction in the API's logger |
| A wall screen in a control room signs out every 30 minutes | Accepted for M1 (author). This is a regression against F-02's CUJ 4, where a wall screen came back by itself after an API restart: it now lands on sign-in once idle. Recorded in both designs; the idle time is a setting; a kiosk session type is a revisit trigger in ADR-0039 |

## Non-Functional Requirements

- **Security & privacy:**
  - No token in the browser; one random cookie whose value is stored only as a hash.
  - Rule 13: TLS 1.3 on every hop.
  - Rule 15: the client secrets and the cookie key are `# secret` values in `.env`, generated by `dev-secrets.sh` (and `humanagi install` in F-29), never logged; codes printed once to the terminal, never to the structured log.
  - Rule 14 unchanged: the API and the provisioning containers reach Keycloak inside the network; no new outbound route.
  - Personal data: sessions hold IDs and timestamps, no token; logs hold hashes; Keycloak's events hold user IDs, usernames and IP addresses for 400 days, recorded in ADR-0036.
- **Performance:** two indexed lookups per request (the session, then the platform grant or the tenant's status) besides the grants a tenant route already reads and at most one write per minute per session. Each callback makes one call to Keycloak (the token exchange); an admin sign-in that is not a second-factor sign-in has two callbacks (the second is the step-up). Discovery and keys are fetched once and cached. NFR-01: the first load with a saved session is measured by the existing test; a cold sign-in is a Keycloak redirect and is not part of NFR-01.
- **Rollout:** one forward-only migration; dev volumes must be reset once (`pnpm dev:down -v`), which `pnpm dev` detects and says. No install exists yet. Rolling back to an image without F-04 leaves the realm's clients, flow and theme in place; an image without F-04 does not use them.

## Additional Resources

- [CLAUDE.md](../../CLAUDE.md): §2 rules 3, 8, 13–18, 21–23; §6; §15; §16; §17; §19 NFR-01, NFR-13.
- [Architecture Design Document](../architecture/architecture-design.md): "Network and security", Table 8, "Tenancy, identity and roles", Table 9, Table 19.
- [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md), [`RFC-m1-keycloak-spike.md`](RFC-m1-keycloak-spike.md).
- [ADR-0013](../adr/0013-identity-keycloak.md), [ADR-0026](../adr/0026-keycloak-shared-realm-organizations.md), [ADR-0028](../adr/0028-per-container-egress-allow-list.md), [ADR-0030](../adr/0030-tls-on-internal-hops.md), [ADR-0035](../adr/0035-audit-hash-chain.md), [ADR-0037](../adr/0037-database-roles-and-tenant-context.md), [ADR-0038](../adr/0038-console-components-shadcn-tailwind.md); the reserved [ADR-0031](../adr/0031-platform-admin-path.md), [ADR-0032](../adr/0032-mfa-step-up-for-admin-roles.md), [ADR-0033](../adr/0033-invitations-temporary-password-and-code.md), [ADR-0034](../adr/0034-tenant-provisioning-keycloak-postgresql.md), [ADR-0036](../adr/0036-keycloak-realm-provisioning-script.md).
- [`F-02-console-shell.md`](F-02-console-shell.md) ("Deferred to F-04"), [`F-03-tenancy-rls.md`](F-03-tenancy-rls.md), [`F-05-audit-log.md`](F-05-audit-log.md) (§5, §6).

## Future Improvements

- **A kiosk session type** for control-room wall screens: read-only, long idle time, bound to a device.
- **Recovery codes or passkeys** as a second factor (Keycloak 26.8.2 has both features).
- **Client authentication by certificate or `private_key_jwt`** instead of client secrets.
- **Back-channel logout**, so a session ends as soon as Keycloak ends its own (for example a user disabled by hand in Keycloak): needs Keycloak to trust the internal CA, an API endpoint that verifies logout tokens, and a refused public path in Nginx.
- **A tenant switcher** for people in several tenants (each switch is a fresh sign-in).
- **Several authorities per browser** (a session family: one cookie, several verified authority rows), if super admins who are tenant members need both at once.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Build order

Seven phases, each committed separately and green on its own (`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:db`, `pnpm check:docs`, `pnpm check:workspaces`, the migration checks and, from phase 5, `pnpm test:stack`). The author approves each phase before the next, as for F-05. Section references (§n) in this plan point to the Technical Plan.

1. **Spike and database.** The phase-1 spike; the migration with the new tables, columns and definer functions; `platformDb.platformTx` and the change to `runOutsideEffect`; the logger's exact-key redaction; the new audit actions.
2. **Realm script and the stack.** The Keycloak Admin API client, the realm script and the `realm-provision` container; new `.env` values, certificates and Keycloak settings; Nginx log format, refused paths and the sign-in rate limit; the dev realm file and `--import-realm` retired; `pnpm dev` detects an old realm.
3. **Provisioning and the bootstrap commands.** The credential step, the three commands and the `provision` container.
4. **Sign-in in the API.** OIDC calls, the login cookie, the callback and its outcome table, step-up, sign-out, the `authenticate` step with `X-HF-Context`, route `auth` declarations, the CSRF guard, `/v1/me`, the new problem types, test sessions, the API tests, the OpenAPI snapshot and diff check.
5. **The console.** The signed-out view on 401, No access, step-up, sign-out, `X-HF-Context`, tab reload after a sign-in; the persona switcher removed; the end-to-end sign-in tests.
6. **Settings and the Keycloak theme** (the last code phase, as the author decided in the brainstorm): `PUT /v1/me/settings` and `settings` in `/v1/me`; the theme, the stable asset path, and the page tests in both themes; the author's side-by-side review.
7. **Documents.** The ADRs, notes and project documents of §15; the API README; build notes. The roles-table change (ADR-0031) is enforced by phase 4's code and documented here; nothing ships to an install between the two.

### Target Files to Create/Modify

#### Phase 1: spike and database

##### 1. Spike notes (no file in the repository; recorded in this design's build notes)

- **Type / Scope:** a throwaway Keycloak 26.8.2 container, removed afterwards, as for the M0/M1 spike.
- **Proposed changes:** check and record every fact in "Facts to confirm by the phase-1 spike" under Open Questions, the authoritative list. A result that differs from the design is recorded in the build notes; phases 2 and 3 continue, and the author decides before phase 4 starts. Where the list names a fallback, the build notes record which applies.

##### 2. `db/migrations/<timestamp>_identity.sql` (Create)

- **Type / Scope:** forward-only migration (dbmate), ADR-0037 T6 layout, named `<YYYYMMDDHHMMSS>_identity.sql` with the timestamp of the day it is written (later than `20261214000000`).
- **Proposed changes:**
  - `app.tenants`: replace the status CHECK (`tenants_status_check`, the name PostgreSQL gave it in F-03) with one allowing `provisioning`, `active`, `suspended`.
  - `app.persons`: add `code_expires_at timestamptz`.
  - Create `app.console_sessions` (§1: `id_hash bytea primary key`, `person_id uuid not null references persons`, `authority text check in ('platform','tenant')`, `session_tenant_id uuid`, `session_org_alias text`, `kc_sid text not null`, `step_up_at timestamptz`, `created_at`, `last_active_at`, `expires_at timestamptz not null`; indexes on `person_id` and `expires_at`), `app.platform_grants` (`person_id uuid primary key references persons`, `role text check (role = 'super_admin')`, `created_at`) and `app.person_settings` (`person_id uuid primary key references persons`, `theme text check in ('dark','light')`, `nav_collapsed boolean`, `updated_at`).
  - Grants: none to `humanagi_api` or `humanagi_tenant_rw` on the three new tables; `GRANT SELECT, INSERT ON app.platform_grants TO humanagi_platform` (its F-03 grants on `tenants` and `persons` stay).
  - The definer functions of §6, with these signatures (times are passed in by the caller, never `now()`, so the API's injectable clock works at every layer):
    - `upsert_person(p_subject text, p_name text, p_email text) returns table(out_id uuid, out_code_expires_at timestamptz)` (output columns are named `out_*`, as in the existing migrations, here and below)
    - `person_code_used(p_person uuid) returns void`
    - `tenant_summary(p_tenant uuid) returns table(out_name text, out_status text)`
    - `platform_grant_of(p_person uuid) returns boolean`
    - `session_create(p_id_hash bytea, p_person uuid, p_authority text, p_tenant uuid, p_org_alias text, p_kc_sid text, p_step_up_at timestamptz, p_now timestamptz, p_expires_at timestamptz) returns void`
    - `session_get(p_id_hash bytea) returns setof app.console_sessions`
    - `session_touch(p_id_hash bytea, p_now timestamptz) returns void`
    - `session_delete(p_id_hash bytea) returns void`; `session_sweep(p_now timestamptz, p_idle_s integer) returns integer` (rows deleted)
    - `session_delete_by_person(p_person uuid) returns integer`
    - `settings_get(p_id_hash bytea) returns table(out_theme text, out_nav_collapsed boolean)`; `settings_put(p_id_hash bytea, p_theme text, p_nav_collapsed boolean, p_now timestamptz) returns void`
    - `provision_tenant_admin(p_tenant uuid, p_person uuid, p_request_id text) returns void`
  - `provision_tenant_admin` sets `app.tenant_id`, `app.actor_kind = 'system'`, `app.actor_id = ''` and `app.request_id` transaction-locally before calling `app.audit_append`, and restores `app.tenant_id` afterwards (the others are transaction-local and end with the transaction). Each line that names `app.audit_*` carries `-- audit-reviewed: F-04 provision_tenant_admin appends the first admin's membership and grant rows`, which `check-audit-migrations` requires.
  - `app.resolve_tenant` unchanged (it already returns the status; the callback accepts only `active`).

##### 3. `services/api/src/db/index.ts` and `services/api/src/audit/outside-effect.ts` (Modify)

- **Type / Scope:** the database module and F-05's outside-effect helper.
- **Proposed changes:**
  - `createPlatformDb(config: DbConfig): PlatformDb` (the existing `DbConfig`, with the platform user), a separate pool as `humanagi_platform`, built only by the provisioning entry point; the API's `Db` has no platform path. `platformDb.platformTx(ctx: { requestId: string; actor: Actor }, fn: (q: Query) => Promise<T>, options?)`: the same commit check as `db.tx` (`AuditMissing`; no `auditExempt` outside tests), queued entries appended through `app.platform_audit_append` before COMMIT, and the PostgreSQL error kept as the `cause` of `AuditWriteFailed`.
  - Typed helpers that take the transaction's `Query`, in `src/db/platform.ts` (all provisioning SQL lives in `src/db/`, which the lint rules allow; `src/provision` calls helpers only): `platformUpsertPerson(q, …)`, `insertTenant(q, …)`, `findTenantByOrg(q, …)`, `chainOpened(q, tenantId)`, `openTenantChain(q, …)`, `setTenantActive(q, …)`, `provisionTenantAdmin(q, …)`, `sessionDeleteByPerson(q, …)`, `insertPlatformGrant(q, …)`, `setCodeExpiry(q, …)`, `findPersonsByEmail(q, email)`. In `src/db/tenant-reads.ts`: `membershipStatus(q)` (`SELECT status FROM app.memberships WHERE person_id = app.current_person()`), read with `app.current_grants()` in one read-only `db.tx` with the tenant set and a `person` actor.
  - Named `Db` methods for the API's own definer calls (each on its own pool connection, as `resolveTenant` is): `upsertPerson`, `personCodeUsed`, `tenantSummary`, `platformGrantOf`, `sessionCreate`, `sessionGet`, `sessionTouch`, `sessionDelete`, `sessionSweep`, `settingsGet`, `settingsPut`, with the signatures of item 2 in TypeScript.
  - `runOutsideEffect(run, effect, change, call, logger)`, where `run: <T>(fn: (q: Query) => Promise<T>) => Promise<T>` replaces both `Pick<Db, "tx">` and the `TenantContext`. Callers pass `(fn) => db.tx(ctx, fn)` or `(fn) => platformDb.platformTx(pctx, fn)`. The `change` callback still runs in the first transaction, with the `requested` row, before the outside call. Its tests cover both runners.

##### 4. `services/api/src/audit/actions.ts` (Modify)

- **Type / Scope:** the closed list.
- **Proposed changes:** the ten actions of §13. Target kinds: `tenant` for `platform.tenant.*`; `person` for `platform.tenant_admin.invited`, `platform.super_admin.*`, `platform.credentials.reset`, `platform.person.provisioned`; `membership` and `role_grant` for the tenant-chain actions. `details` (IDs and fixed values only): the command name on every platform action; `tenant_id` on the tenant and admin actions; `role` on `users.role_grant.granted`.

##### 5. `packages/shared/src/logger.ts` and its test (Modify)

- **Type / Scope:** shared logger.
- **Proposed changes:** an option for a child logger with extra exact-key redaction (used by the auth module for `code`, `code_verifier`, `state`, `nonce`, `sid`, `id_token`, `login_hint`); the root logger's list is unchanged, so the audit runner's `state` and `err.code` stay visible; tests for both. The Python workers' copies are unchanged.

##### 6. `services/api/test/db/identity.int.test.ts` (Create); `services/api/test/db/catalog.int.test.ts`, `services/api/test/db/fixtures/synthetic/tenants.ts`, `services/api/test/db/outside-effect.int.test.ts` (Modify)

- **Type / Scope:** database tests.
- **Proposed changes:**
  - one test per new function, each also showing it reads or writes nothing else (the T2 relaxation, §6);
  - `person_code_used` clears only within the expiry;
  - `provision_tenant_admin` writes only its two rows and its two audit rows, is idempotent on a resumed run, and the platform role still cannot read tenant tables;
  - the catalog test: no grants to `humanagi_api` or `humanagi_tenant_rw` on the three new tables, `humanagi_platform` only on `platform_grants` (besides `tenants`, `persons`), the new functions' definer settings, and no function body in `pg_proc` other than `session_create`'s that names `step_up_at`;
  - `platformDb.platformTx` refuses a write without an entry; `runOutsideEffect` on `platformDb.platformTx`.

#### Phase 2: realm script and the stack

##### 6a. `services/api/vitest.int.config.ts` (Modify)

- **Type / Scope:** database and integration test configuration.
- **Proposed changes:** widen `include` to `test/**/*.int.test.ts` (keeping `fileParallelism: false`), so the realm, provisioning and auth tests run under `pnpm test:db` and in CI's `compose-stack` job. It sits in phase 2 because the first new integration tests (item 9) arrive there.

##### 6b. `eslint.config.js` (Modify)

- **Type / Scope:** lint configuration.
- **Proposed changes:** the test exemptions for the `pg` import and the audit rule cover `services/api/test/**`, not only `test/db/**`.

##### 7. `services/api/src/keycloak/admin-client.ts` (Create)

- **Type / Scope:** a small Keycloak Admin API client (fetch, TLS 1.3, the internal CA).
- **Proposed changes:** client-credentials sign-in, typed calls for the objects the realm script and provisioning use, full-representation updates, and errors that name the call and status (never the body of a credential call). HTTP through an `undici` `Agent` with `connect: { minVersion: "TLSv1.3" }`; the internal CA comes from `NODE_EXTRA_CA_CERTS`, which `api` already has and `realm-provision`, `provision` and `api-test` get (item 10). `src/auth/oidc.ts` uses the same agent.

##### 8. `services/api/src/keycloak/realm/` (Create): `spec.ts`, `apply.ts`, `cli.ts`, and `realm.test.ts`

- **Type / Scope:** the realm script (§7).
- **Proposed changes:**
  - `spec.ts` builds the full representations of the named objects from configuration: the realm settings (lifetimes, level-2 maximum age 0, brute force, password and OTP policies, user profile, default roles, events, login theme, headers), the clients, scopes and mappers, and `humanagi-browser-v1`;
  - `apply.ts` creates what is missing and writes every named object in full, in dependency order; removes `humanagi-test` when the flag is off; disables `account-console`;
  - `cli.ts`: before any write, checks for the old seed (organizations `tenant-a` and `tenant-b` with MANAGED members) and exits 3 with one stderr line; then the credential sequence, each step idempotent so a rerun after a crash resumes: try the `humanagi-realm-admin` client; on 401 sign in as the bootstrap admin; create or update the client with its secret; grant `create-realm`; create the realm if absent; grant the `humanagi-realm` client roles; sign in again with the client and verify; delete the bootstrap admin user if it exists. Exit codes 0, 2, 3;
  - the realm makes `humanagi-test` a public client with direct grants;
  - the unit test checks `spec.ts` against the configuration and the flag, without Keycloak.

##### 9. `services/api/test/keycloak/realm.int.test.ts` (Create)

- **Type / Scope:** integration test against the dev stack's Keycloak (run by `pnpm test:db`'s container, on the internal network).
- **Proposed changes:** two runs leave the same state; a manual change to an owned object is overwritten; `humanagi-test` is removed when the flag is off (and `afterAll` re-applies the realm with the flag on, so later tests keep it); the provisioning account cannot assign `realm-admin` or any `realm-management` role; no realm role or attribute makes anyone a super admin (records that the platform grant is the only source).

##### 10. `deploy/compose/docker-compose.yml`, `docker-compose.dev.yml`, `.env.example` (Modify)

- **Type / Scope:** Compose.
- **Proposed changes:**
  - `keycloak`: `KC_HOSTNAME` from `PUBLIC_ORIGIN`, `KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true`, the theme folder mounted read-only, with a minimal `deploy/compose/keycloak/themes/humanagi/login/theme.properties` (parent `keycloak.v2`) created in this phase (theme cache off in the dev override); `KEYCLOAK_ADMIN_PASSWORD` stays;
  - new one-shot services, profile `tools`, image `humanagi/api:dev`, each with its own certificate folder (client-only, like `migrate`):
    - `realm-provision`: `entrypoint: ["node", "--import", "tsx", "src/keycloak/realm/cli.ts"]`; environment `OIDC_INTERNAL_URL`, `KEYCLOAK_ADMIN_USER`, `KEYCLOAK_ADMIN_PASSWORD`, `KEYCLOAK_REALM_ADMIN_CLIENT_SECRET`, `KEYCLOAK_CONSOLE_CLIENT_SECRET`, `KEYCLOAK_PROVISIONER_CLIENT_SECRET`, `PUBLIC_ORIGIN`, the session lifetimes, `KEYCLOAK_TEST_CLIENT`; `depends_on: keycloak: service_healthy`;
    - `provision`: `entrypoint: ["node", "--import", "tsx", "src/provision/cli.ts"]`, so `docker compose run --rm provision <command> …` passes the command and its arguments; environment `DB_HOST`, `DB_NAME`, `PLATFORM_DB_USER`, `PLATFORM_DB_PASSWORD`, `OIDC_INTERNAL_URL`, `KEYCLOAK_PROVISIONER_CLIENT_SECRET`, `PUBLIC_ORIGIN`, `AUTH_CODE_TTL_S`; `depends_on: postgres` and `keycloak` healthy;
  - `api`: `PUBLIC_ORIGIN`, `OIDC_INTERNAL_URL`, `KEYCLOAK_CONSOLE_CLIENT_SECRET`, `AUTH_COOKIE_KEY`, the session lifetimes (`AUTH_SESSION_IDLE_S`, `AUTH_SESSION_MAX_S`, `AUTH_MFA_MAX_AGE_S`), `AUTH_RATE_LIMIT_PER_MIN`;
  - all new secrets interpolated as `${VAR:?}` and the lifetimes as `${VAR:-default}`; `NODE_EXTRA_CA_CERTS` for `realm-provision`, `provision` and `api-test`; `depends_on` conditions are `service_healthy`; the dev override mounts `services/api/src` into both one-shot containers, as it does for `api`;
  - `api-test`: `KEYCLOAK_REALM_ADMIN_CLIENT_SECRET`, `KEYCLOAK_CONSOLE_CLIENT_SECRET`, `KEYCLOAK_PROVISIONER_CLIENT_SECRET`, `PUBLIC_ORIGIN`, `OIDC_INTERNAL_URL`, `AUTH_COOKIE_KEY`, the lifetimes (`PLATFORM_DB_PASSWORD` it already has), and `depends_on: keycloak: service_healthy` (dev and CI only, §14);
  - the dev override drops `--import-realm`, the realm file mount and `SEED_PASSWORD_*`, and sets `KEYCLOAK_TEST_CLIENT=1` for `realm-provision` and `AUTH_RATE_LIMIT_PER_MIN=600` for `api`;
  - `.env.example`: `PUBLIC_ORIGIN=https://localhost:8443` (Compose derives `KC_HOSTNAME` as `${PUBLIC_ORIGIN}/auth`), the three client secrets and `AUTH_COOKIE_KEY` (base64url of 32 random bytes; `# secret`), the lifetimes and `AUTH_CODE_TTL_S` (commented defaults); `SEED_PASSWORD_*` removed.

##### 11. `deploy/compose/scripts/dev-secrets.sh`, `dev-certs.sh`, `dev.sh` (Modify)

- **Type / Scope:** dev scripts.
- **Proposed changes:** `dev-secrets.sh` appends the new client secrets like the others, adds one branch generating `AUTH_COOKIE_KEY` as base64url of 32 random bytes, and writes `PUBLIC_ORIGIN` when missing; `dev-certs.sh` adds `realm-provision` and `provision` to its client-only loop; `dev.sh` runs `realm-provision` after Keycloak is healthy and, on exit code 3, prints the instruction to run `pnpm dev:down -v`. `pnpm test:db` needs a stack brought up by `pnpm dev`, which provisions the realm; CI's `compose-stack` runs `dev.sh` first, and the API README says so. The time `wait-healthy.sh` is given (120 s today) is re-measured and recorded in the build notes.

##### 12. `deploy/compose/nginx/default.conf.template` and `nginx/includes/*` (Modify)

- **Type / Scope:** Nginx.
- **Proposed changes:** a `log_format hf_noquery` without query strings, attached by an `access_log /var/log/nginx/access.log hf_noquery;` line in each server block (the template has none today); 404 for `/auth/admin/`, `/auth/realms/master/` and `/auth/realms/humanagi/account`; a `limit_req` zone per client IP on `/auth/realms/humanagi/login-actions/` (30 requests a minute, burst 10), in a location that includes the same proxy settings as `/auth/`. `server_name localhost` and `HTTPS_PORT` stay in M1. (The stable asset path is phase 6.)

##### 13. `deploy/compose/fixtures/synthetic/realm-dev.json` (Delete); `fixtures/synthetic/README.md` (Modify)

- **Type / Scope:** dev fixtures.
- **Proposed changes:** the realm file removed; the README entry removed.

##### 14. `deploy/compose/scripts/check-isolation.sh` (Modify)

- **Type / Scope:** isolation probes.
- **Proposed changes:** the three refused paths answer 404 from the host; `api` → `keycloak:8443` verifies TLS 1.3 and refuses TLS 1.2; the Compose definition of the two one-shot containers has no `ports` (checked with `docker compose config`, since they are not running).

##### 15. `services/api/src/config.ts` and `config.test.ts` (Modify)

- **Type / Scope:** configuration.
- **Proposed changes:** `loadConfig` gains `auth` (origin, internal URL, console client secret, `AUTH_COOKIE_KEY` decoded and refused unless exactly 32 bytes, `AUTH_SESSION_IDLE_S`, `AUTH_SESSION_MAX_S`, `AUTH_MFA_MAX_AGE_S` refused above `AUTH_SESSION_MAX_S`, `AUTH_RATE_LIMIT_PER_MIN` default 10). Two new loaders for the one-shot containers: `loadProvisionConfig(env)` (platform database user and password, TLS, Keycloak internal URL, provisioner secret, `PUBLIC_ORIGIN`, `AUTH_CODE_TTL_S`) and `loadRealmConfig(env)` (no database: Keycloak internal URL, bootstrap admin, realm-admin, console and provisioner secrets, `PUBLIC_ORIGIN`, the session lifetimes, the test-client flag).

#### Phase 3: provisioning and the bootstrap commands

##### 16. `services/api/src/provision/` (Create): `credential.ts`, `service.ts`, `cli.ts`, and `credential.test.ts`

- **Type / Scope:** the provisioning service (§8).
- **Proposed changes:**
  - `credential.ts`: the one-time code generator (policy-compliant, 20 characters, unambiguous alphabet) and the credential step (temporary password with required actions; `code_expires_at`);
  - `service.ts`:
    - `createSuperAdmin`: the Keycloak user (username the email, first and last name, `humanagi.provisioned_for = platform`) and the one-time code through `runOutsideEffect`, then `platformUpsertPerson`, `setCodeExpiry` and `insertPlatformGrant` in one `platformDb.platformTx`; a rerun after a partial failure reuses the user it created and prints a new code, as `createTenant` does;
    - `createTenant`: the six resumable steps of §8 (steps 2 and 3 in one `platformTx` with `platform.tenant.registered`), reusing a user it created itself and always printing a new one-time code on a resumed run;
    - `resetCredentials`: finds the person by `persons.email`, an exact case-insensitive match (no match and several matches are named errors), and the Keycloak user by `keycloak_subject`; then `runOutsideEffect` whose `change` ends the person's sessions (`sessionDeleteByPerson`) and sets `code_expires_at` before the Keycloak calls (new temporary password, OTP credentials removed, lockout cleared, Keycloak sessions ended);
  - `cli.ts`: the three commands with `--first-name` and `--last-name`, the printed link and one-time code, `--json` output, and the error messages of §8;
  - the unit test checks the generator against the policy.

##### 17. `services/api/test/provision/provision.int.test.ts` (Create)

- **Type / Scope:** integration tests (dev stack's Keycloak and database).
- **Proposed changes:**
  - `tenant:create` interrupted after each step and resumed: one organization, one chain, one member, a new one-time code printed; the tenant stays `provisioning` until the last step; an existing account not created by the command is refused;
  - `create-super-admin` writes the grant and sets `code_expires_at`;
  - `reset-credentials` ends the person's sessions even with Keycloak unreachable and sets a new expiry; an unknown or ambiguous email is refused;
  - every run leaves the expected platform and tenant audit rows;
  - failures are injected through a `fetch` wrapper passed to the Keycloak client.

  (Sign-in with a `provisioning` tenant and with a used one-time code are tested in item 27, once the callback exists.)

##### 18. `package.json` (root) (Modify)

- **Type / Scope:** scripts.
- **Proposed changes:** `platform:create-super-admin`, `tenant:create`, `person:reset-credentials` (each `docker compose … run --rm provision <command>`).

#### Phase 4: sign-in in the API

##### 19. `services/api/package.json` and the pnpm catalog (Modify)

- **Type / Scope:** dependencies (`pnpm-workspace.yaml` catalog and `pnpm-lock.yaml`).
- **Proposed changes:** `jose` and `undici` (pinned) for ID token verification and the login cookie's encryption; `@fastify/cookie` for reading and setting cookies. The OIDC exchange itself is a few `fetch` calls; no OIDC client library. The callback's form body is parsed by a route-scoped content-type parser for `application/x-www-form-urlencoded` (`URLSearchParams`, body limit 16 KB); no other route accepts that type.

##### 20. `services/api/src/auth/` (Create): `oidc.ts`, `login-cookie.ts`, `return-to.ts`, `session.ts`, `outcome.ts`, `authenticate.ts`, `csrf.ts`, `routes.ts`, `sweeper.ts`, and their unit tests

- **Type / Scope:** the sign-in module (§1–§5).
- **Proposed changes:**
  - `oidc.ts` (with the `undici` agent of item 7): discovery and keys from the internal URL (cached, refreshed on an unknown key ID); the authorization URL with `prompt=login`, `acr_values=mfa` when asked, scopes by intent and `response_mode=form_post`; the code exchange; ID token verification including the `auth_time` freshness check; `acr` normalisation; the Keycloak logout URL;
  - `login-cookie.ts`: `__Secure-hf_login` as an encrypted JWT (`jose`, `dir`/`A256GCM`, 600 s) holding the fields of §1, including `started_at`, the `acr_values` flag, the step-up flag and the first leg's person and organization;
  - `return-to.ts`: the exact rule of §2;
  - `session.ts`: `sessionFromTokens(tokens, expected: { clientId; nonce?; startedAt?; mfaRequested; intent; org? })` returning `{ kind: "session", … } | { kind: "step-up", person, org } | { kind: "refused", reason }`, shared by the callback (`humanagi-console`, the cookie's nonce and start) and the tests (`humanagi-test`, no nonce): verify the ID token, read the claims, resolve the person, read the tenant or platform data (§2 step 6), run `outcome.ts`, and create the session row with the API's clock; plus cookie issue and clearing, lifetimes and the activity rule;
  - `outcome.ts`: the outcome table as one pure function over (login state, Keycloak `error`, verified claims and their freshness, `code_expires_at`, intent, tenant summary, membership, grants, platform grant), returning the first matching row;
  - `authenticate.ts`: the hook of §4 (session lookup, touch, authority check, `X-HF-Context` check, per-request `tenant_summary` or `platform_grant_of`), decorating `request.principal` and `request.tenantTx(fn)` (every tenant handler starts with it), which opens `db.tx`, reads `app.current_grants()`, checks the route's capability declaration `{ name, level: "tenant" | "site", siteParam? }` and `mfa`, then runs `fn`; the cookie adapter (the part that reads `__Host-hf_session`; F-21 and F-24 add a bearer adapter);
  - `csrf.ts`: the state-changing-route guard;
  - `routes.ts`: `GET /v1/auth/login`, `POST /v1/auth/callback`, `POST /v1/auth/logout`, all declaring `auth: "public"`; the callback and logout listed in `NO_AUDIT_ROUTES` with the reasons of §2; the callback appends `signed_in=1` to the redirect after a session is created; rate limits of `AUTH_RATE_LIMIT_PER_MIN` per client IP on the sign-in start and the callback (the client IP comes from F-03's one-hop `trustProxy` for Nginx);
  - `sweeper.ts`: the 10-minute expired-session timer;
  - `log.ts`: the auth module's child logger with the exact-key redaction of §12;
  - unit tests: the outcome table row by row; the login cookie (tampering, expiry); `return_to` bypass forms; the CSRF rules; `acr` handling; freshness.

##### 21. `services/api/src/plugins/route-registry.ts` (Modify)

- **Type / Scope:** route registry.
- **Proposed changes:** a required `auth` declaration on every route; refusals for a missing declaration, a platform route without `mfa: true`, a tenant route whose capability is admin-only without `mfa: true`, and an unknown capability; the registry records `auth` for the matrix and CSRF tests.

##### 21a. `services/api/src/server.test.ts` (Modify)

- **Type / Scope:** server tests.
- **Proposed changes:** fixture routes declare `auth` and send `Sec-Fetch-Site: same-origin` on state-changing requests; new cases for the registry's `auth` refusals; `ServerOptions` gains `db: Pick<Db, "ping" | "tx" | "resolveTenant" | "upsertPerson" | "personCodeUsed" | "tenantSummary" | "platformGrantOf" | "sessionCreate" | "sessionGet" | "sessionTouch" | "sessionDelete" | "sessionSweep" | "settingsGet" | "settingsPut">`, `auth` (the configuration) and `clock`.

##### 22. `services/api/src/audit/no-audit-routes.ts` (Modify)

- **Type / Scope:** F-05's reviewed list.
- **Proposed changes:** entries for `POST /v1/auth/callback` and `POST /v1/auth/logout` with the reasons of §2 (and `PUT /v1/me/settings` in phase 6).

##### 23. `services/api/src/routes/me.ts` (Create); `services/api/src/routes/health.ts` (Modify)

- **Type / Scope:** routes.
- **Proposed changes:** `GET /v1/me` (§9, with `tenant.alias` from the session and the name from `tenant_summary`; `settings` in phase 6); health routes declare `auth: "public"`.

##### 24. `services/api/src/plugins/problem.ts` and `openapi.ts` (Modify)

- **Type / Scope:** errors and OpenAPI.
- **Proposed changes:** the problem types of §4 (`unauthenticated` 401; `wrong-authority`, `step-up-required`, `cross-site` 403; `session-changed` 409) and the existing `service-unavailable` (503) for an unreachable Keycloak at sign-in; the cookie security scheme in OpenAPI; the dev-only `GET /v1/openapi.json` declares `auth: "public"`.

##### 25. `services/api/src/server.ts`, `src/index.ts` (Modify)

- **Type / Scope:** wiring.
- **Proposed changes:** register `@fastify/cookie`, `authenticate`, the CSRF guard, the auth routes and `/v1/me`; apply the rate limit to the sign-in start and callback; start and stop the sweeper beside the anchor runner.

##### 26. `packages/shared/src/access-schema/me-schema.ts`, `me-schema.test.ts`; `packages/shared/src/access/me.ts`, `capabilities.ts`, `index.ts`, `access.test.ts`, `fixtures/synthetic/me.ts` (Modify); `packages/shared/src/access/sign-in-outcomes.ts` (Create)

- **Type / Scope:** shared contract.
- **Proposed changes:** `person.email` nullable and `tenant.alias` in the schema and in `parseMeClient` (which today returns `null` for a non-string email); the `person.name` fallback documented; `sign-in-outcomes.ts` exports the outcome reason codes for the console; `capabilities.ts` exports `ADMIN_ONLY_CAPABILITIES`; the fixtures drop `superAdminWithTenant` (§9 forbids that shape), are exported at `@humanagi/shared/access/fixtures` (`package.json` `exports`) as `PERSONAS` and `personaById` in the console's shape, and become the single persona set; the tests follow.

##### 27. `services/api/test/support/sessions.ts` (Create); `test/db/audit-coverage.int.test.ts`, `test/db/support/audit-drivers.ts`, `test/db/cross-tenant.int.test.ts` (Modify); `test/auth/*.int.test.ts` (Create)

- **Type / Scope:** API integration tests (§14).
- **Proposed changes:**
  - `sessions.ts`: create a Keycloak user through the provisioning service, get tokens from `humanagi-test`, build the session with `sessionFromTokens`, and set `step_up_at` by a direct UPDATE over the superuser test connection;
  - the coverage drivers and cross-tenant tests use these sessions;
  - sign-in with a `provisioning` tenant (`tenant_unavailable`) and with a one-time code used once then refused after expiry (moved from item 17);
  - users for the matrix come from the Admin API with the realm-admin secret (no required actions) and their memberships and grants from the existing tenant fixtures (site manager, viewer, suspended); outcomes that need a browser (`login_error`, the step-up legs, `stale_authentication`) are covered by `outcome.ts` unit tests and the end-to-end scenarios;
  - new tests: every outcome-table row; wrong authority; `step-up-required`, including after the window with an injected clock; CSRF; `session-changed` (mismatch, and a state-changing request without the header); expiry with an injected clock; a tenant no longer `active`; a removed super admin grant; `reset-credentials` ending sessions; the permission matrix.

##### 28. `services/api/openapi/v1.json` (Create); `.github/workflows/ci.yml` (Modify)

- **Type / Scope:** contract check (CLAUDE.md §21; started here, F-03 deferred it) and CI.
- **Proposed changes:** a committed OpenAPI snapshot (first committed in phase 4); a test that the generated document equals it; in CI's `repo-checks`, `oasdiff breaking` (pinned image) against `git show origin/main:services/api/openapi/v1.json` when that file exists on `main`, skipped with a log line otherwise. (`compose-stack` runs `dev.sh`, whose dev override already sets `KEYCLOAK_TEST_CLIENT=1`.)

#### Phase 5: the console

##### 29. `apps/console/src/shell/` (Modify): `me.ts`, `session.ts`, `router.tsx`, `Shell.tsx`, `states/states.tsx`, `dev-hooks.ts`; `src/main.tsx`; `src/test/render-app.tsx`

- **Type / Scope:** console shell (§10).
- **Proposed changes:**
  - a 401 shows the signed-out view with "Sign in" for the loaded authority (`intent=platform`, or `intent=tenant&org=<alias>`; `intent=auto` when nothing is loaded) and "Sign in to the platform"; no automatic redirect;
  - the `/no-access` page with a sentence per reason code;
  - every request carries `X-HF-Context`; `session-changed` reloads the tab;
  - a tab that lands with `signed_in=1` strips it and posts `{ type: "signed-in" }` on `BroadcastChannel("humanagi.session")`; other tabs reload on it;
  - `step-up-required` sends the browser to sign in with `step_up=1` and the current path;
  - `signOut()` posts to `/v1/auth/logout` and navigates to the Keycloak logout URL it returns;
  - `X-HF-Background: 1` on the periodic refresh;
  - the dev hooks keep only the preview-feature seam.

##### 30. `apps/console/src/dev/PersonaPicker.tsx`, `persona-store.ts`, `fixtures/synthetic/personas.ts`, `fixtures/synthetic/personas.test.ts` (Delete); `apps/console/src/dev/index.ts`, `apps/console/README.md` (Modify)

- **Type / Scope:** dev mode removal.
- **Proposed changes:** the picker, its store, the dev `/v1/me` source and the console's own persona set removed; the console's tests and `e2e/support/me.ts` import the single set from `packages/shared/src/access/fixtures/synthetic/me.ts`; `preview-features.ts` and `preview-pages.tsx` stay; the README describes signing in with the bootstrap commands.

##### 31. `apps/console/playwright.stack.config.ts`, `apps/console/e2e/auth/global-setup.ts`, `e2e/auth/totp.ts`, `e2e/auth/sign-in.spec.ts` (Create); `apps/console/e2e/support/me.ts`, `apps/console/e2e/image/csp.spec.ts`, `apps/console/package.json`, `apps/console/tsconfig.json`, root `package.json`, `.github/workflows/ci.yml` (Modify)

- **Type / Scope:** end-to-end tests against the stack (§14).
- **Proposed changes:**
  - `playwright.stack.config.ts`: `testDir: "e2e"` with `testMatch: ["auth/**", "keycloak/**"]`, projects `auth` and (phase 6) `keycloak`, added to the console's node `tsconfig`, `globalSetup`, base URL `https://localhost:${HTTPS_PORT}`, the dev CA trusted;
  - global setup runs the bootstrap commands with `--json`, with emails and aliases suffixed by the run's timestamp so it reruns on an existing stack, signs each person in once through Keycloak's pages (password, authenticator from the manual-mode secret, OTP from `totp.ts`, RFC 6238 with `node:crypto` HMAC-SHA1, no dependency), and saves the browser state;
  - the scenarios of §14 in `sign-in.spec.ts`, plus a tenant admin's later sign-in with `intent=auto` (password, then the OTP step-up); a repeat sign-in waits for the next TOTP step;
  - scripts `test:stack` in the console and the root `package.json`; `tsconfig.json` includes `e2e/auth` and `e2e/keycloak`;
  - CI job `console-stack`: bring up the dev stack with `dev.sh`, trust the dev CA, run `pnpm test:stack`;
  - the first-load test stays in `console-image` with its stubbed authenticated `/v1/me` (NFR-01 measures the static load).

##### 32. `apps/console` unit tests (Modify): `Shell.test.tsx`, `registry.test.ts`, `router.test.tsx`, `me.test.ts`, `features.test.ts`

- **Type / Scope:** console tests.
- **Proposed changes:** import the shared persona set; cover the signed-out view on 401, the No access reasons, `X-HF-Context`, the tab reload, the step-up redirect and the real sign-out.

#### Phase 6: settings and the Keycloak theme

##### 33. Settings: `services/api/src/routes/me.ts`, `packages/shared/src/access-schema/me-schema.ts`, `packages/shared/src/access/me.ts`, `services/api/openapi/v1.json`, `services/api/src/audit/no-audit-routes.ts`, `apps/console/src/shell/settings.ts`, `apps/console/src/shell/ThemeProvider.tsx` (Modify)

- **Type / Scope:** server-side settings (§9).
- **Proposed changes:** `PUT /v1/me/settings`; `settings` in `/v1/me`, `null` when the person has no row; the `NO_AUDIT_ROUTES` entry with its reason; the console uploads its cache only when `settings` is `null`, then writes through the API, keeping `humanagi.settings.v1` as the cache. Also modified: `packages/shared/src/access/me.ts` and its fixtures and tests, `me-schema.test.ts`, and the OpenAPI snapshot. Tests: API put and get with the strict body; console first upload and server-wins.

##### 34. `deploy/compose/keycloak/themes/humanagi/login/` (Modify): `theme.properties`; (Create): `template.ftl`, `resources/css/login.css`, `messages/messages_en.properties`

- **Type / Scope:** Keycloak theme (§11).
- **Proposed changes:** as §11; tokens only (the repository's Stylelint run already covers the folder). Phase 2 already ships a minimal `theme.properties` (parent `keycloak.v2`) so the mount and `loginTheme` work from the start; phase 6 replaces it and re-checks the login pages' CSP once the theme loads `/assets-stable/`.

##### 35. `deploy/compose/nginx/includes/console.conf`, `console-dev.conf`, `apps/console/vite.config.ts` (Modify); `apps/console/src/keycloak-theme.css` (Create)

- **Type / Scope:** stable asset path.
- **Proposed changes:** the console's Vite build adds an entry `apps/console/src/keycloak-theme.css` that imports the design system's tokens, theme, Base UI styles and fonts (Tailwind and the font imports are compiled, as for the console itself), emitted with fixed names as `dist/assets-stable/keycloak-theme.css` plus its font files; `apps/console/public/theme-init.js` is copied to `dist/assets-stable/theme-init.js`; a small Vite plugin serves the same paths in dev, so the dev Nginx proxy to Vite serves them too; Nginx serves them with a 5-minute cache.

##### 36. `apps/console/e2e/keycloak/pages.spec.ts` (Create)

- **Type / Scope:** theme tests.
- **Proposed changes:** each page of §11 in both themes: axe, contrast, screenshot, and failure on any CSP violation. Each page is reached by a named scenario: sign-in pages and OTP by an ordinary admin sign-in; OTP setup and update password by a first sign-in with a one-time code; organization picker by a person in two test organizations with `intent=auto`; update profile by a test user without a last name; error by an unknown `client_id`; page expired by replaying a used form; logout confirmation by sign-out; lockout by five wrong passwords on a test user. The author's side-by-side review is recorded in the build notes before phase 6 is approved.

#### Phase 7: documents

##### 37. `docs/adr/0039-console-session-backend-for-frontend.md` (Create); `docs/adr/0031-*.md`, `0032-*.md`, `0034-*.md`, `0036-*.md` (Modify: written in full, Accepted); `docs/adr/0033-*.md` (Modify: mechanism part and the one-expiry addition); `docs/adr/0026-*.md`, `0037-*.md` (Modify: notes); `docs/adr/README.md` (Modify)

- **Type / Scope:** ADRs (§15).
- **Proposed changes:** written from `template.md`, one per §15 row; index rows updated; the reserved sentence becomes "D-33 is reserved".

##### 38. `CLAUDE.md` and `docs/architecture/architecture-design.md` (Modify)

- **Type / Scope:** project instructions and the design document.
- **Proposed changes:** the rows and sentences of §15; `pnpm check:docs` passes. The claude.ai original of the design document gets the same edits (a manual step for the author).

##### 39. `docs/backlog.md`, `docs/designs/F-02-console-shell.md`, `docs/designs/F-05-audit-log.md`, `docs/designs/README.md` (Modify)

- **Type / Scope:** backlog and designs.
- **Proposed changes:** §15's backlog lines; F-02's deferred items marked answered, its `super_admin` line corrected and its CUJ 4 note; F-05's dated note; the design index row; F-04's status as the work proceeds.

##### 40. `services/api/README.md` (Modify)

- **Type / Scope:** workspace README.
- **Proposed changes:** a "Sign-in and sessions" section (route `auth` declarations, the principal, `tenantTx`, step-up, test sessions, `pnpm test:db` needing `pnpm dev`) and a "Bootstrap" section (the commands, the printed one-time code, `reset-credentials`, keeping at least two super admins); the audit section's `runOutsideEffect` example updated to the new signature.

##### 41. `docs/designs/F-04-keycloak-login.md` (Modify, during the build)

- **Type / Scope:** this design.
- **Proposed changes:** build notes per phase, including the spike results, any CSP loosening and the author's theme review.

### Verification Plan

- **Compilation/Build:** `pnpm typecheck`; `docker compose build api api-test nginx` (with both Compose files).
- **Unit tests** (`pnpm test`): the outcome table, the login cookie, `return_to`, CSRF, `acr` handling and freshness, the realm spec, the one-time code generator, the logger redaction, the console shell tests.
- **Database and integration tests** (`pnpm test:db`, now including every `test/**/*.int.test.ts`): `identity`, the extended `catalog`, `cross-tenant`, `outside-effect` and `audit-coverage`, `realm`, `provision`, and the `auth` tests.
- **Static analysis:** `pnpm lint` (with Stylelint on the theme), `pnpm check:docs`, `pnpm check:workspaces`, the migration checks, the OpenAPI snapshot and `oasdiff breaking`.
- **End-to-end:** `pnpm test:stack` against the dev stack (the sign-in scenarios and, from phase 6, the Keycloak page tests in both themes); `pnpm test:e2e` as today (shell and image tests, including first-load).
- **Dev stack:** `pnpm dev` from a reset volume is healthy; the bootstrap commands create a super admin and a tenant with its admin; both sign in by hand in both themes; `check-isolation.sh` passes.
- **One-time manual checks** (each made once by hand, beside the automated tests, and recorded in the build notes):
  - a platform session on a tenant route, and the reverse, are refused;
  - an admin route without `mfa: true` stops the API from starting;
  - a POST with `Sec-Fetch-Site: cross-site` is refused;
  - a tenant sign-in without the organization claim never becomes a platform session;
  - a login cookie edited by one byte is refused;
  - a redirect with `prompt=login` removed is refused (`stale_authentication`);
  - a one-time code used after its expiry is refused (`code_expired`).
- **CI:** `node`, `repo-checks`, `compose-stack`, `console-image` and `console-stack` pass.

### Unverified assumptions

The Keycloak behaviours the design rests on are listed once, with their fallbacks, under Open Questions ("Facts to confirm by the phase-1 spike"). Two more assumptions, each with how it is covered:
- **A Keycloak upgrade changes little in `keycloak.v2`'s markup.** The screenshot tests show a change before release; the theme overrides one template, so a change there is the main risk.
- **One API process (D-02: one host per install in product phase 1).** The sweeper and the key cache assume one process; a second process (the warm standby of product phase 2) would run its own sweeper, which is harmless.

## Build notes

**Phase 1 (spike and database), 2026-12-14.**

- **Spike** (throwaway Keycloak 26.8.2, `start-dev`, removed afterwards; realm with the step-up flow of §7: level 1 password with maximum age 36000 s, level 2 OTP with maximum age 0, AMR references `pwd` and `otp`, `acr.loa.map`, OTP not reusable; a confidential client with PKCE and `response_mode=form_post`):
  - `prompt=login` with `acr_values=mfa` inside an existing Keycloak session asks for the password and the OTP; `prompt=login` alone asks for the password; `auth_time` is renewed each time. **As designed.**
  - `acr_values=mfa` without `prompt=login` right after a level-1 sign-in asks only for the OTP; asked again seconds later, it asks for the OTP again (level-2 maximum age 0). **As designed.** `auth_time` also moves on such a step-up.
  - A first request with `acr_values=mfa` while `CONFIGURE_TOTP` is pending runs the password and the authenticator setup and returns `acr` `mfa`. **As designed.**
  - `amr` after that first enrolment is `["pwd"]`, without `otp`. **Anticipated:** `acr` is authoritative and the missing `otp` is logged as a warning (§3).
  - `max_age=0` inside an existing session does **not** force a new sign-in (no password asked, `auth_time` unchanged). **Differs:** the listed fallback is invalid. It is not needed, because `prompt=login` works; §3's fallback line is to be removed when the design is next edited.
  - Logout with `client_id` and `post_logout_redirect_uri` and no `id_token_hint` shows Keycloak's "Logging out" confirmation (fields `session_code`, `confirmLogout`) and then redirects to the signed-out page; the next sign-in asks for the password. **As designed.**
  - The form-post response is an HTML page that submits itself through an inline `<script>` (with a `history.replaceState` call containing a per-request URL) and an inline `onload` handler; `keycloak.v2`'s sign-in page has 6 inline scripts and an import map. **Anticipated loosening (§11):** the sign-in pages' CSP needs `script-src 'self' 'unsafe-inline'`; a hash cannot cover the per-request URL. The final policy is set and recorded in phase 6.
  - **Deferred to a real browser:** the login cookie arriving at the form post through Nginx, and the theme loading the console's stable files, are checked by the end-to-end tests of phases 4–6.
  - Stop rule: the two differences above were put to the author before phase 4. **Decided (author, 2026-12-14):** the `max_age=0` fallback is dropped from the design; `script-src 'self' 'unsafe-inline'` is accepted on Keycloak's sign-in pages only (the console keeps its strict CSP), re-checked in phase 6 with the theme.
- **Migration** `20261214100000_identity.sql`: as item 2. Beside the plan:
  - The tenant-chain actions are `users.membership.created` and `users.role_grant.granted`: F-05's format CHECK requires three dot-separated parts. §13 and the closed list use these names.
  - `app.console_sessions` has a CHECK that a tenant session has a tenant and an alias and a platform session has neither, and cascades on person and tenant deletion.
  - `app.provision_tenant_admin` sets the transaction-local `app.tenant_id`, `app.actor_kind`, `app.actor_id` and `app.request_id`, and restores `app.tenant_id` afterwards.
- **Code:**
  - `src/db/audited-tx.ts` (new): the transaction core moved out of `db.tx` (statement guard, queued entries, commit check, appends, commit outcome), shared by `db.tx` and `platformDb.platformTx`. `firstKeyword`, `Query`, `AuditRef` and `TxOptions` are re-exported from `src/db/index.ts`, so callers are unchanged.
  - `src/db/platform.ts` (new): `createPlatformDb` and the typed helpers of item 3. `platformTx` accepts the `system` actor only in F-04.
  - `src/db/index.ts`: the eleven named methods of item 3.
  - `runOutsideEffect(run, effect, change, call, logger)`; the F-05 tests use a `viaTx` runner, and the API README example is updated.
  - The closed list gains the ten actions of §13.
  - `packages/shared/src/logger.ts`: `redactExact` and `withExactRedaction`; the root list is unchanged.
- **Tests:** `identity.int.test.ts` (16 tests: every new function, the session CHECKs, the sweep, settings, `provision_tenant_admin` written once with its audit rows, the platform role still refused on tenant tables, `platformTx`'s commit check, `runOutsideEffect` on the platform chain); the catalog test gains three checks (grants on the F-04 tables, the F-04 functions' security and grants, and no function other than `session_create` naming `step_up_at`); three logger tests.
- **Gate:** `pnpm test:db` 154 tests in 12 files; `pnpm test` passes in every workspace; lint, typecheck, `check:docs`, `check:workspaces`, both migration checks and the tools tests pass.

**Phase 2 (realm script and the stack), 2026-12-14.**

- **Code:**
  - `src/keycloak/admin-client.ts`: `KeycloakAdmin`, password and client-credentials token sources, `createdId`; `undici` (8.14.1, catalog) with an `Agent` pinned to TLS 1.3, the CA from `NODE_EXTRA_CA_CERTS`.
  - `src/keycloak/realm/spec.ts`, `apply.ts`, `cli.ts` as items 8 and §7. The flow is built by copying Keycloak's `browser` flow and replacing its password and conditional-OTP steps with two level-of-authentication subflows (`humanagi-browser-v1-loa-1`, `-loa-2`), as in the spikes.
  - `src/config.ts`: `auth` in `loadConfig`, `loadLifetimes`, `loadRealmConfig`, `loadProvisionConfig`.
- **Beside the plan:**
  - The `humanagi-realm-admin` client in master needs the `kc-admin-api` default client scope; without it every Admin API call answers 401 (the same finding as the M0/M1 spike's Q3 for the provisioning account). The script adds it.
  - Its master-realm rights are `create-realm` plus every role of master's `humanagi-realm` client except `impersonation`: `view-realm`, `view-identity-providers`, `manage-organizations`, `manage-identity-providers`, `create-client`, `manage-users`, `query-realms`, `view-authorization`, `query-clients`, `query-users`, `manage-events`, `manage-realm`, `view-organizations`, `view-events`, `view-users`, `view-clients`, `manage-authorization`, `manage-clients`, `query-organizations`, `query-groups` (ADR-0036 lists them).
  - **The old seed was not detected as "old":** the realm import had stored the seed's members as UNMANAGED, so the check for MANAGED members found none, and the realm script converted the existing dev realm in place. No `pnpm dev:down -v` was needed on this stack. The exit-3 path stays for a realm that does hold MANAGED members; the seed's two organizations and users stay in the dev realm as unowned leftovers until the next reset.
  - The sign-in pages' CSP is set to the spike's result (`script-src 'self' 'unsafe-inline'`); phase 6 re-checks it with the theme. HSTS on Keycloak's pages is off (`strictTransportSecurity` empty) until F-29 installs real certificates, as for the console.
  - Compose passes empty values (`${VAR:-}`) for the lifetimes, so the defaults live in one place (`loadLifetimes`) and an `AUTH_SESSION_MAX_S` set alone cannot leave `AUTH_MFA_MAX_AGE_S` above it.
  - Theme caching is off in the dev override (`KC_SPI_THEME__CACHE_THEMES`, `__CACHE_TEMPLATES`, `__STATIC_MAX_AGE`).
  - `dev.sh` runs `realm-provision` after `wait-healthy.sh`, inside the 120 s budget; on this stack the whole run took 25 s to healthy plus a few seconds for the realm.
- **Stack:** the two one-shot services, `api-test`'s new environment and Keycloak dependency, the `.env.example` keys (`SEED_PASSWORD_*` removed), `dev-secrets.sh`'s `AUTH_COOKIE_KEY` branch, the client-only certificate folders, the Nginx log format, refused paths and `login-actions` rate limit, the minimal theme, the realm file removed. `vitest.int.config.ts` includes `test/**/*.int.test.ts`; the lint exemption for the database driver covers `services/api/test/**`.
- **Checks:**
  - The realm script ran three times on the dev stack: the first run (bootstrap admin) created the master client, deleted the bootstrap admin, created the flow and the three clients; the next runs signed in with the client and only applied (exit 0).
  - `pnpm test:db`: 158 tests in 13 files, including `test/keycloak/realm.int.test.ts` (4 tests: two runs leave the same state; a manual change is overwritten; `humanagi-test` removed with the flag off; the provisioning account is refused `realm-admin` with 403 and no realm role names a super admin).
  - `check-isolation.sh` passes with the new probes (the three refused paths, api → Keycloak over TLS 1.3 only, no port on the one-shot services). A request with `?code=…&login_hint=…` left no query string in Nginx's access log.
  - Lint, typecheck, `pnpm test` (the API's unit tests are now 109), `check:docs`, `check:workspaces`, the migration checks, the tools tests and the Compose configuration check against `.env.example` pass.

**Phase 3 (provisioning and the bootstrap commands), 2026-12-14.**

- **Code:** `src/provision/credential.ts` (the one-time code: 20 characters from a 56-character alphabet without 0, O, 1, l, I; the temporary password with `UPDATE_PASSWORD` and `CONFIGURE_TOTP`), `service.ts` (`createSuperAdmin`, `createTenant`, `resetCredentials`, with `ProvisionRefused` for operator-actionable refusals), `cli.ts` (the three commands, `--json`, exit codes 0 done, 1 refused, 2 could not run); `holdsSuperAdmin` in `src/db/platform.ts`; the three root scripts.
- **Beside the plan:**
  - Keycloak's organization search matches names and domains, not aliases, so the service lists organizations (100 a page) and matches the alias exactly. Organization names are unique in Keycloak: a second tenant with an existing name and another alias is refused with a message.
  - `tenant:create` steps 2 and 3 write their `platform.tenant.registered` entry only when they changed something, so a rerun of a finished command adds no empty rows; step 6 likewise.
  - A rerun of a finished `tenant:create` or `create-super-admin` reuses the user it created and prints a new one-time code with a new expiry (the same path as a resumed run).
  - The organization-membership call takes the user ID as a JSON string body (M0/M1 spike, Q6); 409 (already a member) counts as done.
  - `person:reset-credentials` sets both required actions for every person it resets; in F-04 only admins exist, and F-31 decides the rule for other roles.
- **Tests:** `credential.test.ts` (4: the code's alphabet and length, no repeats in 500, argument parsing); `test/provision/provision.int.test.ts` (8: a full `tenant:create` with its eight platform audit rows in order; a resume after a failure at the organization call and at the membership call, ending with one organization, one member, the same person and a new code; an existing account refused; an alias held by another tenant name refused; `create-super-admin` with one grant row across two runs; `reset-credentials` ending the person's sessions while Keycloak is unreachable; unknown and ambiguous emails refused). Failures are injected through the `fetch` passed to the Keycloak client.
- **On the dev stack:** `pnpm platform:create-super-admin` and `pnpm tenant:create` created a super admin and the tenant `dev-plant` with its first admin, printing the link and a 20-character one-time code; a refusal exited 1 and a usage error 2. The links are those of §8 (`intent=platform` and `intent=tenant&org=<alias>`, each with `login_hint` and `step_up=1`).
- **Gate:** `pnpm test:db` 166 tests in 14 files; `pnpm test` passes (the API's unit tests are now 113); lint, typecheck, `check:docs`, `check:workspaces` and both migration checks pass.

**Phase 4 (sign-in in the API), 2026-12-14.**

- **Code:**
  - `src/auth/`: `oidc.ts`, `login-cookie.ts`, `return-to.ts`, `outcome.ts`, `session.ts`, `declaration.ts`, `authenticate.ts`, `csrf.ts`, `routes.ts`, `sweeper.ts` and `log.ts`, as items 20–21.
  - `src/routes/me.ts`; the route registry requires `auth`; `NO_AUDIT_ROUTES` lists the callback and logout.
  - The problem types of §4; the OpenAPI cookie scheme; `server.ts` and `index.ts` wiring, with the sweeper stopped beside the anchor runner.
  - Dependencies: `jose` 6.3.1 and `@fastify/cookie` 11.1.5 (catalog).
  - Shared contract (item 26): `person.email` nullable and `tenant.alias` in the schema and in `parseMeClient`; `SIGN_IN_REFUSALS`; `ADMIN_ONLY_CAPABILITIES`; the persona set at `@humanagi/shared/access/fixtures` (`PERSONAS`, `personaById`, `ME_FIXTURES`), without `superAdminWithTenant`.
  - `services/api/openapi/v1.json` with its snapshot test and `openapi:update` script; CI's `oasdiff breaking` (pinned `tufin/oasdiff:v1.44.0` by digest).
- **Beside the plan:**
  - **New migration `20261214120000_session_person.sql`.** `/v1/me` needs the person's name and email, and the API role reaches `persons` only through definer functions; the identity migration had none that returns them. `app.session_person(id_hash)` finds the person through the session, as `settings_get` does, so no person ID is passed in (ADR-0037 T2). It is in the catalog test and has its own test.
  - **No discovery document.** Requested from inside the network, Keycloak's discovery names internal URLs (the backchannel setting), and the browser needs the public authorization URL. So the API uses Keycloak's fixed endpoint paths: the authorization and logout URLs under the public issuer, and the token and key endpoints under `OIDC_INTERNAL_URL`. Keys are fetched at first use and cached, and fetched again for an unknown key ID at most every 30 s. The sign-in start fetches them when none are cached, so an unreachable Keycloak answers 503 with `Retry-After`, as §12 requires.
  - **One more problem type, `forbidden` (403).** It answers a route whose capability the grants do not give; §4 named no type for that case. Handlers and hooks throw `ProblemError(slug)`.
  - **Two cases the outcome table did not name:**
    - An ID token that fails verification for any reason other than freshness (signature, issuer, audience, `azp`, nonce, expiry, no `sid`) ends as `login_error`.
    - A callback post without a usable body ends as `login_expired`, not as a JSON 400 shown in the browser.
  - **`ADMIN_ONLY_CAPABILITIES` is derived from `ROLE_CAPABILITIES`.** At tenant level it holds both `users.manage` and `sites.manage`, because only `tenant_admin` gives either there; §3 named only `users.manage`. At site level it is empty, because `site_manager` holds both.
  - **`request.tenantTx(fn)` passes `(q, grants)`.** A tenant route with a capability that answers without calling it is turned into a 500 by an `onSend` guard, so a handler cannot skip the check silently.
  - **The order of checks in `authenticate`:**
    1. CSRF;
    2. the session row and its deadlines;
    3. the tenant's status or the platform grant (401 and the row deleted);
    4. the touch;
    5. the authority;
    6. `X-HF-Context`;
    7. the second factor, checked here from the route's declaration rather than inside `tenantTx`, because it does not depend on grants.
  - **Test sessions for tenant admins.** `sessionFromTokens` answers `step-up` for a tenant admin, because the password grant has no OTP. Its result carries the `pending` session, and the test helper creates it with `createSession` and then sets `step_up_at` by UPDATE. The callback never uses `pending`.
  - **Cross-tenant through sessions and the permission matrix** are in `test/auth/sessions.int.test.ts`. `cross-tenant.int.test.ts` is unchanged: it tests the database layer.
  - **No coverage drivers.** F-04 adds no audited state-changing route, so `ROUTE_DRIVERS` stays empty; the harness now sends same-origin requests and points at `sessionCookie` for later items.
  - **Persona fixtures, part done.** The console keeps its own personas until phase 5 (item 30). In phase 4 they only gained `alias`. The design system's `TopBar` accepts a null email, and the No access page leaves the email out when there is none.
  - **The OpenAPI snapshot is compared as JSON** and listed in `.prettierignore`. The login and callback routes document their 303 answers.
- **Not yet verified:**
  - That the login cookie arrives with Keycloak's form post through Nginx. Through Nginx, the sign-in start answers 303 to the public Keycloak URL and sets `__Secure-hf_login` with `Max-Age=600; Path=/v1/auth/; HttpOnly; Secure; SameSite=Lax`; `/v1/me` without a session answers 401; a logout without `Sec-Fetch-Site` or `Origin` answers 403 `cross-site`. A browser-equivalent sign-in needs a Keycloak user, and the realm-admin secret is not readable from the build session. This moves to phase 5's end-to-end sign-in tests (item 31), where every sign-in scenario depends on it.
- **Tests:**
  - API unit tests: 250, up from 113. They cover:
    - every outcome-table row, and that an earlier row wins;
    - `return_to` bypass forms;
    - the login cookie (round trip, sealed contents, tampering, another key, expiry);
    - the CSRF rules;
    - `acr` handling and the organization claim;
    - ID token verification with locally signed tokens, including the key refetch;
    - the code exchange;
    - the routes and `authenticate` through the server with in-memory fakes:
      - the sign-in, step-up and refusal flows;
      - expiry and the touch;
      - the authority and the context header;
      - capabilities;
      - the second-factor window;
      - logout and `/v1/me`;
    - the registry's `auth` refusals;
    - the sweeper;
    - the OpenAPI snapshot.
  - `test/auth/sessions.int.test.ts` (21 tests) runs with real Keycloak tokens from `humanagi-test` and the real database. It covers:
    - the outcome rows that need no browser, including `code_expired` for every intent;
    - `/v1/me`;
    - cross-tenant reads and `session-changed`;
    - the second-factor window;
    - a membership suspended mid-session;
    - a tenant no longer active;
    - a removed super admin grant;
    - idle expiry and the sweeper;
    - `person:reset-credentials` ending sessions;
    - the sign-in start;
    - the permission matrix: every registered route × {no session, platform, tenant admin, site manager, viewer, suspended}. A route without an expectation fails the test.
- **Gate:**
  - `pnpm test:db`: 188 tests in 15 files.
  - `pnpm test` passes in every workspace.
  - Lint, typecheck, `check:docs`, `check:workspaces`, both migration checks, the tools tests and `check-isolation.sh` pass.
  - `oasdiff breaking` passes locally from the pinned image.

**Phase 5 (the console), 2026-12-14.**

- **Code:**
  - `src/shell/api.ts` (new):
    - `apiFetch`, which sends `X-HF-Context` and, on the periodic refresh, `X-HF-Background: 1`; it reloads the tab on `session-changed` and signs in again with `step_up=1` on `step-up-required`;
    - the sign-in links (`intent=platform`, `intent=tenant&org=<alias>`, or `intent=auto`, each with `return_to`).
  - `src/shell/session.ts`:
    - `announceSignIn` strips `signed_in=1` and posts `{ type: "signed-in" }` on `BroadcastChannel("humanagi.session")`; `reloadOnSignIn` reloads the other tabs;
    - `signOut` posts to `/v1/auth/logout` and goes to the Keycloak logout URL it returns.
  - The router:
    - a 401 from `/v1/me` shows Signed out, on the first load and on the periodic refresh; it never redirects by itself;
    - `/no-access?reason=<code>` shows one sentence per code (`REFUSAL_TEXT`, with a test that every code has one), "Sign in again" (or "Try again" for `idp_unavailable`), "Sign out", and "Sign in to the platform" for `no_organization`.
  - Signed out offers "Sign in" for the authority the tab loaded, and "Sign in to the platform" unless that authority was the platform.
  - **Removed:** the persona picker, its store and the console's personas. The tests and `e2e/support/me.ts` use `@humanagi/shared/access/fixtures`. `dev-hooks.ts` keeps only the preview-feature seam (`DevModule`).
  - **End-to-end tests against the stack** (`playwright.stack.config.ts`, `pnpm test:stack`):
    - `e2e/auth/totp.ts`, with the RFC 6238 test vectors;
    - `e2e/auth/stack.ts`, which drives Keycloak's pages;
    - `e2e/auth/global-setup.ts` and `e2e/auth/sign-in.spec.ts`;
    - CI job `console-stack`.
  - The README describes signing in with the bootstrap commands.
- **Beside the plan:**
  - **Where `X-HF-Context` comes from.** It comes only from what this page has loaded, kept in memory. The copy in `sessionStorage` only chooses which sign-in a signed-out tab offers. Sending the stored copy would make a reloaded tab answer every `/v1/me` with `session-changed` and reload forever.
  - **Navigation in one place.** Every full-page navigation goes through one `navigation` object, so component tests can check where the console sends the browser.
  - **Sign out without the API.** If the API cannot be reached, Sign out still shows Signed out (§5).
  - **The production build guard** now also refuses `packages/shared/src/access/fixtures/`. The personas used to live in `src/dev/`, which the guard already covered.
  - **The shared persona set** gains `site-manager-all`, and its labels say "Site A/B" where the console's said "Plant A/B".
  - **Keycloak's sign-in form limit at Nginx is configurable:** `KEYCLOAK_LOGIN_RATE_PER_MIN`, default 30 (as before), 600 in the dev override. The stack tests sign in many times from one address and hit the limit. The image and Compose substitute it beside `HTTPS_PORT`.
  - **The person refused with `no_membership`** is the first admin of a second tenant. The global setup suspends that membership after the person's first sign-in, by SQL in the postgres container (`docker compose exec … psql`, dev stack only). No bootstrap command creates a member without a membership.
  - **What the stack tests found on Keycloak 26.8.2:**
    - a `login_hint` skips the username page;
    - a first sign-in runs the authenticator setup before the password change;
    - "Unable to scan?" reloads the page in manual mode, which shows the Base32 secret in `#kc-totp-secret-key`.
  - **The first-load test** stays in `console-image` with its stubbed `/v1/me`, as planned.
- **Verified:**
  - **The open item from phase 4.** The login cookie arrives with Keycloak's form post through Nginx. A real super admin's first sign-in (one-time code, authenticator setup, OTP, new password) ended in a platform session with `step_up` set, and every stack test signs in the same way.
  - **A first sign-in with the authenticator setup pending ends at level 2.** The super admin's platform session exists only at level 2.
- **Tests:**
  - Console unit tests: 47.
  - Console component tests: 39. New cases:
    - Signed out on a 401, on the first load and on the refresh;
    - `/no-access` reasons;
    - the real sign-out;
    - `apiFetch` (context, background, `session-changed`, `step-up-required`);
    - the cross-tab broadcast;
    - the sign-in links.
  - `shell` e2e: 27, with Signed out on 401 and a refused sign-in in both themes with axe.
  - Image e2e: 8.
  - Stack e2e: 9, about 4 minutes, mostly waiting for fresh TOTP steps. Each test watches for CSP violations:
    - the super admin's and the tenant admin's first sign-ins;
    - a later sign-in with `intent=auto` (password, then the OTP step-up);
    - No access for a suspended membership;
    - sign-out ending Keycloak's session, with the next sign-in asking for the password;
    - a sign-in started from a link on another site;
    - several tabs showing Signed out, then reloading after one sign-in;
    - two second-factor sign-ins in a row, each asking for the password and then the OTP;
    - `prompt=login` removed from the redirect, refused as `stale_authentication`.
- **Gate:**
  - Lint, typecheck, `pnpm test` in every workspace, `check:docs`, `check:workspaces`, the migration checks, the tools tests, `check-isolation.sh` and the Compose configuration check pass.
  - The bundle budget holds.
  - CI's `console-stack` job has not run yet; it runs on the push.

**Phase 6 (settings and the Keycloak theme), 2026-12-14.**

- **Settings (item 33):**
  - `PUT /v1/me/settings` (strict body `{ theme, navCollapsed }`, 204, listed in `NO_AUDIT_ROUTES`).
  - `settings` in `/v1/me`, `null` until the first save. The shared schema has `SettingsSchema`; `parseMeClient` reads `settings`, and missing or incomplete settings read as `null`.
  - The console:
    - on load, the server's settings replace the cache and set the theme;
    - with `settings: null`, it uploads the cached values once;
    - every later change is written through the API, and `humanagi.settings.v1` stays as the cache that `theme-init.js` reads.
  - A device whose cache differs from the server shows one theme switch on its first load: the cache paints first, then the server's value wins.
- **Stable files (item 35):**
  - The console's build has a second entry, `src/keycloak-theme.css` (the design system's theme, plus Tailwind scanning the Keycloak theme's folder). Its CSS is copied to `dist/assets-stable/keycloak-theme.css` after the build, found through the build manifest, because Rolldown merges identical CSS outputs under one hashed name.
  - The fonts stay in `/assets/` under hashed names (immutable), referenced from the stable file.
  - `theme-init.js` is emitted to `dist/assets-stable/`.
  - A Vite middleware serves both paths in dev; Nginx serves `/assets-stable/` with `Cache-Control: public, max-age=300`, and a 404 for a missing file.
  - The bundle-budget script now measures only the page entry (`index.html`).
- **The theme (item 34), `deploy/compose/keycloak/themes/humanagi/login/`:**
  - `theme.properties`: parent `keycloak.v2`, `styles=css/styles.css css/login.css`, and `darkMode=false`, so the theme follows the person's setting, not the operating system's.
  - `template.ftl`: keycloak.v2's template from 26.8.2, changed where marked "HumanAGI":
    - `theme-init.js` loads before the first paint;
    - the body carries the canvas and type;
    - the header shows the product name;
    - the read-only email field has an accessible name.
  - `resources/css/login.css`: imports `/assets-stable/keycloak-theme.css` and maps PatternFly 5's variables and Keycloak's classes onto the tokens, giving the console's full-page-state layout: one column on the canvas, no card.
  - `messages/messages_en.properties`: wording in the console's voice.
- **Beside the plan:**
  - **Three overrides, not one.** Besides `template.ftl`, two more page templates fix accessibility defects in Keycloak's own markup:
    - `login-config-totp.ftl`: both labels say `for="form-vertical-name"`;
    - `logout-confirm.ftl`: the button has `tabindex="4"`.
    Each is a copy from 26.8.2 with marked changes; the page tests catch an upgrade that changes them.
  - **Field errors use `status-error`**, as the design system's Field does. Stylelint allows `var(--status-error)` in `login.css` and refuses every other reserved name there (checked with a probe). The required-field mark uses `text-secondary`.
  - **A lockout shows the same words as a wrong password.** Keycloak gives `accountTemporarilyDisabledMessage` the same text on purpose, so the page does not reveal a lockout; the override keeps the two equal.
  - **Strict bodies are now refused.** Fastify's validator silently removed unknown properties (`removeAdditional: true`). The API now sets `removeAdditional: false`, so `additionalProperties: false` refuses unknown properties, as the strict settings body needs. No existing route was affected (all tests pass).
  - **Page comparison by accessibility tree, not pixels.** Pixel baselines made on macOS would not match CI's Linux rendering. Each page's tree is compared with a committed snapshot (`e2e/keycloak/__snapshots__/*.aria.yml`; the authenticator key, run-unique emails and the per-session URL are fixed or matched by pattern). A screenshot of each page and theme is attached to the report, and `KEYCLOAK_SHOTS_DIR=<folder>` keeps them for review.
  - **Two pages are not reached:** the organization picker (a person in two organizations) and update profile (a person without a last name). The bootstrap commands create neither, and creating such users needs the realm-admin secret, which is in `.env` and was not read during the build. Both pages use the same stylesheet and frame.
  - **A replayed form does not open Keycloak's separate "page expired" page.** Sent again, a used sign-in form returns to the password page with "This step expired. Continue signing in."; the test covers that.
  - **The "Sign out" button.** Keycloak's logout confirmation now says "Sign out", and the phase-5 stack test clicks it by its ID (`#kc-logout`).
- **CSP re-check (the phase-1 decision):**
  - No page reports a violation under the realm's policy with the theme loaded: `style-src 'self'` holds with the stylesheet and fonts from `/assets-stable/` and `/assets/`.
  - `script-src 'self' 'unsafe-inline'` stays for keycloak.v2's inline scripts, as decided. The console's policy is unchanged.
- **Tests:**
  - Shared 61.
  - API unit tests 251: the settings body is strict, and `/v1/me` returns the saved settings.
  - `pnpm test:db` 189: settings shared across a person's sessions; the permission matrix includes `PUT /v1/me/settings`.
  - Console: 48 unit, 41 component (first upload, server wins, a change is saved and kept), 27 shell e2e, 9 image (the `/assets-stable/` cache and types).
  - Stack: 21. The 9 sign-in scenarios, plus 12 in the `keycloak` project, which run in both themes with axe (contrast included), the CSP check and the tree snapshot:
    - sign-in email, password and wrong password;
    - second factor, then the sign-out confirmation;
    - authenticator setup, then the new password;
    - a page that has expired;
    - lockout;
    - an error page.
- **Author's side-by-side review (2026-12-14):** the screenshots of every page in both themes, beside the console's Signed out page, were put to the author. The author approved phase 6 for commit with no requested changes.
- **Gate:**
  - Lint (ESLint, Stylelint, Prettier), typecheck, `pnpm test` in every workspace, `pnpm test:db`, `check:docs`, `check:workspaces`, `check-isolation.sh` and the bundle budget pass.
  - `oasdiff breaking` against phase 5's snapshot reports no breaking change.

**Phase 7 (documents), 2026-12-14.**

- **ADRs:**
  - ADR-0039 is new (the console session, backend-for-frontend).
  - ADR-0031, ADR-0032, ADR-0034 and ADR-0036 are written in full and Accepted.
  - ADR-0033 stays reserved for F-31, with its mechanism part and the one-expiry rule written.
  - ADR-0026 lists ADR-0031, ADR-0032 and ADR-0039 as amending it.
  - ADR-0037 has a dated note on the F-04 definer functions and the T2 relaxation.
  - The ADR index now says "D-33 is reserved".
- **CLAUDE.md and the design document, in step:**
  - D-31, D-32, D-34, D-36 and D-39 in §17 and Table 24;
  - the super admin narrowed to the platform in §6 and Table 9;
  - PlatformGrant, ConsoleSession and PersonSettings in §15 and Table 19;
  - the console's session cookie in §16 and the interface table;
  - the User identity row (Table 8) and NFR-13.
  - `pnpm check:docs` shows no drift.
- **The backlog:**
  - F-04's lines are reworded for the backend-for-frontend.
  - F-31's first-admin line and F-39's provisioning-function line move to F-04.
  - F-29 depends on F-04 and generates its secrets.
- **Other designs:**
  - F-02's deferred items are marked answered, its `super_admin` line corrected, and CUJ 4 carries the wall-screen note.
  - F-05's F-04 line is answered.
  - The design index row is updated.
- **API README:** new "Sign-in and sessions" and "Bootstrap" sections; the `runOutsideEffect` example was updated in phase 1.
- **Manual step for the author:** apply the same edits to the claude.ai original of the Architecture Design Document (Tables 8, 9, 19, 24, the interface table, NFR-13 and the tenancy bullets), and the F-05 edits still outstanding there, so the next re-export does not undo them.


--------------------------------------------------------------------------------

*Drafted with EGM*

## Drift report (2026-12-16)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `9a1fe75`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected (Medium):** `tenant:create` no longer creates an active first admin through `app.provision_tenant_admin`, with `code_expires_at` on the person. Since F-39 (design lines 107, 109 and 330; ADR-0040):
  - it invites the first admin, with an `invited` membership and `invited_until` (7 days, F-31 decision 6, ADR-0033), which their first sign-in activates;
  - it accepts an existing account without a code;
  - it refuses a rerun on an active tenant with `tenant-exists`, and a rerun on a tenant being set up resumes and issues a new code.

  `app.provision_tenant_admin` stays, but nothing calls it. This supersedes §8 steps 4–5, CUJ 2's "member with `tenant_admin`", and the note that a finished `tenant:create` reruns with a new code.
- **Corrected:** `src/db/tenant-reads.ts` and `membershipStatus(q)` were never created. The callback's membership and grant reads are inline in `src/auth/session.ts` (`tenantFacts`), with the person ID as a parameter. Since F-31 they read `app.role_grants` rather than `app.current_grants()`.
- **Accepted:** tenant-creation steps 2, 3 and 6 go through `app.prov_insert_tenant`, `app.prov_open_tenant_chain` and `app.prov_set_tenant_active`, and the `chainOpened` helper is gone (F-39 §1).

## Drift report (2026-12-17)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `fabee5f`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected (Medium):** the CSRF guard exempts two routes:
  - `/v1/auth/callback`;
  - `POST /v1/robot-enrollment`, which sends no cookie and is authenticated by its enrollment token, on the robot hostname only (F-07 §5, ADR-0042).

  `CSRF_EXEMPT` in `services/api/src/auth/csrf.ts` lists both, each with its reason, and its test pins them.
- **Accepted:**
  - **WebSocket authentication was built by F-09, not F-10.** It covers `GET /v1/live` with an Origin check. The session check is `checkSession()`, shared by the socket upgrade and its periodic re-check. Sign-in replacement, sign-out and every session end in `authenticate` also close that session's live sockets.
  - **Site-level admin-only capabilities.** The build note saying the site-level `ADMIN_ONLY_CAPABILITIES` set is empty dates from F-04. Since F-07 it holds `robots.enroll`, so the token routes declare `mfa: true`.

## Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. F-31 changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected: the callback's outcomes (§2).** The closed list has one more row since F-31 (decision 2): `invitation_expired`, for an `invited` membership past its `invited_until`. An `invited` membership that has not expired passes like an `active` one, and when the callback creates the session it activates that membership in its own audited tenant transaction (`users.membership.activated`). So the callback now writes that one tenant row.
- **Corrected: `tenant:create` (§8).** It requires `--email-domains`, and `tenant:set-email-domains` changes a tenant's domains (F-31 decision 19; F-39 changed the first admin to an invitation).
