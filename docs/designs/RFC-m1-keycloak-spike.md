# Spike: Keycloak 26.8.2 for M1 (organizations, MFA, invitations, provisioning)

Date: 2026-12-13
Status: working document (evidence for open decisions; not a design)

## Environment

- Image `quay.io/keycloak/keycloak:26.8.2`, `start-dev` (H2 in-memory DB, HTTP on 127.0.0.1:18080), throwaway container `kc-spike`, removed at the end.
- Realm `spike`, `organizationsEnabled: true`, organizations `tenant-a` and `tenant-b` (one domain each), users created with the Admin API.
- Clients: `spike-test` (confidential, direct grants, test only), `humanagi-console` (public, standard flow, PKCE S256, redirect `http://localhost/cb`), `humanagi-api` (audience target only), several `prov-*` service-account clients for Q3.
- Browser flows were driven with Python `urllib` + a cookie jar (equivalent to curl + cookie jar). Keycloak sets its cookies `Secure` even on plain HTTP; the harness had to send them anyway (a real browser does this on 127.0.0.1). TOTP computed with a local RFC 6238 implementation.
- Server features observed (serverinfo): `ORGANIZATION`, `STEP_UP_AUTHENTICATION`, `ADMIN_FINE_GRAINED_AUTHZ_V2`, `RECOVERY_CODES`, `PASSKEYS`, `LOGIN_V2`, `LOGIN_FAILURES_V2` enabled by default; FGAP v1 deprecated/disabled.

Not tested: production mode, TLS/hostname config, PostgreSQL backend, clustering, an SMTP server, identity-provider brokering (so MANAGED members were not produced), WebAuthn/passkeys, recovery codes, token exchange, the admin console UI, and performance.

## Summary

| Q | Question | Verdict | Confidence | Implication for the design |
| --- | --- | --- | --- | --- |
| Q1 | `organization` claim shape | Default: array of aliases. With mapper option `addOrganizationId` (+ `addOrganizationAttributes`) it becomes an object keyed by alias with `id` and attributes. Two-org user + plain `organization` scope: no claim with direct grant, org picker in the browser. `organization:<alias>` and `organization:*` work | High | API reads the object form and uses `id`; console must request `organization:<alias>` (or plain `organization` with picker); a token without the claim is rejected |
| Q2 | Audience | Audience mapper adds `humanagi-api` to `aud` (alongside `account`) | High | API checks `aud` contains `humanagi-api` and `azp` |
| Q3 | Least-privilege admin | `manage-users` + `manage-organizations` is sufficient for all listed calls; `manage-realm` not needed. Client also needs the `kc-admin-api` client scope or every call is 401. FGAP v2 is on by default and has an Organizations resource type (view/manage) | High | Provisioner SA = `manage-users`, `manage-organizations` + `kc-admin-api` scope |
| Q4 | Invitation by temporary password | Works: direct grant refused ("Account is not fully set up"), browser flow shows Update password (and Mobile Authenticator Setup), then issues a code. No built-in expiry of temporary passwords; `createdDate` on the credential is usable. `login_hint` honoured (username step skipped). Password policy applies to admin-set temporary passwords | High | Invitation = admin-set temporary password + required actions; expiry enforced by our API via `createdDate` |
| Q5 | Step-up / MFA | `acr` present by default. AMR mapper exists; needs authenticator reference config to emit values. LoA flow + `acr.loa.map` works: `acr_values=mfa` (or `2`, or `claims`) forces OTP; step-up within SSO prompts only OTP; user without OTP is sent to OTP setup. Client `minimum.acr.value` forces MFA for everyone on that client | High | MFA for admins can be enforced by the API checking `acr`/`amr` and triggering step-up |
| Q6 | MANAGED vs UNMANAGED | API-added members are always UNMANAGED; no API way to make MANAGED. Removing an UNMANAGED member or deleting an org keeps the user (and their other memberships) | High (UNMANAGED); MANAGED behaviour not tested | Use UNMANAGED; one Keycloak user can be in several tenants; we delete users ourselves |
| Q7 | Org selection at login | Yes: login is identity-first when organizations are enabled; with scope `organization` a two-org user sees "Select an organization to proceed:" after the username step; token then has only the chosen org. `organization:<alias>` switches tenant silently within the SSO session | High | Console can offer tenant switching via `organization:<alias>` without re-login |
| Q8 | Brute force / password policy | Off by default; enabled via realm settings; lockout confirmed (generic error, no enumeration); unlock via Admin API | High | Enable in realm provisioning; set policy |
| Q9 | Events | User and admin events enabled via `/events/config`, listed via `/events` and `/admin-events`; LOGIN, UPDATE_PASSWORD, UPDATE_TOTP (plus UPDATE_CREDENTIAL) observed | High | Usable as a feed into our audit log; Keycloak's own store is not hash-chained |

## Q1 Organization claim shape

What I did: password grant on `spike-test` for `alice` (tenant-a) and `bob` (tenant-a + tenant-b) with several scopes; then enabled mapper options and repeated; also browser + PKCE on `humanagi-console` (see Q7).

The realm's built-in optional client scope `organization` has mapper `oidc-organization-membership-mapper` (claim `organization`, multivalued, access + ID token). Mapper options in 26.8.2: `addOrganizationId`, `addOrganizationAttributes`, `addOrganizationDomain` (all default false). There is also an `Organization Group Membership` mapper.

Observed, default mapper (access token `organization`):

```text
alice  openid                         <absent>
alice  openid organization            ["tenant-a"]
alice  openid organization:tenant-a   ["tenant-a"]
alice  openid organization:tenant-b   <absent>   (not a member; no error, scope silently dropped)
alice  openid organization:*          ["tenant-a"]
bob    openid organization            <absent>   (two orgs, direct grant: no claim, no error)
bob    openid organization:tenant-a   ["tenant-a"]
bob    openid organization:tenant-b   ["tenant-b"]
bob    openid organization:*          ["tenant-b","tenant-a"]
```

With `addOrganizationId=true` and `addOrganizationAttributes=true` (tenant-a has attribute `tenant_uuid`):

```json
"organization": {
  "tenant-a": { "tenant_uuid": ["00000000-aaaa-0000-0000-000000000001"], "id": "96847da6-…-fb0a851c66ad" }
}
```

`organization:*` for bob gives both keys. `addOrganizationDomain=true` produced no domain entry, even after marking the domain verified (not investigated further).

Verdict: the claim can carry the organization ID; enabling `addOrganizationId` turns the claim from an array into an object keyed by alias. For a two-org user with plain `organization`, direct grant returns no claim; the browser flow asks the user to pick one (Q7). Requesting an org the user is not in silently omits the claim (also in the browser flow) — the API must treat "no claim" as "no tenant" and reject.

Caveats: mapper config is realm-wide (the shared `organization` scope); changing the shape later breaks API parsing, so fix it in F-03. `organization:*` puts every membership in one token; do not use it for tenant scoping.

## Q2 Audience

Created client `humanagi-api` and a client scope `humanagi-api-audience` with an `oidc-audience-mapper` (`included.client.audience=humanagi-api`, access token only), assigned as a default scope to both clients.

```json
"aud": ["humanagi-api", "account"], "azp": "spike-test", "typ": "Bearer", "acr": "1", "scope": "openid organization email profile"
```

ID token `aud` stays the client ID. Same for `humanagi-console` via PKCE (`aud: ["humanagi-api","account"]`, `azp: humanagi-console`).

Verdict: works. Caveat: `account` comes from the default `roles` scope (default realm roles include `account` client roles); it can be removed by trimming default roles/scopes but is harmless if the API checks for `humanagi-api`.

## Q3 Least-privilege admin (tenant provisioning)

What I did: for each role set, created a fresh confidential service-account client, assigned `realm-management` client roles, got a client-credentials token and ran: create org, search org by alias (`?search=<alias>&exact=true`), list orgs, get org by id, create user with temporary password + required actions, reset-password (temporary), add existing user as member, list members, list a user's orgs, remove member, delete user, delete org.

First finding: with no `kc-admin-api` client scope on the client, every Admin API call returned **401** (even with `manage-users`). The token needs the admin API audience (`aud` contains `…/admin/realms/spike`), added by the realm's `kc-admin-api` client scope (mapper `oidc-admin-api-audience-mapper`). After assigning it as a default scope:

| Roles | Org create/get/search/list | Create user, reset pw, delete user | Add / remove member | List members / user's orgs | Delete org |
| --- | --- | --- | --- | --- | --- |
| none | 403 | 403 | 403 | 403 | 403 |
| view-users, manage-users | 403 | 201/204/204 | 403 / 403 | 403 | 403 |
| + view-realm | 403 | ok | 403 | 403 | 403 |
| view-users, manage-users, manage-realm | ok | ok | ok | ok | ok |
| manage-realm only | ok | 403 | 403 | 403 | ok |
| manage-organizations only | ok | 403 | 403 | 403 | ok |
| view-users, manage-users, view-organizations | create 403, read ok | ok | 403 | ok | 403 |
| manage-organizations, view-users | ok | — | 403 / — | ok | ok |
| **manage-users, manage-organizations** | ok | ok | ok | ok | ok |

`realm-management` in 26.8.2 has `manage-organizations`, `view-organizations`, `query-organizations`. No organization operation needs `manage-realm` once `manage-organizations` is granted. Adding a member needs both `manage-organizations` and `manage-users`.

Escalation probes with `manage-users`+`manage-organizations`: assigning `realm-admin` to a user → 403; assigning realm role `offline_access` (which the SA itself holds via default roles) → 204; impersonation → 403; list clients → 403.

FGAP v2: feature `ADMIN_FINE_GRAINED_AUTHZ_V2` is enabled by default; per realm `adminPermissionsEnabled` (default false). When enabled, the `admin-permissions` client exposes resource types Clients, Groups, **Organizations (view, manage)**, Roles, Users. Not exercised further (no policies written).

Verdict: minimal set = `manage-users` + `manage-organizations` (+ `kc-admin-api` scope on the client). Caveats: `manage-users` covers all users in the realm (all tenants); `manage-organizations` covers all orgs. Narrowing per tenant would need FGAP v2 policies — untested and probably not needed for a single platform provisioning SA.

## Q4 Invitation via temporary password

Setup: realm policy `length(14) and notUsername and passwordHistory(3)`. Users `carol` (credential `temporary: true`, required action UPDATE_PASSWORD) and `dave` (UPDATE_PASSWORD + CONFIGURE_TOTP), both members of tenant-a.

(a) Direct grant with the temporary password:

```text
400 {"error":"invalid_grant","error_description":"Account is not fully set up"}
```
(event `LOGIN_ERROR error="resolve_required_actions"`).

(b) Browser flow, PKCE S256, `login_hint=<user>`, scope `openid organization`, public client:

```text
carol: GET /auth -> "Sign in to your account" (password field only; username fixed from login_hint)
       POST temp pw -> "Update password"
       POST short new pw -> "Update password", error "Invalid password: minimum length 14."
       POST valid pw -> 302 http://localhost/cb?state=…&session_state=…&iss=…&code=<redacted>
       code exchange 200; AT: aud [humanagi-api, account], azp humanagi-console, acr "1", organization {tenant-a:{id…}}
dave:  POST temp pw -> "Mobile Authenticator Setup" (form fields totp, totpSecret, mode, userLabel, logout-sessions;
       base32 secret shown in mode=manual)
       POST TOTP code -> "Update password" -> POST new pw -> 302 …/cb?code=<redacted>; exchange 200, acr "1"
```

After completion `requiredActions: []`; credentials `password` (new createdDate), `otp` (userLabel `spike-device`), `password-history`.

(c) Expiry: the credential representation has only `id`, `type`, `createdDate`, `credentialData` (hash algorithm argon2), optional `userLabel`. There is **no `temporary` flag and no expiry** stored; "temporary" is expressed only as the UPDATE_PASSWORD required action. No realm setting expires a temporary password (`actionTokenGeneratedByAdminLifespan`=43200 s applies to email action links, which need SMTP). Policies `forceExpiredPasswordChange`/`passwordAge` exist but force a change rather than block login. Verdict: expiry must be enforced outside Keycloak — e.g. our API (or a job) checks `requiredActions` contains UPDATE_PASSWORD and password `createdDate` older than the invite TTL, then disables the user or resets the password. `createdDate` is suitable (ms epoch, set on create and on `reset-password`); user `createdTimestamp` is also available.

(d) `login_hint` is honoured and goes further than prefill: with organizations enabled the login is identity-first, and `login_hint` skips the username step entirely (password page shown directly).

(e) Yes: admin-set temporary passwords are checked against the policy: `invalidPasswordMinLengthMessage` (create and reset-password) and `invalidPasswordNotUsernameMessage` (400).

Caveats: the temporary password must reach the invitee out of band (we have no SMTP); anyone with it can complete setup until we expire it. Generated passwords must satisfy the policy.

## Q5 Step-up / MFA

Default tokens carry `acr` ("1" fresh login; default `acr` client scope). A mapper `oidc-amr-mapper` ("Authentication Method Reference (AMR)") exists in 26.8.2; added to the `acr` scope it emitted `amr: []` until each authenticator execution got a config with `default.reference.value` (`pwd` for Username Password Form, `otp` for OTP Form); then `amr` was populated.

Configuration: copied `browser` to `browser-stepup`; in its `forms` subflow replaced the password form and Conditional 2FA with two CONDITIONAL subflows: `Condition - Level of Authentication` (level 1, max age 36000) + Username Password Form; level 2 + OTP Form. Realm attribute `acr.loa.map = {"pwd":1,"mfa":2}`; realm `browserFlow = browser-stepup`.

Results (user `dave` has TOTP unless noted):

```text
A no acr_values                 steps username,password       acr "pwd" amr ["pwd"]
B acr_values=mfa                username,password,otp         acr "mfa" amr ["pwd","otp"]
C acr_values=2 (raw level)      username,password,otp         acr "2"   amr ["pwd","otp"]
D claims={"id_token":{"acr":{"essential":true,"values":["mfa"]}}}  username,password,otp  acr "mfa"
E level-1 login, then acr_values=mfa in same SSO session -> only the OTP page; acr "mfa"
  then a new request without acr_values -> silent, acr "mfa" (level kept within max age)
F wrong OTP -> "Invalid authenticator code."
G carol (no OTP), acr_values=mfa -> sent to "Mobile Authenticator Setup" (forced enrolment)
H carol no acr_values -> password only, acr "pwd"
Client attr default.acr.values=mfa -> OTP without acr_values; explicit acr_values=pwd overrides it
Client attr minimum.acr.value=mfa  -> OTP even when acr_values=pwd is requested
```

Verdict: step-up works and is visible in `acr` and `amr`. Keycloak cannot know who is an admin (roles live in PostgreSQL), so "MFA required for admins" can be done by: the API requiring `acr=mfa` (and a recent `auth_time`) on admin-capable sessions and answering with a step-up error, the console then re-authorizing with `acr_values=mfa` (OTP prompt only; users without OTP are forced to enrol). Alternative: MFA for everyone via `minimum.acr.value` on the console client.

Caveats: the custom flow **removes** the default "OTP if configured" behaviour (dave got password-only at level 1). The AMR reference config was accepted via the Admin API even though `configurable` was false; recheck after upgrades. Fast repeated failures tripped brute-force temporary lockout during testing (quick-login check, Q8). Clearing client attributes needs an empty string; omitting the key in a PUT left the old value in place.

## Q6 MANAGED vs UNMANAGED membership

- All members added via `POST /organizations/{id}/members` (body = user ID) are `membershipType: UNMANAGED`. A body `{"id":…, "membershipType":"MANAGED"}` → 404. `?membershipType=MANAGED` filter works (empty). No Admin API path to create a MANAGED member was found; per Keycloak docs MANAGED members come from an identity provider linked to the organization (not tested here: no IdP).
- Remove UNMANAGED member → 204; user still exists (200).
- Delete organization `tenant-c` with members `bob` and `hank` → 204; both users still exist; bob keeps tenant-a and tenant-b.
- Invitations: `POST …/members/invite-existing-user` and `…/invite-user` exist but return `500 {"errorMessage":"Failed to send invite email"}` without SMTP; `GET …/invitations` exists (empty).

Verdict: use UNMANAGED. One Keycloak user can belong to several orgs (integrator case works; deleting one tenant does not touch the user's other tenants). Our platform must delete users itself when a person leaves all tenants. Caveat: MANAGED deletion semantics (docs say managed users are removed with the membership/org) not verified.

## Q7 Organization selection at login

Browser flow on `humanagi-console` for `bob`:

```text
scope "openid organization": username page -> "Select an organization to proceed:" [TENANT-A] [TENANT-B]
   (form field kc.org) -> password -> token organization {"tenant-b":{…}} only
scope "openid organization:*": no picker; both orgs in token
scope "openid": no picker; no claim
scope "openid organization:tenant-a": no picker; tenant-a only
Same SSO session, new request "openid organization" -> picker again;
   "openid organization:tenant-a" -> silent, token for tenant-a (no password)
refresh_token grant keeps the chosen org
```

The default `browser` flow in an organizations-enabled realm contains an `Organization` subflow with "Organization Identity-First Login", so login is identity-first by default (username first, then password).

Verdict: yes, the picker appears; the token contains only the chosen org. Tenant switching can be done by the console requesting `organization:<alias>` (silent inside SSO). Caveat: the picker shows org names, not aliases; our console's own tenant switcher is likely better UX.

## Q8 Brute force / password policy

Defaults in a new realm: `bruteForceProtected: false`, `failureFactor: 30`, `waitIncrementSeconds: 60`, `maxFailureWaitSeconds: 900`, `maxDeltaTimeSeconds: 43200`, `quickLoginCheckMilliSeconds: 1000`, `minimumQuickLoginWaitSeconds: 60`, `permanentLockout: false`, `maxTemporaryLockouts: 0`, `bruteForceStrategy: MULTIPLE`, `passwordPolicy: null`. OTP policy defaults: TOTP, HmacSHA1, 6 digits, 30 s.

Enabled with realm PUT (`bruteForceProtected: true`, `failureFactor: 5`). 5 wrong passwords for alice, then the correct one → `400 invalid_grant "Invalid user credentials"` (same message as a wrong password). `GET /attack-detection/brute-force/users/{id}` → `disabled: true, numFailures: 5, numTemporaryLockouts: 1`; `DELETE` unlocks; login then 200. OTP failures also count (`numSecondaryAuthFailures`), and failures < 1 s apart trigger a 60 s lock. Event `USER_DISABLED_BY_TEMPORARY_LOCKOUT` recorded. Password policy providers available include length, notUsername, notEmail, passwordHistory, passwordBlacklist, regexPattern, upperCase/lowerCase/digits/specialChars, maxLength, passwordAge, forceExpiredPasswordChange, maxAuthAge, hashAlgorithm. Default hashing observed: argon2 (id).

Verdict: available and off by default; must be set during realm provisioning.

## Q9 Events

`PUT /admin/realms/spike/events/config` with `eventsEnabled`, `adminEventsEnabled`, `adminEventsDetailsEnabled`, `eventsExpiration` and `enabledEventTypes` → 204. Listing:

```text
GET /events?max=500 -> LOGIN_ERROR 49, CODE_TO_TOKEN 23, LOGIN 23, UPDATE_CREDENTIAL 3, UPDATE_PASSWORD 2,
                       USER_DISABLED_BY_TEMPORARY_LOCKOUT 1, UPDATE_TOTP 1
GET /events?type=UPDATE_TOTP  -> clientId humanagi-console, details.credential_type "otp", custom_required_action "CONFIGURE_TOTP"
GET /admin-events -> e.g. CREATE ORGANIZATION_MEMBERSHIP (resourcePath organizations/<id>/members, authDetails clientId/userId/ip),
                     CREATE/DELETE USER, DELETE ORGANIZATION, UPDATE REALM, AUTH_EXECUTION…
```

Each credential change emits both the legacy type (UPDATE_PASSWORD / UPDATE_TOTP) and UPDATE_CREDENTIAL. Events contain user IDs, usernames and IP addresses (personal data). Verdict: works; Keycloak's event store is not append-only/hash-chained, so for rule 16 we would copy relevant events into our audit log.

## Implications for the open decisions

- **MFA approach.** Keycloak cannot know who is an admin. Recommended: LoA-based browser flow (`pwd`=1, `mfa`=2) with AMR references; the API requires `acr=mfa` with recent `auth_time` for admin roles from PostgreSQL and returns a step-up error; the console re-authorizes with `acr_values=mfa` (OTP only within SSO; forced enrolment when missing). Simpler alternative: `minimum.acr.value=mfa` on the console client (MFA for everyone). Either way the custom flow replaces the default conditional OTP.
- **Invitation mechanism (no SMTP).** Admin-set temporary password (policy-compliant, generated) + required actions UPDATE_PASSWORD (and CONFIGURE_TOTP for admins), delivered out of band, with `login_hint` link. Expiry is ours: compare password credential `createdDate` with the invite TTL while UPDATE_PASSWORD is still pending, then disable/reset. Keycloak's own invite endpoints need SMTP.
- **Tenant provisioning admin roles.** One service-account client with `realm-management` roles `manage-users` + `manage-organizations` and the `kc-admin-api` client scope (otherwise 401). No `manage-realm`. Realm-level setup (flows, policies, events, mappers) is a separate install-time step with a stronger credential.
- **F-03 tenant key (org ID vs alias).** Enable `addOrganizationId` on the membership mapper; the claim becomes `{alias: {id, …attributes}}`. Key the tenant on the org `id` (immutable UUID), keep the alias for display/URLs. An org attribute (e.g. our tenant UUID) can also be emitted if we want our own ID in the token. Reject tokens with no `organization` claim or more than one entry.
- **Membership type.** UNMANAGED (the only type reachable via the Admin API). Users survive member removal and org deletion; multi-tenant users work. The platform owns user deletion.
- **Organization selection.** Request `organization:<alias>` from the console's own tenant switcher (silent within SSO); plain `organization` shows Keycloak's picker for multi-org users. Never use `organization:*` for API calls.
