# @humanagi/console

The HumanAGI Fleet console: a React + TypeScript single-page app (Vite, TanStack Router and Query), built only from `@humanagi/design-system` (CLAUDE.md §20, D-07, D-38). The design is [`docs/designs/F-02-console-shell.md`](../../docs/designs/F-02-console-shell.md).

In production, the `nginx` image (`deploy/compose/nginx/Dockerfile`) contains the console's build. It serves the files with the SPA fallback, compression, caching rules and the security headers, on the same origin as `/auth/` and `/v1/`.

## Running it in dev

```bash
pnpm dev          # from the repository root: the whole stack, then https://localhost:8443/
pnpm dev:logs     # follow the logs
pnpm dev:down     # stop the stack
```

- The console runs in the `console-dev` container: Vite, behind the dev Nginx over TLS 1.3, with hot reload over `wss:`. Its source folders (`src`, `public`, and `src` of `packages/design-system` and `packages/shared`) are mounted read-only, so edits reload at once.
- After editing `index.html` or `vite.config.ts`: `docker compose restart console-dev` (in `deploy/compose`, with both Compose files).
- After a dependency change: `docker compose up -d --build console-dev`.
- If file changes are missed on macOS, set `CHOKIDAR_USEPOLLING=true` in `deploy/compose/.env` and restart `console-dev`.
- Dev builds also show preview pages for Sites, Users and roles, and Tenants (`src/dev/preview-features.ts`). None of `src/dev/` reaches a production build: the build fails if it does.

## Signing in

A dev build signs in through Keycloak, as production does (F-04, [`docs/designs/F-04-keycloak-login.md`](../../docs/designs/F-04-keycloak-login.md)). Create the people with the bootstrap commands, from the repository root:

```bash
pnpm platform:create-super-admin --email you@example.test --first-name Ana --last-name Admin
pnpm tenant:create --name "Plant A" --alias plant-a \
  --admin-email admin@plant-a.example.test --admin-first-name Tara --admin-last-name Admin
pnpm person:reset-credentials --email admin@plant-a.example.test   # a new one-time code
```

Each command prints a sign-in link and a one-time code. Open the link, sign in with the code, set up an authenticator app (Keycloak shows the secret under "Unable to scan?") and choose a password. The code works for 72 hours.

- With no session the console shows Signed out, with "Sign in" for the tab's tenant (or the platform) and "Sign in to the platform". It never redirects by itself; after a sign-in in one tab, the other tabs reload.
- A refused sign-in lands on `/no-access?reason=<code>`, with one sentence per reason (`src/shell/states/states.tsx`).
- Every API call goes through `apiFetch` (`src/shell/api.ts`), which sends `X-HF-Context`, reloads the tab on `session-changed` and signs in again with the second factor on `step-up-required`.
- Component and `shell` tests answer `/v1/me` from the shared personas (`@humanagi/shared/access/fixtures`).

## Adding a feature page

A page and its nav item come from one descriptor (`src/shell/feature.ts`):

1. If the page needs a new capability, add it to `@humanagi/shared/access` (`packages/shared/src/access/capabilities.ts`) and to the role-to-capability map there. The API checks permissions with the same functions.
2. Add the descriptor to `productionFeatures` in `src/features.ts`: `id`, `path`, `capability`, `nav` (label, Lucide icon, group, order) and `load`, a dynamic import of the page, so the page is its own chunk.
3. Update the pinned list in `src/features.test.ts`.

If the page had a preview in `src/dev/preview-features.ts`, move its descriptor and keep its id, path, capability and nav.

## Sites and Users (F-31)

`src/pages/sites/` and `src/pages/users/` are the first production pages. They call the API through `src/pages/people-api.ts` (on `apiFetch`); a `forbidden` answer refreshes `/v1/me` (`refreshOnForbidden`), so the navigation follows grants that shrank. The invitation code is shown once in a `SecretField` and lives only in the dialog's state; a Retry after a 503 keeps the invitation ID. Page tests stub `fetch` with `src/test/fake-api.ts`; the shell's end-to-end tests stub the routes with `e2e/support/people.ts`; `e2e/auth/onboarding.spec.ts` is the journey on the dev stack and records no trace, because codes pass through it.

## The two gates

- **Registration:** a feature exists only once its descriptor is in `productionFeatures`. Production registers none in F-02.
- **Capability:** a nav item whose capability the person lacks is hidden, and its route answers Not found. This gate is for the interface only: the API enforces access (row-level security, with API role checks as a second layer).

## Checks

| Command (in `apps/console`) | What it runs |
| --- | --- |
| `pnpm test` | Unit tests in Node (settings, `me` loading, retry schedule, registry, TOTP, budget script) |
| `pnpm test:components` | Component tests in Chromium (Shell, router, states, `apiFetch`, the cross-tab sign-in) |
| `pnpm build && pnpm check:budget` | Production build, then the bundle budget (`bundle-budget.json`: gzip at level 6 and raw) |
| `pnpm test:e2e` | The `shell` project: every error and access state, keyboard paths and the theme, on `vite preview`, with axe in both themes |
| `pnpm test:image` | The `image` project, against a running Nginx image (see below) |
| `pnpm test:stack` | The `auth` project: real sign-ins against the running dev stack (`pnpm dev` first; locally add `STACK_TRUST_ANY_CERT=1`). Its global setup runs the bootstrap commands with run-unique emails, so it reruns on the same stack |

`pnpm test:e2e` at the repository root runs the design system's story and component tests, then the console's component and `shell` tests.

To run the image tests locally:

```bash
# from the repository root
docker build -f deploy/compose/nginx/Dockerfile --target runtime -t humanagi/nginx:dev .
bash deploy/compose/scripts/dev-certs.sh
docker run -d --name console-image -p 127.0.0.1:8453:443 -e HTTPS_PORT=8453 \
  -v "$PWD/deploy/compose/certs/nginx:/etc/humanagi/tls:ro" humanagi/nginx:dev

cd apps/console
BASE_URL=https://localhost:8453 \
NODE_EXTRA_CA_CERTS="$PWD/../../deploy/compose/dev-ca/ca.pem" \
IMAGE_TRUST_ANY_CERT=1 pnpm test:image

docker rm -f console-image
```

`IMAGE_TRUST_ANY_CERT=1` is for local runs only, because Chromium on macOS does not read the NSS database. In CI, the `console-image` job adds the dev CA to that database, and the browser verifies TLS. The first-load results are written to `test-results/first-load.json`.
