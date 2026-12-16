# ADR-0033: Invitations: a link without a secret plus a Keycloak temporary password as the one-time code

- **Status:** Accepted
- **Date:** 2026-12-17
- **Decision log:** D-33 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-31 ([`docs/designs/F-31-users-roles-sites.md`](../designs/F-31-users-roles-sites.md)); the decision was taken in the M0/M1 brainstorm (decisions 3, 8 and 13 in [`docs/designs/RFC-m1-identity-tenancy.md`](../designs/RFC-m1-identity-tenancy.md)); the mechanism part below was written in F-04. F-39 reuses the invitation mechanism for a new tenant's first admin.
- **Amended by:** ADR-0040 (the platform's first-admin invitations; see the note below)

## Context

M1 has no application email. A tenant admin must be able to add people from the console, and a site manager must be able to add the operators, analysts and viewers of their own sites, without the platform operator. The same person may belong to several tenants, all in one Keycloak realm (ADR-0026); an account one tenant creates must never become another tenant's way into that person's sign-in. The API must not hold the provisioning secret (ADR-0034).

## Decision

**An invitation is a link that carries no secret plus a one-time code, shown once to the person who invites, who sends the two by different channels.** The code is a Keycloak temporary password. The invited membership waits as `invited` and becomes `active` at the person's first sign-in to the tenant that creates a session (after the second factor where one is needed).

- **One expiry, on the membership:** `invited_until`, 7 days. After it, the sign-in is refused with `invitation_expired`; the repair step makes the expired code stop working in Keycloak within one interval (6 hours by default) and deletes the invitation 30 days after it expired. This replaces F-04's "one expiry per code, on the person" for invitations; `persons.code_expires_at` stays for the bootstrap commands.
- **Codes only for unused accounts owned by the tenant.** An account is owned by a tenant when it is tagged for it (`humanagi.provisioned_for`) and in no other organization; it is unused while its only password is the temporary one the invitee module set (its creation time is recorded in `humanagi.code_set_at`, which only that step writes, and `UPDATE_PASSWORD` is pending). A password set by anyone else makes the account used for good. Inviting again or reissuing a used account renews the expiry and sets no code ("ask them to sign in with their password"); a forgotten password is the platform operator's `person:reset-credentials`. No console credential reset.
- **Invite again equals reissue;** a retry with the same invitation ID resumes the same invitation. **Cancel** is removing the `invited` membership; it also deletes an unused account the tenant created.
- **Existing accounts** (a person who already has an account, perhaps in another tenant) are invited by tenant admins only, without a code; they sign in with their existing credentials. This tells the tenant admin that the email has an account, which is accepted.
- **Email domains per tenant:** an invitation creates a new account only for an email in the tenant's domains (lower-cased, IDNA, exact; no subdomains), set by the platform operator (`tenant:create --email-domains`, `tenant:set-email-domains`). People cannot change their own email (the realm makes it admin-editable only), so an account cannot move into another tenant's domain.
- **Site-manager delegation, narrowed:** site managers invite, grant, revoke and reissue only operator, analyst and viewer, only on one named site they manage, and invite only new accounts within the tenant's domains or existing members of the tenant. Everything else is the tenant admin's and needs the second factor.
- **Authenticator setup for tenant-admin invitees only:** their code adds `CONFIGURE_TOTP`, and the link asks for the second factor at once (`step_up=1`).
- **Replaces RFC problem 6's "enter the code to accept":** signing in with the code is the acceptance.

## Options considered

### Option A — link plus a Keycloak temporary password, accepted at sign-in (chosen)

- Pros: no email in M1; Keycloak's own password change and authenticator setup; one sign-in completes the invitation.
- Cons: the inviter sees the code; a leaked code works until the invitation expires plus one repair interval.

### Option B — our own invitation table and redemption page

- Pros: our own expiry and redemption rules.
- Cons: a second credential system beside Keycloak; another page with its own attack surface.
- Why rejected: Keycloak already does the password change and the second factor.

### Option C — Keycloak's email invitations

- Pros: no code to hand over.
- Cons: needs an SMTP relay and email from the platform, which M1 does not have.
- Why rejected: not available in M1.

### Option D — codes for used accounts too (a console reset)

- Pros: one path for every invitee; a forgotten password fixed by the inviter.
- Cons: it would let a compromised `api`, or an inviter, take over a sign-in a person uses.
- Why rejected: codes only for unused accounts (F-31 review, S7).

## Consequences

**Positive**

- Tenants onboard their own people; the API never holds the provisioning secret (the broker does, ADR-0034).
- No account a person uses can be given a code by a tenant.

**Negative / costs we accept**

- An inviter can set up an unused address inside the tenant's own domains (for example a colleague's); mitigated by showing the inviter and "joined with a code", and by a confirmation before granting `tenant_admin` to such a person. F-40 must never link a sign-in-provider identity to a broker-created account by email.
- A tenant whose domain list includes a shared domain (a public mail provider) allows squatting on that domain; the platform operator decides when setting the list.
- A site manager learns that an email has an account (`invite-needs-admin`).

**Follow-up work**

- F-39 reuses the mechanism for a new tenant's first admin.
- F-40 (sign-in providers): the three obligations recorded in the backlog.

## Revisit when

- Application email arrives (a phase 2 SMTP relay): invitations by email could replace the handed-over code.
- A customer needs invitations without email domains (for example contractors on many domains).

## Amended by ADR-0040 (2026-12-16)

F-39 ([`docs/designs/F-39-super-admin-create-tenant.md`](../designs/F-39-super-admin-create-tenant.md), decisions D2 and D4) extends this record to the super admin's platform action:

- **The first admin is invited.** A new tenant's first admin, created from the command line or the console, gets an `invited` membership with the same 7-day expiry. Their first sign-in activates it.
- **Existing accounts.** The super admin's create and first-admin re-invite accept an existing account without a code, as a tenant admin's invitation does. A new account must still be inside the tenant's email domains.
- **The re-invite is limited.** The super admin may invite a tenant admin only while the tenant has no active tenant admin; after that, the tenant's own admins invite.
- **The "unused" rule, widened.** An account that carries the platform's tag, has no password and has no identity-provider link also counts as unused. This covers an account whose code step failed. It gets a code on a resumed run or a re-invite, and the repair step may discard it once its invitation expires.

## References

- Architecture Design Document, "Tenancy, identity and roles"
- [`docs/designs/F-31-users-roles-sites.md`](../designs/F-31-users-roles-sites.md)

## Mechanism part, written in F-04 (2026-12-14)

F-04's bootstrap commands needed the credential step before F-31, so its mechanism is built and recorded here; F-31 writes the rest of this ADR (invitations, existing accounts, site-manager delegation) and accepts it.

- **One credential step** (`services/api/src/provision/credential.ts`), shared by `platform:create-super-admin`, `tenant:create` and `person:reset-credentials`: a one-time code of 20 characters from an unambiguous alphabet (no 0, O, 1, l, I), meeting the password policy, set as a Keycloak temporary password with the required actions `UPDATE_PASSWORD` and `CONFIGURE_TOTP`, returned once and printed only to the operator's terminal.
- **The link carries no secret:** `<PUBLIC_ORIGIN>/v1/auth/login?intent=platform&login_hint=<email>&step_up=1` for a super admin, `…?intent=tenant&org=<alias>&login_hint=<email>&step_up=1` for a tenant admin, `intent=auto` after a reset of a non-platform person.
- **One expiry per code, on the person** (`persons.code_expires_at`, `AUTH_CODE_TTL_S`, default 72 hours), set by every command that issues a code. A one-time code is a temporary password, so any sign-in with it must pass Keycloak's password change; a callback while the column is set is therefore the sign-in that used the code. Within the expiry the column is cleared at that callback, whatever its outcome; after it, the sign-in is refused (`code_expired`) until `person:reset-credentials` issues a new code. Memberships and the platform grant are created `active`. F-31 adds a per-membership invitation expiry only if its invitations without a code need one.
