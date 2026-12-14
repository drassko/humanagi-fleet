# ADR-0039: Console session: a backend-for-frontend that keeps verified claims only

- **Status:** Accepted
- **Date:** 2026-12-14
- **Decision log:** D-39 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-04 ([`docs/designs/F-04-keycloak-login.md`](../designs/F-04-keycloak-login.md), Technical Plan §1–§5)
- **Amends:** ADR-0026 (the API, not the browser, receives the token; it is checked once, at sign-in; switching tenant is a new sign-in)
- **Refines:** ADR-0037 (the person is resolved at sign-in and read from the session afterwards)

## Context

ADR-0026 and the M0/M1 brief described a console that holds Keycloak's tokens and an API that checks a bearer token on every request. Constraints that came up in the F-04 design:

- A script running in the console's page (an XSS bug) can read any token the page holds. The author ranked keeping tokens out of the browser first.
- The API needs nothing from Keycloak after sign-in: grants, membership and the tenant live in PostgreSQL and are read on every request (ADR-0026, ADR-0037).
- One browser may be shared on a control-room desk; an old tab must not act in someone else's session.
- Installs may be air-gapped and run on one host; there is no shared cache besides PostgreSQL.
- The console's first load must stay under 3 s (NFR-01); a redirect through Keycloak on every reload costs time.

## Decision

The API is the console's OIDC client (`humanagi-console`, confidential, PKCE, `response_mode=form_post`). The browser holds only an httpOnly session cookie; the session row stores verified claims, never a token.

- **Sign-in:** `GET /v1/auth/login` writes a sealed login cookie (`__Secure-hf_login`, an encrypted JWT under `AUTH_COOKIE_KEY`, 600 s) and redirects to Keycloak with `prompt=login`. `POST /v1/auth/callback` exchanges the code, verifies the ID token (including `auth_time` no earlier than the sign-in's start), resolves the person, the tenant and the grants, decides one outcome from a closed table, and creates the session.
- **Session:** a row in `app.console_sessions` keyed by the SHA-256 of a random cookie value: the person, one authority (`platform` or `tenant`), the tenant and its organization alias, Keycloak's `sid`, the second factor's time, and the deadlines (30 minutes idle, 10 hours maximum, both settings). The cookie is `__Host-hf_session`, SameSite=Strict. A new session ID at every sign-in.
- **Every request:** the session is read, the tenant's status or the platform grant re-read, and grants read under row-level security in the tenant transaction (`request.tenantTx`). No Keycloak call per request.
- **One authority per session.** Switching between the platform and a tenant, or between tenants, is a new sign-in with the password.
- **Tabs:** every request carries `X-HF-Context` for what the tab loaded; a mismatch answers `session-changed` and the tab reloads. State-changing routes require `Sec-Fetch-Site: same-origin` (or a matching `Origin`) and a JSON body.
- **Sign-out** deletes the row and sends the browser to Keycloak's logout page.
- **Tests** build sessions from real Keycloak tokens (`humanagi-test`, direct grants, dev and CI only) through the same function the callback uses.

## Options considered

### A backend-for-frontend keeping verified claims only (chosen)

- Pros: no token reachable from the page; no refresh logic; one Keycloak round trip per sign-in; reloads need no redirect; WebSocket authentication later uses the same cookie.
- Cons: a session table and a sweeper; a user disabled only inside Keycloak keeps a session until its idle or maximum limit; a wall screen left idle signs out.

### Tokens in the browser (public PKCE client; bearer token per request)

- Pros: what ADR-0026 first described; no session table.
- Cons: a script in the page can read the tokens; a reload loses an in-memory token and costs a Keycloak redirect; a token library in the console.
- Why rejected: keeping tokens out of the browser was ranked first.

### A backend-for-frontend storing encrypted access and refresh tokens

- Pros: a refresh would notice a user disabled in Keycloak within one access-token lifetime; the API could call Keycloak for the person.
- Cons: parallel requests race refresh-token rotation; tokens at rest need one more key and land in backups.
- Why rejected: the API needs nothing from Keycloak after sign-in; the costs buy little.

### One session carrying both platform and tenant authority

- Pros: no second sign-in for a super admin who is also a member.
- Cons: every check must choose an authority; a mixed case to test on every route.
- Why rejected: one authority per session keeps every check single-valued (ADR-0031).

## Consequences

**Positive**

- An XSS bug cannot steal a credential; it can act only while the page is open, within the CSP.
- Revoked grants and suspended memberships apply on the next request, because they are read under row-level security every time.
- The console needs no OIDC library; NFR-01 measures the static load only.

**Negative / costs we accept**

- A user disabled by hand in Keycloak's admin console keeps their session until its idle or maximum limit; the platform's own controls (`person:reset-credentials`, and later suspension in F-31 and F-39) end sessions at once. Back-channel logout is a future improvement.
- A wall screen idle for 30 minutes lands on sign-in (a regression against F-02's CUJ 4, accepted by the author); the idle time is a setting.
- `AUTH_COOKIE_KEY` and the console client secret are two more generated secrets.

**Follow-up work**

- F-21 and F-24: a bearer adapter producing the same principal for integrations and workers.
- F-29: `AUTH_*` settings and the secrets in `humanagi install`.
- F-40: identity-provider sign-in through the same callback (the login cookie is SameSite=Lax for that redirect chain).

## Revisit when

- Wall screens need to stay signed in (a kiosk session type).
- A customer requires a disabled Keycloak user to lose access within minutes (back-channel logout).
- The API runs on more than one host (the in-memory key cache and the session table are shared through PostgreSQL already; the sweeper must not run twice).

## References

- Architecture Design Document, Table 8 (Security controls), the interface table, and the data model (ConsoleSession)
- [`docs/designs/F-04-keycloak-login.md`](../designs/F-04-keycloak-login.md)
- ADR-0026, ADR-0031, ADR-0032, ADR-0037
