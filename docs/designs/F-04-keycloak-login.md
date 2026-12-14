# F-04 Keycloak login and roles

- **Author:** Dragan Stankovski
- **Status:** Draft
- **Date:** 2026-12-14
- **Backlog item:** F-04 (milestone M1; designed in the full workflow of CLAUDE.md §5.1: brainstorm, draft, multi-stage review)
- **Implements:** CLAUDE.md §6 (tenancy, identity and roles) and the design document's "Tenancy, identity and roles" section and Table 9; design document Table 8 (User identity, Authorization); NFR-13 (every request checked for user, role and tenant); D-13; [ADR-0026](../adr/0026-keycloak-shared-realm-organizations.md). Writes the reserved [ADR-0031](../adr/0031-platform-admin-path.md), [ADR-0032](../adr/0032-mfa-step-up-for-admin-roles.md), [ADR-0034](../adr/0034-tenant-provisioning-keycloak-postgresql.md) and [ADR-0036](../adr/0036-keycloak-realm-provisioning-script.md); writes the mechanism part of the reserved [ADR-0033](../adr/0033-invitations-temporary-password-and-code.md); adds ADR-0039 (console session).
- **Background:** [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md) (the M0/M1 brief, decisions 5–11 and 15–16), [`RFC-m1-keycloak-spike.md`](RFC-m1-keycloak-spike.md) (Keycloak 26.8.2 evidence), and the F-04 brainstorm held with the author on 2026-12-14, whose decisions are recorded in this document.
- **References:** Rule numbers refer to [CLAUDE.md](../../CLAUDE.md) §2. "The tenant entry point" is `db.tx` in `services/api/src/db` (F-03, [ADR-0037](../adr/0037-database-roles-and-tenant-context.md)). "ADR-0037 T2" is its rule that platform lookups go through narrow `SECURITY DEFINER` functions. Internal references read "Technical Plan §n"; inside the Technical Plan a bare "§n" means the same.

--------------------------------------------------------------------------------

## Overview

F-04 lets people sign in to the console with Keycloak, and makes every API request run as a known person with a known authority. It delivers:

- **Sign-in through the API (a backend-for-frontend).**
  - The API, not the browser, runs the OpenID Connect login with Keycloak (authorization code with PKCE), as a confidential client.
  - The API checks the tokens once, when the login completes, and keeps only the facts it needs in a server-side session: the person, the authority, the tenant, when the second factor was given, Keycloak's session ID and the deadlines.
  - The browser holds one opaque, httpOnly cookie. No token ever reaches browser JavaScript.
- **One authority per session.** A session is either:
  - a **platform session**: the person asked to sign in to the platform and holds the super admin grant; platform pages only; or
  - a **tenant session**: the person asked to sign in to one tenant, Keycloak's token names that tenant's organization, and the person's grants in that tenant, read under row-level security on every request, decide what they may do.

  Nothing else gives a session. A login that does not match gives "No access".
- **A second factor for admins.** Right after a person holding a super admin or tenant admin grant signs in, the API asks Keycloak for the OTP step (step-up). Admin routes refuse a session without it. By default it lasts for the whole session.
- **The realm as code.** An idempotent script configures the Keycloak realm on every `pnpm dev`, and later on every `humanagi upgrade`: clients, mappers, the step-up login flow, the provisioning account, brute-force protection, the password policy, Keycloak's event store, and the login theme. It replaces the one-time realm import.
- **Bootstrap commands.**
  - `pnpm platform:create-super-admin` creates a super admin.
  - `pnpm tenant:create` creates a tenant, its Keycloak organization, its audit chain and its first tenant admin.
  - Each new person gets a temporary password with required setup steps, printed once with a login link. The link carries no secret.
- **Keycloak's pages look like the console**, in both themes, from the console's own style files.
- **`GET /v1/me`, settings on the server, and sign-out** replace the console's development stand-ins. The persona switcher is removed: development uses real Keycloak users.
- **Documents:** the super admin is narrowed to the platform in both roles tables, five ADRs are written or added, and F-02's and F-05's open lines for F-04 are closed.

Inviting further users, the create-tenant screen, single sign-on with customer identity providers and support access come later (F-31, F-39, F-40).

## Inherited decisions

| Decision | Permanent home | How F-04 uses it |
| --- | --- | --- |
| Keycloak for identity (OIDC, SSO, MFA), roles from day one | [ADR-0013](../adr/0013-identity-keycloak.md) (D-13) | The only identity provider for people |
| One shared realm; each tenant is a Keycloak Organization; the organization in the token maps to the tenant; RoleGrant decides access | [ADR-0026](../adr/0026-keycloak-shared-realm-organizations.md) (D-26) | Kept. Amended by ADR-0039 (the API, not the console, gets the token; it is checked once at login) and by ADR-0031 (super admin) and ADR-0032 (MFA) |
| Four database roles; tenant data only through `db.tx`; platform lookups only through narrow `SECURITY DEFINER` functions (T2); policies fail closed | [ADR-0037](../adr/0037-database-roles-and-tenant-context.md) (D-37) | Sessions, settings, persons and platform grants are reached through new definer functions; the person is resolved at login, not on every request (a note in ADR-0037) |
| Every state-changing route declares `config.audit`; tenant changes commit only with an audit entry; outside effects use an intent row and an outcome row | [ADR-0035](../adr/0035-audit-hash-chain.md) (D-35), [`F-05-audit-log.md`](F-05-audit-log.md) §5–§6 | Auth routes declare their audit; the bootstrap commands write the platform chain; Keycloak calls use `runOutsideEffect` |
| MFA by step-up for the super admin and tenant admin; the API checks the token's second factor | RFC decision 5; ADR-0032 (reserved) | Written in this item, with the timing rules of this design |
| Organization ID as the tenant key; UNMANAGED memberships; provisioning account with `manage-users`, `manage-organizations` and the `kc-admin-api` scope; tokens without the organization claim or the `humanagi-api` audience refused for tenant sessions | RFC decision 6; ADR-0034 and ADR-0036 (reserved) | Kept |
| The super admin is narrowed to the platform; everything inside a tenant goes through support access (F-40) | RFC decision 7; ADR-0031 (reserved) | Written in this item; both roles tables change in this item's PR |
| Invitation = a link with no secret plus a Keycloak temporary password as the one-time code; the API enforces expiry | RFC decision 8; ADR-0033 (reserved, F-31) | The mechanism is written and built here for the first tenant admin (author, 2026-12-14); F-31 adds the rest |
| Tenant creation and the first super admin through bootstrap commands over one provisioning service; every run audited | RFC decisions 9–10; ADR-0034 (reserved) | Written and built here |
| Realm configuration by our own idempotent script; `--import-realm` retired | RFC decision 11; ADR-0036 (reserved) | Written and built here |
| Per-person settings on the server, returned by `/v1/me`, cached in the browser | RFC decision 15 | Built here |
| Keycloak's login and credential events are recorded by Keycloak's event store, kept at least 12 months | ADR-0035; CLAUDE.md rule 16 | The realm script sets the retention |
| `/v1/me` returns grants; console and API compute capabilities with the shared functions; reserved colours only in `tones.ts`; themes never mixed | [`F-02-console-shell.md`](F-02-console-shell.md); [ADR-0038](../adr/0038-console-components-shadcn-tailwind.md); rules 21–23 | `/v1/me` built on `MeResponseSchema`; Keycloak's pages follow the tokens in both themes |
| TLS 1.3 with verification on every internal hop; outbound access only for `exporter` and `keycloak` | [ADR-0030](../adr/0030-tls-on-internal-hops.md), [ADR-0028](../adr/0028-per-container-egress-allow-list.md) | The API reaches Keycloak inside the network; Keycloak's logout call to the API is a new verified hop |

## The Problem

The platform has a database that refuses tenant data without a tenant and an audit log that refuses changes without an actor, but nothing yet tells it who is asking:

- **No one can sign in.** Keycloak runs, but its dev realm has no client, no mapper, no login flow and no password policy. The API has no login and no token check. The console answers `/v1/me` from synthetic personas chosen in a menu, and its sign-out only clears a cache.
- **The realm cannot change.** The dev realm is a JSON file imported once; Keycloak skips the import when the realm exists, so no change reaches an existing volume, and an install would have no way to receive one. The seed also uses MANAGED memberships, which tie a user to one organization, while the platform needs UNMANAGED ones (one person, several tenants).
- **Tokens in the browser are a risk the author does not accept.** The M0/M1 brief assumed the console holds tokens and sends them as a bearer header. Any script that runs in the console's page could take them.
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
   - The browser gets an opaque, random session cookie (httpOnly, Secure, SameSite=Strict). A short-lived, separate login cookie carries the login's state between the start and the callback.
   - Sign-out ends the session and Keycloak's session, server to server. Keycloak's back-channel logout ends the session when Keycloak ends its own.
   - Sessions end after 30 minutes without user activity and after 10 hours at most (both configurable); Keycloak's session lengths are set from the same values.
2. **Every request runs as one principal.**
   - One `authenticate` step turns the cookie into a principal: person, authority (platform, or one tenant), tenant ID, and the time of the second factor.
   - Tenant routes run `db.tx` with the person as actor; the person's grants are read under row-level security on every request, so a revoked grant or a suspended membership applies on the next request.
   - The same step takes a bearer adapter later (workers, integrations; F-21, F-24) without changing the routes.
3. **One authority per session, from what the login asked for.**
   - A login states its authority: `platform`, or `tenant` with the organization alias.
   - Platform: the person must hold the super admin grant, stored in PostgreSQL and changed only by the audited bootstrap command; the provisioning account cannot grant it.
   - Tenant: the token must name that organization, which must map to an active tenant where the person has an active membership.
   - Every other outcome is a named refusal (the callback outcome table, Technical Plan), shown on the console's No access page.
4. **A second factor for every admin session.**
   - If the person holds a super admin or tenant admin grant, the API asks Keycloak for the OTP step right after the first callback; a person without an authenticator is sent to set one up.
   - The API records when the second factor was given, at its own callback, instead of relying on Keycloak's `auth_time`.
   - Admin routes declare it in their route configuration; the API refuses to start if an admin route does not, and answers a stable problem type when the factor is missing or too old.
   - By default it lasts for the session; a setting can shorten it.
5. **The realm configured by code, on every start.**
   - An idempotent script creates or updates only what the platform owns, marked as ours: the realm, clients, mappers, the step-up flow, the provisioning account, brute-force protection, the password policy, the event store (at least 12 months), session lengths, and the login theme.
   - Running it twice changes nothing; a check mode reports drift; the dev realm file and `--import-realm` are removed.
6. **Bootstrap commands that create the first people.**
   - `pnpm platform:create-super-admin` and `pnpm tenant:create` run over one idempotent provisioning service.
   - `tenant:create` creates the tenant (status `provisioning`, then `active`), its organization, its audit chain and its first tenant admin; any half-finished state denies access and can be resumed.
   - Each new person gets a policy-compliant temporary password with required actions (set a password; set up an authenticator, because both are admins), printed once with a login link that carries no secret. The code expires after a set time; a person who already has an account is refused until F-31.
   - Every run is written to the platform audit chain; each Keycloak call uses an intent row and an outcome row.
   - An audited command resets a person's credentials, so a super admin who loses their authenticator can be recovered without master-realm rights.
7. **`/v1/me`, settings and the console's real session.**
   - `GET /v1/me` returns the person, the platform roles or the tenant with its grants, and the person's settings, on the strict schema.
   - `PUT /v1/me/settings` stores the theme and the collapsed navigation per person; the browser keeps a cache.
   - The console signs in through the API, sends a person with a 401 to sign in again, shows No access for the refusals, and signs out for real. The persona switcher is removed.
8. **Keycloak's pages indistinguishable from the console.**
   - A stylesheet-only theme loads the console's own tokens, component styles, fonts and theme script from the same origin, in both themes.
   - Every page a person can meet in M1 is listed; each is checked with axe and contrast in both themes and has a screenshot test that guards Keycloak upgrades.
9. **Tests that sign in as real people.**
   - Cross-tenant tests and the audit coverage drivers run through sessions created from real Keycloak tokens.
   - An end-to-end test signs in through Keycloak's pages, including the OTP step.
10. **Documents aligned.**
    - ADR-0031, ADR-0032, ADR-0034 and ADR-0036 written; ADR-0033's mechanism written; ADR-0039 added; ADR-0026 and ADR-0037 noted.
    - Both roles tables narrow the super admin; the data-model tables gain the new entities; the backlog, CLAUDE.md and the design document say the same about sessions.
    - F-02's five deferred items and F-05's F-04 lines are each answered.

## Non-Goals

- **Inviting further people.** Invitations after the first tenant admin, reissue, accepting an invitation with an existing account, and the users and sites screens are F-31's.
- **The create-tenant screen.** F-39 builds it on the same provisioning service.
- **Single sign-on with customer identity providers and support access** (F-40).
- **A tenant switcher.** Nobody holds two tenants in M1; signing in to another tenant replaces the session.
- **Bearer tokens for workers and integration clients** (F-21, F-24); only the seam in the `authenticate` step.
- **WebSocket authentication** (F-10, which adds an Origin check for the cookie).
- **Application email**, and with it password reset by email.
- **A kiosk session type for wall screens.** Wall screens sign in again after the idle time; the session ADR records this as a reason to revisit.
- **Recovery codes and passkeys.** OTP is the only second factor in M1.

## Open Questions

None is open for the author: the author decided the following in the brainstorm on 2026-12-14:
- one item, built in phases, with the theme and settings built last;
- a backend-for-frontend, storing verified claims only;
- one authority per session;
- the platform role in PostgreSQL;
- the second factor asked right after login, lasting for the session by default and shortenable by a setting;
- the first tenant admin created by `tenant:create`, with its code's expiry;
- wall screens sign in again after the idle time;
- a stylesheet-only Keycloak theme, plus one template override for the page frame (confirmed by the author when the draft was reconciled with the brief);
- the persona switcher removed.

**To confirm by a short spike before the build** (Keycloak 26.8.2, recorded in the build notes):
- whether `acr` stays `mfa` on a new login inside the same Keycloak session after the level-2 age has passed;
- whether disabling a user, or ending their sessions in Keycloak's admin console, sends a back-channel logout;
- whether `response_mode=form_post` works with the console's Content Security Policy and Nginx;
- that the stylesheet-only theme can load files from the console's path, and which login pages Keycloak 26.8.2 shows in the M1 flows.

### Decided by later items

- **F-31:** invitations after the first admin; reissue; the existing-account case; whether a 403 refreshes `/v1/me`.
- **F-39:** the create-tenant screen over the same provisioning service.
- **F-40:** identity providers per tenant, and support access as a third authority.
- **F-10:** WebSocket authentication with the session cookie.

## Critical User Journeys (CUJs)

### CUJ 1: The first super admin signs in

- **Given:** a new install (or a fresh `pnpm dev`) where the realm script has run and no super admin exists.
- **When:** the operator runs `pnpm platform:create-super-admin` with an email, opens the printed link, signs in with the printed code, sets a password and sets up an authenticator.
- **Then:** the console opens on the platform pages in the default dark theme. The person holds the super admin grant. The platform audit chain holds the creation. The code no longer works.

### CUJ 2: A tenant and its first admin are created

- **Given:** a signed-in super admin's operator at the install's command line.
- **When:** they run `pnpm tenant:create` with a name, an alias and the first admin's email.
- **Then:** the tenant is `active`, its organization exists in Keycloak, its audit chain is opened, the first admin is a member with the `tenant_admin` grant, and a login link and code are printed once. If Keycloak fails halfway, the tenant stays `provisioning`, nobody can sign in to it, and running the command again finishes the job.

### CUJ 3: A tenant admin signs in and is asked for the second factor

- **Given:** the first tenant admin from CUJ 2.
- **When:** they open the link, sign in with the code, set a password and an authenticator.
- **Then:** the console opens for their tenant. Because they hold an admin grant, the API asked for the OTP step straight after the first sign-in, so admin pages work without another prompt for the rest of the session.

### CUJ 4: A person with no access signs in

- **Given:** a Keycloak user who is not a member of the tenant they ask for, or a person who asks for the platform without the super admin grant.
- **When:** they complete the Keycloak sign-in.
- **Then:** no session is created with any authority; the console shows No access with the reason and a sign-out button. Nothing in the API treats them as a super admin.

### CUJ 5: A session ends

- **Given:** a signed-in tenant user.
- **When:** they sign out; or they stay idle for 30 minutes; or their Keycloak session is ended by an administrator.
- **Then:** the next request answers 401, and the console sends them to sign in again. After sign-out, Keycloak's own session is ended too, so the next sign-in asks for the password.

### CUJ 6: A tenant admin's grant is revoked

- **Given:** a signed-in tenant admin.
- **When:** their membership is suspended or their grant removed (by a test now, by F-31 later).
- **Then:** their next request answers with the reduced rights or 403, without waiting for the session to end.

### CUJ 7: Keycloak is upgraded

- **Given:** a Keycloak upgrade on an install.
- **When:** `humanagi upgrade` (F-29) reruns the realm script.
- **Then:** the script reapplies everything the platform owns and reports what it changed; the screenshot tests of Keycloak's pages, run before the release, show whether the theme still matches.

## Technical Plan (Architecture)

### What F-04 guarantees, and against whom

| Who | What they could try | What stops it |
| --- | --- | --- |
| A script running in the console's page (an XSS bug) | Steal a token | There is none to steal: the browser holds only an httpOnly cookie. The script can still act as the person while the page is open (the CSP limits what can run) |
| Another site the person visits | Make the browser call the API with the cookie (CSRF) | The session cookie is SameSite=Strict, and every state-changing route requires `Sec-Fetch-Site: same-origin` (or, without that header, a matching `Origin`) and a JSON body (§4) |
| A person with a Keycloak account but no access | Get a platform session by asking for an organization they are not in (Keycloak then issues a token without an organization claim) | A platform session needs the stated intent `platform` and the super admin grant in PostgreSQL; a missing claim never means platform (§2) |
| The provisioning account (or a bug in code that holds it) | Make someone a super admin | The grant is a PostgreSQL row written only by `create-super-admin` through the platform role; nothing in Keycloak confers it (§6) |
| A person whose grant was revoked or membership suspended | Keep acting until the session ends | Grants and membership are read under row-level security on every request (§4) |
| A tenant admin without a second factor | Use admin routes | Admin routes declare the requirement, the API refuses to start otherwise, and the session must carry a second factor no older than the window (§3) |
| Someone who reads Nginx or API logs | Collect login codes, emails or session IDs | The code arrives in a form post body; Nginx logs no query strings; the API logs only hashed session IDs and redacts the OIDC fields by exact name (§12) |

Rule 3 is untouched: nothing here changes what a Stop does.

### Parts and how they connect

```text
 browser ──cookie──▶ nginx :443 ──/v1/──▶ api :8443 ──db.tx / definer functions──▶ postgres
    │                   │                    │  ▲
    │                   └──/auth/──▶ keycloak :8443 ──back-channel logout (internal, verified TLS)──┘
    │                                        ▲
    └────────── login pages (theme) ─────────┘
 api ──token exchange, discovery, keys, logout (internal URL https://keycloak:8443/auth)──▶ keycloak

 one-shot containers (profile "tools"), from the api image:
   realm-provision : realm-admin client ──Admin API──▶ keycloak
   provision       : provisioning client ──Admin API──▶ keycloak ; humanagi_platform ──▶ postgres
```

**Signing in (tenant, with step-up):**
1. The console gets 401 from `/v1/me` and sends the browser to `GET /v1/auth/login?return_to=/`.
2. The API writes a sealed login cookie (state, nonce, PKCE verifier, intent, `return_to`) and redirects to Keycloak's authorization endpoint with `response_mode=form_post`.
3. The person signs in on Keycloak's themed pages. Keycloak posts the code to `POST /v1/auth/callback`.
4. The API checks the state, exchanges the code over the internal URL, verifies the ID token, resolves the person, the tenant and the grants, and decides the outcome (§2).
5. The person holds `tenant_admin` and the token shows no second factor: the API updates the login cookie and redirects to Keycloak again with `acr_values=mfa`. Keycloak asks only for the OTP (same Keycloak session) and posts back.
6. The API creates the session, records the step-up time, sets the session cookie and redirects to `return_to`.

### 1. The session

**What it stores** (author, 2026-12-14: verified claims only). A row in `app.console_sessions` (§6):

| Field | Meaning |
| --- | --- |
| `id_hash` | SHA-256 of the cookie value (32 random bytes, base64url). The cookie value itself is never stored or logged |
| `person_id` | `persons.id` |
| `authority` | `platform` or `tenant` |
| `session_tenant_id` | The tenant for a tenant session; null for platform. Not named `tenant_id`, because this is a platform table looked up before any tenant is known (§6) |
| `kc_sid` | Keycloak's session ID (`sid` claim), for back-channel logout |
| `id_token` | The ID token, kept only as the logout hint for Keycloak (§5). It is not a credential for the API |
| `step_up_at` | When the API received a token showing the second factor; null if none |
| `created_at`, `last_active_at`, `expires_at` | Deadlines (below) |

No access or refresh token is kept. When the session ends, the person signs in again; inside Keycloak's own session that is a silent redirect.

**Cookies.**
- **Session cookie** `__Host-hf_session`: httpOnly, Secure, SameSite=Strict, Path=/, no `Domain`, no `Max-Age` (it ends with the browser or the session). `__Host-` forces Path=/ and no Domain, so a sibling host cannot set it.
- **Login cookie** `__Host-hf_login`: httpOnly, Secure, SameSite=Lax (a login started from a link pasted in chat is a cross-site navigation, which a Strict cookie would not survive), Max-Age 600 s. Its value is sealed with AES-256-GCM under `AUTH_COOKIE_KEY` (a new `# secret`), holding the state, nonce, PKCE verifier, intent, `return_to` and, during step-up, the first callback's person and result. No database row is written for a login that never completes.
- A new session ID is issued at every completed login, including after step-up, so a cookie planted before login is useless.

**Lifetimes** (one set of values, used by the API and pushed into Keycloak by the realm script, §7):

| Setting | Default | Meaning |
| --- | --- | --- |
| `AUTH_SESSION_IDLE_S` | 1800 | A session with no user activity for this long ends |
| `AUTH_SESSION_MAX_S` | 36000 | A session ends this long after it was created |
| `AUTH_MFA_MAX_AGE_S` | = `AUTH_SESSION_MAX_S` | How long the second factor counts. May be lower, never higher (startup refuses a higher value) |
| `AUTH_INVITE_TTL_S` | 259200 (72 h) | How long a printed code can be used for a first sign-in (§8) |

Keycloak gets: SSO session idle = `AUTH_SESSION_IDLE_S`, SSO session max = `AUTH_SESSION_MAX_S`, the step-up flow's level-2 maximum age = `AUTH_MFA_MAX_AGE_S`. So Keycloak's session never outlives ours enough to sign an expired person back in without a password: Keycloak's idle clock runs from its last interaction (the login), so it ends no later than ours.

**Activity.** A request counts as activity unless it carries `X-HF-Background: 1`. The console sets that header on its periodic `/v1/me` refresh, so an open tab with nobody at it times out. `last_active_at` is written at most once a minute per session.

**Expired sessions** are deleted by an in-API timer every 10 minutes (the pattern of the F-05 anchor runner), which logs the count.

### 2. Signing in and the callback outcome

**Routes** (all public; rate-limited per client IP with the existing rate-limit plugin):
- `GET /v1/auth/login?intent=…&org=<alias>&return_to=<path>&login_hint=<email>`
  - `intent`: `auto` (default), `tenant` (needs `org`), or `platform`.
  - `return_to`: a path starting with a single `/`; anything else becomes `/`.
  - Scopes sent to Keycloak: `auto` → `openid organization` (Keycloak shows its organization picker to a person in several organizations); `tenant` → `openid organization:<alias>`; `platform` → `openid` (no organization).
- `POST /v1/auth/callback` (the form post from Keycloak).
- `POST /v1/auth/logout` and `POST /v1/auth/backchannel-logout` (§5).

**The callback**, in order:
1. Open the login cookie; check `state`; refuse a reused or expired cookie.
2. Exchange the code with the PKCE verifier and the client secret at the token endpoint (internal URL).
3. Verify the ID token: signature (Keycloak's keys, cached), `iss` (the public issuer), `aud` contains `humanagi-console`, `azp`, `exp`, `nonce`. Read `sub`, `sid`, `acr`, `amr`, `organization`, `name`/`preferred_username`, `email`. The access token is verified the same way for `aud` containing `humanagi-api` and then dropped.
4. Resolve the person: `app.upsert_person(sub, name, email)` returns `persons.id` (§6).
5. Decide the authority and the outcome:

| Situation | Outcome | Console page |
| --- | --- | --- |
| `intent=platform`, person holds an active super admin grant | Platform session | Platform pages |
| `intent=platform`, the grant is `invited` and not expired | Grant becomes `active` (audited), platform session | Platform pages |
| `intent=platform`, no grant, or an expired invitation | No session; `no_platform_access` or `invitation_expired` | No access |
| `intent=auto` or `tenant`, no organization claim (whatever grants the person holds) | No session; `no_organization` | No access, with "Sign in to the platform" offered |
| Claim with more than one organization | No session; `ambiguous_organization` | No access |
| `intent=tenant` and the claim's alias differs from `org` | No session; `organization_mismatch` | No access |
| Organization ID unknown, or tenant not `active` | No session; `tenant_unavailable` | No access |
| No membership, or membership `suspended` | No session; `no_membership` | No access |
| Membership `invited` and expired | No session; `invitation_expired` | No access |
| Membership `invited` and not expired | Membership becomes `active` (audited), tenant session | Tenant pages |
| Membership `active` but no grants | Tenant session (the console shows No access from `/v1/me`, as today) | No access |
| Membership `active` with grants | Tenant session | Tenant pages |

Refusals redirect to the console's `/no-access?reason=<code>` (no personal data in the URL) and create no session. The reason codes are a closed list shared with the console.

6. If the session needs a second factor and the token lacks it, step up (§3) before creating the session.
7. Create the session row, set the cookie, redirect (303) to `return_to`.

**One cookie per browser.** Signing in to another authority (a super admin who is also a tenant member, choosing "Sign in to the platform") replaces the session in every tab. The console reloads other tabs when `/v1/me` returns a different authority than they loaded with.

**Answers F-02's deferred items:** which login outcome shows No access (the table above); a 401 from `/v1/me` sends the person to sign in again (§10); platform and tenant authority never share a session (ADR-0031); `frame-ancestors 'none'` stays, because the login is a top-level redirect and Keycloak's pages get the same header (§11); Keycloak's pages take the person's theme (§11).

### 3. The second factor

**Who needs it.** A platform session always (every super admin). A tenant session when the person holds a `tenant_admin` grant in that tenant. Other roles sign in with a password only in M1 (RFC decision 5).

**When it is asked.** At the callback: if the session will need it and the token's `acr` is not level 2 (`mfa` or `2`; both mean level 2, see below), the API redirects to Keycloak again with `acr_values=mfa`. Inside the same Keycloak session, Keycloak asks only for the OTP; a person without an authenticator is sent to set one up. The second callback must name the same person and the same organization, or the login is refused (`step_up_mismatch`).

**How old it may be.** The API records `step_up_at` when a callback's token shows level 2. It does not use `auth_time`, which is the time of the original Keycloak login and does not move on a step-up. An admin route answers `403` with the problem type `urn:humanagi:problem:step-up-required` when `step_up_at` is null or older than `AUTH_MFA_MAX_AGE_S`; the console then sends the person to `/v1/auth/login?intent=…&step_up=1&return_to=<current path>`. With the default, the window equals the session's maximum, so this happens only if a grant became admin during the session.

Keycloak's level-2 maximum age is set to the same value, so Keycloak asks for the OTP again exactly when the API needs it to. The build's spike checks this on Keycloak 26.8.2 (Open Questions).

**`acr` values.** The realm maps `pwd` = 1 and `mfa` = 2 (`acr.loa.map`). The API accepts `mfa` or `2` as level 2, and `amr` containing `otp` as a second check.

**Route declarations.** Every route declares an `auth` entry in its configuration, checked at startup by the existing route registry, beside `audit`:
- `"public"`: no session (auth routes, health);
- `{ authority: "any" }`: any session (`/v1/me`, settings);
- `{ authority: "platform", mfa: true }`: platform routes (none in F-04 besides the fixtures; F-39 adds them);
- `{ authority: "tenant", capability?: <name>, mfa?: true }`: tenant routes. A route whose capability is held only by `tenant_admin`-level grants (today `users.manage` at tenant level) must set `mfa: true`; the registry refuses it otherwise.

The registry refuses a route without `auth`, a platform route without `mfa: true`, and an unknown capability.

### 4. Every request: the `authenticate` step

A Fastify hook, after the request-ID hook, for every route whose `auth` is not `"public"`:
1. Read `__Host-hf_session`; if missing → 401 `urn:humanagi:problem:unauthenticated`.
2. `app.session_get(sha256(value))` → the row, or nothing (§6). Nothing, idle past `AUTH_SESSION_IDLE_S`, or past `expires_at` → delete it if found, clear the cookie, 401.
3. Touch `last_active_at` if the request is not background and the last touch is over a minute old.
4. Build the principal: `{ personId, authority, tenantId?, stepUpAt }`. Check the route's `authority` (`platform` route with a tenant session → 403 `wrong-authority`, and the reverse).
5. For a tenant session, the route's handler runs in `db.tx` with `{ tenantId, personId, actor: { kind: "person" } }`; `app.current_grants()` is read inside that transaction, and the capability and `mfa` checks run on it. A suspended membership yields no grants, so the next request is refused.
6. For a platform session, the handler calls platform definer functions with the person ID.

The step is one function with a cookie adapter. F-21 and F-24 add a bearer adapter that produces the same principal.

**CSRF guard.** A hook on POST, PUT, PATCH and DELETE (except `/v1/auth/callback`, which checks the login cookie's state, and `/v1/auth/backchannel-logout`, which checks a signed token): the request must carry `Sec-Fetch-Site: same-origin`, or, if the header is absent, an `Origin` equal to `PUBLIC_ORIGIN`; the body must be `application/json` (or empty). Refusal: 403 `urn:humanagi:problem:cross-site`. A registry test lists every state-changing route and fails if one is outside the guard and not in the two exceptions.

### 5. Signing out

- **`POST /v1/auth/logout`** (console button): deletes the session row, clears the cookie, then calls Keycloak's end-session endpoint from the API over the internal URL with the stored ID token as `id_token_hint` and the client credentials, so Keycloak's session ends too. If Keycloak is unreachable, our session is still gone; the failure is logged. Answers 204; the console shows its signed-out page.
- **`POST /v1/auth/backchannel-logout`**: Keycloak calls it (configured on the client) when its session ends by an admin action, a logout elsewhere, or a user being disabled, if Keycloak sends it then (spike). The API verifies the logout token (signature, `iss`, `aud`, the back-channel `events` claim, `sid`, no `nonce`, `jti` not seen in the last 10 minutes) and deletes every session with that `kc_sid`. Nginx refuses this path from outside; Keycloak reaches `api:8443` inside the network.
- **Consequence to accept:** one Keycloak session lies behind both a super admin's platform and tenant sessions in the same browser, so ending one in Keycloak ends both.

### 6. Database

One forward-only migration (`db/migrations/<timestamp>_identity.sql`), following ADR-0037 T6.

**New platform tables** (no `tenant_id`, no runtime-role grants; reached only through definer functions):
- `app.console_sessions` (§1). Indexes on `id_hash` (primary key), `kc_sid`, `expires_at`.
- `app.platform_grants`: `person_id` (primary key, references `persons`), `role` (`super_admin`, CHECK), `status` (`invited` or `active`), `invite_expires_at`, `created_at`, `activated_at`.
- `app.person_settings`: `person_id` (primary key), `theme` (`dark` or `light`), `nav_collapsed` (boolean), `updated_at`.

**Changes to F-03 tables:**
- `app.tenants` gains `kc_alias` (text, unique; nullable in the column, required by the provisioning service; no install exists yet, and dev volumes are reset by this item, §7) and the status `provisioning` beside `active` and `suspended`. Test fixtures set an alias.
- `app.memberships` gains `invite_expires_at` (null for active members).

**Functions** (all `SECURITY DEFINER`, owned by `humanagi_owner`, `search_path = pg_catalog, app, pg_temp`, EXECUTE revoked from PUBLIC, each with its own test):

| Function | Granted to | Does |
| --- | --- | --- |
| `app.upsert_person(subject, name, email)` → `uuid` | `humanagi_api`, `humanagi_platform` | Inserts or refreshes the person by Keycloak subject; returns the ID. Name and email only, from the verified token |
| `app.platform_grant_of(person_id)` → `(status, invite_expires_at)` | `humanagi_api` | The person's super admin grant, or nothing |
| `app.platform_grant_accept(person_id, request_id)` | `humanagi_api` | `invited` and unexpired → `active`; appends `platform.super_admin.accepted` to the platform chain inside the function (the API cannot append to that chain itself) |
| `app.session_create(…)`, `app.session_get(id_hash)`, `app.session_touch(id_hash)`, `app.session_delete(id_hash)`, `app.session_delete_by_sid(kc_sid)`, `app.session_sweep()` | `humanagi_api` | The session table; nothing else reads it |
| `app.settings_get(person_id)`, `app.settings_put(person_id, theme, nav_collapsed)` | `humanagi_api` | Per-person settings |
| `app.provision_tenant_admin(tenant_id, person_id, invite_expires_at, actor_id, request_id)` | `humanagi_platform` | Sets the tenant for its own scope, inserts the `invited` membership and the `tenant_admin` grant, and appends `membership.invited` and `role_grant.granted` to the tenant's chain. The only way the platform role touches tenant tables (F-39's "reads zero tenant rows" test moves here) |

Platform-role writes to `tenants`, `persons` and `platform_grants` happen in the provisioning container through the platform transaction helper (§8).

**Membership acceptance** at the callback runs in `db.tx` as the person: `UPDATE app.memberships SET status = 'active', invite_expires_at = NULL WHERE person_id = app.current_person() AND status = 'invited' AND invite_expires_at > now()` with the audit entry `membership.accepted`.

**Catalog test:** extended to the three platform tables (no runtime-role table grants; RLS not required because there is no `tenant_id`), and to the new functions (definer, fixed `search_path`, no PUBLIC execute).

### 7. The realm script

`services/api/src/keycloak/realm/` (TypeScript), run by the one-shot container `realm-provision` on every `pnpm dev`, later on every `humanagi install` and `upgrade`.

**Its credential.** On its first run it signs in with Keycloak's bootstrap admin (`KEYCLOAK_ADMIN_USER`/`PASSWORD`, already in `.env`), creates the master-realm service client `humanagi-realm-admin` with the secret `KEYCLOAK_REALM_ADMIN_CLIENT_SECRET` and the roles `create-realm` plus, after the realm exists, that realm's `realm-admin`, and from then on uses only that client. The bootstrap admin's password stays only for that first run (Keycloak itself treats it as temporary).

**What it owns** (each object marked with the attribute `humanagi.owned = "1"`, or a `humanagi-` name prefix where Keycloak has no attributes):
- The realm `humanagi`: organizations enabled, `sslRequired: all`, login theme `humanagi`, brute-force detection (5 failures, lockout as in the spike), password policy `length(14) and notUsername and notEmail and passwordHistory(3)`, SSO session idle and max (§1), events on with user events and admin events kept 400 days (`eventsExpiration` and the admin-events attribute, in seconds), `browserSecurityHeaders` with `frameAncestors 'none'` and our CSP for the login pages (§11).
- Clients:
  - `humanagi-console`: confidential, standard flow with PKCE (S256), redirect URI `<PUBLIC_ORIGIN>/v1/auth/callback`, back-channel logout URL `https://api:8443/v1/auth/backchannel-logout` with session required, secret `KEYCLOAK_CONSOLE_CLIENT_SECRET`.
  - `humanagi-api`: audience only (no flows).
  - `humanagi-provisioner`: service account only, roles `manage-users` and `manage-organizations`, the `kc-admin-api` scope, secret `KEYCLOAK_PROVISIONER_CLIENT_SECRET`.
  - `humanagi-test` (only when `KEYCLOAK_TEST_CLIENT=1`, set by the dev override and CI): direct grants, for tests (§14).
- Client scopes and mappers: the audience scope adding `humanagi-api`; the organization mapper with "add organization ID"; the AMR mapper on the `acr` scope.
- The flow `humanagi-browser-v1`: the step-up flow from the spike (level 1 password, level 2 OTP, with maximum ages from §1), AMR reference values `pwd` and `otp`, and `acr.loa.map = {"pwd":1,"mfa":2}`; bound as the realm's browser flow. A change to the flow is a new version (`-v2`), bound, then the old one deleted; executions are never edited in place.

**Rules.** It always sends full representations. After applying, it reads every owned object back and fails if a value differs. It never deletes what it does not own. `--check` reports differences without changing anything and exits 1 if any. Exit codes: 0 applied (or nothing to do), 1 drift found in check mode, 2 could not run. It prints one line per object changed.

**Retired:** `deploy/compose/fixtures/synthetic/realm-dev.json`, `--import-realm` in the dev override, and `SEED_PASSWORD_TENANT_A/B`. `pnpm dev` detects a realm with the old seed (MANAGED members, which the Admin API cannot convert) and stops with the instruction to run `pnpm dev:down -v`.

### 8. Provisioning and the bootstrap commands

`services/api/src/provision/` (TypeScript), run by the one-shot container `provision` (profile `tools`, the api image, its own certificate folder) with `PLATFORM_DB_PASSWORD` and `KEYCLOAK_PROVISIONER_CLIENT_SECRET`. The `api` service gets neither.

**Commands** (`pnpm <name> -- …`, wrapping `docker compose run --rm provision …`):
- `platform:create-super-admin --email <e> --name <n>`
- `tenant:create --name <n> --alias <a> --admin-email <e> --admin-name <n>`
- `person:reset-credentials --email <e>`: a new temporary password with required actions, the person's OTP credentials removed, sessions ended in Keycloak; printed once.

Each prints the login link and the code once on standard output (or as JSON with `--json`, for tests), never to the structured log. The link carries no secret: `<PUBLIC_ORIGIN>/v1/auth/login?intent=platform|tenant&org=<alias>&login_hint=<email>`.

**One credential step**, shared by all three: generate a code that meets the password policy (20 characters from an unambiguous alphabet), set it as a temporary password with the required actions `UPDATE_PASSWORD` and `CONFIGURE_TOTP` (both bootstrap roles are admins), and return it once. F-31 reuses it for further invitations.

**The platform transaction helper** (`db.platformTx` in `src/db`, the F-05 line): runs as `humanagi_platform`, refuses to commit when it wrote a row and queued no platform audit entry (the same check as `db.tx`), and appends queued entries through `app.platform_audit_append`. Only the provisioning container uses it.

**Order, so any half-finished state denies access** (tenant creation):
1. Platform transaction: insert the tenant `provisioning` (name, alias), `platform.tenant.requested`.
2. Keycloak (through `runOutsideEffect`): create or find the organization by alias; store its ID on the tenant.
3. `app.audit_open_tenant_chain`.
4. Keycloak: refuse if a user with the admin email exists (F-31 handles existing accounts); create the user; set the code; add as an UNMANAGED member.
5. Platform transaction: `upsert_person`, then `app.provision_tenant_admin` with `invite_expires_at = now() + AUTH_INVITE_TTL_S`.
6. Platform transaction: tenant `active`, `platform.tenant.created`.

A tenant still `provisioning` resolves to nothing at login (`app.resolve_tenant` returns only `active` tenants), so nobody can sign in to it. Running `tenant:create` again with the same alias resumes from the first missing step; with a different name for an existing alias it refuses.

`create-super-admin` follows the same pattern: Keycloak user, code, `upsert_person`, `platform_grants` row `invited` with its expiry, `platform.super_admin.invited`.

**Errors** say what to do: Keycloak unreachable ("Is the stack running? `pnpm dev`"); realm not provisioned ("run `pnpm dev`"); the email already has an account; the alias exists.

### 9. `/v1/me` and settings

- `GET /v1/me` (`auth: { authority: "any" }`): for a platform session, `{ person, platform: { roles: ["super_admin"] }, tenant: null, settings }`; for a tenant session, `{ person, platform: { roles: [] }, tenant: { id, name, grants }, settings }`. It never returns platform roles and a tenant together.
- **Schema changes in `MeResponseSchema`** (before any external consumer, so not a breaking change under rule 18): `person.email` becomes nullable (the column is, and identity providers in F-40 may not supply one); `settings: { theme, navCollapsed }` is added. `person.name` falls back to `preferred_username`.
- `PUT /v1/me/settings` with a strict body `{ theme, navCollapsed }`: stores them; answers 204. Not audited: a display preference is not a configuration change under rule 16; listed in `NO_AUDIT_ROUTES` with that reason.
- **First sign-in:** when the person has no settings row, the console uploads its cached values once; afterwards the server wins and the browser value is a cache.

### 10. The console

- **Removed:** the persona picker, its store, the dev `/v1/me` source and the "no persona chosen" redirect. The personas move to `apps/console/test/fixtures/synthetic/` and are merged with the duplicate set in `packages/shared` (one set, the console tests and `e2e/support/me.ts` import it). The preview-feature pages and the dev-hooks seam stay (F-31 and F-39 move their previews later).
- **Sign-in:** a 401 from `/v1/me` sends the browser to `/v1/auth/login?return_to=<current path>`. The signed-out page has "Sign in" and "Sign in to the platform" (`intent=platform`).
- **No access:** reads `reason` and shows a sentence per code, with "Sign out" and "Sign in again"; for `no_organization` it also offers "Sign in to the platform".
- **Step-up:** a `step-up-required` problem sends the browser to sign in with `step_up=1` and the current path.
- **Sign-out:** `signOut()` posts to `/v1/auth/logout`, clears the query cache and shows the signed-out page.
- **Settings:** written through `PUT /v1/me/settings`; `humanagi.settings.v1` becomes the cache read by `theme-init.js`.
- **Background refresh:** the 5-minute `/v1/me` refresh sends `X-HF-Background: 1`.

### 11. Keycloak's pages

A theme `humanagi` (login type only) in `deploy/compose/keycloak/themes/humanagi/login/`, mounted read-only into Keycloak; no Java build and no custom image:
- `theme.properties`: parent `keycloak.v2`; our stylesheet; our script.
- `resources/css/login.css`: imports the console's own `tokens.css`, `components.css` and fonts from stable same-origin paths that Nginx serves from the console build (`/assets-stable/…`, not hashed), and maps Keycloak's page classes and PatternFly variables to our tokens only (no raw hex; Stylelint covers the folder).
- `template.ftl` (one override): the page frame (logo area, card, footer) in the console's sign-in layout, and `theme-init.js` loaded as an external script before the first paint, reading `humanagi.settings.v1` (same origin) to set `data-theme`. A first visit on a new device is dark, the default.
- **The pages covered in M1:** sign in (username; password), organization picker, OTP, OTP setup, update password, error, "page expired", logout confirmation, and brute-force lockout. Each has an axe and contrast check in both themes and a Playwright screenshot test; a Keycloak upgrade that changes one fails the screenshot test.
- Keycloak's account console is disabled for the `humanagi-console` client users (`account` client not offered; the console has no link to it).
- The login pages' headers, set by the realm script: our CSP (`default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'`), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.

### 12. Network, configuration and logs

- **API configuration** (`config.ts`, from `.env`): `PUBLIC_ORIGIN` (the browser-facing origin, one value for Nginx, Keycloak and the API), `OIDC_INTERNAL_URL` (`https://keycloak:8443/auth`), `KEYCLOAK_CONSOLE_CLIENT_SECRET`, `AUTH_COOKIE_KEY`, and the lifetimes of §1. The issuer is `<PUBLIC_ORIGIN>/auth/realms/humanagi`.
- **Keycloak:** `KC_HOSTNAME` from `PUBLIC_ORIGIN`; `KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true`, so requests from `api` to `keycloak:8443` get internal endpoint URLs while `iss` stays public; `KC_TRUSTSTORE_PATHS` with the internal CA, so its back-channel logout call to `api` verifies TLS (ADR-0030). The API's HTTP client to Keycloak uses TLS 1.3 and the internal CA.
- **Nginx:**
  - a `log_format` that logs the path without the query string, used for every location;
  - `/auth/admin/` and `/auth/realms/master/` refused from outside (404); the realm script talks to `keycloak:8443` directly;
  - `/v1/auth/backchannel-logout` refused from outside;
  - `/assets-stable/` served from the console build for the theme (§11).
- **Login when Keycloak is down:** `/v1/auth/login` answers 503 `service-unavailable` with `Retry-After`; existing sessions keep working (no Keycloak call per request). The API starts and is ready without Keycloak; it fetches Keycloak's discovery document and keys at first use and caches them.
- **Logs:** one line per login start, callback outcome, step-up, logout and back-channel logout, with the request ID, a hash of the session ID, a hash of Keycloak's `sid` (to join with Keycloak's events), the authority, the tenant ID and the outcome code; never the subject, email or name. The logger gains exact-key redaction for `code`, `code_verifier`, `state`, `nonce`, `sid`, `id_token`, `login_hint` (exact names, so `statusCode` is not hidden).
- **Isolation check:** `check-isolation.sh` gains probes for the refused paths, for `api` → `keycloak:8443` and `keycloak` → `api:8443` with verified TLS 1.3, and for the absence of any port on the provisioning containers.

### 13. Audit

| Change | Where it is recorded |
| --- | --- |
| Super admin invited; tenant requested, created; first admin invited (membership, grant); credentials reset | Platform chain from the provisioning container (`db.platformTx`), and the tenant chain for the membership and grant (`app.provision_tenant_admin`). Keycloak calls through `runOutsideEffect` |
| Super admin grant accepted at first sign-in | Platform chain, inside `app.platform_grant_accept` |
| Membership accepted at first sign-in | Tenant chain, `membership.accepted`, in `db.tx` |
| Sign-in, sign-out, password and authenticator changes | Keycloak's event store, 400 days (rule 16) |
| Person name and email refreshed at sign-in; sessions; settings | Not audited: the person refresh copies what Keycloak's events already record; sessions are not changes to the platform; settings are display preferences. Each reason is written beside the function or route |

New actions in the closed list: `platform.tenant.requested`, `platform.tenant.created`, `platform.super_admin.invited`, `platform.super_admin.accepted`, `platform.credentials.reset`, `membership.invited`, `membership.accepted`, `role_grant.granted`.

The audit coverage test's drivers authenticate with test sessions (§14).

### 14. Tests

- **Test sessions from real tokens.** With `KEYCLOAK_TEST_CLIENT=1` (dev and CI only), the realm script creates `humanagi-test` with direct grants. A test helper creates Keycloak users through the provisioning service, gets tokens with the password grant, and passes them to the same `sessionFromTokens` function the callback uses, so the session is built from verified Keycloak tokens. The second factor in these tests is set by a test-only definer call on the session (`step_up_at`), because the password grant cannot run the OTP step; the real OTP is covered by the end-to-end test. A test proves the realm script does not create `humanagi-test` without the flag.
- **Database tests:** every new function; the catalog test; `provision_tenant_admin` reads zero tenant rows other than its own inserts; the platform role still has no rights on tenant tables.
- **API tests:**
  - the callback outcome table, one test per row;
  - two tenants, two sessions: neither reads the other's rows (cross-tenant, through sessions);
  - a platform session on a tenant route and the reverse are refused;
  - an admin route without the second factor answers `step-up-required`; the registry refuses an admin route without `mfa: true`;
  - the CSRF guard registry test; the cross-site refusal;
  - idle and maximum expiry with an injectable clock; back-channel logout deletes by `sid`; a replayed logout token is refused;
  - a suspended membership is refused on the next request;
  - the permission matrix: every route × {no session, platform, tenant admin, site manager, viewer, suspended}.
- **Realm script:** run twice, the second run changes nothing; a manual change is found by `--check` and overwritten by the next run.
- **Provisioning:** `tenant:create` interrupted after each step and run again ends `active` with one organization, one chain, one member; nobody can sign in while it is `provisioning`; the code is refused after its expiry.
- **End-to-end (Playwright, against the dev stack):** global setup runs the bootstrap commands with `--json`, signs each person in once through Keycloak's pages (setting a password, and an authenticator by reading the secret Keycloak shows in manual mode and computing the OTP), and saves the browser state for the other tests. Scenarios: super admin first sign-in; tenant admin first sign-in with step-up; No access for a person without membership; sign-out ends Keycloak's session; a login started from a cross-site link. The first-load test runs with a saved session against the real `/v1/me`. The console's layout tests keep their `/v1/me` stubs. Keycloak's pages: axe, contrast and screenshots in both themes.

### 15. Documents changed in this item's PR

| Document | Change |
| --- | --- |
| ADR-0039 (new, "Console session: backend-for-frontend") | §1–§5; amends ADR-0026 (the API gets the token; it is checked once at sign-in; switching tenant is a new sign-in); refines ADR-0037 (the person is resolved at sign-in); revisit when wall screens need a kiosk session |
| ADR-0031, 0032, 0034, 0036 (reserved → Accepted) | §2–§3, §6–§8, written from the template |
| ADR-0033 (reserved) | The mechanism part (§8's credential step and link), marked as written in F-04; F-31 completes it |
| ADR-0026 | "Amended by ADR-0031, ADR-0032, ADR-0039" |
| ADR-0037 | A dated note: the new definer functions, and the person resolved at sign-in |
| ADR index, CLAUDE.md §17, design document decision log | D-31, D-32, D-34, D-36 and D-39 added; the reserved sentence becomes "D-33 is reserved" |
| CLAUDE.md §6 and design document Table 9 | The super admin narrowed to the platform (ADR-0031) |
| CLAUDE.md §15 and design document Table 19 | New entities: PlatformGrant, ConsoleSession, PersonSettings |
| CLAUDE.md §16, design document interface table and Table 8 | Console: "session cookie (backend-for-frontend)" instead of "Keycloak tokens"; User identity row: "MFA by step-up for admins" |
| `docs/backlog.md` | F-04's lines reworded for the BFF ("sessions created from real Keycloak tokens"); F-31's first-admin line moves to F-04; F-39's provisioning function line moves to F-04; F-29 depends on F-04 |
| `docs/designs/F-02-console-shell.md` | The deferred items marked answered, pointing to this design |
| `deploy/compose/fixtures/synthetic/README.md` | The realm file entry removed |

`pnpm check:docs` must show no drift.

## Alternatives Considered

### Tokens in the browser (a public PKCE client; the API checks a bearer token on every request)

- **Pros:** what the M0/M1 brief, ADR-0026 and the backlog first described; no session table; the API is stateless per request.
- **Cons:** any script running in the console's page can read the tokens; a reload loses an in-memory token, so each reload is a redirect through Keycloak, which adds to the first load (NFR-01); the console needs a token library; WebSocket authentication must send a token itself.
- **Reason for rejection:** rejected by author (2026-12-14): keeping tokens out of the browser matters most.

### A backend-for-frontend that keeps encrypted access and refresh tokens

- **Pros:** the API could call Keycloak for the person later; a refresh would notice a user disabled in Keycloak within one access-token lifetime.
- **Cons:** parallel requests race the refresh-token rotation; tokens at rest must be encrypted under one more key and still land in backups; the API needs nothing from Keycloak after sign-in.
- **Reason for rejection:** rejected by author after the review (2026-12-14): the session keeps verified claims only. A change made only inside Keycloak takes effect at the session's end or by back-channel logout.

### A missing organization claim means "platform"

- **Pros:** no stated intent; one sign-in button.
- **Cons:** Keycloak issues a token without the claim to anyone who asks for an organization they are not in, or asks without the organization scope (spike Q1, Q7).
- **Reason for rejection:** rejected after the review: a platform session needs the intent `platform` and the super admin grant.

### The super admin role as a Keycloak realm role

- **Pros:** in the token; the role mapper exists; ADR-0026 assumed it.
- **Cons:** the provisioning account (`manage-users`) can very probably assign realm roles (the spike's probe assigned one); a second copy of authorization outside PostgreSQL.
- **Reason for rejection:** rejected by author after the review: a PostgreSQL grant written only by the audited bootstrap command.

### One session carrying platform and tenant authority

- **Pros:** a super admin who is also a tenant member switches without signing in again.
- **Cons:** every check must decide which authority applies; a mixed-permission case to design and test on every route; ADR-0026 keeps super admins out of organizations.
- **Reason for rejection:** rejected by author (2026-12-14): one authority per session; switching is a silent sign-in.

### Asking for the second factor only when an admin route is first used

- **Pros:** an admin who only looks is never asked for the OTP.
- **Cons:** the redirect loses what the person typed on the page that triggered it; the console must handle a step-up in the middle of any action.
- **Reason for rejection:** rejected by author after the review: step-up right after sign-in for every admin; the per-route check stays as the guarantee.

### MFA for every user (`minimum.acr.value` on the client), or mirroring an "MFA required" flag into Keycloak

- **Pros:** Keycloak enforces it without the API; no step-up redirects.
- **Cons:** every operator and viewer needs an authenticator; a mirrored flag is a second copy of roles that can drift.
- **Reason for rejection:** rejected in the M0/M1 brief (decision 5): step-up by role.

### Keycloak's `auth_time` as the age of the second factor

- **Pros:** in every token; no state of our own.
- **Cons:** it is the time of the original Keycloak sign-in and does not move on a step-up, so a fresh OTP in an older Keycloak session would count as old.
- **Reason for rejection:** rejected after the review: the API records the time of the callback that delivered level 2.

### A 12-hour default for the second factor

- **Pros:** asked for by the author in the brainstorm.
- **Cons:** longer than the 10-hour session, so it never applies.
- **Reason for rejection:** replaced by the author after the review: "once per session" by default, shortenable.

### Keycloakify (React login pages in a theme JAR)

- **Pros:** our React components on Keycloak's pages; the closest match.
- **Cons:** a Java and Maven build step (an ADR-0025 tooling change), a custom Keycloak image to sign and track in the SBOM, and a coupling to every Keycloak upgrade, the objection the M0/M1 brief raised against a Java extension.
- **Reason for rejection:** rejected by author after the review: a stylesheet-only theme with screenshot tests.

### Hand-written FreeMarker templates for every login page

- **Pros:** full control over markup; no Java build.
- **Cons:** about 30 templates to write and to re-check on every Keycloak upgrade; none of our components reused.
- **Reason for rejection:** rejected by author after the review: one template override (the page frame) plus stylesheets.

### CSS on Keycloak's stock pages only

- **Pros:** the smallest change.
- **Cons:** the layout and markup stay Keycloak's, so the pages are recognisably not ours.
- **Reason for rejection:** rejected by author (2026-12-14): indistinguishable from the console.

### Keeping the persona switcher as an opt-in dev mode

- **Pros:** fast UI work as any role without Keycloak.
- **Cons:** a second way into the console that production never has; tests and dev drift apart.
- **Reason for rejection:** rejected by author (2026-12-14): dev uses real Keycloak users.

### Leaving the first tenant admin to F-31, with a dev-only seed

- **Pros:** F-04 smaller; ADR-0033 stays whole in F-31.
- **Cons:** after F-04 nobody can sign in to a tenant in dev; a seed is a second provisioning path.
- **Reason for rejection:** rejected by author (2026-12-14): `tenant:create` creates the first admin, with the code's expiry.

### Splitting F-04 into two items

- **Pros:** smaller reviews; the theme and settings could be Lite.
- **Cons:** a backlog change; the theme and settings share `humanagi.settings.v1` with the sign-in work.
- **Reason for rejection:** rejected by author (2026-12-14, confirmed after the review): one item, with the theme and settings as its last phases.

### Login state in a database row instead of a sealed cookie

- **Pros:** no cookie key.
- **Cons:** a row for every anonymous `GET /v1/auth/login`, which anyone can call; a sweep for abandoned logins.
- **Reason for rejection:** a sealed, short-lived cookie under its own key.

### The realm script using Keycloak's bootstrap admin on every run

- **Pros:** no extra client.
- **Cons:** Keycloak 26 treats the bootstrap admin as temporary; it would become the most powerful credential in use on every start.
- **Reason for rejection:** the script creates its own `humanagi-realm-admin` client on the first run and uses only that.

### Client authentication by the API's internal certificate (`tls_client_auth`) instead of a secret

- **Pros:** no client secret in `.env`; reuses ADR-0030's certificates.
- **Cons:** Keycloak's mutual TLS client authentication needs its HTTPS listener to request client certificates, which changes how Nginx and every other caller reach it.
- **Reason for rejection:** a generated `# secret`, rotated by the realm script; certificate authentication is a future improvement.

### A separate workspace and image for the realm script and the bootstrap commands

- **Pros:** the api image would hold no provisioning code.
- **Cons:** another workspace, Dockerfile and signed image; no isolation gain, because the secrets, not the code, are what the running `api` must not hold.
- **Reason for rejection:** two one-shot containers from the api image, each given only its own secrets.

--------------------------------------------------------------------------------

## Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| A script injected into the console acts as the person while the page is open | The CSP allows only our own scripts; tokens are not reachable; admin actions need a second factor; sessions end after 30 minutes idle |
| A user disabled in Keycloak keeps a session | Back-channel logout ends it if Keycloak sends one (spike); otherwise at the idle or maximum limit. Suspending the membership in the platform applies on the next request |
| Keycloak asks for no OTP when the API needs one (its level-2 age longer than ours) | One value drives both; the spike checks it; a test signs in after the window and expects the OTP page |
| The realm script and a person editing Keycloak's admin console disagree | Owned objects are overwritten on every run, and `--check` reports drift; the ADR says so |
| A Keycloak upgrade changes a login page's markup | The screenshot tests fail before the release; the theme overrides one template only |
| A half-finished `tenant:create` leaves a tenant someone can sign in to | The tenant is `provisioning` until the last step, and `resolve_tenant` returns only `active` tenants |
| The printed code leaks (a terminal log, a chat) | It works only for a first sign-in, only until its expiry, and the person must set a password and an authenticator at once; `person:reset-credentials` replaces it |
| The only super admin loses their authenticator | `person:reset-credentials`, run by the operator on the host; the README advises at least two super admins |
| Login codes or emails in logs | Form-post responses; Nginx logs no query strings; exact-key redaction in the API's logger |
| A wall screen in a control room signs out every 30 minutes | Accepted for M1 (author); the idle time is a setting; a kiosk session type is a revisit trigger in ADR-0039 |

## Non-Functional Requirements

- **Security & privacy:**
  - No token in the browser; one random cookie whose value is stored only as a hash.
  - Rule 13: TLS 1.3 on every hop, including the new Keycloak-to-API logout call.
  - Rule 15: the client secrets and the cookie key are `# secret` values in `.env`, generated by `dev-secrets.sh` (and `humanagi install` in F-29), never logged; codes printed once to the terminal, never to the structured log.
  - Rule 14 unchanged: the API and the provisioning containers reach Keycloak inside the network; no new outbound route.
  - Personal data: sessions hold IDs and the ID token; logs hold hashes; Keycloak's events hold user IDs, usernames and IP addresses for 400 days, recorded in ADR-0036.
- **Performance:** one extra indexed lookup per request (the session) and at most one write per minute per session. The callback makes two calls to Keycloak (token exchange, keys at first use). NFR-01: the first load with a saved session is measured by the existing test; a cold sign-in is a Keycloak redirect and is not part of NFR-01.
- **Rollout:** one forward-only migration; dev volumes must be reset once (`pnpm dev:down -v`), which `pnpm dev` detects and says. No install exists yet. Rolling back to an image without F-04 leaves the realm configured, which is harmless.

## Additional Resources

- [CLAUDE.md](../../CLAUDE.md): §2 rules 3, 8, 13–17, 21–23; §6; §15; §16; §17; §19 NFR-01, NFR-13.
- [Architecture Design Document](../architecture/architecture-design.md): "Network and security", Table 8, "Tenancy, identity and roles", Table 9, Table 19.
- [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md), [`RFC-m1-keycloak-spike.md`](RFC-m1-keycloak-spike.md).
- [ADR-0013](../adr/0013-identity-keycloak.md), [ADR-0026](../adr/0026-keycloak-shared-realm-organizations.md), [ADR-0028](../adr/0028-per-container-egress-allow-list.md), [ADR-0030](../adr/0030-tls-on-internal-hops.md), [ADR-0035](../adr/0035-audit-hash-chain.md), [ADR-0037](../adr/0037-database-roles-and-tenant-context.md), [ADR-0038](../adr/0038-console-components-shadcn-tailwind.md).
- [`F-02-console-shell.md`](F-02-console-shell.md) ("Deferred to F-04"), [`F-03-tenancy-rls.md`](F-03-tenancy-rls.md), [`F-05-audit-log.md`](F-05-audit-log.md) (§5, §6).

## Future Improvements

- **A kiosk session type** for control-room wall screens: read-only, long idle time, bound to a device.
- **Recovery codes or passkeys** as a second factor (Keycloak 26.8.2 has both features).
- **Client authentication by certificate** (`tls_client_auth` with ADR-0030's certificates) instead of client secrets.
- **A tenant switcher** that signs in to another organization silently inside Keycloak's session.
- **Several authorities per browser** (a session family: one cookie, several verified authority rows), if super admins who are tenant members need both at once.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Build order

Seven phases, each committed separately and green on its own (`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:db`, and the repository checks). The author approves each phase before the next, as for F-05.

1. **Spike and database.** The short Keycloak 26.8.2 spike (Open Questions), recorded in the build notes; the migration with the new tables, columns and definer functions; `db.platformTx`; the logger's exact-key redaction; the new audit actions.
2. **Realm script and the stack.** The realm script and the `realm-provision` container; new `.env` values, certificates and Keycloak settings; Nginx log format and refused paths; the dev realm file and `--import-realm` retired; `pnpm dev` detects an old realm.
3. **Provisioning and the bootstrap commands.** The Keycloak admin client, the credential step, the three commands and the `provision` container.
4. **Sign-in in the API.** The OIDC client, sessions, the callback and its outcome table, step-up, sign-out, back-channel logout, the `authenticate` step, route `auth` declarations, the CSRF guard, `/v1/me`, the new problem types, test sessions, the cross-tenant and permission-matrix tests, the OpenAPI snapshot and diff check.
5. **The console.** Sign-in, No access, step-up and sign-out in the console; the persona switcher removed; the real-login end-to-end tests.
6. **Settings and the Keycloak theme** (the last phases, author decision 15): `PUT /v1/me/settings` and `settings` in `/v1/me`; the theme, the stable asset path, and the page tests in both themes.
7. **Documents.** ADR-0031, 0032, 0034, 0036 and 0039 written; ADR-0033's mechanism part; notes on ADR-0026 and ADR-0037; CLAUDE.md, the design document, the ADR index, the backlog and the F-02 design; build notes. The roles-table change (ADR-0031) is enforced by phase 4's code and documented here; nothing ships to an install between the two.

### Target Files to Create/Modify

#### Phase 1: spike and database

##### 1. Spike notes (no file in the repository; recorded in this design's build notes)

- **Type / Scope:** a throwaway Keycloak 26.8.2 container, removed afterwards, as for the M0/M1 spike.
- **Proposed changes:** check and record:
  - after the level-2 maximum age, a new sign-in with `acr_values=mfa` inside the same Keycloak session asks for the OTP again, and `acr` is `mfa`;
  - disabling a user, and ending their sessions in the admin console, each send a back-channel logout;
  - the end-session endpoint called from a server with `id_token_hint` and client credentials ends the Keycloak session without a browser;
  - `response_mode=form_post` posts to the API through Nginx under the console's CSP;
  - the list of login pages Keycloak shows in the M1 flows, for §11.

  If a result differs from the design, the build stops and the author decides before phase 4.

##### 2. `db/migrations/<timestamp>_identity.sql` (Create)

- **Type / Scope:** forward-only migration (dbmate), ADR-0037 T6 layout. Its timestamp is later than `20261214000000`; its lines that touch `app.audit_*` (none expected) would need the F-05 marker.
- **Proposed changes:**
  - `app.tenants`: add `kc_alias text UNIQUE`; widen the status CHECK to `provisioning`, `active`, `suspended`.
  - `app.memberships`: add `invite_expires_at timestamptz`.
  - Create `app.console_sessions`, `app.platform_grants`, `app.person_settings` (Technical Plan §1, §6), with their CHECKs and indexes; no grants to runtime roles.
  - Create the definer functions of Technical Plan §6 with their grants: `upsert_person`, `platform_grant_of`, `platform_grant_accept`, `session_create`, `session_get`, `session_touch`, `session_delete`, `session_delete_by_sid`, `session_sweep`, `settings_get`, `settings_put`, `provision_tenant_admin`.
  - `app.resolve_tenant` unchanged (it already returns the status; the API accepts only `active`).
  - `GRANT SELECT, INSERT, UPDATE ON app.platform_grants TO humanagi_platform`.

##### 3. `services/api/src/db/index.ts` (Modify)

- **Type / Scope:** the database module.
- **Proposed changes:**
  - `platformTx(ctx, fn, options?)`: a transaction as `humanagi_platform` (its own pool, created only when `PLATFORM_DB_PASSWORD` is configured), with `q.audit` queuing platform entries, the same commit check as `db.tx` (`AuditMissing` unless `auditExempt`), and appends through `app.platform_audit_append` before COMMIT.
  - Named methods for the API's definer calls: `upsertPerson`, `platformGrantOf`, `platformGrantAccept`, `sessionCreate`, `sessionGet`, `sessionTouch`, `sessionDelete`, `sessionDeleteBySid`, `sessionSweep`, `settingsGet`, `settingsPut`; and for the provisioning container, `provisionTenantAdmin`.
  - `TenantContext.actor` unchanged; the person actor now comes from sessions.

##### 4. `services/api/src/audit/actions.ts` (Modify)

- **Type / Scope:** the closed list.
- **Proposed changes:** the eight actions of Technical Plan §13, each with its target kind, stages and `details` shape (IDs and fixed values only; for example `membership.invited` holds `person_id` and `invite_expires_at`).

##### 5. `packages/shared/src/logger.ts` and its test (Modify)

- **Type / Scope:** shared logger.
- **Proposed changes:** exact-key redaction for `code`, `code_verifier`, `state`, `nonce`, `sid`, `id_token`, `login_hint`, beside the existing substring list; a test that `statusCode` is not redacted. The Python workers' copies get the same exact keys.

##### 6. `services/api/test/db/identity.int.test.ts` (Create); `catalog.int.test.ts`, `support/connections.ts`, `fixtures/synthetic/tenants.ts` (Modify)

- **Type / Scope:** database tests.
- **Proposed changes:**
  - one test per new function, including refusals (an expired invitation, a second `platform_grant_accept`);
  - `provision_tenant_admin` writes only its two rows and its two audit rows, and the platform role still cannot read tenant tables;
  - the catalog test covers the three platform tables and the new functions;
  - the reset helpers truncate the new tables; tenant fixtures set `kc_alias`;
  - `db.platformTx` refuses a write without an entry.

#### Phase 2: realm script and the stack

##### 7. `services/api/src/keycloak/admin-client.ts` (Create)

- **Type / Scope:** a small Keycloak Admin API client (fetch, TLS 1.3, the internal CA).
- **Proposed changes:** client-credentials sign-in, typed calls for the objects the realm script and provisioning use, full-representation updates, and errors that name the call and status (never the body of a credential call).

##### 8. `services/api/src/keycloak/realm/` (Create): `spec.ts`, `apply.ts`, `cli.ts`, and `realm.test.ts`

- **Type / Scope:** the realm script (Technical Plan §7).
- **Proposed changes:**
  - `spec.ts` builds the desired objects from configuration (lifetimes, origin, secrets, the test-client flag);
  - `apply.ts` creates or updates owned objects in dependency order, versions flows, reads back and compares, and implements `--check`;
  - `cli.ts` handles the first-run bootstrap credential and the exit codes;
  - the unit test checks `spec.ts` against the lifetimes and the flag, without Keycloak.

##### 9. `services/api/test/keycloak/realm.int.test.ts` (Create)

- **Type / Scope:** integration test against the dev stack's Keycloak (run by `pnpm test:db`'s container, which is on the internal network).
- **Proposed changes:** run twice, nothing changes the second time; a manual change is reported by `--check` and overwritten; `humanagi-test` absent without the flag; the provisioning account cannot assign a realm role to a user (records that the platform grant is the only super admin source).

##### 10. `deploy/compose/docker-compose.yml`, `docker-compose.dev.yml`, `.env.example` (Modify)

- **Type / Scope:** Compose.
- **Proposed changes:**
  - `keycloak`: `KC_HOSTNAME` from `PUBLIC_ORIGIN`, `KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true`, `KC_TRUSTSTORE_PATHS` with the internal CA, the theme folder mounted read-only;
  - new one-shot services `realm-provision` and `provision` (profile `tools`, the api image, their own certificates, only their own secrets);
  - `api`: `PUBLIC_ORIGIN`, `OIDC_INTERNAL_URL`, `KEYCLOAK_CONSOLE_CLIENT_SECRET`, `AUTH_COOKIE_KEY`, the lifetimes;
  - the dev override drops `--import-realm`, the realm file mount and `SEED_PASSWORD_*`, and sets `KEYCLOAK_TEST_CLIENT=1` for `realm-provision`;
  - `.env.example`: `PUBLIC_ORIGIN`, the three client secrets and the cookie key (`# secret`), the lifetimes (commented defaults); `SEED_PASSWORD_*` removed.

##### 11. `deploy/compose/scripts/dev-secrets.sh`, `dev-certs.sh`, `dev.sh` (Modify)

- **Type / Scope:** dev scripts.
- **Proposed changes:** generate the new secrets; certificates for `realm-provision` and `provision`; `dev.sh` runs `realm-provision` after Keycloak is healthy and before `api` starts serving logins, and stops with the reset instruction when it finds the old seed realm. The wait budget is re-measured and recorded in the build notes.

##### 12. `deploy/compose/nginx/default.conf.template` and `nginx/includes/*` (Modify)

- **Type / Scope:** Nginx.
- **Proposed changes:** a `log_format` without query strings used everywhere; 404 for `/auth/admin/`, `/auth/realms/master/` and `/v1/auth/backchannel-logout`; `server_name` and forwarded host from `PUBLIC_ORIGIN`.

##### 13. `deploy/compose/fixtures/synthetic/realm-dev.json` (Delete); `fixtures/synthetic/README.md` (Modify)

- **Type / Scope:** dev fixtures.
- **Proposed changes:** the realm file removed; the README entry removed.

##### 14. `deploy/compose/scripts/check-isolation.sh` (Modify)

- **Type / Scope:** isolation probes.
- **Proposed changes:** the refused paths answer 404 from the host; `api` → `keycloak:8443` and `keycloak` → `api:8443` verify TLS 1.3 and refuse TLS 1.2; the provisioning containers publish no port.

##### 15. `services/api/src/config.ts` and `config.test.ts` (Modify)

- **Type / Scope:** configuration.
- **Proposed changes:** `auth` settings (origin, internal URL, client secret, cookie key, lifetimes) with the rule that `AUTH_MFA_MAX_AGE_S` ≤ `AUTH_SESSION_MAX_S`; `keycloak` settings for the two one-shot containers (realm-admin and provisioner secrets, bootstrap admin, test-client flag), read only by their entry points.

#### Phase 3: provisioning and the bootstrap commands

##### 16. `services/api/src/provision/` (Create): `credential.ts`, `service.ts`, `cli.ts`, and `credential.test.ts`

- **Type / Scope:** the provisioning service (Technical Plan §8).
- **Proposed changes:**
  - `credential.ts`: the code generator (policy-compliant, 20 characters, unambiguous alphabet) and the temporary-password step with required actions;
  - `service.ts`: `createSuperAdmin`, `createTenant` (the six resumable steps), `resetCredentials`, using `db.platformTx`, `runOutsideEffect` for Keycloak calls, and `db.provisionTenantAdmin`;
  - `cli.ts`: the three commands, the printed link and code (or `--json`), and the error messages;
  - the unit test checks the generator against the policy.

##### 17. `services/api/test/provision/provision.int.test.ts` (Create)

- **Type / Scope:** integration tests (dev stack's Keycloak and database).
- **Proposed changes:** `tenant:create` interrupted after each step and resumed; one organization, one chain, one member at the end; a `provisioning` tenant resolves to nothing; an existing email is refused; `create-super-admin` writes an `invited` grant; every run leaves the expected platform and tenant audit rows.

##### 18. `package.json` (root) (Modify)

- **Type / Scope:** scripts.
- **Proposed changes:** `platform:create-super-admin`, `tenant:create`, `person:reset-credentials` (each `docker compose … run --rm provision <command>`), and `realm:check`.

#### Phase 4: sign-in in the API

##### 19. `services/api/package.json` (Modify)

- **Type / Scope:** dependencies.
- **Proposed changes:** `jose` (added to the pnpm catalog, pinned) for ID token, access token and logout token verification against Keycloak's keys. The OIDC exchange itself is a few `fetch` calls in `src/auth/oidc.ts`; no full OIDC client library.

##### 20. `services/api/src/auth/` (Create): `oidc.ts`, `login-cookie.ts`, `session.ts`, `authenticate.ts`, `outcome.ts`, `csrf.ts`, `routes.ts`, `sweeper.ts`, and their unit tests

- **Type / Scope:** the sign-in module (Technical Plan §1–§5).
- **Proposed changes:**
  - `oidc.ts`: discovery and keys from the internal URL (cached, refreshed on an unknown key ID), the authorization URL, the code exchange, ID and access token verification, server-side end-session;
  - `login-cookie.ts`: sealing and opening the login cookie (AES-256-GCM, 600 s);
  - `session.ts`: `sessionFromTokens(tokens, intent)` (shared by the callback and tests), cookie issue and clearing, lifetimes;
  - `outcome.ts`: the callback outcome table as one pure function over (intent, claims, tenant, membership, grant), with the reason codes;
  - `authenticate.ts`: the hook building the principal; the activity rule; the cookie adapter;
  - `csrf.ts`: the state-changing-route guard;
  - `routes.ts`: `GET /v1/auth/login`, `POST /v1/auth/callback`, `POST /v1/auth/logout`, `POST /v1/auth/backchannel-logout`, each declaring `auth: "public"` and its audit (`"none"` entries in `NO_AUDIT_ROUTES` with reasons for logout and back-channel logout; the callback's membership and grant acceptance write their own audit rows);
  - `sweeper.ts`: the 10-minute expired-session timer;
  - unit tests: the outcome table row by row; cookie sealing and tampering; the CSRF rules; `acr` normalisation.

##### 21. `services/api/src/plugins/route-registry.ts` (Modify)

- **Type / Scope:** route registry.
- **Proposed changes:** a required `auth` declaration on every route; refusals for a missing declaration, a platform route without `mfa: true`, a tenant route whose capability is admin-only without `mfa: true`, and an unknown capability; the registry records `auth` for the matrix and CSRF tests.

##### 22. `services/api/src/routes/me.ts` (Create); `services/api/src/routes/health.ts` (Modify)

- **Type / Scope:** routes.
- **Proposed changes:** `GET /v1/me` (Technical Plan §9, without `settings` until phase 6); health routes declare `auth: "public"`.

##### 23. `services/api/src/plugins/problem.ts` and `openapi.ts` (Modify)

- **Type / Scope:** errors and OpenAPI.
- **Proposed changes:** problem types `unauthenticated` (401), `step-up-required`, `wrong-authority`, `cross-site` (403), and the 503 for an unreachable Keycloak at login; the cookie security scheme in OpenAPI.

##### 24. `services/api/src/server.ts`, `src/index.ts` (Modify)

- **Type / Scope:** wiring.
- **Proposed changes:** register `authenticate`, the CSRF guard, the auth routes and `/v1/me`; apply the rate limit to the public auth routes; start and stop the sweeper beside the anchor runner.

##### 25. `packages/shared/src/access-schema/me-schema.ts` and `packages/shared/src/access/` (Modify)

- **Type / Scope:** shared contract.
- **Proposed changes:** `person.email` nullable; the reason codes of the outcome table exported for the console; `capabilities.ts` marks which capabilities are admin-only (for the registry rule).

##### 26. `services/api/test/support/sessions.ts` (Create); `test/db/audit-coverage.int.test.ts`, `test/db/support/audit-drivers.ts`, `test/db/cross-tenant.int.test.ts` (Modify); `test/auth/*.int.test.ts` (Create)

- **Type / Scope:** API integration tests (Technical Plan §14).
- **Proposed changes:**
  - `sessions.ts`: create a Keycloak user through the provisioning service, get tokens from `humanagi-test`, build the session with `sessionFromTokens`, and (test-only) set `step_up_at`;
  - the coverage drivers and cross-tenant tests use these sessions;
  - new tests: the outcome table end to end, wrong authority, step-up required, CSRF, expiry with an injected clock, back-channel logout and replay, suspension on the next request, the permission matrix.

##### 27. `services/api/openapi/v1.json` (Create); `tools/check-openapi.sh` (Create); `.github/workflows/ci.yml` (Modify)

- **Type / Scope:** contract check (CLAUDE.md §21; started here, F-03 deferred it).
- **Proposed changes:** a committed OpenAPI snapshot; a test that the generated document equals it; in CI, `oasdiff breaking` (pinned image) against the snapshot on `main`, failing on a breaking change.

#### Phase 5: the console

##### 28. `apps/console/src/shell/` (Modify): `me.ts`, `session.ts`, `router.tsx`, `Shell.tsx`, `states/states.tsx`, `dev-hooks.ts`; `src/main.tsx`; `src/test/render-app.tsx`

- **Type / Scope:** console shell (Technical Plan §10).
- **Proposed changes:** 401 → sign-in redirect; the `/no-access` page with the reason sentences and the platform sign-in offer; step-up redirect on `step-up-required`; `signOut()` posts to `/v1/auth/logout`; the signed-out page's two buttons; the background header on the periodic refresh; the dev hooks keep only the preview-feature seam.

##### 29. `apps/console/src/dev/PersonaPicker.tsx`, `persona-store.ts`, and the persona parts of `dev/index.ts` (Delete / Modify); `apps/console/src/dev/fixtures/synthetic/personas.ts` (Move to `apps/console/test/fixtures/synthetic/personas.ts`)

- **Type / Scope:** dev mode removal.
- **Proposed changes:** the picker, its store and the dev `/v1/me` source removed; the personas moved and merged with `packages/shared/src/access/fixtures/synthetic/me.ts` into one set; `preview-features.ts` and `preview-pages.tsx` stay.

##### 30. `apps/console/e2e/` (Modify and Create): `support/me.ts`, `image/first-load.spec.ts`, new `auth/global-setup.ts`, `auth/sign-in.spec.ts`; `playwright.config.ts`, `playwright.image.config.ts`

- **Type / Scope:** end-to-end tests (Technical Plan §14).
- **Proposed changes:** global setup runs the bootstrap commands with `--json`, signs each person in once through Keycloak's pages (setting a password and an authenticator from the manual-mode secret, computing the OTP), and saves the browser state; the sign-in scenarios; the first-load test uses a saved session; the layout tests keep their stubs from the moved personas; the CI job that runs them gets the dev CA trusted by Chromium.

##### 31. `apps/console` unit tests (Modify): `Shell.test.tsx`, `registry.test.ts`, `router.test.tsx`, `me.test.ts`, `features.test.ts`

- **Type / Scope:** console tests.
- **Proposed changes:** import the moved personas; cover the 401 redirect, the No access reasons, the step-up redirect and the real sign-out.

#### Phase 6: settings and the Keycloak theme

##### 32. Settings: `services/api/src/routes/me.ts`, `packages/shared/src/access-schema/me-schema.ts`, `services/api/src/audit/no-audit-routes.ts`, `apps/console/src/shell/settings.ts`, `apps/console/src/shell/ThemeProvider.tsx` (Modify)

- **Type / Scope:** server-side settings (Technical Plan §9).
- **Proposed changes:** `PUT /v1/me/settings`; `settings` in `/v1/me`; the `NO_AUDIT_ROUTES` entry with its reason; the console writes through the API, uploads its cache at first sign-in, and keeps `humanagi.settings.v1` as the cache.

##### 33. `deploy/compose/keycloak/themes/humanagi/login/` (Create): `theme.properties`, `template.ftl`, `resources/css/login.css`, `messages/messages_en.properties`

- **Type / Scope:** Keycloak theme (Technical Plan §11).
- **Proposed changes:** as §11; tokens only; Stylelint configuration extended to the folder; theme caching off in the dev override.

##### 34. `deploy/compose/nginx/includes/console.conf`, `console-dev.conf`, and the console build (`apps/console/vite.config.ts`) (Modify)

- **Type / Scope:** stable asset path.
- **Proposed changes:** the console build also emits `tokens.css`, `components.css`, the fonts and `theme-init.js` under `/assets-stable/` without hashes; Nginx serves them with a short cache time.

##### 35. `apps/console/e2e/keycloak/pages.spec.ts` (Create)

- **Type / Scope:** theme tests.
- **Proposed changes:** each page of §11 in both themes: axe, contrast, screenshot.

#### Phase 7: documents

##### 36. `docs/adr/0039-console-session-backend-for-frontend.md` (Create); `docs/adr/0031-*.md`, `0032-*.md`, `0034-*.md`, `0036-*.md` (Modify: written in full, Accepted); `docs/adr/0033-*.md` (Modify: mechanism part); `docs/adr/0026-*.md`, `0037-*.md` (Modify: notes); `docs/adr/README.md` (Modify)

- **Type / Scope:** ADRs (Technical Plan §15).
- **Proposed changes:** written from `template.md`; index rows updated; the reserved sentence becomes "D-33 is reserved".

##### 37. `CLAUDE.md` and `docs/architecture/architecture-design.md` (Modify)

- **Type / Scope:** project instructions and the design document.
- **Proposed changes:** the rows and sentences of Technical Plan §15; `pnpm check:docs` passes. The claude.ai original of the design document gets the same edits (a manual step for the author).

##### 38. `docs/backlog.md`, `docs/designs/F-02-console-shell.md`, `docs/designs/README.md` (Modify)

- **Type / Scope:** backlog and designs.
- **Proposed changes:** Technical Plan §15's backlog lines; F-02's deferred items marked answered; the design index row; F-04's status as the work proceeds.

##### 39. `services/api/README.md` (Modify)

- **Type / Scope:** workspace README.
- **Proposed changes:** a "Sign-in and sessions" section (route `auth` declarations, the principal, step-up, test sessions) and a "Bootstrap" section (the commands, the printed code, resetting credentials, keeping two super admins).

##### 40. `docs/designs/F-04-keycloak-login.md` (Modify, during the build)

- **Type / Scope:** this design.
- **Proposed changes:** build notes per phase, including the spike results.

### Verification Plan

- **Compilation/Build:** `pnpm typecheck`; `docker compose build api api-test nginx` (with both Compose files).
- **Unit tests** (`pnpm test`): the outcome table, the login cookie, CSRF, `acr` handling, the realm spec, the credential generator, the logger redaction, the console shell tests.
- **Database and integration tests** (`pnpm test:db`): `identity`, the extended `catalog`, `cross-tenant` and `audit-coverage`, `realm`, `provision`, and the `auth` tests.
- **Static analysis:** `pnpm lint` (with Stylelint on the theme), `pnpm check:docs`, `pnpm check:workspaces`, the migration checks, `pnpm realm:check` after `pnpm dev`, the OpenAPI snapshot and `oasdiff breaking`.
- **End-to-end** (`pnpm test:e2e` against the dev stack): the sign-in scenarios, the first-load test with a saved session, and the Keycloak page tests in both themes.
- **Dev stack:** `pnpm dev` from a reset volume is healthy; the bootstrap commands create a super admin and a tenant with its admin; both sign in by hand in both themes; `check-isolation.sh` passes.
- **Negative checks** (each made once, removed, and recorded in the build notes):
  - a platform session on a tenant route, and the reverse, are refused;
  - an admin route without `mfa: true` stops the API from starting;
  - a POST with `Sec-Fetch-Site: cross-site` is refused;
  - a tenant sign-in without the organization claim never becomes a platform session;
  - a login cookie edited by one byte is refused;
  - the realm script's `--check` reports a manual change;
  - a code used after its expiry is refused.
- **CI:** `node`, `repo-checks`, `compose-stack` and the end-to-end job pass.

### Unverified assumptions

- **Keycloak 26.8.2 re-asks for the OTP when its level-2 age has passed inside an existing session**, and sends back-channel logout when a user is disabled. Checked by the phase 1 spike before the sign-in code is written.
- **A Keycloak upgrade changes little in `keycloak.v2`'s markup.** The screenshot tests make any change visible; the theme overrides one template.
- **One API process (D-02).** The sweeper and the key cache assume one process; a second process (phase 2 standby) would run its own sweeper, which is harmless.

## Build notes

(Added per phase during the build.)


--------------------------------------------------------------------------------

*Drafted with EGM*
