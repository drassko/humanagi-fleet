# humanagi CLI

The `humanagi` install, upgrade, backup, restore, status and logs tool (CLAUDE.md §18). Built in backlog item F-29.

## Tenants and their email domains (F-31, F-39)

Until F-29 builds the tool, the provisioning commands run through `pnpm` on a dev stack (`pnpm tenant:create`, `pnpm tenant:set-email-domains`).

- `tenant:create --name <n> --alias <a> --admin-email <e> --admin-first-name <f> --admin-last-name <l> --email-domains <d,…>` creates a tenant and invites its first admin for 7 days. It prints the sign-in link and the one-time code; their first sign-in activates the membership. A new account's email must be in one of the domains. An admin who already has an account is invited without a code, and signs in with their own password (F-39).
  - Run again with the same name, alias and domains, it finishes a tenant still being set up, and issues a new code.
  - It refuses an alias that belongs to a tenant already set up (`tenant-exists`), other domains for a tenant being set up (`domains-differ`), and a domain another tenant lists (`domain-taken`): a domain belongs to one tenant.
  - The console's Tenants page does the same for a super admin, and can re-invite a tenant's first admin until someone has signed in.
- `tenant:set-email-domains --alias <a> --email-domains <d,…>` replaces a tenant's email domains. Tenants created before F-31 have none, so their invitations of new people are refused until this command has run.

**List only domains the customer owns.** Anyone with an address in a listed domain can be invited as a new account, by any tenant admin or site manager of that tenant. A shared domain (a public mail provider) lets an inviter set up an account for someone else's address there. Domains are lower-cased and converted to their ASCII form; subdomains do not match. Both commands record the change in the platform audit chain.

## Locked-out tenant admins (F-39)

A tenant admin who has lost their password or authenticator is reset on the host: `person:reset-credentials --email <e>` ends their sessions, replaces both, and prints a new code. Neither the console nor another super admin can do this.

## New setting (F-39)

`PROVISIONER_DB_PASSWORD` is the provisioning broker's database password (`humanagi_provisioner`). `humanagi install` (F-29) must generate it with the other credentials; on a dev stack, `pnpm dev` adds it to `.env`.
