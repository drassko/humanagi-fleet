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
- Until F-04 adds Keycloak login, a dev build answers `GET /v1/me` from synthetic personas (`src/dev/fixtures/synthetic/personas.ts`). The Signed out page lists them; the avatar menu has "Dev persona…". Dev builds also show preview pages for Sites, Users and roles, and Tenants (`src/dev/preview-features.ts`). None of `src/dev/` reaches a production build: the build fails if it does.

## Adding a feature page

A page and its nav item come from one descriptor (`src/shell/feature.ts`):

1. If the page needs a new capability, add it to `@humanagi/shared/access` (`packages/shared/src/access/capabilities.ts`) and to the role-to-capability map there. The API checks permissions with the same functions.
2. Add the descriptor to `productionFeatures` in `src/features.ts`: `id`, `path`, `capability`, `nav` (label, Lucide icon, group, order) and `load`, a dynamic import of the page, so the page is its own chunk.
3. Update the pinned list in `src/features.test.ts`.

If the page had a preview in `src/dev/preview-features.ts`, move its descriptor and keep its id, path, capability and nav.

## The two gates

- **Registration:** a feature exists only once its descriptor is in `productionFeatures`. Production registers none in F-02.
- **Capability:** a nav item whose capability the person lacks is hidden, and its route answers Not found. This gate is for the interface only: the API enforces access (row-level security, with API role checks as a second layer).

## Checks

| Command (in `apps/console`) | What it runs |
| --- | --- |
| `pnpm test` | Unit tests in Node (settings, `me` loading, retry schedule, registry, personas, budget script) |
| `pnpm test:components` | Component tests in Chromium (Shell, router, states) |
| `pnpm build && pnpm check:budget` | Production build, then the bundle budget (`bundle-budget.json`: gzip at level 6 and raw) |
| `pnpm test:e2e` | The `shell` project: every error and access state, keyboard paths and the theme, on `vite preview`, with axe in both themes |
| `pnpm test:image` | The `image` project, against a running Nginx image (see below) |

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
