# ADR-0032: MFA by API-driven step-up for the super admin and tenant admin

- **Status:** Accepted
- **Date:** 2026-12-14
- **Decision log:** D-32 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-04 ([`docs/designs/F-04-keycloak-login.md`](../designs/F-04-keycloak-login.md), Technical Plan §3 and §7); the decision was taken in the M0/M1 brainstorm (decisions 5 and 6 in [`docs/designs/RFC-m1-identity-tenancy.md`](../designs/RFC-m1-identity-tenancy.md))
- **Amends:** ADR-0026 (its "conditional MFA flow on role" cannot work: Keycloak holds no roles)

## Context

CLAUDE.md §3 requires MFA for admins. ADR-0026 proposed a Keycloak flow that asks for the second factor depending on the role, but roles live in PostgreSQL (`RoleGrant`), not in Keycloak. Facts from the F-04 spike on Keycloak 26.8.2:

- `prompt=login` makes Keycloak ask for the password again and renews `auth_time`; `max_age=0` inside an existing session does not.
- With level-of-authentication flows, `acr_values=mfa` right after a level-1 sign-in asks only for the OTP; with the level-2 maximum age at 0 it asks again every time.
- A first request with `acr_values=mfa` while authenticator setup is pending runs the password, the setup and the OTP in one pass and returns `acr` `mfa`, with `amr` `["pwd"]` only.
- `auth_time` does not measure the second factor: it is the time of the original sign-in.

## Decision

The API decides who needs the second factor, asks Keycloak for it, and keeps its age.

- **Who:** every platform session, and a tenant session whose person holds a `tenant_admin` grant in that tenant. Other roles sign in with a password in M1.
- **How it is asked:**
  - a second-factor sign-in (`acr_values=mfa` with `prompt=login`) for `intent=platform`, the bootstrap commands' links and `step_up=1`;
  - otherwise an immediate step-up inside the same sign-in: when the callback finds a tenant admin at level 1, it redirects to Keycloak again with `acr_values=mfa`, without `prompt=login`, with a new state, nonce and PKCE verifier and `login_hint`, so Keycloak asks only for the OTP. At most one step-up per sign-in; the second leg must name the same person and organization.
- **Keycloak's side (the realm script, ADR-0036):** a browser flow with two level-of-authentication steps (`pwd` = 1, `mfa` = 2), level-1 maximum age = the session maximum, level-2 maximum age 0, OTP codes not reusable within their window.
- **Level 2 counts only if this sign-in asked for it.** `acr` `mfa` or `2` is level 2 and is authoritative; `amr` without `otp` is logged, not refused.
- **The age:** the session's `step_up_at` is the time of the callback that received the level-2 token. Admin routes answer 403 `step-up-required` when it is missing or older than `AUTH_MFA_MAX_AGE_S` (default: the session maximum; may be lower, never higher). The console then signs in again with `step_up=1`.
- **Route declarations:** routes declare `auth`; the registry refuses a platform route without `mfa: true`, and a tenant route whose capability only a tenant admin holds at that level (derived from the role map) without `mfa: true`.

## Options considered

### API-driven step-up after sign-in, with the API's own clock (chosen)

- Pros: works with roles in PostgreSQL; one OTP per session by default; every admin route is guarded by a startup check.
- Cons: a second redirect for tenant admins at sign-in; the step-up logic lives in the API.

### MFA for every user (`minimum.acr.value` on the client)

- Pros: Keycloak enforces it alone.
- Cons: every operator and viewer needs an authenticator app.
- Why rejected: M0/M1 decision 5, step-up by role.

### Mirroring an "MFA required" flag into Keycloak

- Pros: Keycloak's conditional flow would work.
- Cons: a second copy of roles that can drift from PostgreSQL.
- Why rejected: one source of authorization.

### Asking only when an admin route is first used

- Pros: an admin who only looks is never asked.
- Cons: the redirect loses what the person typed; a step-up in the middle of any action.
- Why rejected: step-up right after sign-in, with the per-route check as the guarantee.

### `auth_time` as the factor's age, or a 12-hour default

- Pros: no state of our own; one OTP per working day.
- Cons: `auth_time` does not move on a step-up; 12 hours is longer than the 10-hour session, so it never applies.
- Why rejected: the API records the callback time, and the default is once per session.

## Consequences

**Positive**

- No admin action without a second factor typed in this sign-in, enforced per route and at startup.
- Keycloak cannot hand out level 2 from an old session: every sign-in carries `prompt=login`, enforced by the `auth_time` check.

**Negative / costs we accept**

- Tenant admins see Keycloak twice at sign-in (password, then OTP).
- A grant that becomes admin mid-session needs a fresh sign-in with the second factor.
- A person without the grant who chooses "Sign in to the platform" is asked to set up an authenticator before being refused.

**Follow-up work**

- F-31: the rule for which roles get `CONFIGURE_TOTP` on invitation.
- F-40: identity-provider sign-in, where the second factor may come from the customer's provider.

## Revisit when

- Operators need MFA (a customer or regulation asks).
- Keycloak changes how level-of-authentication flows or `acr_values` behave (the end-to-end tests sign in twice with `acr_values=mfa` and expect the OTP both times).
- Passkeys replace OTP codes.

## Note from F-31 (2026-12-17)

F-31 split the capabilities per action. Tenant-level actions on users and sites (`users.invite`, `users.grant`, `users.suspend`, `users.remove`, `sites.create`, `sites.delete`) are admin-only and their routes declare the second factor. Site-level actions (`sites.edit`, `users.invite_basic`, `users.grant_basic`) need no second factor for anyone: they are limited to operator, analyst and viewer on one named site ([`docs/designs/F-31-users-roles-sites.md`](../designs/F-31-users-roles-sites.md), §1).

## References

- CLAUDE.md §3 (`keycloak`: MFA required for admins), design document Table 8 (User identity)
- [`docs/designs/F-04-keycloak-login.md`](../designs/F-04-keycloak-login.md), §3 and the phase-1 spike notes
- [`docs/designs/RFC-m1-identity-tenancy.md`](../designs/RFC-m1-identity-tenancy.md), decisions 5 and 6
- ADR-0026, ADR-0031, ADR-0036, ADR-0039
