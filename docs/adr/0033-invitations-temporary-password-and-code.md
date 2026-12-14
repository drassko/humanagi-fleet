# ADR-0033: Invitations: a link without a secret plus a Keycloak temporary password as the one-time code

- **Status:** Reserved
- **Date:** 2026-12-13
- **Decision log:** D-33 (added when accepted)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-31 (F-39 reuses it); the mechanism part below was written in F-04

This number is reserved. The decision was taken in the M0/M1 brainstorm (decisions 3, 8 and 13 in `docs/designs/RFC-m1-identity-tenancy.md`) and is written up here, from `template.md`, by the owning backlog item's design. Also records site-manager delegation rules.

## Mechanism part, written in F-04 (2026-12-14)

F-04's bootstrap commands needed the credential step before F-31, so its mechanism is built and recorded here; F-31 writes the rest of this ADR (invitations, existing accounts, site-manager delegation) and accepts it.

- **One credential step** (`services/api/src/provision/credential.ts`), shared by `platform:create-super-admin`, `tenant:create` and `person:reset-credentials`: a one-time code of 20 characters from an unambiguous alphabet (no 0, O, 1, l, I), meeting the password policy, set as a Keycloak temporary password with the required actions `UPDATE_PASSWORD` and `CONFIGURE_TOTP`, returned once and printed only to the operator's terminal.
- **The link carries no secret:** `<PUBLIC_ORIGIN>/v1/auth/login?intent=platform&login_hint=<email>&step_up=1` for a super admin, `…?intent=tenant&org=<alias>&login_hint=<email>&step_up=1` for a tenant admin, `intent=auto` after a reset of a non-platform person.
- **One expiry per code, on the person** (`persons.code_expires_at`, `AUTH_CODE_TTL_S`, default 72 hours), set by every command that issues a code. A one-time code is a temporary password, so any sign-in with it must pass Keycloak's password change; a callback while the column is set is therefore the sign-in that used the code. Within the expiry the column is cleared at that callback, whatever its outcome; after it, the sign-in is refused (`code_expired`) until `person:reset-credentials` issues a new code. Memberships and the platform grant are created `active`. F-31 adds a per-membership invitation expiry only if its invitations without a code need one.
