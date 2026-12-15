# ADR-0036: Keycloak realm configuration applied by an idempotent provisioning script

- **Status:** Accepted
- **Date:** 2026-12-14
- **Decision log:** D-36 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-04 ([`docs/designs/F-04-keycloak-login.md`](../designs/F-04-keycloak-login.md), Technical Plan §7); the decision was taken in the M0/M1 brainstorm (decisions 6 and 11 in [`docs/designs/RFC-m1-identity-tenancy.md`](../designs/RFC-m1-identity-tenancy.md)). F-29 runs it from `humanagi install` and `upgrade`.

## Context

Before F-04 the dev realm came from `--import-realm` with a JSON file. Keycloak imports a realm only when it does not exist, so later changes never reach an existing install, and a file holds secrets and lifetimes that must be templated. Constraints:

- Every install type (shared cloud, dedicated, self-hosted, air-gapped) must reach the same realm configuration on install and on every upgrade.
- Keycloak 26's bootstrap admin is meant to be temporary.
- Settings shared with the API (session lifetimes) must have one source.
- Operators may change things in Keycloak's admin console; the platform must know what it owns.

## Decision

A TypeScript script (`services/api/src/keycloak/realm/`), run by the one-shot container `realm-provision` on every `pnpm dev`, later on every `humanagi install` and `upgrade`, writes the full representation of every object it owns on every run.

- **Its credential:** on the first run it signs in with Keycloak's bootstrap admin, creates the master-realm client `humanagi-realm-admin` (secret `KEYCLOAK_REALM_ADMIN_CLIENT_SECRET`, the `kc-admin-api` client scope), grants it `create-realm` and, once the realm exists, every role of master's `humanagi-realm` client except `impersonation`: `view-realm`, `view-identity-providers`, `manage-organizations`, `manage-identity-providers`, `create-client`, `manage-users`, `query-realms`, `view-authorization`, `query-clients`, `query-users`, `manage-events`, `manage-realm`, `view-organizations`, `view-events`, `view-users`, `view-clients`, `manage-authorization`, `manage-clients`, `query-organizations`, `query-groups`. It checks the client works, then deletes the bootstrap admin. Later runs use only the client.
- **What it owns:**
  - the realm `humanagi` (organizations, TLS required, login theme, brute-force detection, password policy, SSO lifetimes from the API's `AUTH_SESSION_*` settings, events kept 400 days, security headers with the login pages' CSP, the OTP policy, the user profile, default roles without account access, the account console disabled);
  - the clients `humanagi-console`, `humanagi-provisioner` and, only with `KEYCLOAK_TEST_CLIENT=1` (dev and CI), `humanagi-test`;
  - the organization and AMR mappers;
  - the step-up browser flow `humanagi-browser-v1` (ADR-0032).

  Everything else in the realm is left alone.
- **Rules:**
  - Owned objects are written in full on every run, so a manual change to one is overwritten and two runs leave the same state.
  - There is no diff engine, drift mode or state tracking.
  - `humanagi-test` is removed by name when the flag is off.
  - A flow change is a new flow version: create it, bind it, delete the old one.
  - Exit codes: 0 applied, 2 could not run, 3 an old seed realm found (nothing written).
- **Retired:** `--import-realm`, the realm file and its seed passwords.

## Options considered

### Our own idempotent script with a dedicated admin client (chosen)

- Pros: runs on every upgrade; configuration in the same language and repository as the API; lifetimes from one source; the bootstrap admin is used once.
- Cons: the script must name every owned object; a Keycloak Admin API change can break it (the realm integration test runs it twice).

### `--import-realm` with a realm file

- Pros: built into Keycloak.
- Cons: imports only a missing realm; secrets and lifetimes templated into JSON.
- Why rejected: upgrades never reach existing installs.

### keycloak-config-cli

- Pros: a maintained declarative importer with optional state tracking.
- Cons: a Java image to pin, sign and track in the SBOM; a second configuration language; whole-realm import.
- Why rejected: decision 11, our own script without a diff engine.

### The bootstrap admin on every run

- Pros: no extra client.
- Cons: the most powerful credential in use on every start; Keycloak treats it as temporary.
- Why rejected: a narrower client after the first run.

## Consequences

**Positive**

- Every install converges to the same realm on install and upgrade.
- The bootstrap admin does not outlive the first run.
- Lifetimes and the login pages' CSP are set in code reviewed with the API.

**Negative / costs we accept**

- Changes made in Keycloak's admin console to owned objects are lost on the next run; the README says so.
- The realm-admin client keeps wide rights on the realm; its secret is only in the `realm-provision` container's environment.
- If the client is lost, `kc.sh bootstrap-admin service` creates a new temporary admin by hand.

**Follow-up work**

- F-29: run it from `humanagi install` and `upgrade`, and generate its secrets.
- F-40: identity providers per tenant, owned by a later version of the script.

## Revisit when

- Keycloak's Admin API or level-of-authentication flows change incompatibly.
- Owned configuration grows so much that a declarative tool with state tracking pays off.

## Note from F-31 (2026-12-17)

The realm script now also makes the user-profile `email` attribute editable by admins only, so people cannot change their own email (F-31 decision 19), and declares `humanagi.code_set_at` (admins only), the creation time of the code the invitee module set, which tells an unused account from a used one ([`docs/designs/F-31-users-roles-sites.md`](../designs/F-31-users-roles-sites.md)).

## References

- [`docs/designs/F-04-keycloak-login.md`](../designs/F-04-keycloak-login.md), §7 and the phase-2 build notes
- [`docs/designs/RFC-m1-identity-tenancy.md`](../designs/RFC-m1-identity-tenancy.md), decisions 6 and 11
- ADR-0013, ADR-0026, ADR-0032
