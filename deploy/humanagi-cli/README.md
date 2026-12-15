# humanagi CLI

The `humanagi` install, upgrade, backup, restore, status and logs tool (CLAUDE.md §18). Built in backlog item F-29.

## Tenants and their email domains (F-31)

Until F-29 builds the tool, the provisioning commands run through `pnpm` on a dev stack (`pnpm tenant:create`, `pnpm tenant:set-email-domains`).

- `tenant:create --name <n> --alias <a> --admin-email <e> --admin-first-name <f> --admin-last-name <l> --email-domains <d,…>` creates a tenant and prints the first admin's sign-in link and one-time code. The first admin's email must be in one of the domains.
- `tenant:set-email-domains --alias <a> --email-domains <d,…>` replaces a tenant's email domains. Tenants created before F-31 have none, so their invitations of new people are refused until this command has run.

**List only domains the customer owns.** Anyone with an address in a listed domain can be invited as a new account, by any tenant admin or site manager of that tenant. A shared domain (a public mail provider) lets an inviter set up an account for someone else's address there. Domains are lower-cased and converted to their ASCII form; subdomains do not match. Both commands record the change in the platform audit chain.
