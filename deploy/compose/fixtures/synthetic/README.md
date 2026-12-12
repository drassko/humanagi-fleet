# Synthetic fixtures — not real data

Everything in this folder is invented for local development and tests (fixture policy, CLAUDE.md §5.2).

- `realm-dev.json` — Keycloak dev realm `humanagi` with Organizations enabled, two organizations (`tenant-a`, `tenant-b`) and one user in each (`alice@tenant-a.example`, `bob@tenant-b.example`). Passwords are not stored here: Keycloak fills `${SEED_PASSWORD_TENANT_A}` and `${SEED_PASSWORD_TENANT_B}` from `deploy/compose/.env` at import.

**Signing in as a seed user.** Alice and Bob belong to realm `humanagi`, not to `master`. The admin console at `https://localhost:8443/auth/admin/` signs you in to `master`, so it answers "user not found" for them. Use the `humanagi` account console instead: `https://localhost:8443/auth/realms/humanagi/account/`, with the user's email as username and `SEED_PASSWORD_TENANT_A` or `SEED_PASSWORD_TENANT_B` from `deploy/compose/.env`.

The realm is imported only when it does not exist yet (`--import-realm` skips an existing realm). After changing this file or the seed passwords, reset the dev data with `pnpm dev:down -v` and run `pnpm dev` again.
