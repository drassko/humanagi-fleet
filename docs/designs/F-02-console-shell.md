# F-02 Console shell

- **Author:** Dragan Stankovski
- **Status:** Approved (EGM review stages 5–9 resolved, 2026-12-14)
- **Date:** 2026-12-14
- **Backlog item:** F-02 (milestone M0; designed in the full workflow of CLAUDE.md §5.1: brainstorm, draft, multi-stage review)
- **Implements:** CLAUDE.md §20.5 (app shell and layout); [Architecture Design Document](../architecture/architecture-design.md) "Tenancy, identity and roles" (navigation by role); decisions D-07 ([ADR-0007](../adr/0007-console-react-vite.md)), D-13 ([ADR-0013](../adr/0013-identity-keycloak.md)) and D-14 ([ADR-0014](../adr/0014-multi-tenancy-row-level-security.md)); NFR-01 (CLAUDE.md §19: console first load under 3 s on the site LAN); rules 21–23 (CLAUDE.md §2: design tokens only; reserved status and severity colours; themes never mixed).
- **Background:** [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md) (M0/M1 brainstorm) and the F-02 brainstorm and review held with the author on 2026-12-13/14, whose decisions are recorded in this document.
- **References:** Rule numbers refer to [CLAUDE.md](../../CLAUDE.md) §2 and are glossed at first use. "The design system" is `packages/design-system`, built in F-01 ([`F-01-design-system.md`](F-01-design-system.md)); its contribution contract is [`docs/design-system/CONTRIBUTING.md`](../design-system/CONTRIBUTING.md). Internal references read "Technical Plan §n"; external ones name their document ("CLAUDE.md §n").

--------------------------------------------------------------------------------

## Overview

F-02 turns `apps/console` from a placeholder heading into the shell every later screen lives in. It delivers:

- the app frame: the design system's SideNav (collapsible 232 ↔ 64 px, stacking above the content on narrow screens) and TopBar with the avatar menu (theme, sign out);
- a theme switch, dark by default, applied to the whole page before the first paint, with no mixed-theme screens;
- one list of feature descriptors that produces each feature's route and nav item, with two gates: a feature appears only once it is registered (the registration gate), and a person sees it only if their grants allow it (the capability gate);
- the contract between console and API for "who am I and what may I do": the `GET /v1/me` response schema, the capability names, the role-to-capability map and the functions that evaluate grants, in a browser-safe part of `packages/shared` that F-04 and the API implement against;
- error and access states instead of raw errors: No access, Can't load (which retries by itself while the API is unreachable: network error, 502, 503, 504) and Signed out as full pages; Not found inside the shell; Something went wrong as a full page for an error in the shell itself and inside the shell for an error in a feature page, including a page whose code could not load (with Reload page);
- the console served from our own Nginx image with security headers — a Content Security Policy of `default-src 'self'` with no `'unsafe-inline'` and no hashes — and, in dev, a hot-reloading Vite server behind the dev Nginx, on the same origin and over TLS;
- CI checks on the shipped image — first load under 3 s on a defined LAN profile with `/v1/me` answered by the test (NFR-01), no reference to fonts, stylesheets or icons on another origin, no request to another origin and no Content Security Policy violation during the scripted flows — and on the production build: a bundle budget, and no dev-only module or TypeBox in the bundle.

F-02 logs nobody in. Until F-04, the console reads `/v1/me` from dev personas in dev builds, and tests answer `/v1/me` from synthetic fixtures. F-02 registers no feature pages in production: Sites and Users arrive in F-31, Tenants in F-39.

## Inherited decisions

| Decision | Permanent home | How F-02 uses it |
| --- | --- | --- |
| React + TypeScript SPA on Vite, static files served by Nginx | [ADR-0007](../adr/0007-console-react-vite.md) (D-07) | The console build and the Nginx image |
| Identity through Keycloak (OIDC); login arrives in F-04 | [ADR-0013](../adr/0013-identity-keycloak.md) (D-13) | F-02 defines the person and grant shape of `/v1/me` and a `signOut()` that F-04 replaces; it signs nobody in |
| Tenant on every record, enforced by row-level security | [ADR-0014](../adr/0014-multi-tenancy-row-level-security.md) (D-14) | The tenant arrives as `me.tenant`; F-02 reads no tenant data |
| Console components: shadcn/ui on Base UI, Tailwind on `hf-` names; the reserved status and severity colours appear only in the design system's `tones.ts` | [ADR-0038](../adr/0038-console-components-shadcn-tailwind.md) (D-38) | The shell is composed from design-system components only; the stacked SideNav mode follows the contribution contract |
| TLS 1.3 with certificate verification on every internal hop | [ADR-0030](../adr/0030-tls-on-internal-hops.md) (D-30) | The dev hop from Nginx to Vite uses TLS |
| Outbound access only by allow-list; `nginx` has no route out | [ADR-0028](../adr/0028-per-container-egress-allow-list.md) (D-28) | Nothing loads from outside the install; no Content Security Policy report endpoint outside |
| Image signing and digest pinning in F-29 | [ADR-0025](../adr/0025-monorepo-layout-and-tooling.md) (D-25), Decisions table row 2 and the Pinned images note | F-02 pins the Nginx base-image version; F-29 signs images and pins digests |
| Super admin limited to the platform (pending: ADR-0031 is reserved, written in F-04) | [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md) decision 7; [`docs/backlog.md`](../backlog.md) F-04; [ADR-0031](../adr/0031-platform-admin-path.md) when accepted | The capability map has a separate platform list. CLAUDE.md §6 still gives the super admin users and sites; F-04 narrows that row together with ADR-0031 |
| Role names `tenant_admin`, `site_manager`, `operator`, `analyst`, `viewer` | [`db/migrations/20261213000100_tenancy.sql`](../../db/migrations/20261213000100_tenancy.sql) (F-03, [ADR-0037](../adr/0037-database-roles-and-tenant-context.md)) | The role-to-capability map uses the same strings |
| Navigation and per-user settings read from `/v1/me`; settings in browser storage until F-04 moves them to the server | [`docs/backlog.md`](../backlog.md) F-02 and F-04 (RFC decision 15) | `/v1/me` schema; one versioned `localStorage` key |
| `GET /v1/me` returns capabilities from one role-to-capability map shared by API and console | [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md) (F-02 bullets); [`docs/backlog.md`](../backlog.md) F-02 | Refined here: `/v1/me` returns site-scoped grants, and both sides compute capabilities from them with the same shared functions and map (Technical Plan §1); the backlog and the RFC are updated to say so (Technical Plan §11) |
| No tenant switcher in M1; site selector, search and notifications only once they have a use | [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md) (F-02 bullets); [`docs/backlog.md`](../backlog.md) F-02 | The SideNav header slot and the TopBar centre stay empty |
| Items a role cannot use are hidden, not disabled | CLAUDE.md §6 and §20.5 | The capability gate hides nav items and answers Not found for their routes |

## The Problem

The console is where operators, site managers and administrators will spend their day, and every later screen (sites and users in M1, then fleet, live map, missions, alarms, reports) has to sit inside the same frame. Today there is no frame:

- **Nothing to put a screen in.** `apps/console` renders one heading. It has no router, no navigation, no theme handling and does not use the design-system package. Nginx answers `/` with a line of plain text.
- **No agreed answer to "who am I, what may I do".** The nav must hide what a role cannot use, and the API must refuse it. If the console and the API each keep their own idea of which role may do what, they drift, and people see menu items that fail or miss items they need. There is no capability vocabulary, no role-to-capability map and no `/v1/me` contract; `packages/shared` holds only a Node logger and cannot be imported by a browser.
- **No safe way to show failure.** Before F-04, and later when the API is down or a person has no access, the console would show a blank page or a raw error.
- **Nothing shows the console is fast and self-contained.** NFR-01 asks for a first load under 3 s on the site LAN, and air-gapped installs require that no font, stylesheet or icon loads from the internet (CUJ 5 of F-01). Neither has a test, a network profile or a budget.
- **No production serving setup.** Nginx is a stock image with a mounted config; nothing builds the console into an image, sets security headers, handles SPA fallback, compresses or caches hashed assets. The dev stack has no way to hot-reload the console behind the same origin as `/auth/` and `/v1/`.

Without F-02, F-31 and F-39 would each build their own frame, theme handling and access checks, and F-04 would have no defined `/v1/me` to implement.

## Goals

1.  **A shell built only from the design system.**
    - SideNav (232 px, collapsible to 64 px with the burger button; below 768 px it stacks above the content) and TopBar with the avatar menu: the Theme radio group (dark, light) and Sign out.
    - Page padding `space-6`; SideNav and content in a wrapping flex row (CLAUDE.md §20.5).
    - The SideNav header slot (tenant or site switcher) and the TopBar centre (search) stay empty in M1.
2.  **Theme and nav state, remembered in the browser.**
    - Dark by default; the person's choice applies to every page and is set on `<html>` before the first paint, so no page shows the wrong theme even briefly.
    - Theme and collapsed state are kept per browser in one versioned `localStorage` key until F-04 moves them to the server.
3.  **One registry, two gates.**
    - Every feature's nav item and route come from the same descriptor.
    - Registration gate: a feature exists only once its descriptor is added. Production registers none in F-02.
    - Capability gate: nav items whose capability the person lacks are hidden, and their routes answer Not found. The API enforces access (rule 8: PostgreSQL row-level security on every tenant table, with API role checks as a second layer; CLAUDE.md §6).
4.  **The access contract, shared.**
    - The `GET /v1/me` response schema, the capability names, the role-to-capability map (tenant roles with site scope, and the super admin's platform capabilities kept separate) and the grant-evaluation functions live in a browser-safe export of `packages/shared`.
    - F-04 implements `/v1/me` against this schema, and the API checks permissions with these functions.
5.  **Error and access states, usable by everyone.**
    - No access (no membership or no role grant), Can't load (request ID, Retry, and automatic retries while the API is unreachable: network error, 502, 503, 504), Something went wrong (any other error, including a page whose code could not load), Not found, and Signed out — each with a way out, never a blank page. Not found, and Something went wrong for an error in a feature page, draw inside the shell; the others are full pages without the SideNav.
    - The shell and every state work by keyboard alone, move focus to the page heading on a change, announce Can't load to screen readers, and pass axe in both themes (CLAUDE.md §20.9).
6.  **Same origin and TLS in dev as in production.**
    - Our own Nginx image contains the built console, the SPA fallback, compression, caching rules and the security headers.
    - In dev, a Vite server with hot reload sits behind the dev Nginx, on the same origin as `/auth/` and `/v1/`, with TLS on that hop. The differences in dev are listed in Technical Plan §8: Nginx runs the stock base image with its configuration mounted from the repository and a looser Content Security Policy for Vite.
    - When the API is unreachable, Nginx answers `/v1/` with a problem+json body carrying its request ID.
7.  **Checked in CI.**
    - On the shipped image (the `console-image` job):
      - First load under 3 s (NFR-01) on the LAN profile — 5 ms round trip, 100 Mbit/s, empty cache, Chrome CPU slowed 4× — median of 5 runs, with `/v1/me` answered by the test. In F-02 this measures the empty shell and sets the baseline; from F-31 on it measures a real page.
      - No Content Security Policy violation and no request to another origin while the scripted flows open the avatar menu, change theme, collapse and expand the nav and open Not found. F-31 adds a nav-tooltip hover to these flows, when the image has nav items (Risks & Mitigations).
      - The offline-asset check finds no reference to a font, stylesheet or icon on another origin in the image's files.
      - The security headers, compression, HTTP/2 and caching are exactly as specified (Technical Plan §7), and with the API absent `/v1/` answers the problem+json 503 that Can't load shows.
    - On the production build served by `vite preview` (the `node` job, `shell` project): every error and access state and the keyboard paths, with axe in both themes.
    - On the production build (the `node` job, which builds the same source with the same lockfile and settings as the image's `build` stage):
      - Bundle budget: first-load JavaScript ≤ 250 KiB gzip (800 KiB raw); each route chunk ≤ 100 KiB gzip (350 KiB raw), with named per-route overrides that state a reason; first-load CSS ≤ 50 KiB gzip (150 KiB raw); fonts excluded. Both the gzip and the raw limits are pass/fail.
      - No dev-only module and no TypeBox module in the bundle (the build fails).

## Non-Goals

- **Signing in.** Keycloak login, end-session, the real `/v1/me` endpoint, server-side settings and the theming of Keycloak's own pages are F-04's. F-02 defines the contract and a `signOut()` that F-04 replaces.
- **Feature pages.** Sites and Users (F-31) and Tenants (F-39). F-02 only shows dev-build previews: their nav entries and a placeholder page each.
- **A customer release.** A production build made before F-04 shows Can't load, because `/v1/me` does not exist yet. Releases begin with F-29.
- **Image signing, SBOM and digest pinning** (F-29, ADR-0025).
- **Tenant switcher, site selector, search, notifications** (deferred by the RFC and the backlog until they have a use).
- **Service worker, offline mode or pre-caching.**
- **Reporting Content Security Policy violations from customer installs.** `nginx` has no route out (ADR-0028); violations are caught in CI.

## Open Questions

None is open for F-02: every decision is in the Technical Plan or under Alternatives Considered.

### Deferred to F-04

F-02 provides the mechanism; F-04 decides:

- which login outcome shows No access (for example a person with no organization membership);
- how a 401 from `/v1/me` is handled (sign in again);
- whether one session can carry both platform and tenant authority (ADR-0031); until then a person with a platform role sees platform pages only (Technical Plan §1);
- `frame-ancestors`, if F-04's login ever needs a frame (it is a top-level redirect today);
- how Keycloak's own pages get the person's theme.

> **Answered, 2026-12-14 (F-04, [`F-04-keycloak-login.md`](F-04-keycloak-login.md)).** A refused sign-in shows No access with one sentence per reason code (`/no-access?reason=`, F-04 §2); a member with no grants still gets a session and No access from `/v1/me`. A 401 from `/v1/me` shows the signed-out view with "Sign in" for the tab's authority and "Sign in to the platform"; it does not redirect by itself (§10). Platform and tenant authority never share a session ([ADR-0031](../adr/0031-platform-admin-path.md), [ADR-0039](../adr/0039-console-session-backend-for-frontend.md)), so `accessState` keeps its rule and `/v1/me` never returns both. `frame-ancestors 'none'` stays: the sign-in is a top-level redirect and Keycloak's pages send the same header (§11). Keycloak's pages read the console's settings cache through `theme-init.js` and load the console's stylesheet from `/assets-stable/` (§11).

## Critical User Journeys (CUJs)

### CUJ 1: A tenant admin opens the console

- **Given**: a dev stack (`pnpm dev`) and the dev persona "tenant admin" selected; dark theme (default).
- **When**: they open `https://localhost:<port>/`.
- **Then**: the shell draws in dark with no light flash; the nav shows Sites and Users (dev previews) and no Tenants; `/` goes to Sites, whose preview page says Sites arrive in F-31. Opening `/tenants` directly shows Not found.

### CUJ 2: A site manager changes theme and collapses the nav

- **Given**: the shell open as the site manager persona, dark theme, nav expanded.
- **When**: they choose Light in the avatar menu's Theme group, collapse the nav with the burger button, then reload.
- **Then**: the page is light from the first paint after the reload, the nav is still collapsed (labels as tooltips), and no part of the screen stayed dark.

### CUJ 3: A person without access

- **Given**: the dev persona "no membership" (or a member with no role grant).
- **When**: they open the console.
- **Then**: they see No access with their name and email, the message to ask their administrator, and Sign out; no nav items and no raw error.

### CUJ 4: The API restarts

- **Given**: the `api` container is down (for example during `humanagi upgrade`).
- **When**: the console is loaded or reloaded, for example by a wall screen restarting.
- **Then**: Can't load shows what failed, the request ID from Nginx with a copy button, Retry now, and "Retrying in N s"; once `api` is back, the next automatic attempt succeeds and the console does a full page load, so the wall screen shows the shell on the newly deployed code without anyone touching it.

> **Note, 2026-12-14 (F-04, author decision, [ADR-0039](../adr/0039-console-session-backend-for-frontend.md)).** Since F-04 a session ends after 30 minutes without user activity (the console's periodic refresh does not count). A wall screen idle that long now lands on the signed-out view instead of coming back by itself after an API restart. The idle time is a setting (`AUTH_SESSION_IDLE_S`); a kiosk session type is a revisit trigger in ADR-0039.

### CUJ 5: A field engineer installs on an air-gapped host

- **Given**: the Nginx image from a release, a host with no internet route.
- **When**: a person opens the console.
- **Then**: every font, stylesheet, script and icon comes from the install. CI checks this two ways on every build: the offline-asset check finds no reference to a font, stylesheet or icon on another origin in the image's files, and the image tests record every request during the scripted flows and fail on any to another origin.

### CUJ 6: A later item adds a page

- **Given**: F-31 building Sites.
- **When**: it moves the Sites preview descriptor into the production list with a real page (same path, capability and nav entry).
- **Then**: Sites appears in production builds for people with the capability and stays hidden for others; the tests that pin the production feature list and check the capability gate are updated in the same PR; no shell code changes.

### CUJ 7: An upgrade changes the console

- **Given**: a browser with the console open, and a new image deployed.
- **When**: the person navigates to a page whose chunk changed name.
- **Then**: `index.html` is always revalidated (`Cache-Control: no-cache`), so the next load picks up the new version; a request for an old chunk that no longer exists returns 404 (not `index.html`), and the page shows "This page was updated or couldn't load." with Reload page, inside the shell, instead of breaking. A `/v1/me` answer with fields or roles the old console does not know still loads.

--------------------------------------------------------------------------------

## Technical Plan (Architecture)

### Parts and how they connect

```text
 Production (every install mode)                      Dev (pnpm dev)

 browser ──TLS 1.3, HTTP/2──▶ nginx                    browser ──TLS 1.3──▶ nginx (dev target:
   (humanagi/nginx image: console files + config)        stock base, config mounted from the repo)
     ├─ /         console files (gzip)              ├─ /       ──TLS 1.3──▶ console-dev
     ├─ /v1/   ──TLS──▶ api                                 │            (Vite, hot reload,
     │   └─ api unreachable → 503 problem+json              │             dev CA certificate)
     └─ /auth/ ──TLS──▶ keycloak                            ├─ /v1/   ──TLS──▶ api
                                                            └─ /auth/ ──TLS──▶ keycloak

 Console in the browser
   index.html ─▶ /theme-init.js (sets data-theme before paint)
              ─▶ entry chunk: providers → router (static route tree) → `_app` beforeLoad loads /v1/me
                                             │
            meSource ◀── production: fetch("/v1/me")
                     ◀── dev build only: the chosen dev persona
                     ◀── CI tests: Playwright page.route("/v1/me") answers a synthetic persona

   features.ts (production list, empty in F-02) ─┐
   src/dev/preview-features.ts (dev build only) ─┴▶ createAppRouter({ features, … })  (once)
                                                  ▶ navFor(features, me)        (on every me change)

   packages/shared/src/access/  (browser-safe)
     roles, capabilities, role → capability map
     on grants:          capabilitiesOf / canAnywhere / canTenantWide / canAtSite
     on platform roles:  platformCan
     on /v1/me:          parseMeClient (lenient, hand-written) / accessState — the console
   packages/shared/src/access-schema/  (server only)
     MeResponseSchema (strict, TypeBox) — the API
       ▲ used by the console (nav, route gates, fixtures)
       └ used by the API from F-04 on (/v1/me, endpoint checks)
```

### 1. The access contract in `packages/shared`

A new subpath export `@humanagi/shared/access` holds everything the console and the API must agree on. It imports nothing from Node (a lint rule forbids `node:*`, Node built-ins and `pino` in `packages/shared/src/access/**`), so both a browser bundle and the API can import it. The existing `"."` export (the logger) stays Node-only.

- **Capabilities.** Named `<area>.<verb>`, as string constants with a TypeScript union type. F-02 defines the M1 set; later items add theirs as additive entries (rule 18: within a version, contract changes are additive only):

  | Capability | Level | Granted to |
  | --- | --- | --- |
  | `sites.manage` | tenant and site | tenant admin at both levels; site manager at site level only (own sites) |
  | `users.manage` | tenant and site | tenant admin at both levels; site manager at site level only (own sites; F-31 defines which user actions it allows at site level) |
  | `tenants.manage` | platform | super admin |

  **Levels.** A tenant-level capability allows actions on the tenant as a whole (create a site, grant a role on all sites); a site-level capability allows actions at a site. A grant with `siteId: null` means "at every site, including future ones" — it widens where site-level capabilities apply but never adds tenant-level ones. So a site manager whose grant covers all sites may manage every site but may not create a site or grant tenant-wide roles (CLAUDE.md §6: "own sites"); the tenancy migration allows `site_id NULL` for every role and requires it for `tenant_admin`.

  Sources: CLAUDE.md §6 for the tenant roles; RFC decision 7 and backlog F-04 for the super admin's platform-only scope. F-31 adds finer capabilities where its rules need them (for example tenant-wide user actions that a site manager may not take), as additive entries. Operator, analyst and viewer hold no M1 capability; they see the shell with no pages until later items add theirs.
- **Role-to-capability map.** Each tenant role has two lists: tenant-level and site-level capabilities. Tenant roles use the database strings (`tenant_admin`, `site_manager`, `operator`, `analyst`, `viewer`, F-03). The super admin is not a tenant role. F-02 introduces the platform role identifier `super_admin`; a separate platform map gives it `tenants.manage`. (Corrected 2026-12-14, F-04: the role is not in the token; it is a grant held in PostgreSQL, `app.platform_grants`, and `/v1/me` reports it for a platform session ([ADR-0031](../adr/0031-platform-admin-path.md)).) Both maps are plain frozen data with a unit test per role.
- **Evaluation.** The tenant checks (`capabilitiesOf`, `canAnywhere`, `canTenantWide`, `canAtSite`) take grants, never the `/v1/me` response, so the API can call them with the grants it reads from the database. `platformCan` takes platform roles. `accessState(me)` and the client guard `parseMeClient` read the response and are for the console:

  | Function | Question | Who asks |
  | --- | --- | --- |
  | `capabilitiesOf(grants)` | which capabilities: `{ tenantLevel, allSites, bySite }` (an all-sites grant fills `allSites`, never `tenantLevel`) | the console (nav, tests) and the API |
  | `canAnywhere(grants, c)` | held at any level, anywhere? | the console only: show or hide |
  | `canTenantWide(grants, c)` | held at tenant level by one of the person's roles? | the API, for tenant-level actions: create a site, an "all sites" grant |
  | `canAtSite(grants, c, siteId)` | held at site level through a grant at this site or an all-sites grant? | the API, for site actions |
  | `platformCan(roles, c)` | held through a platform role? | both |
  | `accessState(me)` | `platform`, `tenant` or `none` | the console |

  A site manager of one site passes `canAnywhere` and `canAtSite` for that site and fails `canTenantWide`; a site manager on all sites passes `canAtSite` for every site and still fails `canTenantWide`. Unit tests pin both.
- **`MeResponse` schema** (TypeBox, like the API's schemas, so F-04 mounts the route on it and OpenAPI is generated from it):

  ```text
  MeResponse {
    person:   { id: uuid, name: string, email: string }
    platform: { roles: PlatformRole[] }
    tenant:   null | {
      id: uuid, name: string,
      grants: { role: TenantRole, siteId: uuid | null }[]     # null = all sites, including future ones
    }
  }
  ```

  `tenant` is the organization of the current session (one token, one organization); a later tenant switcher changes the session, not this schema. The console computes capabilities from `grants` with the shared functions. F-04 adds `settings` (theme, nav collapse) as an additive field.
- **Strict and lenient checks.** `MeResponseSchema` (TypeBox, strict: no unknown properties, roles as closed unions) lives in the server-only subpath `@humanagi/shared/access-schema` and is what the API validates its own answer against; `@humanagi/shared/access` imports no TypeBox. The console uses `parseMeClient(body)`, a hand-written guard in `@humanagi/shared/access`: unknown properties are ignored, role fields are read as strings, roles it does not know are dropped, and anything it cannot use (a missing `person`, a malformed grant) is rejected. It is hand-written because TypeBox 1.4.9 probes `new Function` before its first check (`system/environment/evaluate.mjs`), which raises a policy violation under `script-src 'self'` even when caught; TypeBox stays on the server. Two guards keep it there: the console's Vite build fails when any `typebox` module is in the output, and a console lint rule forbids importing `typebox` or `@humanagi/shared/access-schema` outside tests. A unit test runs every fixture that passes the strict schema through the guard. A console left open across an upgrade therefore keeps working when the API adds a field or a role (CUJ 7).
- **Access state.** `accessState(me)` returns `platform` when `me.platform.roles` is not empty, `tenant` when there is a tenant with at least one grant whose role the console knows (`parseMeClient` drops unknown roles), and `none` otherwise. A person with a platform role sees platform pages only; `me.tenant` is ignored for them until F-04 and ADR-0031 decide whether one session may carry both ([Deferred to F-04](#deferred-to-f-04)). The shell shows No access only for `none`.

### 2. Loading `/v1/me` and the full-page states

- **Source.** A `meSource` answers `/v1/me`. The production source calls `fetch("/v1/me")` and checks the body with `parseMeClient`. In a dev build only, `main.tsx` replaces it with the dev persona source (Technical Plan §6).
- **Cache.** TanStack Query holds `me` under the key `["me"]`: no automatic retry inside the query, no refetch on window focus, a refetch every 5 minutes that also runs while the tab is hidden (`refetchIntervalInBackground`, so a wall screen behind a screensaver still refreshes), so revoked grants reach a wall screen within 5 minutes. (Refreshing `me` on a 403 from a feature call is left to F-31, which adds the console's API helper: F-04's step-up MFA also answers 403, so a 403 does not always mean revoked grants.) A background refetch that fails keeps the last `me`. `me` is compared by value (TanStack Query's structural sharing); only a real change makes the shell call `router.invalidate()`, so every route's capability check runs again.
- **Route hierarchy.**
  - The root route does no loading; its `errorComponent` shows Something went wrong as a full page. The providers wrap `RouterProvider` in `main.tsx` inside a top-level React error boundary that also shows the full-page Something went wrong, so an error in a provider never leaves a blank page.
  - `/signed-out` is a direct child of the root, so it never loads `/v1/me`.
  - A pathless `_app` layout route under the root holds the `/v1/me` gate: its `beforeLoad`, its `pendingComponent`, the No access or Shell branch, and an `errorComponent` that shows Can't load for a `MeLoadError` and Something went wrong (full page) for any other error.
  - A pathless `_shell` layout route under `_app` renders the Shell. Its children are the landing route `/`, a splat route `$` and every feature route. `_shell`'s own `errorComponent` catches an error in the Shell itself and shows the full-page Something went wrong (a failed shell never draws its own error). Each child route has its own `errorComponent`, the in-shell Something went wrong, which TanStack Router renders in place of that route's page inside the Shell's outlet, so the SideNav stays.
  - In short, errors are caught in three ways: `_app`'s `errorComponent` for a failed `/v1/me` (Can't load); each `_shell` child route's `errorComponent` for an error in a page (in-shell Something went wrong); everything above a page — the Shell, `_app`, the root route, the providers — shows the full-page Something went wrong.
  - Not found inside the shell does not depend on the router's not-found routing: the splat route renders the in-shell Not found page for unknown paths, and the capability gate renders the same page itself (Technical Plan §3). The root has a full-page `notFoundComponent` as a fallback.
- **Load flow (per page load).**
  1. `_app`'s `pendingComponent` shows an empty `bg-hf-canvas` page, with "Loading…" after 300 ms; the TopBar is not drawn until `me` exists.
  2. `_app`'s `beforeLoad` awaits `ensureQueryData(["me"])` and puts `me` into the router context before any child route resolves, so a deep link never flashes Not found while `me` loads.
  3. `beforeLoad` rethrows a `MeLoadError`; `_app`'s `errorComponent` renders Can't load.
  4. In a dev build, the "no persona chosen" marker from the dev source becomes a redirect to `/signed-out`.
  5. Otherwise `_app` renders No access when `accessState(me) === "none"`, and `_shell` with the matched route when it is `platform` or `tenant`.
- **The states.** The full-page states — No access, Can't load, Signed out, and Something went wrong for an error in the Shell, `_app`, the root or a provider — use the console layout component `src/shell/states/FullPageState.tsx`: its own `<h1 tabIndex={-1}>`, body text, an optional `Notice`, up to three buttons and an optional `children` slot below them (the dev Signed out page puts the persona list there), all from design-system parts (`Icon`, `Button`, `Notice`). It does not use `EmptyState`, whose title is not a heading and which allows one action. Pages inside the shell — the landing page, the preview pages, Not found and the in-shell Something went wrong — render a page `<h1>` ("Start", "Sites", "Page not found", …). Where a page has no content and needs at most one action, an `EmptyState` sits below the heading; the in-shell Something went wrong renders its two actions itself with `Button`. A request ID is always shown through `Notice`'s `requestId` prop, which carries the design system's copy button, so the console needs no other copy component.

  | State | When | Shows | Way out |
  | --- | --- | --- | --- |
  | No access | `accessState(me) === "none"` | name and email from `me.person`; "You don't have access to HumanAGI Fleet yet. Ask your administrator to add you." | Sign out |
  | Can't load | a `MeLoadError`: `/v1/me` fails with a network error, a non-2xx status, or a body `parseMeClient` rejects | "Can't load your account"; the reason; the request ID; the countdown (see below) | Retry now, Sign out |
  | Something went wrong | any other error: a page fails to render, its code (a route chunk) fails to load — a chunk missing after an upgrade, or the server briefly unreachable — or a route's `beforeLoad` or loader throws | "Something went wrong on this page.", or for a chunk that failed to load "This page was updated or couldn't load."; the request ID when the error carries one | Reload page, Go to the landing page |
  | Not found | no registered route matches, or the person lacks the route's capability | "Page not found"; "This page doesn't exist or isn't available to you." | Go to the landing page |
  | Signed out | the `/signed-out` route | "You're signed out." | Sign in again (since F-04: "Sign in" and "Sign in to the platform"; see "Drift report") |

  Can't load in detail: the request ID comes from the `X-Request-Id` header or the problem+json `request_id` (the API's field name, F-03) and is shown through `Notice`'s `requestId` prop, in data style (Roboto Mono with tabular figures, CLAUDE.md §20.2) with a copy button; there is no request ID when no response arrived; the countdown "Retrying in N s" appears only for a network error, 502, 503 or 504.

  The full-page states are drawn without the SideNav (there is nothing to navigate). Not found, and Something went wrong for an error in a feature route, are drawn inside the shell: Not found by `FeaturePage` and the splat route, Something went wrong by each child route's own `errorComponent` (Technical Plan §2, Route hierarchy), so the nav stays usable.
- **Automatic retry.** For a network error, 502, 503 or 504, Can't load schedules its own next attempt every 10 s, ±20 % at random, for as long as the page is open. Retry now runs an attempt at once. Other errors (4xx, a body that fails the schema) wait for Retry now. When an attempt succeeds, the console does a full page load, so it starts on whatever code is now deployed. This is what brings a wall screen back after `humanagi upgrade` restarts the API (CUJ 4).
- **Sign out.** `signOut()` is one function in `src/shell/session.ts`. In F-02 it removes the cached `me`, clears the chosen persona in a dev build, and navigates to `/signed-out`. It never clears the settings key. "Sign in again" navigates to `/` with a full page load (dev: with no persona chosen, that leads back to the persona list). F-04 replaces the body with Keycloak's end-session redirect.
- **Accessibility.** On every navigation and every change between full-page states, focus moves to the page's `<h1>` (rendered with `tabIndex={-1}`); a background refetch of `me` never moves focus. Can't load's error message is an error-tone `Notice`, which already has `role="alert"`; it is re-rendered with the result of each retry, so each result is announced; the "Retrying in N s" countdown sits outside the Notice, so it is not read out every second. Every action is a real button or link.

### 3. Feature registry, routes and the two gates

- A feature descriptor (`src/shell/feature.ts`):

  ```text
  FeatureDescriptor {
    id:         string                      # "sites"
    path:       string                      # "/sites"
    capability: Capability | PlatformCapability
    nav:        { label: string, icon: LucideIcon, group: "main" | "admin", order: number }
    load:       () => Promise<{ default: ComponentType }>   # lazy page, its own chunk
  }
  ```

- `src/features.ts` exports `productionFeatures`, an empty array in F-02. F-31 and F-39 add their descriptors there.
- **Routes, built once.** `createAppRouter({ features, source, queryClient, devHooks, Shell })` (`src/shell/router.tsx`) builds the whole route tree once: root, `/signed-out`, `_app`, `_shell`, the landing and splat routes, and the feature routes from `buildFeatureRoutes(features, shellRoute)` (`src/shell/registry.tsx`), code-based with `createRoute`. `source`, `queryClient` and `devHooks` travel in the router context. Each feature route's component is `FeaturePage`, which runs the capability check and then renders the page through `React.lazy` around `descriptor.load` (not TanStack's `lazyRouteComponent`, which may reload the page by itself). A chunk that fails to load rejects the lazy import; the error reaches the route's in-shell `errorComponent`, which recognises a failed dynamic import and offers Reload page. Nothing reloads automatically, so nothing can loop. `buildFeatureRoutes` throws on a duplicate `id` or `path`, or a capability outside the shared vocabulary.
- **Nav, computed from `me`.** `navFor(features, me)` returns the SideNav `items` and `groups`: descriptors the person may see, in `nav.order` within each group, the main group before Admin; the Admin group's heading appears only when it has an item. The Shell calls it with the current `me`, so a persona switch or a refetched `me` updates the nav without rebuilding the router.
- **Registration gate:** a feature exists only if its descriptor is in the list given to `createAppRouter`.
- **Capability gate:** `navFor` leaves out items the person may not see. On a feature route, `FeaturePage` reads `me` from the router context and renders the in-shell Not found page instead of the feature when the console's check fails. The check is `platformCan` for a platform capability; for a tenant capability it is `canAnywhere` on the tenant grants, and a platform person always fails it, so a super admin opening a tenant page gets Not found. The API refuses the same requests; the console only hides. Unknown paths match the splat route, which renders the same page.
- **Router integration tests** (Vitest browser mode, `src/shell/router.test.tsx`): the real `createAppRouter` with injected test descriptors — a page the persona may not use, a page whose `load` rejects like a missing chunk, and a page that throws while rendering — plus a Shell that throws. They check that Not found, the chunk message and the in-shell Something went wrong render with the SideNav present, and that the Shell error renders the full page. These run in F-02, before any real feature page exists.
- **Landing page:** the page `/` resolves to. `/` redirects to the first nav item the person can use; with none, it shows the page headed "Start" with an EmptyState "No pages are available yet." inside the shell. An unknown path shows Not found.

### 4. The shell

- `src/shell/Shell.tsx` composes `SideNav` and `TopBar` from the design system:
  - SideNav `items` and `groups` from `navFor`; `currentId` from the matched route; `renderLink` renders TanStack Router's `<Link>`; the `header` slot stays empty (no tenant or site switcher in M1).
  - TopBar `user` from `me.person`; `start` holds the product name until a site selector exists — `start` is documented as the site selector's slot, so the item that adds the selector decides where the name goes and updates TopBar's guideline; `center` stays empty (no search in M1); `menuItems` are the TopBar's Theme radio group (Dark, Light) and Sign out, plus "Dev persona…" in a dev build.
  - Layout per CLAUDE.md §20.5: a wrapping flex row; page padding `space-6`; wide content scrolls inside its own box.
- **Narrow screens.** SideNav gains a stacked mode in the design system: below the `md` breakpoint (768 px) it takes the full width above the content, the burger button folds it to its header row, and labels stay visible. Below 768 px it starts folded on every load and folds again after a page is chosen; it does not read or write `navCollapsed`, which is the desktop rail's setting. This is a design-system change under the contribution contract: guideline `SideNav.md`, stories in both themes with a narrow viewport, keyboard tests and axe.
- **Providers** (`src/main.tsx`), inside the top-level error boundary: Base UI `CSPProvider` with `disableStyleElements` (Technical Plan §7), TanStack Query's `QueryClientProvider`, the theme provider, then `RouterProvider`.
- **Shell-ready mark.** After `me` has loaded and the shell, nav and the landing page's first content have rendered, the shell sets `performance.mark("hf:shell-ready")` once (in an effect, after the next animation frame). The first-load test reads it.

### 5. Theme and settings

- **One `localStorage` key**, `humanagi.settings.v1`, holds `{ "theme": "dark" | "light", "navCollapsed": boolean }`. Settings are per browser until F-04; the backlog's "per user" becomes true when F-04 stores them on the server and this key becomes their cache. Reads are wrapped in `try`/`catch`; any unknown value falls back to the default (dark, expanded).
- **`/theme-init.js`** (`apps/console/public/theme-init.js`, about 300 bytes, a plain script, not a module): loaded as a blocking `<script src>` in `<head>` before the stylesheet; reads the key and sets `data-theme` on `<html>`. It is an external same-origin file, so `script-src 'self'` allows it without a hash. The operating system's colour preference is ignored: dark is the default (CLAUDE.md §20.1).
- **`src/shell/settings.ts`** exports the key name and the read and write functions; the theme provider writes `data-theme` and the key together, so the whole page switches at once (rule 23: a screen is entirely dark or entirely light). A unit test checks that `theme-init.js` contains the same key string.

### 6. Dev-only code: personas, persona picker, preview features

> **Removed in F-04** (see "Drift report" at the end): the personas and the persona picker are gone, and every build loads `/v1/me` from the API. Only the preview features remain, and since F-39 that list is empty.

All dev-only code lives in `apps/console/src/dev/` and enters the app only through `if (import.meta.env.DEV) { await import("./dev/…") }` in `main.tsx`. `vite build` replaces `import.meta.env.DEV` with `false`, and Rollup drops the branch and the chunk.

- **Personas** (`src/dev/fixtures/synthetic/personas.ts`, with the synthetic-data header of CLAUDE.md §5.2): super admin; tenant admin (all sites); site manager (one site); operator; analyst; viewer; a person with two grants (site manager on one site, viewer on another); a member with no grants; a person with no membership. Each is a valid `MeResponse`. The Playwright tests and the unit tests import the same file.
- **Persona source and picker.** The chosen persona's id is kept in `localStorage` under `humanagi.dev.persona`. The avatar menu's "Dev persona…" opens a Dialog with a Select of personas; choosing one invalidates `me`. With no persona chosen (first start, after Sign out), the dev source returns the "no persona chosen" marker, `_app` redirects to `/signed-out`, and the dev build's Signed out page lists the personas.
- **Preview features** (`src/dev/preview-features.ts`): Sites (`/sites`, `sites.manage`, main group, icon `building-2`), Users (`/users`, `users.manage`, Admin group, icon `users`) and Tenants (`/tenants`, `tenants.manage`, Admin group, icon `landmark`), each page a page heading ("Sites", "Users", "Tenants") with an EmptyState naming the item that builds it ("Sites arrive in F-31"). F-31 and F-39 move each into `productionFeatures` with a real page, keeping its id, path, capability and nav entry.
- **Two guards keep it out of production** (the first also keeps TypeBox out, Technical Plan §1):
  - a Vite build plugin in `vite.config.ts` fails a production build that contains a module under `src/dev/` or from `typebox`;
  - a unit test pins `productionFeatures` to an empty list; F-31 changes it.

### 7. Serving: the Nginx image and its configuration

- **Image.** `deploy/compose/nginx/Dockerfile`, build context the repository root (like `services/api`), three stages:
  - `dev` (`nginx:1.30.9-alpine`, nothing added): used by the dev override, which mounts the configuration from the repository, so `pnpm dev` never builds the console in Docker;
  - `build` (`node:24.11.1-alpine`, pnpm 10.25 through corepack): `pnpm install --frozen-lockfile --filter "@humanagi/console..."`, then `pnpm --filter @humanagi/console build`, 
  - `runtime` (`nginx:1.30.9-alpine`, the default target): the built files to `/usr/share/nginx/html` (without `.vite/`), `default.conf.template` to `/etc/nginx/templates/`, and the two production includes to `/etc/nginx/humanagi/` (outside `conf.d/`, so Nginx does not load them on its own).
  - Compose builds it as `humanagi/nginx:dev` (like `humanagi/api:dev`); the dev override tags its `dev` target `humanagi/nginx-dev:dev`, so the two never share a tag; the `console-image` CI job and release builds build `runtime`. F-02 pins the base-image version; F-29 signs images and pins digests.
- **Configuration files** (`deploy/compose/nginx/`), each `include` with an absolute path:

  | File | In | Holds |
  | --- | --- | --- |
  | `default.conf.template` | image and dev mount | server blocks as today (port 80 redirect, TLS 1.3, `/healthz`, `/auth/`, `/v1/ready`, `/v1/`), plus `http2 on`, `include /etc/nginx/humanagi/console.conf;` in place of the placeholder `location /`, and the `@api_unavailable` location |
  | `includes/console.conf` | image | production console locations; each includes `console-headers.conf` |
  | `includes/console-headers.conf` | image | production security headers |
  | `includes/console-dev.conf` | dev mount, at `/etc/nginx/humanagi/console.conf` | the proxy to `console-dev`; includes `console-dev-headers.conf` |
  | `includes/console-dev-headers.conf` | dev mount, at `/etc/nginx/humanagi/console-dev-headers.conf` | dev security headers |

- **Production console locations:**
  - `= /index.html` and `= /theme-init.js`: `Cache-Control: no-cache`, `gzip on`;
  - `/assets/`: `gzip on`, `try_files $uri =404`, `Cache-Control: public, max-age=31536000, immutable`; a missing asset is a 404, never `index.html`;
  - `/`: `try_files $uri /index.html` (SPA fallback), `gzip on`.
  - Compression is on only in these console locations, with `gzip_comp_level 6` and `gzip_types` for JavaScript, CSS, SVG and JSON. `/auth/` (Keycloak's login pages carry per-session form tokens and reflect query input such as `login_hint`, the pattern the BREACH attack needs) and `/v1/` stay uncompressed; F-04 may compress `/v1/` with a recorded reason.
- **Production security headers** (`console-headers.conf`), each with `always`, included in every console location — an `add_header` inside a location drops the server's, so each location includes the whole set:

  | Header | Value |
  | --- | --- |
  | Content-Security-Policy | `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` |
  | X-Content-Type-Options | `nosniff` |
  | Referrer-Policy | `no-referrer` |
  | Permissions-Policy | `camera=(), microphone=(), geolocation=(), usb=(), serial=(), bluetooth=(), payment=()` |
  | Cross-Origin-Opener-Policy | `same-origin` |

  - **No HSTS in F-02.** HSTS is only safe once installs have certificates the platform issues and renews; F-29 adds it then (backlog line, item 68). The image sets `ENV NGINX_ENVSUBST_FILTER=^HTTPS_PORT$`, so the image run alone in CI substitutes exactly what Compose does.
  - **Other locations.** `/auth/` keeps Keycloak's own headers (F-04). `/v1/` responses carry the API's headers. `frame-ancestors 'none'` stays: F-04's login is a top-level redirect with PKCE, not a frame ([Deferred to F-04](#deferred-to-f-04)).
- **API unreachable.** `/v1/` gains `error_page 502 503 504 = @api_unavailable`; the named location answers `503` with `application/problem+json` (`type` `urn:humanagi:problem:api-unavailable`, `title`, `status`, `request_id` = `$request_id`, as the API's problems do) and the headers `X-Request-Id: $request_id` and `X-Content-Type-Options: nosniff`. Errors the API itself returns pass through unchanged.
- **Compression and HTTP/2.** Nginx compresses the console's files itself (level 6); the bundle budget computes gzip at the same level, so it measures what is served. `http2 on` lets the lazy chunks load in parallel.
- **Vite build settings:** `build.manifest: true` (for the budget check); `build.assetsInlineLimit: 0`, so no font or icon becomes a `data:` URL that `font-src 'self'` would block. A route chunk that fails to load — an old chunk after an upgrade, or Nginx restarting — shows the in-shell "This page was updated or couldn't load." with Reload page (Technical Plan §3); the console does not reload by itself (CUJ 7).
- **Content Security Policy and Base UI.** Base UI 1.9.0 renders `<style>` elements — for ScrollArea and for Select's list, to hide scrollbars — and has a pre-hydration `<script>` for server rendering (per its source, `utils/styles` and the ScrollArea and Select components, and its CSPProvider documentation). `style-src 'self'` and `script-src 'self'` block both. The console wraps the app in `CSPProvider disableStyleElements`; the rules those elements carried are copied into the design system's `src/styles/base-ui.css` (imported by `theme.css`), and Storybook's preview uses the same provider, so stories render as the console does. The console does not render on the server, so the pre-hydration script never runs. No hash and no `'unsafe-inline'`.
  - **Drift.** With style elements disabled, a Base UI upgrade that changes its rules would break the look without any policy violation. A design-system test renders Select and ScrollArea without `CSPProvider`, collects the `<style>` text Base UI injects, and fails when a rule is missing from `base-ui.css`. Base UI is pinned exactly in the catalog (1.9.0).
  - **What the CI test shows.** The image tests fail on any script or style violation during the scripted flows (Goal 7); they say nothing about flows they do not run.

### 8. Dev: Vite behind Nginx over TLS

- **`console-dev` service** in `docker-compose.dev.yml`: built from `apps/console/Dockerfile.dev` (the workspace install for `@humanagi/console...`), running Vite on port 5443. It mounts `apps/console/src`, `apps/console/public`, `packages/design-system/src` and `packages/shared/src` read-only, so edits hot-reload. It also mounts `apps/console/index.html` and `apps/console/vite.config.ts` read-only; a change to either needs `docker compose restart console-dev`, and a dependency change needs `docker compose up -d --build console-dev`. Its health check is `node apps/console/healthcheck.mjs`: a TLS 1.3 request to `localhost:5443` that verifies the certificate as `console-dev` against the dev CA (the image has no `curl`); it has `restart: unless-stopped`, and `wait-healthy.sh` waits for it. It is on the internal network only (no route out, ADR-0028).
- **Dev Nginx.** The dev override builds the `dev` target as `humanagi/nginx-dev:dev` and mounts `default.conf.template` and the two dev includes from the repository, so a configuration edit needs only `docker compose restart nginx`. `dev.sh` builds `nginx` and `console-dev` beside `api`.
- **TLS on the hop (ADR-0030).** `dev-certs.sh` issues a `console-dev` certificate from the dev CA; Vite's `server.https` uses it with `minVersion: "TLSv1.3"`. Dev Nginx proxies `/` to `https://$console_dev_upstream` with the template's `resolver`-plus-variable pattern (so Nginx starts while `console-dev` is still down), `proxy_ssl_verify on`, `proxy_ssl_trusted_certificate` the dev CA, `proxy_ssl_name console-dev`, `proxy_ssl_protocols TLSv1.3`, and the WebSocket upgrade headers for hot reload. Vite's `server.hmr` uses `clientPort` = the published HTTPS port and `protocol: "wss"`; `server.allowedHosts` lists `localhost` and `console-dev`.
- **Dev headers** (`console-dev-headers.conf`): the production policy with `script-src 'self' 'unsafe-inline'` (Vite's inline hot-reload preamble) and `style-src 'self' 'unsafe-inline'` (Vite injects CSS as `<style>` elements in dev); `connect-src 'self'`, which covers the same-origin `wss:` connection. A Vite nonce was considered and rejected: Nginx cannot add a per-response nonce to Vite's dev responses without rewriting them.
- **Isolation probes.** `check-isolation.sh` checks `console-dev` like `api`: no route out, refuses TLS 1.2, refuses plain HTTP, and Nginx reaches it with a verified certificate.

### 9. CI

- **`node` job** (existing): `pnpm test` stays Node-only and runs before the Chromium install, as today; after the install:
  - `pnpm --filter @humanagi/console build`, before `pnpm test:e2e`, which needs the built files;
  - the bundle budget check on `apps/console/dist` (`apps/console/scripts/check-bundle-budget.ts`, limits in `apps/console/bundle-budget.json`): first-load JavaScript is the entry chunk plus everything it imports statically (followed through the Vite manifest); each lazily loaded chunk is checked on its own, against the global limit or its named override; CSS likewise; sizes are gzip at level 6 (Node's `zlib`, as Nginx serves them) and raw; font files excluded. The output lists every chunk with both sizes;
  - `pnpm test:e2e`, which now also runs the browser component tests (the design system's drift test; the console's Shell, router and states) and the console's `shell` project: shell flows and the error and access states against `vite preview`, with axe.
- **New `console-image` job** (Ubuntu runner, 15-minute timeout, after `node` passes; the exact commands are in plan item 66):
  1. pnpm and Node set-up, `pnpm install`; Playwright's Chromium; `libnss3-tools` for `certutil`;
  2. `docker build` the Nginx image (`runtime`); generate a dev CA and an `nginx` certificate with `dev-certs.sh`;
  3. run the image alone on a user-defined Docker network, port `127.0.0.1:8443`, with the certificate mounted and `HTTPS_PORT` passed; `api` and `keycloak` are absent, so `/v1/` answers the problem+json 503, which the API-down test uses;
  4. create Chromium's NSS database and add the dev CA to it (`certutil -d sql:$HOME/.pki/nssdb`), so the browser verifies TLS as a customer's would;
  5. run the console's `image` project, and only it: headers and compression, Content Security Policy violations and requests to other origins during the scripted flows, first load, API down — each answering `/v1/me` through `page.route()` from the synthetic personas, except API down;
  6. copy the files out of the image (`docker cp`) and run the design system's offline-asset check on them (`check-offline-assets.ts <dir>`, which also scans `index.html` and the root files);
  7. upload the first-load results (per run: shell-ready, LCP, bytes) as a CI artifact.
- **`compose-stack` job** (existing): the same steps; `pnpm dev` now also builds the Nginx `dev` target and starts `console-dev`, and `check-isolation.sh` probes `console-dev`.

### 10. The first-load test (NFR-01)

- **Profile:** Chrome DevTools Protocol `Network.emulateNetworkConditions` with 5 ms latency and 100 Mbit/s (12,500,000 bytes/s) both ways; `Network.setCacheDisabled`; `Emulation.setCPUThrottlingRate` 4. Set before `page.goto`.
- **Run:** a new browser context per run (empty cache, no service worker); one warm-up run discarded (it warms Nginx and the disk, not the browser); then five measured runs as the tenant admin persona; the mark fires on the landing page (Start in F-02, Sites from F-31).
- **Measure:** from navigation start to the later of Largest Contentful Paint and `hf:shell-ready`. Pass when the median of the five is under 3,000 ms.
- `page.route()` answers `/v1/me` without network delay, which skips one 5 ms round trip of the 3,000 ms budget; this is noted in the test's output and in the uploaded results.
- In F-02 the production feature list is empty, so the test measures the shell alone and the build notes record it as the baseline; from F-31 on it measures a real page. After F-04, the test starts from an authenticated session and measures the console load, not the Keycloak redirect; F-04 adapts it.

### 11. Contract-first and documentation changes

- The `MeResponse` schema and the grant functions are the contract; F-04 mounts `GET /v1/me` on the strict schema and OpenAPI is generated from it then. F-02 adds no API route.
- `docs/backlog.md` F-02: the sentence "M1 registers Sites, Users and, for the super admin, Tenants" becomes "F-02 provides the registry; Sites and Users are registered by F-31 and Tenants by F-39 (dev builds show previews)"; F-31 and F-39 each gain "moves its preview descriptor into `productionFeatures`", and F-31 also "adds hovering a nav tooltip to the image CSP test" and "adds the console's API helper and decides, with F-04's step-up rules, whether a 403 refreshes `me`"; F-29 gains "adds HSTS to the console's headers once install certificates are provisioned and renewed, with a `max-age` chosen then"; F-04 gains the items listed under [Deferred to F-04](#deferred-to-f-04) and "API permission checks use the grant functions and the role-to-capability map in `@humanagi/shared/access` (F-02)". The F-02 stub line "a `GET /v1/me`-shaped fixture (tenant, capabilities, sites, settings)" becomes "a `GET /v1/me`-shaped fixture (person, platform roles, tenant with site-scoped grants; F-04 adds settings)".
- `docs/designs/RFC-m1-identity-tenancy.md`: the F-02 bullet "`GET /v1/me` returns capabilities from one role-to-capability map" gains the note "refined by F-02: `/v1/me` returns grants; both sides compute capabilities from them with the shared functions".
- `docs/adr/0025-monorepo-layout-and-tooling.md`: an amendment note under Pinned images: `nginx:1.30.9-alpine` is now the base of the `humanagi/nginx` image (F-02).
- `CLAUDE.md` §4 (commands): `pnpm test:e2e` gains the console's Playwright tests, as its comment already anticipates; §18 notes that the Nginx image contains the console. The drift check (`pnpm check:docs`) compares the parts CLAUDE.md shares with the Architecture Design Document. In the Architecture Design Document, the `nginx` row ("serves the console's static files") is already true and does not change; the CLAUDE.md §4 and §18 sentences have no counterpart there.
- `docs/design-system/components/SideNav.md`: the stacked mode, also published to the design system's original on claude.ai (the source the `docs/` copy is exported from; CLAUDE.md "The originals live in claude.ai").
- No new ADR. The console choices refine D-07 and D-38 without changing them. Three choices bind later items and are recorded where they belong: the platform role identifier `super_admin` and the platform-only rule go into ADR-0031 (F-04); the API's use of the shared grant functions becomes an F-04 backlog line ("API permission checks use the grant functions and the role-to-capability map in `@humanagi/shared/access` (F-02)"; ADR-0037 already set the request steps); the production Content Security Policy is configuration under rule 13 and ADR-0030, recorded in this design; HSTS is added by F-29.

## Alternatives Considered

All choices below were made by the author in the F-02 brainstorm and its review (2026-12-13/14); each entry gives the technical reason.

### Serving the console: an init container copying files into a shared volume

- **Pros**: Nginx stays a stock image; the console could be rebuilt without touching the Nginx configuration.
- **Cons**: one more container and a start-order dependency; a volume left over from an earlier version serves the wrong console; the console and its headers can drift apart.
- **Reason for Rejection**: an extra container and a way to ship mismatched versions, for no benefit over one image that contains both.

### Baking only a console include into the production image, keeping the server block mounted

- **Pros**: the edge configuration (TLS, `/auth/`, `/v1/`) stays editable without rebuilding the image.
- **Cons**: two sources for one Nginx configuration in installs; field engineers never edit configuration files (CLAUDE.md §18); a mounted file can differ from what CI tested.
- **Reason for Rejection**: the production image carries the whole configuration. Only dev mounts it, through the `dev` target, so configuration edits in dev need no rebuild.

### A test-only build variant with one persona bundled in

- **Pros**: the first-load test needs no request interception.
- **Cons**: `vite build` sets `import.meta.env.DEV` to `false`, so the variant needs its own mode or flag; the measured bundle is not the shipped bundle; a third build mode to keep and to retire in F-04.
- **Reason for Rejection**: the shipped bundle is the one measured; Playwright answers `/v1/me` with `page.route()`. A CI-only Nginx stub for `/v1/me` was rejected too, because it changes the image under test.

### Lighthouse for the load-time test

- **Pros**: standard metrics and reports.
- **Cons**: a second browser driver in CI, where Playwright with the DevTools protocol already throttles and measures.
- **Reason for Rejection**: Playwright measures the same with tools CI already has; the backlog's "Lighthouse/Playwright" is met by Playwright.

### A deterministic load-time model from the Vite manifest instead of a measured test

- **Pros**: stable in CI; no runner timing.
- **Cons**: it predicts rather than measures; it misses JavaScript execution time, which the 4× CPU slowdown is there to expose.
- **Reason for Rejection**: the measured test stays the gate, with a warm-up run, five measured runs and a median; the bundle budget is the deterministic check beside it.

### File-based TanStack Router routes

- **Pros**: routes follow the folder structure; TanStack's generator writes the typed tree.
- **Cons**: a Vite plugin and a generated `routeTree.gen.ts`; the nav label, icon and capability still need a second list, so routes and nav have two sources.
- **Reason for Rejection**: one descriptor list produces both, with code-based routes that stay fully typed.

### A route tree built from `me`

- **Pros**: routes a person may not use do not exist at all.
- **Cons**: the router loads `me`, so the tree cannot depend on it without loading `me` outside the router (losing the no-flash deep link) or rebuilding the router whenever `me` changes (a persona switch, a refetch).
- **Reason for Rejection**: a static tree whose feature routes check the capability in `FeaturePage`, and the nav computed from the current `me` (Technical Plan §3).

### The access contract elsewhere: a separate package, or a schema served by the API

- **Pros**: a separate package states its purpose in its name; an API-served schema keeps the console free of the schema code.
- **Cons**: a new workspace for five small modules; an API-served schema cannot be checked at build time and does not exist until F-04.
- **Reason for Rejection**: a subpath of `packages/shared`, which already exists for shared types (CLAUDE.md §4), with a lint rule keeping it browser-safe.

### Validation on the server only

- **Pros**: no schema code in the browser bundle.
- **Cons**: a wrong or partial body (a proxy error page, an older API) reaches the shell and fails somewhere less clear than Can't load.
- **Reason for Rejection**: the console checks the lenient form, which tolerates additions and rejects only what it cannot use.

### Grant evaluation on the `/v1/me` response

- **Pros**: one input for both sides.
- **Cons**: the API would authorise from a display response it builds itself; a tenant-level action could not be told from "held at some site", so a one-site site manager would pass it.
- **Reason for Rejection**: the functions take grants, and `canTenantWide` is separate from `canAnywhere` (Technical Plan §1).

### A capability list without scope in `/v1/me`

- **Pros**: the simplest shape for the console's "show or hide" question.
- **Cons**: the API needs to know whether a capability is held at a given site ("own sites" for site managers, CLAUDE.md §6); a flat list forces it to keep its own logic, and the two drift.
- **Reason for Rejection**: grants with site scope, evaluated by the shared functions.

### An inline theme script with a Content Security Policy hash

- **Pros**: no extra request.
- **Cons**: the hash must be updated whenever the script changes, and a mistake blocks the script with no visible error.
- **Reason for Rejection**: the external `/theme-init.js` needs no hash and no `'unsafe-inline'`.

### A theme cookie with Nginx `sub_filter` rewriting `data-theme`

- **Pros**: no script; could also theme Keycloak's pages under `/auth/`.
- **Cons**: response rewriting in Nginx, including on proxied Keycloak pages (with `Accept-Encoding` cleared upstream); a cookie on every request; Keycloak's pages are F-04's.
- **Reason for Rejection**: `theme-init.js` covers the console; F-04 decides how Keycloak's pages get the theme.

### Hashes, or `'unsafe-inline'`, for the styles Base UI injects

- **Pros**: no change to how Base UI renders.
- **Cons**: `'unsafe-inline'` weakens the policy for every style; a hash covers only a `<style>` element with fixed content and breaks when Base UI changes it.
- **Reason for Rejection**: `CSPProvider disableStyleElements` with the rules in our stylesheet, guarded by the drift test (Technical Plan §7).

### A separate "no access to this page" state instead of Not found

- **Pros**: tells someone following an old bookmark after a role change that the page exists but is closed to them.
- **Cons**: confirms that a page exists to someone who may not use it; one more state per persona to test; contrary to "hidden, not disabled" (CLAUDE.md §6).
- **Reason for Rejection**: Not found, worded "This page doesn't exist or isn't available to you". Route paths visible in the bundle are accepted (Risks & Mitigations).

### No preview features and no persona picker (personas by URL or environment variable)

- **Pros**: less dev-only code; the registry can be tested with injected lists alone.
- **Cons**: nothing to look at in the shell before F-31; no way to review the nav per role in both themes; switching persona means restarting or editing the URL.
- **Reason for Rejection**: preview features and the picker stay, dev-only, behind two guards.

### A drawer for the nav on narrow screens

- **Pros**: the content keeps the whole screen width.
- **Cons**: a modal drawer needs a focus trap, a backdrop and its own open and close states; CLAUDE.md §20.5 asks for the nav to stack.
- **Reason for Rejection**: the stacked mode, which reuses the burger button and needs no new interaction.

### Vite on the developer's machine instead of in a container

- **Pros**: native file watching; no dev image.
- **Cons**: Nginx would reach the host through `host.docker.internal`, which differs per operating system and leaves the internal network; the hop's TLS certificate would live outside the stack.
- **Reason for Rejection**: `console-dev` on the internal network, with TLS like every other hop.

--------------------------------------------------------------------------------

## Risks & Mitigations

| Risk | Trigger | Impact | Mitigation or accepted limit |
| --- | --- | --- | --- |
| Chromium does not trust a CA added to its NSS store on the CI runner | Headless Chromium ignores `~/.pki/nssdb` | The `image` tests fail on TLS | Fallback: `ignoreHTTPSErrors` in the `image` project, with TLS verification checked separately by `curl --cacert` against the same server in the job |
| Base UI style drift | A Base UI upgrade changes the rules it injects | Select or ScrollArea look wrong; no policy violation shows it | The drift test fails when a rule is missing from `base-ui.css`; Base UI is pinned exactly |
| A Base UI `<style>` not covered by `disableStyleElements` | A component the shell uses renders one anyway | A policy violation in production | The image tests fail on any violation during the scripted flows; the fix moves the rule into `base-ui.css` |
| The first-load test is unstable | Shared runners vary in speed at a 4× slowdown | Failing builds unrelated to the change | Warm-up run, median of five, results kept as an artifact; if the median varies by more than 20 % between runs of the same commit, the build notes record it and a Lite backlog item is opened for the runner-calibrated slowdown (Future Improvements) |
| `theme-init.js` drifts from `settings.ts` | The key or its format changes in one place | Wrong theme before the first paint | A unit test checks the key in both; the key is versioned |
| An old console against a newer API | A tab left open across `humanagi upgrade` | Can't load for every user if the console rejected additions | `parseMeClient`: unknown properties ignored, unknown roles dropped; unit test |
| Wall screens stuck on Can't load | The API restarts | An unattended screen stays on an error | Automatic retry with backoff (Technical Plan §2) |
| Route paths visible in the bundle | Anyone reads the JavaScript | Page names are known to people who cannot use them | Accepted: hiding is for usability; the API refuses every request the role may not make |
| Dev-only code ships | A static import of `src/dev/`, or a preview descriptor added to `productionFeatures` | Persona switching or placeholder pages in production | The Vite build plugin fails the build; the unit test pins the production list (Technical Plan §6) |
| No nav item in the production image until F-31 | `productionFeatures` is empty in F-02 | The nav tooltip under the production policy, and per-role nav end to end, are not exercised in CI | Accepted until F-31: the registry unit tests cover per-persona nav with the preview features, and the SideNav stories cover the collapsed tooltip inside `CSPProvider disableStyleElements` with axe in both themes; F-31 adds the tooltip step to the image CSP test |
| An open shell runs old code after an upgrade | A wall screen stays open across `humanagi upgrade` | It keeps the code it loaded until it reloads, or until a navigation needs a changed chunk | Accepted: F-02 does not poll for new versions; a missing chunk shows Reload page; a recovery from Can't load does a full page load |
| A page crashes, or its code fails to load | A render error, a chunk missing after an upgrade, or the server briefly unreachable | The page cannot show | The in-shell Something went wrong, with Reload page; no automatic reload, so no loop |
| Nginx restarts during `humanagi upgrade` | Every console release replaces the `humanagi/nginx` image | Requests fail for the restart (under 60 s, NFR-11) | Can't load retries `/v1/me` by itself; a page whose code fails shows Reload page; accepted limit: a reload a person starts while Nginx is down shows the browser's own error page |
| Dev policy differs from production | `'unsafe-inline'` scripts and styles in dev | A violation appears only in production | The image tests run the production policy on every build |
| TypeBox under `script-src 'self'` | TypeBox 1.4.9 probes `new Function` before its first check | A policy violation in production | Decided: the strict schema lives in the server-only `@humanagi/shared/access-schema`; the console's build fails on any `typebox` module, and its lint rule forbids importing TypeBox or that subpath; `parseMeClient` is hand-written |
| F-04 and ADR-0031 decide differently | F-04 lets one session carry platform and tenant authority, or changes `/v1/me` | The shell's `accessState` rule or the schema changes | Recorded under [Deferred to F-04](#deferred-to-f-04); the expected change is additive to the schema and local to `accessState`; a non-additive one goes through rule 18's versioning |

## Non-Functional Requirements

- **Security & Privacy**:
  - Production Content Security Policy `default-src 'self'` with no `'unsafe-inline'` and no hashes, checked in CI on the shipped image; the other headers in Technical Plan §7.
  - `/v1/me` carries a person's name and email; the console keeps it in memory only, never in `localStorage`, which holds only the theme, the nav state and, in dev builds, the persona id; nothing is kept in `sessionStorage`.
  - The console only hides; the API enforces every capability (rule 8, CLAUDE.md §6).
  - Compression only on the console's own files, never on `/auth/` or `/v1/` (BREACH; Technical Plan §7).
  - TLS 1.3 on every hop, including the dev hop to Vite (ADR-0030); `console-dev` has no route out (ADR-0028).
- **Accessibility**: the shell and every error and access state (full-page and in-shell) are keyboard-operable with real buttons and links; focus moves to the page heading on navigation and on a change between full-page states; Can't load is announced; axe runs on the shell and every state in both themes; contrast meets CLAUDE.md §20.9 (text 4.5:1, controls and focus 3:1) through design-system tokens.
- **Performance & Latency**: first load under 3 s on the LAN profile (NFR-01) and the bundle budget, both enforced in CI (Technical Plan §9–10). Every feature page is its own chunk; assets are served precompressed over HTTP/2.
- **Rollout & Rollback**: `index.html` and `theme-init.js` are always revalidated (`Cache-Control: no-cache`), hashed assets are cached for a year, and a missing old chunk shows Reload page inside the shell (no automatic reload), so an upgrade takes effect on the next load and a rollback likewise. The `humanagi.settings.v1` key is versioned: a future format uses `v2` and reads `v1` once.

## Additional Resources

- [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md): F-02 bullets, decisions 7 and 15.
- [`F-01-design-system.md`](F-01-design-system.md): the components the shell uses; the bundle probe in its build notes.
- [`docs/design-system/CONTRIBUTING.md`](../design-system/CONTRIBUTING.md): the contract the stacked SideNav follows.
- Base UI `CSPProvider` documentation (`@base-ui/react` 1.9.0, `docs/react/utils/csp-provider.md` in the package).
- CLAUDE.md §6, §19, §20.1–§20.5, §20.9.

## Future Improvements

- **Same-origin Content Security Policy reports.** A report endpoint inside the API would show violations in customer installs without outbound traffic. Trigger: the first screen that loads a third-party library with its own runtime code (map or chart rendering, from F-14).
- **Tighter bundle budget.** Trigger: F-31's first real page. The limit comes down to the measured first-load size recorded in F-02's build notes plus 30 %.
- **A runner-calibrated CPU slowdown.** Trigger: the first-load median varies by more than 20 % between runs of the same commit.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Where a plan item and the Technical Plan describe the same configuration, the Technical Plan is the contract and the item points to it; if they ever differ, the Technical Plan wins and the item is corrected. That includes the backlog wording in item 68, which follows Technical Plan §11.

### Build order

Each phase ends with `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm check:docs` and `pnpm check:workspaces` passing; from phase 2 on also `pnpm test:e2e`, which gains each phase's browser tests in that phase (item 67); phases 4 and 5 also need `pnpm dev` to come up healthy and `check-isolation.sh` to pass.

1. **The access contract** in `packages/shared` (roles, capabilities, maps, `MeResponse` types, client guard, strict schema, grant functions, `accessState`) with unit tests.
2. **The console app**: dependencies, styles, settings and theme, `me` loading and retry, error and access states, registry and router, shell, dev-only code; unit and component tests. Phase 2 turns on `CSPProvider disableStyleElements` before phase 3 adds `base-ui.css`, so Select and ScrollArea may show scrollbars until phase 3 lands; that is expected.
3. **Design-system changes**: SideNav stacked mode; Base UI rules in `base-ui.css` with the drift test; `CSPProvider` in Storybook; guideline and stories.
4. **Serving**: the Nginx image and configuration; Compose; `console-dev`; `dev.sh`; certificates; isolation probes.
5. **Checks**: bundle budget, offline check, Playwright tests (`shell` in the `node` job; `image` in the `console-image` job); CI.
6. **Documents**: backlog, CLAUDE.md, SideNav guideline (both copies), console README, RFC note, ADR-0025 note, this design's build notes.

Test scripts, used by every phase: `pnpm test` runs Node unit tests only (`pnpm -r test`, each package's `unit` project), so it needs no browser. `pnpm test:e2e` runs everything that needs Chromium, after CI installs it: the design system's story tests and its `components` project (the Base UI drift test), the console's `components` project (Shell, router, states), and the console's Playwright `shell` project.

### Target Files to Create/Modify

#### Phase 1 — the access contract

##### 1. `packages/shared/package.json` (Modify)

- **Type / Scope**: workspace manifest.
- **Proposed Changes**: subpath exports `"./access": "./src/access/index.ts"` and `"./access-schema": "./src/access-schema/index.ts"` (server only); `typebox: catalog:` in dependencies (used only by `access-schema`). The `"."` export (logger) is unchanged.

##### 2. `pnpm-lock.yaml` (Modify)

- **Type / Scope**: lockfile.
- **Proposed Changes**: regenerated by `pnpm install` after items 1, 13 and 14 (and again after any later dependency change), so every `--frozen-lockfile` install (CI, `services/api/Dockerfile`, the new Dockerfiles) succeeds. Committed with the phase that changes it.

##### 3. `packages/shared/src/access/capabilities.ts` (Create)

- **Type / Scope**: TypeScript module, browser-safe.
- **Proposed Changes**: `TENANT_ROLES` (`tenant_admin`, `site_manager`, `operator`, `analyst`, `viewer`) and `PLATFORM_ROLES` (`super_admin`) as `as const` arrays with their union types `TenantRole`, `PlatformRole`; `CAPABILITIES` (`sites.manage`, `users.manage`) and `PLATFORM_CAPABILITIES` (`tenants.manage`) likewise (`Capability`, `PlatformCapability`); `ROLE_CAPABILITIES: Readonly<Record<TenantRole, { tenantLevel: readonly Capability[]; siteLevel: readonly Capability[] }>>` (tenant admin: both capabilities at both levels; site manager: both at site level only; operator, analyst, viewer: none) and `PLATFORM_ROLE_CAPABILITIES` (`super_admin`: `tenants.manage`), both frozen; `isTenantRole`, `isPlatformRole`, `isCapability`, `isPlatformCapability`. A comment cites CLAUDE.md §6, RFC decision 7 and backlog F-04, and says the vocabulary grows additively.

##### 4. `packages/shared/src/access/me.ts` (Create)

- **Type / Scope**: the `/v1/me` types and the client guard; no TypeBox import.
- **Proposed Changes**: `type Grant = { role: TenantRole; siteId: string | null }`; `type MeResponse` as in Technical Plan §1, written as plain TypeScript; `parseMeClient(body: unknown): MeResponse | null`, hand-written: ignores unknown properties, reads roles as strings and drops roles it does not know, rejects a missing `person`, a non-string `id`, `name` or `email`, a `platform` without a `roles` array, or a grant whose `role` is not a string or whose `siteId` is neither a string nor `null`; it drops a grant whose `role` is a string it does not know.

##### 5. `packages/shared/src/access/evaluate.ts` (Create)

- **Type / Scope**: pure functions.
- **Proposed Changes**:
  - `capabilitiesOf(grants): { tenantLevel: Capability[]; allSites: Capability[]; bySite: Record<string, Capability[]> }` — `tenantLevel` from the tenant-level lists of all the person's roles; `allSites` from the site-level lists of grants with `siteId: null`; `bySite` from the site-level lists of grants with a site; each sorted and de-duplicated. An all-sites grant fills `allSites`, never `tenantLevel`.
  - `canAnywhere(grants, c)` — `c` in `tenantLevel`, `allSites` or any `bySite` list (console display only).
  - `canTenantWide(grants, c)` — `c` in `tenantLevel`.
  - `canAtSite(grants, c, siteId)` — `c` in `allSites` or `bySite[siteId]`.
  - `platformCan(roles, c)` and `accessState(me)` as in Technical Plan §1.
  - A doc comment on each says which side asks it.

##### 6. `packages/shared/src/access/index.ts` (Create)

- **Type / Scope**: barrel for the subpath.
- **Proposed Changes**: re-exports `capabilities.ts`, `me.ts` and `evaluate.ts`; nothing else.

##### 7. `packages/shared/src/access/fixtures/synthetic/me.ts` (Create)

- **Type / Scope**: synthetic fixtures (header: "Synthetic test data: not real people or tenants", CLAUDE.md §5.2).
- **Proposed Changes**: `MeResponse` objects for each tenant role on one site, a site manager on all sites, a tenant admin, a person with two grants, a member with no grants, a person with no tenant, and a super admin with and without a tenant; one tenant with two sites; fixed UUIDs; emails on `example.test`.

##### 8. `packages/shared/src/access/access.test.ts` (Create)

- **Type / Scope**: Vitest unit tests (Node).
- **Proposed Changes**:
  - each role's capabilities at both levels; maps frozen;
  - `capabilitiesOf` for single-site, all-sites, mixed and empty grants; a site manager on all sites has an empty `tenantLevel`;
  - truth tables: a site manager on site A passes `canAnywhere` and `canAtSite(A)` and fails `canAtSite(B)` and `canTenantWide`; a site manager on all sites passes `canAnywhere` and `canAtSite` for any site and fails `canTenantWide`; a tenant admin passes `canAnywhere`, `canTenantWide` and `canAtSite` for any site;
  - `accessState`: super admin with and without a tenant (`platform`), member with no grants (`none`), operator (`tenant`), no tenant (`none`);
  - `parseMeClient` accepts a body with an extra field and an unknown role (and drops the role), rejects a body without `person` and one with a malformed grant;
  - a property-style test over all role and scope combinations from the fixtures: for the sites named by the grants plus one fresh site id no grant names, `canAnywhere(g, c)` is true exactly when `canTenantWide(g, c)` holds or `canAtSite(g, c, s)` holds for some tested site `s`.

##### 9. `packages/shared/src/access-schema/me-schema.ts` (Create)

- **Type / Scope**: server-only TypeBox schema.
- **Proposed Changes**: `MeResponseSchema`, strict: `additionalProperties: false` on nested objects, roles as closed unions, UUID and email formats; imported by the API only.

##### 10. `packages/shared/src/access-schema/index.ts` (Create)

- **Type / Scope**: barrel for the server-only subpath.
- **Proposed Changes**: re-exports `me-schema.ts`.

##### 11. `packages/shared/src/access-schema/me-schema.test.ts` (Create)

- **Type / Scope**: Vitest unit tests (Node); the only tests that import TypeBox.
- **Proposed Changes**: a type-level test that `MeResponse` equals `Static<typeof MeResponseSchema>`; the strict schema rejects an extra nested field and an unknown role; every fixture in item 7 passes the strict schema and passes `parseMeClient` unchanged.

##### 12. `eslint.config.js` (Modify)

- **Type / Scope**: lint configuration.
- **Proposed Changes**:
  - For `packages/shared/src/access/**`: `no-restricted-imports` with `patterns` for `typebox`, `typebox/*`, `node:*`, `pino`, `pino/*`, `paths` for every name in `builtinModules` (from `node:module`), and the global `pg`/`pg-pool` paths repeated (a file-scoped block replaces the global one).
  - For `apps/console/src/**`, except `**/*.test.{ts,tsx}`: `patterns` for `typebox`, `typebox/*` and `@humanagi/shared/access-schema`, with the `pg` paths repeated.
  - `{ files: ["apps/console/public/**/*.js"], languageOptions: { globals: globals.browser, sourceType: "script" } }`, so `theme-init.js` passes `no-undef`.
  - Ignores gain `**/playwright-report/**` and `**/test-results/**`.

#### Phase 2 — the console app

##### 13. `pnpm-workspace.yaml` (Modify)

- **Type / Scope**: catalog.
- **Proposed Changes**: `@playwright/test: 1.66.0` (the same version as `playwright`); `@tanstack/react-router` (1.x), `@tanstack/react-query` (5.x) and `@axe-core/playwright`, each pinned to the version current on the day of the build, recorded in the build notes.

##### 14. `apps/console/package.json` (Modify)

- **Type / Scope**: workspace manifest.
- **Proposed Changes**: dependencies `@humanagi/design-system`, `@humanagi/shared` (`workspace:*`), `@tanstack/react-router`, `@tanstack/react-query`, `lucide-react`, `@base-ui/react`; dev dependencies `@tailwindcss/vite`, `tailwindcss`, `@playwright/test`, `@axe-core/playwright`, `@vitest/browser`, `@vitest/browser-playwright`, `playwright`, `tsx`, `typebox` (tests only). Scripts: `build` (`tsc -p tsconfig.json && vite build`, unchanged), `preview` (`vite preview --port 4173 --strictPort`), `test` (`vitest run --project unit`), `test:components` (`vitest run --project components`), `test:e2e` (`playwright test --project shell`), `test:image` (`playwright test -c playwright.image.config.ts`, needs `BASE_URL` and `NODE_EXTRA_CA_CERTS`), `check:budget` (`tsx scripts/check-bundle-budget.ts`).

##### 15. `apps/console/index.html` (Modify)

- **Type / Scope**: entry document.
- **Proposed Changes**: keep `data-theme="dark"` as the no-script default; add `<script src="/theme-init.js"></script>` (blocking, not a module) in `<head>` before any stylesheet; `<meta name="color-scheme" content="dark light">`; no inline script or style.

##### 16. `apps/console/public/theme-init.js` (Create)

- **Type / Scope**: plain JavaScript, copied unhashed by Vite; linted with browser globals (item 12).
- **Proposed Changes**: reads `localStorage["humanagi.settings.v1"]` inside `try`/`catch`, parses JSON, and sets `document.documentElement.dataset.theme` only to `"light"` or `"dark"`; nothing else. About 300 bytes.

##### 17. `apps/console/vite.config.ts` (Modify)

- **Type / Scope**: build configuration.
- **Proposed Changes**: plugins `react()`, `tailwindcss()`, and a local `forbiddenModulesInBuild()` plugin (`apply: "build"`; its `generateBundle` hook fails if any module id under `src/dev/` or from `typebox` is in the output); `build.manifest: true`; `build.assetsInlineLimit: 0`; `preview.port: 4173`. `server` for dev: `host: "0.0.0.0"`, `port: 5443`, `strictPort`, `allowedHosts: ["localhost", "console-dev"]`; only when `/etc/humanagi/tls/tls.pem` and `tls.key` exist (inside the container): `https` from them with `minVersion: "TLSv1.3"`, and `hmr: { protocol: "wss", clientPort: Number(process.env.HTTPS_PORT) }`.

##### 18. `apps/console/tsconfig.json` (Modify)

- **Type / Scope**: TypeScript configuration.
- **Proposed Changes**: `types: ["vite/client", "node"]`; include `src`, `e2e`, `scripts`, `playwright.config.ts`, `vitest.config.ts` and `vite.config.ts`.

##### 19. `apps/console/src/index.css` (Create)

- **Type / Scope**: Tailwind entry.
- **Proposed Changes**: imports `@humanagi/design-system/theme.css` (tokens, fonts, Tailwind theme, Base UI rules) and adds `@source "./"` so Tailwind scans the console's own files; no other CSS (rule 21: design tokens only).

##### 20. `apps/console/src/shell/dev-hooks.ts` (Create)

- **Type / Scope**: the one seam between production code and dev-only code.
- **Proposed Changes**: `interface DevHooks { onSignOut?(): void; menuItems?(open: () => void): MenuItem[]; Overlay?: ComponentType<{ isOpen: boolean; onOpenChange(open: boolean): void }>; SignedOutExtra?: ComponentType }` and `class NoPersonaChosen extends Error`. Production passes `devHooks: null`. `src/dev/` imports from `src/shell/`, never the reverse, so no production module imports `src/dev/` and the build guard (item 17) holds.

##### 21. `apps/console/src/main.tsx` (Modify)

- **Type / Scope**: entry.
- **Proposed Changes**: imports `index.css`; in `if (import.meta.env.DEV)`, dynamically imports `./dev/index.js`, which returns `{ meSource, previewFeatures, devHooks }`; otherwise uses `fetchMe`, no preview features and `devHooks: null`. Creates the router with `createAppRouter({ features: [...productionFeatures, ...previewFeatures], source, queryClient, devHooks })` and renders, inside a top-level React error boundary (the full-page Something went wrong), `CSPProvider` (from `@base-ui/react/csp-provider`, `disableStyleElements`), `QueryClientProvider`, `ThemeProvider` and `RouterProvider`. No `vite:preloadError` listener (Technical Plan §3).

##### 22. `apps/console/src/App.tsx` and `apps/console/src/App.test.tsx` (Delete)

- **Type / Scope**: placeholder.
- **Proposed Changes**: replaced by the shell; the "renders the product name" check moves into the Shell tests.

##### 23. `apps/console/src/shell/settings.ts` and `settings.test.ts` (Create)

- **Type / Scope**: module and unit tests (Node).
- **Proposed Changes**: `SETTINGS_KEY = "humanagi.settings.v1"`; `readSettings(storage: Storage = globalThis.localStorage)` returning `{ theme, navCollapsed }` with defaults on any error or unknown value; `writeSettings(partial, storage = globalThis.localStorage)`. Tests pass an in-memory `Storage`: defaults, invalid JSON, unknown theme, round trip, and that `public/theme-init.js` contains `SETTINGS_KEY`.

##### 24. `apps/console/src/shell/ThemeProvider.tsx` (Create)

- **Type / Scope**: React context.
- **Proposed Changes**: holds the theme; `setTheme` writes `data-theme` on `<html>` and the settings key in the same call; exposes `useTheme()`.

##### 25. `apps/console/src/shell/me.ts` and `me.test.ts` (Create)

- **Type / Scope**: data loading and unit tests (Node).
- **Proposed Changes**: `MeSource` (`() => Promise<MeResponse>`); `class MeLoadError extends Error { status?: number; transient: boolean; requestId?: string; title: string }` (`_app`'s `errorComponent` tests `instanceof MeLoadError`); `fetchMe` calls `fetch("/v1/me", { credentials: "same-origin" })`:
  - network failure → `transient: true`, no request ID;
  - non-2xx → `transient: true` for 502, 503 and 504, otherwise `false`; the request ID from the `X-Request-Id` header or the problem+json `request_id` (the API's field name, F-03); the problem `title`;
  - a body `parseMeClient` rejects → `transient: false`, title "unexpected response";
  - success → the parsed `MeResponse`.

  `meQueryOptions(source)`: key `["me"]`, `retry: false`, `refetchOnWindowFocus: false`, `refetchInterval: 300_000`, `refetchIntervalInBackground: true`, structural sharing on. Tests stub `fetch` for each branch; a body with an extra field and an unknown role loads.

##### 26. `apps/console/src/shell/session.ts` (Create)

- **Type / Scope**: sign-out seam.
- **Proposed Changes**: `signOut({ queryClient, router, devHooks })`: removes the `["me"]` query, calls `devHooks?.onSignOut?.()`, and navigates to `/signed-out`; never touches `SETTINGS_KEY`. A comment says F-04 replaces the body with Keycloak's end-session redirect.

##### 27. `apps/console/src/shell/states/FullPageState.tsx` (Create)

- **Type / Scope**: console layout component (composed only from design-system parts).
- **Proposed Changes**: centred on `bg-hf-canvas`: an `Icon`, an `<h1 tabIndex={-1}>` focused on mount, body text, an optional `Notice`, up to three `Button`s, and an optional `children` slot below them. Does not use `EmptyState`.

##### 28. `apps/console/src/shell/states/states.tsx` (Create)

- **Type / Scope**: the error and access states.
- **Proposed Changes**, one component each, with the texts of Technical Plan §2:
  - `NoAccess` — `FullPageState`; Sign out.
  - `CantLoad` — `FullPageState`; a `Notice` (error tone) with the reason and, through its `requestId` prop, the request ID with its copy button; the Notice's own `role="alert"` announces it and is re-rendered with each retry result (no extra alert region); the countdown outside the Notice for transient errors; Retry now, Sign out; a successful attempt calls `window.location.assign(window.location.href)`.
  - `SomethingWentWrong` — full-page variant (`FullPageState`) and in-shell variant (page `<h1>`, a `Notice` with `requestId` when the error carries one, and the buttons Reload page and Go to the landing page); the in-shell variant says "This page was updated or couldn't load." when `isChunkLoadError(error)`.
  - `NotFound` — in-shell page: page `<h1>` "Page not found" and an `EmptyState` with Go to the landing page.
  - `SignedOut` — `FullPageState`; Sign in again; renders `devHooks?.SignedOutExtra` in the `children` slot.

  No reserved colours except through `Notice`'s error tone.

##### 29. `apps/console/src/shell/states/retry.ts` and `retry.test.ts` (Create)

- **Type / Scope**: retry schedule and unit test (Node).
- **Proposed Changes**: `nextDelay(random: () => number = Math.random): number` returns 10,000 ms ±20 %; the test pins the bounds with a stubbed `random`.

##### 30. `apps/console/src/shell/states/states.test.tsx` (Create)

- **Type / Scope**: component tests (browser, `components` project).
- **Proposed Changes**: each state renders its heading, focuses it, and offers its actions; Can't load shows the request ID through `Notice` and the countdown only for a transient error, outside the alert region; the in-shell Something went wrong shows the chunk message for a failed dynamic import.

##### 31. `apps/console/src/shell/feature.ts` (Create)

- **Type / Scope**: types.
- **Proposed Changes**: `FeatureDescriptor` as in Technical Plan §3.

##### 32. `apps/console/src/features.ts` and `features.test.ts` (Create)

- **Type / Scope**: the production registry and its pin.
- **Proposed Changes**: `export const productionFeatures: readonly FeatureDescriptor[] = []`, with a comment saying where F-31 and F-39 add theirs. The test asserts it is empty and says that F-31 changes this test.

##### 33. `apps/console/src/shell/registry.tsx` and `registry.test.ts` (Create)

- **Type / Scope**: feature routes, nav and checks, with unit tests (Node).
- **Proposed Changes**: `buildFeatureRoutes(features, shellRoute)` returns one `createRoute` per descriptor under `shellRoute`, each with `FeaturePage` as component and the in-shell Something went wrong as `errorComponent`; it throws on a duplicate `id` or `path` or an unknown capability. `navFor(features, me)` returns SideNav `items` and `groups` (the main group is SideNav's ungrouped list, then the Admin group). `landingPath(features, me): string | null` returns the first usable item's path, or `null` when there is none. `consoleCan(me: MeResponse, c: Capability | PlatformCapability): boolean` (exported): `platformCan(me.platform.roles, c)` for a platform capability; for a tenant capability `false` when `accessState(me) === "platform"`, otherwise `canAnywhere(me.tenant.grants, c)`. `FeaturePage` runs `consoleCan(me, capability)` and renders `NotFound` or the page through `React.lazy` around `descriptor.load`. `isChunkLoadError(error)` recognises Chromium's and Firefox's failed dynamic-import errors. `registry.test.ts` (Node) tests the non-JSX functions with injected descriptor lists including the dev preview features (`FeaturePage` is covered in `router.test.tsx`): nav per persona, order and groups, Admin heading only with an item, a platform person sees only platform items, duplicate and unknown-capability errors, `landingPath`, `consoleCan` for every persona and capability (a platform person fails every tenant capability), `isChunkLoadError` on both browsers' messages.

##### 34. `apps/console/src/shell/router.tsx` (Create)

- **Type / Scope**: TanStack Router setup.
- **Proposed Changes**: `createAppRouter({ features, source, queryClient, devHooks, Shell = DefaultShell })` builds the hierarchy of Technical Plan §2; `source`, `queryClient` and `devHooks` travel in the router context:
  - root — `errorComponent` the full-page Something went wrong; a full-page `notFoundComponent` fallback;
  - `/signed-out` — under the root, outside the `me` gate;
  - pathless `_app` — `pendingComponent`; `beforeLoad` awaits `ensureQueryData(meQueryOptions(source))`, puts `me` in the context, and turns a `NoPersonaChosen` error into a redirect to `/signed-out`; `errorComponent` Can't load for a `MeLoadError`, otherwise the full-page Something went wrong; component No access or the `_shell` outlet;
  - pathless `_shell` — renders `Shell`; `errorComponent` the full-page Something went wrong;
  - under `_shell` — the landing route `/` (redirects to `landingPath` when it returns a path; renders Start in place when it returns `null`), the splat route `$` (in-shell `NotFound`), and `buildFeatureRoutes(features, shellRoute)`; each with the in-shell Something went wrong as `errorComponent`.

  Focus moves to the page heading after each navigation. The `currentId` passed to SideNav is the matched feature's `id`, or empty on Start and Not found.

##### 35. `apps/console/src/shell/router.test.tsx` (Create)

- **Type / Scope**: router integration tests (browser, `components` project).
- **Proposed Changes**: with the real `createAppRouter` and injected test descriptors: `/signed-out` makes no `/v1/me` request; Sign out from No access and from Can't load both reach Signed out; a `NoPersonaChosen` source reaches Signed out without a loop; a page the persona may not use and an unknown path render Not found with the SideNav present; a page whose `load` rejects with a failed-import error renders "This page was updated or couldn't load." with the SideNav present and does not reload; a page that throws renders the in-shell Something went wrong; a `Shell` that throws renders the full-page one.

##### 36. `apps/console/src/shell/Shell.tsx` and `Shell.test.tsx` (Create)

- **Type / Scope**: layout component and component tests (browser, `components` project).
- **Proposed Changes**: composes SideNav and TopBar as in Technical Plan §4; nav from `navFor` with the current `me`; `router.invalidate()` when `me` changes; collapse state read from and written to settings; avatar menu with the Theme radio group, Sign out, and `devHooks?.menuItems?.(open)`; the Shell holds the open state for `devHooks.Overlay` and renders it inside the providers; sets the `hf:shell-ready` mark once. Tests: product name present; menu items with and without dev hooks; theme change writes `data-theme` and storage; collapse remembered; mark set once; nav updates when `me` changes.

##### 37. `apps/console/src/dev/index.ts` (Create)

- **Type / Scope**: dev-only entry.
- **Proposed Changes**: exports `meSource` (returns the chosen persona, or throws `NoPersonaChosen` from `src/shell/dev-hooks.ts`), `previewFeatures`, and `devHooks` (`onSignOut` clears `humanagi.dev.persona`; `menuItems(open)` returns "Dev persona…", which calls `open`; `Overlay` is the persona Dialog; `SignedOutExtra` is the persona list).

##### 38. `apps/console/src/dev/fixtures/synthetic/personas.ts` and `personas.test.ts` (Create)

- **Type / Scope**: synthetic fixtures (header: "Synthetic test data: not real people or tenants", CLAUDE.md §5.2) and their check.
- **Proposed Changes**: the nine personas of Technical Plan §6 as `MeResponse` objects; one tenant ("Tenant A") with two sites ("Plant A", "Plant B"); fixed UUIDs; emails on `example.test`. The test (Node; may import TypeBox, item 12) checks every persona against the strict `MeResponseSchema`.

##### 39. `apps/console/src/dev/PersonaPicker.tsx` and `preview-features.ts` (Create)

- **Type / Scope**: dev-only UI and descriptors.
- **Proposed Changes**: the persona Dialog with a `Select` inside a labelled `Field` ("Persona"), writing `humanagi.dev.persona` and invalidating `["me"]`; the persona list used as `SignedOutExtra`; the three preview descriptors and their pages from Technical Plan §6.

##### 40. `apps/console/vitest.config.ts` (Create)

- **Type / Scope**: test configuration.
- **Proposed Changes**: plugins `react()` and `tailwindcss()`; `optimizeDeps.include`: `react`, `react/jsx-runtime`, `react/jsx-dev-runtime`, `react-dom/client`, `@tanstack/react-router`, `@tanstack/react-query`, `lucide-react`, every `@base-ui/react/*` path in the design system's `BROWSER_DEPS` plus `@base-ui/react/csp-provider`, and `@humanagi/design-system > clsx`, `@humanagi/design-system > class-variance-authority`, `@humanagi/design-system > tailwind-merge` (nested form: they resolve only from the design system), so no mid-run reload loads a second React. Two projects: `unit` (Node; `src/**/*.test.ts`, `scripts/**/*.test.ts`) and `components` (browser mode, Playwright provider, Chromium, `src/**/*.test.tsx`, `browser.viewport: { width: 1280, height: 800 }`; narrow cases call `page.viewport(390, 844)`); `e2e/` excluded. Component tests render with `createRoot` from `react-dom/client` and drive the page with `page` and `userEvent` from `vitest/browser`; no new dependency.

#### Phase 3 — design-system changes

##### 41. `packages/design-system/src/components/SideNav.tsx` (Modify)

- **Type / Scope**: component.
- **Proposed Changes**: a `useMediaQuery("(max-width: 767px)")` hook inside SideNav. While narrow: full width (`max-md:w-full`); labels always visible, no tooltips and no `sr-only` labels; an internal folded state, folded on mount and on every `currentId` change, toggled by the burger button, with `aria-expanded` and "Collapse menu"/"Expand menu" from that state; it never calls `onCollapsedChange`, so the desktop `navCollapsed` setting is untouched. From `md` up: unchanged. No new props.

##### 42. `packages/design-system/src/components/SideNav.stories.tsx` and `.storybook/preview.tsx` (Modify)

- **Type / Scope**: stories, play tests and a custom viewport.
- **Proposed Changes**: a custom 390 × 844 viewport option in `preview.tsx`; stories `Narrow` (folded) and `NarrowUnfolded`; play tests: folding and unfolding with Enter and Space, folding after choosing an item; axe in both themes as for every story. `preview.tsx` also wraps every story in `CSPProvider disableStyleElements`, so stories render as the console does.

##### 43. `packages/design-system/src/styles/base-ui.css` (Create) and `theme.css` (Modify)

- **Type / Scope**: stylesheet.
- **Proposed Changes**: the rules Base UI 1.9.0 injects for ScrollArea and Select's list, copied from its source with a comment naming the version and files; `theme.css` imports it. Stylelint applies.

##### 44. `packages/design-system/src/styles/base-ui.test.tsx` (Create)

- **Type / Scope**: drift test (browser, the new `components` project, item 45).
- **Proposed Changes**: renders an open Select and a ScrollArea without `CSPProvider`, collects the text of every `<style>` element Base UI added, normalises whitespace, and asserts each rule appears in `base-ui.css` (imported with `?raw`). The failure message says to re-sync `base-ui.css` after a Base UI upgrade.

##### 45. `packages/design-system/vitest.config.ts` and `package.json` (Modify)

- **Type / Scope**: test configuration.
- **Proposed Changes**: `BROWSER_DEPS` gains `@base-ui/react/csp-provider` and `@base-ui/react/scroll-area`; a third browser project `components` (Chromium; `src/**/*.test.tsx`; `plugins: [react(), tailwindcss()]`; `optimizeDeps: { include: BROWSER_DEPS }`; setup file `test/support/components-setup.ts`, which imports `src/styles/theme.css` and sets `data-theme="dark"` on `<html>`); script `test:components` (`vitest run --project components`).

##### 45a. `packages/design-system/test/support/components-setup.ts` (Create)

- **Type / Scope**: Vitest setup file for the design system's `components` project.
- **Proposed Changes**: imports `../../src/styles/theme.css` and sets `document.documentElement.dataset.theme = "dark"`.

##### 46. `docs/design-system/components/SideNav.md` (Modify), and its claude.ai original

- **Type / Scope**: guideline.
- **Proposed Changes**: a "Narrow screens" section describing the stacked mode and its keyboard behaviour; published to the design system's original as `project/components/SideNav/README.md`.

#### Phase 4 — serving

##### 47. `deploy/compose/nginx/Dockerfile` (Create)

- **Type / Scope**: image build.
- **Proposed Changes**: stages `dev`, `build` and `runtime` as in Technical Plan §7 (`dev` first, so building it skips the others); corepack set up like `services/api/Dockerfile`; `build` runs `pnpm install --frozen-lockfile --filter "@humanagi/console..."` and `pnpm --filter @humanagi/console build`, then `rm -rf apps/console/dist/.vite`; `runtime` copies `apps/console/dist`, the template and the two production includes, and sets `ENV NGINX_ENVSUBST_FILTER=^HTTPS_PORT$`.

##### 48. `.dockerignore` (Modify)

- **Type / Scope**: build context.
- **Proposed Changes**: add `**/dist`, `**/test-results` and `**/playwright-report`, so a local build output never enters an image.

##### 49. `deploy/compose/nginx/default.conf.template` (Modify)

- **Type / Scope**: Nginx configuration.
- **Proposed Changes**: as in Technical Plan §7: `http2 on`; no server-level `gzip`; the placeholder `location /` replaced by `include /etc/nginx/humanagi/console.conf;`; `/v1/` gains `error_page 502 503 504 = @api_unavailable`, whose `add_header X-Request-Id $request_id always` and `add_header X-Content-Type-Options nosniff always` carry `always`. Everything else unchanged.

##### 50. `deploy/compose/nginx/includes/console.conf`, `console-headers.conf`, `console-dev.conf`, `console-dev-headers.conf` (Create)

- **Type / Scope**: Nginx includes.
- **Proposed Changes**: as in the table in Technical Plan §7 and §8; every `include` uses an absolute path under `/etc/nginx/humanagi/`; `console-dev.conf` uses `set $console_dev_upstream console-dev:5443;` with the template's resolver and includes only `console-dev-headers.conf`.

##### 51. `deploy/compose/docker-compose.yml` (Modify)

- **Type / Scope**: Compose.
- **Proposed Changes**: `nginx` gets `build: { context: ../.., dockerfile: deploy/compose/nginx/Dockerfile, target: runtime }` and `image: humanagi/nginx:dev`; the template bind mount is removed; the certificate mount stays.

##### 52. `deploy/compose/docker-compose.dev.yml` (Modify)

- **Type / Scope**: Compose dev override.
- **Proposed Changes**:
  - `nginx`: `build.target: dev`, `image: humanagi/nginx-dev:dev`; read-only mounts of `nginx/default.conf.template` at `/etc/nginx/templates/default.conf.template`, `nginx/includes/console-dev.conf` at `/etc/nginx/humanagi/console.conf` and `nginx/includes/console-dev-headers.conf` at `/etc/nginx/humanagi/console-dev-headers.conf`.
  - New service `console-dev`: build `apps/console/Dockerfile.dev` (context `../..`); internal network only; `./certs/console-dev:/etc/humanagi/tls:ro` (with `ca.pem`); environment `HTTPS_PORT` and `CHOKIDAR_USEPOLLING: ${CHOKIDAR_USEPOLLING:-false}`; read-only mounts of `apps/console/src`, `apps/console/public`, `apps/console/index.html`, `apps/console/vite.config.ts`, `packages/design-system/src` and `packages/shared/src` at the same paths under `/app/`; `restart: unless-stopped`; health check `["CMD", "node", "/app/apps/console/healthcheck.mjs"]` with `interval: 5s`, `timeout: 4s`, `retries: 20`, as the api.

##### 53. `apps/console/Dockerfile.dev` (Create)

- **Type / Scope**: dev image.
- **Proposed Changes**: the `install` stage pattern of `services/api/Dockerfile` with `--filter "@humanagi/console..."`, `WORKDIR /app` holding the repository; then `ENV COREPACK_ENABLE_NETWORK=0`; `CMD ["pnpm", "--filter", "@humanagi/console", "dev"]`.

##### 54. `apps/console/healthcheck.mjs` (Create)

- **Type / Scope**: container health check (dev).
- **Proposed Changes**: modelled on `services/api/healthcheck.mjs`: a TLS 1.3 request to `localhost:5443` with `servername: "console-dev"`, the CA from `/etc/humanagi/tls/ca.pem`, certificate verification on and a 3 s request timeout; exit 0 on HTTP 200, 1 otherwise.

##### 55. `deploy/compose/scripts/dev.sh` (Modify)

- **Type / Scope**: dev start-up.
- **Proposed Changes**: build `api nginx console-dev` instead of `api`, before the 120 s budget (the time `wait-healthy.sh` allows from `docker compose up` until every service is healthy) starts.

##### 56. `deploy/compose/scripts/dev-certs.sh` (Modify)

- **Type / Scope**: dev certificates.
- **Proposed Changes**: `issue console-dev "DNS:console-dev"`; the health check connects with that name (item 54).

##### 57. `deploy/compose/scripts/check-isolation.sh` (Modify)

- **Type / Scope**: isolation probes.
- **Proposed Changes**: for `console-dev`: no route out; refuses TLS 1.2; refuses plain HTTP on 5443; Nginx reaches it with a verified certificate. Production headers are not probed here (this job runs the dev override); `console-image` checks them.

##### 58. `deploy/compose/scripts/wait-healthy.sh` (Modify)

- **Type / Scope**: dev start-up.
- **Proposed Changes**: wait for `console-dev` as for the other services.

##### 59. `deploy/compose/.env.example` (Modify)

- **Type / Scope**: install configuration.
- **Proposed Changes**: a commented line `# CHOKIDAR_USEPOLLING=true  (dev only: turn on if console edits are not picked up on macOS)`. No HSTS setting (F-29).

#### Phase 5 — checks and CI

##### 60. `apps/console/bundle-budget.json` and `apps/console/scripts/check-bundle-budget.ts` (+ `.test.ts`) (Create)

- **Type / Scope**: CI check.
- **Proposed Changes**: limits `firstLoadJs`, `routeChunk` and `firstLoadCss`, each `{ gzipKiB, rawKiB }` with the values of Goal 7, and `overrides` keyed by Vite manifest key (the source path of the lazily imported module), each `{ gzipKiB, rawKiB, reason }`, `reason` required; an override key that matches no chunk fails the check. The script reads `dist/.vite/manifest.json`, walks static imports from the entry for first-load JavaScript and CSS, treats every dynamic import as a route chunk, computes gzip at level 6 and raw sizes, ignores `.woff` and `.woff2`, prints a table, and exits non-zero over any limit. Tests with a small fixture manifest: static-import walk, shared chunk counted once, limit exceeded, override applied, override without a reason rejected, unknown override key rejected.

##### 61. `apps/console/playwright.config.ts` and `playwright.image.config.ts` (Create)

- **Type / Scope**: Playwright Test configuration.
- **Proposed Changes**: Chromium only; two files, because Playwright's `webServer` applies to a whole config. `playwright.config.ts`: project `shell` (`e2e/shell/**`; `webServer` runs `test -d dist || pnpm build` then `pnpm preview` on port 4173 over plain HTTP). `playwright.image.config.ts`: project `image` (`e2e/image/**`, `baseURL` from `BASE_URL`, no web server; run with `NODE_EXTRA_CA_CERTS` pointing at the dev CA, so Playwright's `request` fixture trusts it). Both themes through a shared fixture that seeds `humanagi.settings.v1` before load.

##### 62. `apps/console/e2e/support/me.ts` (Create)

- **Type / Scope**: test helper.
- **Proposed Changes**: `answerMe(page, persona | { status, problem } | "network-error")` registers `page.route("**/v1/me", …)` from the personas fixture (`route.abort()` for `"network-error"`); `watchPage(page)` registers, before load, a `securitypolicyviolation` listener and a request log, and returns the violations and every request URL that is not same-origin.

##### 63. `apps/console/e2e/shell/states.spec.ts`, `keyboard.spec.ts` and `theme.spec.ts` (Create)

- **Type / Scope**: end-to-end tests on the production build (`vite preview`), `shell` project.
- **Proposed Changes**, in both themes, with axe (`@axe-core/playwright`) on every state:
  - `states.spec.ts` — the landing page (Start) for a tenant persona; No access; Can't load with and without a request ID; the countdown for a 503 and a network error, none for a 400; a full page load after a successful retry; Not found for an unknown path; Signed out.
  - `keyboard.spec.ts` — every menu item reachable; the burger button toggles with Enter and Space; focus on the page heading after each state change.
  - `theme.spec.ts` — no theme flash after a reload: an init script installs a `MutationObserver` on `<html>` before any page script and records only mutations of `data-theme` (not the parser's initial attribute); only the stored theme may appear.

  Per-persona nav checks with preview features run in `registry.test.ts`, and the gate, chunk-failure and error-boundary paths in `router.test.tsx`, because preview features are not in production builds.

##### 64. `apps/console/e2e/image/headers.spec.ts`, `csp.spec.ts`, `first-load.spec.ts`, `api-down.spec.ts` (Create)

- **Type / Scope**: end-to-end tests on the Nginx image, `image` project.
- **Proposed Changes**:
  - `headers.spec.ts` — headers on `/`, `/index.html`, `/theme-init.js`, an asset and a deep link (values exact, present on 404s); no `Strict-Transport-Security` (F-29); `Content-Encoding: gzip` on an asset; HTTP/2, checked as `performance.getEntriesByType("navigation")[0].nextHopProtocol === "h2"`; a missing `/assets/x.js` is 404 with no `index.html` body; caching headers.
  - `csp.spec.ts` — as the tenant admin and the super admin: open the avatar menu, change theme through the Theme radio group, collapse and expand the nav, open an unknown path (F-31 adds a nav-tooltip hover); zero violations and zero requests to another origin.
  - `first-load.spec.ts` — Technical Plan §10; results written to `test-results/first-load.json`.
  - `api-down.spec.ts` — with `/v1/me` not intercepted, the real Nginx 503 problem+json shows Can't load with its request ID, matching the `X-Request-Id` header, and the countdown.

##### 65. `packages/design-system/scripts/check-offline-assets.ts` (+ test) (Modify)

- **Type / Scope**: CI check.
- **Proposed Changes**: besides `<root>/assets/**`, scan the root's `*.html`, `*.js` and `*.css` files for `http:` or `https:` in resource-loading references only — `<link href>`, `<script src>`, `<img src>`, `<source src>`, `@import` and `url(` — never `<a href>` (Storybook's `iframe.html` links to its documentation). The fixture test: a `<link href="https://…">` in `index.html` fails it; an `<a href="https://…">` passes. The design system's own `check:offline` script is unchanged.

##### 66. `.github/workflows/ci.yml` (Modify)

- **Type / Scope**: CI.
- **Proposed Changes**:
  - `node` job: after `pnpm test`, the existing Chromium install; then `pnpm --filter @humanagi/console build` and `pnpm --filter @humanagi/console check:budget`; then `pnpm test:e2e` (now including the design system's and the console's `components` projects and the console's `shell` project).
  - New `console-image` job (`needs: node`, `timeout-minutes: 15`), steps: checkout; `pnpm/action-setup`; `actions/setup-node` with the pnpm cache; `pnpm install --frozen-lockfile`; `pnpm --filter @humanagi/console exec playwright install --with-deps chromium`; `sudo apt-get install -y libnss3-tools`; `docker build -f deploy/compose/nginx/Dockerfile --target runtime -t humanagi/nginx:ci .`; `bash deploy/compose/scripts/dev-certs.sh`; `docker network create ci` and `docker run -d --name console-image --network ci -p 127.0.0.1:8443:443 -e HTTPS_PORT=8443 -v "$PWD/deploy/compose/certs/nginx:/etc/humanagi/tls:ro" humanagi/nginx:ci`; wait until `curl -fsS --cacert deploy/compose/dev-ca/ca.pem https://localhost:8443/healthz` succeeds (30 tries, 1 s apart); `mkdir -p ~/.pki/nssdb && certutil -d sql:$HOME/.pki/nssdb -N --empty-password && certutil -d sql:$HOME/.pki/nssdb -A -t "C,," -n humanagi-dev -i deploy/compose/dev-ca/ca.pem`; `BASE_URL=https://localhost:8443 NODE_EXTRA_CA_CERTS=$PWD/deploy/compose/dev-ca/ca.pem pnpm --filter @humanagi/console test:image`; `docker cp console-image:/usr/share/nginx/html console-files` and `pnpm --filter @humanagi/design-system exec tsx scripts/check-offline-assets.ts "$PWD/console-files"`; upload `apps/console/test-results/` as an artifact.

##### 67. `package.json` (root) (Modify)

- **Type / Scope**: scripts.
- **Proposed Changes**: `test:e2e` runs, in order, the design system's story tests, `pnpm --filter @humanagi/design-system test:components` (added in phase 3), `pnpm --filter @humanagi/console test:components` (added in phase 2) and `pnpm --filter @humanagi/console test:e2e` (added in phase 5). Each addition lands in the phase that creates those tests, so each phase's gate runs them.

#### Phase 6 — documents

##### 68. `docs/backlog.md` (Modify)

- **Type / Scope**: backlog.
- **Proposed Changes**: as in Technical Plan §11 (which wins on wording): the F-02 registration sentence and stub line; F-31 and F-39 gain "moves its preview descriptor into `productionFeatures` and updates the pinned-list test", and F-31 also "adds hovering a nav tooltip to the image CSP test" and "adds the console's API helper and decides, with F-04's step-up rules, whether a 403 refreshes `me`"; F-04 gains "implements `GET /v1/me` on the strict `MeResponseSchema` from `@humanagi/shared/access-schema`; API permission checks use the grant functions and the role-to-capability map in `@humanagi/shared/access` (F-02); replaces `signOut()`; decides the items under F-02's Deferred to F-04; adapts the first-load test to an authenticated session"; F-29 gains "adds HSTS to the console's headers once install certificates are provisioned and renewed, with a `max-age` chosen then"; F-02 status to `building`, then `done`.

##### 69. `CLAUDE.md` (Modify)

- **Type / Scope**: project instructions.
- **Proposed Changes**: §4 `pnpm test:e2e` comment: "Storybook stories and component tests in both themes with axe; console end-to-end tests (Playwright Test)"; §18, the bullet starting "One `docker-compose.yml` + `.env` per install": add "the `nginx` image contains the console build". Neither sentence has a counterpart in the Architecture Design Document (Technical Plan §11), so `pnpm check:docs` stays clean.

##### 70. `apps/console/README.md` (Create)

- **Type / Scope**: workspace README.
- **Proposed Changes**: running the console in dev (`pnpm dev`, the dev persona picker, `docker compose restart console-dev` after editing `index.html` or `vite.config.ts`, `docker compose up -d --build console-dev` after a dependency change, and `CHOKIDAR_USEPOLLING=true` in `deploy/compose/.env` if file changes are missed on macOS); adding a feature (descriptor in `features.ts`, capability in `@humanagi/shared/access`); the two gates; the checks and how to run them locally (`test`, `test:components`, `test:e2e`; `test:image` against a locally built image).

##### 71. `docs/designs/RFC-m1-identity-tenancy.md` (Modify)

- **Type / Scope**: RFC note.
- **Proposed Changes**: the F-02 bullet "`GET /v1/me` returns capabilities from one role-to-capability map" gains "(refined by F-02: `/v1/me` returns grants; both sides compute capabilities from them with the shared functions)".

##### 72. `docs/adr/0025-monorepo-layout-and-tooling.md` (Modify)

- **Type / Scope**: ADR amendment note (the decision is unchanged).
- **Proposed Changes**: under Pinned images, a dated note: `nginx:1.30.9-alpine` is now the base of the `humanagi/nginx` image, which contains the console build (F-02).

##### 73. `docs/designs/F-02-console-shell.md` (Modify, during the build)

- **Type / Scope**: this design.
- **Proposed Changes**: build notes per phase (dependency versions chosen, measured bundle sizes, the first-load baseline, anything found during the build), as for F-01 and F-03.

Removed in review (kept here so a reader does not look for them): `apps/console/src/shell/api.ts` (moved to F-31), `apps/console/scripts/compress.ts` (Nginx compresses at serve time).

### Verification Plan

- **Compilation/Build**: `pnpm typecheck`; `pnpm --filter @humanagi/console build`; `docker build -f deploy/compose/nginx/Dockerfile --target runtime .` and `--target dev`.
- **Unit tests** (Node, `pnpm test`): shared access tests and strict-schema tests; console settings, `me` loading, retry schedule, registry, personas, budget script; the offline-check fixture test.
- **Component tests** (Chromium, in `pnpm test:e2e`): console Shell, router and states; the Base UI drift test; the design system's story tests.
- **Static Analysis & Linting**: `pnpm lint` (ESLint with the browser-safe import rules and the token rules on `apps/console`, browser globals for `theme-init.js`, Stylelint on `base-ui.css`, Prettier); `pnpm check:docs`; `pnpm check:workspaces`.
- **Bundle check**: `pnpm --filter @humanagi/console check:budget`.
- **E2E/Integration**: `pnpm test:e2e` (the console's `shell` project with axe); in CI `console-image`: headers, compression, HTTP/2, Content Security Policy violations and other-origin requests, first load (median of five under 3,000 ms), API down, offline check on the image's files; `compose-stack`: `pnpm dev` healthy with `console-dev`, `check-isolation.sh` including the `console-dev` probes.
- **Negative checks** (each made once and removed, recorded in the build notes): a module under `src/dev/` imported unconditionally fails the build; an `import "typebox"` in console source fails lint and the build; an inline `<style>` added to `index.html` fails the CSP test; a remote font URL in `index.html` fails the offline check; an image loaded from another origin fails the request check; a 300 KiB dependency in the entry chunk fails the budget; `add_header` without the include in a console location fails the headers test; a rule removed from `base-ui.css` fails the drift test.
- **Manual review**: the shell in both themes at desktop and narrow widths as each persona in dev, by a person, before the item is marked done.

### Unverified assumptions

The three assumptions are risks in Risks & Mitigations, with their fallbacks: Chromium trusting the NSS-installed CA; `CSPProvider disableStyleElements` covering every Base UI `<style>` the shell uses; first-load stability on shared runners. TypeBox under `script-src 'self'` was checked during the review and decided: the console uses the hand-written `parseMeClient`.

## Build notes

**Phase 1 (access contract), 2026-12-14.**

- `MeResponseSchema` writes the role literals out instead of mapping `TENANT_ROLES` and `PLATFORM_ROLES` through `Type.Literal`: a mapped array loses its tuple type, and TypeBox then infers `never` for the role fields. The type-equality test (`Static<typeof MeResponseSchema>` equals `MeResponse`) caught it; a runtime test keeps the written-out literals equal to the lists in `capabilities.ts`.
- Negative check: an import of `fs`, `typebox` or `pino` in `packages/shared/src/access/` and of `@humanagi/shared/access-schema` in `apps/console/src/` each fail lint with the browser-safe message.

**Phase 2 (console app), 2026-12-14.**

- Dependency versions pinned in the catalog: `@tanstack/react-router` 1.171.0, `@tanstack/react-query` 5.108.7, `@axe-core/playwright` 4.14.1, `@playwright/test` 1.66.0 (as `playwright`).
- Found: the design named the problem+json request-ID field `requestId`; the API's problems (F-03, `services/api/src/plugins/problem.ts`) use `request_id`. The console reads `request_id`, Nginx's 503 body will use it (phase 4), and the design text is corrected. `Notice`'s `requestId` prop is a React prop and keeps its name.
- Found: SideNav's `h-full` cannot fill the height inside the shell's wrapping flex row (only a minimum height), so the nav background stopped at its last item. The Shell wraps SideNav in a stretched flex item; the stacked narrow mode in phase 3 keeps this in mind.
- Production build with the empty production list (measured with `vite build`, before Nginx compression): first-load JavaScript 543.4 KiB raw, 175.0 KiB gzip (Vite's figure); CSS 90.1 KiB raw, 15.0 KiB gzip. Within the 250/800 KiB budget; the budget check itself comes in phase 5.
- Negative checks: an unconditional import of `src/dev/` in `main.tsx`, and an import of `typebox`, each fail `vite build` with the guard's message.
- Smoke run in the Vite dev server with Playwright: Signed out with the persona list, the tenant admin's landing on Sites, Users and roles, Not found for `/tenants`, the theme switch surviving a reload, the persona dialog, Sign out, and No access, in both themes, with no console errors.
- Files beside the plan's list: `src/test/components-setup.ts` and `src/test/render-app.tsx` (component-test set-up and the router render helper); `src/dev/persona-store.ts` and `src/dev/preview-pages.tsx`; `src/shell/TopLevelBoundary.tsx` (the top-level boundary of item 21); `src/shell/states/PageHeading.tsx` (the focusable `<h1>`). `isChunkLoadError` lives in `states.tsx` and `registry.tsx` re-exports it. The Users preview is labelled "Users and roles", as CLAUDE.md §20.5 names it.
- Test note: Vitest's `toHaveTextContent` did not match text inside the Notice's alert region in Chromium; the state tests wait for the visible text with `getByText` and check the alert's `textContent` directly.
- `.vitest/` (Vitest's failure screenshots) is ignored by Git.

**Phase 3 (design-system changes), 2026-12-14.**

- Base UI 1.9.0 injects exactly one stylesheet: `.base-ui-disable-scrollbar` (`scrollbar-width: none` and its `::-webkit-scrollbar` hide), from `utils/styles.js`, rendered by Select's popup and by ScrollArea; Select's list and ScrollArea's viewport only use the class. `base-ui.css` carries that rule. React 19 hoists Base UI's element as `<style data-precedence="base-ui:low">`, which is what the drift test selects (a broader filter also caught Vite's injected `theme.css`). Negative check: removing the `::-webkit-scrollbar` rule fails the drift test.
- SideNav's stacked mode uses a new `useMediaQuery` hook (`src/lib/use-media-query.ts`, `useSyncExternalStore` on `matchMedia`). Below 768 px the rail is off (labels shown, no tooltips), the nav starts folded and folds again when `currentId` changes, and `onCollapsedChange` is never called. Stories `Narrow` and `NarrowUnfolded` run at a custom 390 × 844 Storybook viewport; with them the story suite is 182 tests.
- Found: a wrapping flex row does not move the page below a full-width nav, because the page column's `flex-1` has a zero basis and still fits on the nav's line. Below `md` the console's shell is a column (`max-md:flex-col`) instead; a Shell test at 390 px checks the nav is full width, folded, above the page, and leaves the desktop setting untouched.
- The `SideNav` guideline (both copies) replaces "narrow screens start collapsed" with the stacked mode, and gains a Narrow screens section and its keyboard line.
- Process note: running Prettier on the whole `packages/design-system` folder reformats the generated `tokens.css` and fails `pnpm check:docs`; format only the changed files there.

**Phase 4 (serving), 2026-12-14.**

- Found: Nginx runs only the template through `envsubst`, not the includes, so `console-dev.conf` cannot use `${HTTPS_PORT}`. The dev proxy sends the browser's own `Host` (`$http_host`, which carries the port). The WebSocket `map` (`$http_upgrade` to `$connection_upgrade`) sits in the template at `http` level, because an include inside `server` cannot hold a `map`; it is unused in the production image.
- Beside the plan: the production `location /` also sends `Cache-Control: no-cache`, so a root file served directly (not through the fallback) is revalidated after an upgrade. The 503 problem body also carries a `detail` ("The API cannot be reached. Try again shortly."), as the API's own problems do. `console-dev` is tagged `humanagi/console-dev:dev`.
- The image run alone (as in CI, port 8453, no `api` or `keycloak`): HTTP/2; gzip on `/`, `index.html` and assets; the five headers on every console location, including the 404 for a missing asset; `immutable` on `/assets/`, `no-cache` on `index.html` and `theme-init.js`; `/sites/abc` answers `index.html`; `/v1/me` answers the 503 problem+json with `request_id` equal to `X-Request-Id`. The `dev` target builds.
- `pnpm dev`: every service healthy after 20 s, `console-dev` included. `check-isolation.sh`: all checks pass, with the new `console-dev` probes (no route out, refuses TLS 1.2 and plain HTTP, verified TLS 1.3 from Nginx, `/` through the published port is HTML from `console-dev`). On Docker Desktop, the console through Nginx loads with no console errors under the dev policy. A CSS edit reached the browser over `wss://localhost:8443` in 252 ms without `CHOKIDAR_USEPOLLING`. Vite 8.4.2 reads that variable itself.

**Phase 5 (checks and CI), 2026-12-14.**

- **Bundle budget** (`check:budget` on the production build): first-load JavaScript 169.3 KiB gzip and 531.2 KiB raw; first-load CSS 14.8 KiB gzip and 89.5 KiB raw. There are no lazily loaded chunks in F-02 (the production feature list is empty). A route chunk's own CSS, when it has any, is checked against the CSS limit. Negative check: 300 KiB of random bytes appended to the entry chunk fails both limits.
- **First load** on the image (macOS, Docker Desktop): a median of 280 ms over five runs (276–292 ms); 258 KB transferred; LCP and the shell-ready mark were 10 ms apart. This is the empty-shell baseline; from F-31 on the test measures a real page.
- **Found:**
  - The planned no-flash test cannot catch a missing `theme-init.js`. The parser's `data-theme="dark"` is not a mutation, so React setting the theme later still showed only the stored value. The test now also requires the first `data-theme` mutation to carry the stored theme before `<body>` exists. Negative check: with the script tag removed from the built `index.html`, the test fails.
  - Base UI keeps the menu open after a radio choice. The CSP flow picks Light and then Dark in one opening and closes the menu with Escape.
- **Beside the plan:**
  - The shell specs run both themes inside the single `shell` project (a `theme` test option), instead of one project per theme.
  - `playwright.image.config.ts` has `IMAGE_TRUST_ANY_CERT=1` for local runs only, because Chromium on macOS does not read the NSS database. CI never sets it, so there the browser verifies the dev CA.
  - `answerMe` takes a network error as `{ networkError: true }`, because a string literal beside persona ids is lost in the union type.
- **Negative checks on the running image:**
  - an inline `<style>` in `index.html` fails the CSP test;
  - an `<img>` from another origin fails the request check;
  - removing the headers include from `/assets/` fails the headers test;
  - a remote stylesheet `<link>` in the image's `index.html` fails the offline check.
- `pnpm test:e2e`: 182 story tests, the drift test, 26 console component tests and 23 `shell` tests. On the image: 8 tests (the image project).
- **First CI run** (run 49251551362, on the phase 5 push): every job passed. In `console-image`, Chromium verified TLS through the NSS database (no `IMAGE_TRUST_ANY_CERT`). The 8 image tests passed, the first-load median was 460 ms on the shared runner, and the offline check passed on the image's files.

**Phase 6 (documents), 2026-12-14.**

- **`docs/backlog.md`:**
  - F-02's stub line and its registration sentence are reworded as in Technical Plan §11.
  - F-04 gains the `/v1/me` line, which lists the five items under Deferred to F-04.
  - F-31 gains the preview move, the tooltip hover and the API helper.
  - F-39 gains the preview move.
  - F-29 gains HSTS.
- **Other documents:**
  - CLAUDE.md §4 and §18 are updated; `pnpm check:docs` finds no drift.
  - The RFC's F-02 bullet has its refinement note.
  - ADR-0025 has a dated note under Pinned images.
  - `apps/console/README.md` is new.
- The manual review by a person (the Verification Plan): the shell in both themes, at desktop and narrow widths, as each persona in dev. Done by the author on 2026-12-14; F-02 is `done`.

--------------------------------------------------------------------------------

*Drafted with EGM*

## Drift report (2026-12-16)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `9a1fe75`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected (Medium): dev personas.** The dev-persona machinery was removed in F-04 (F-04 design line 34, item 30 and its build notes): the persona source, `NoPersonaChosen`, the "Dev persona…" menu item and dialog, the persona list on Signed out, `src/dev/fixtures/synthetic/personas.ts`, and the `devHooks` router option. Every build loads `/v1/me`, and tests use the shared personas from `@humanagi/shared/access/fixtures`. This affects §6, items 20, 21, 34 and 37–39, and CUJs 1–3.
- **Corrected (Medium): sign-out.** Since F-04 (§10):
  - `signOut()` calls `POST /v1/auth/logout` and goes to Keycloak's logout page.
  - Signed out offers "Sign in" and "Sign in to the platform".
  - A `/no-access?reason=` route exists.
  - A 401 from `/v1/me` shows Signed out, not Can't load.

  This supersedes the state table and item 26's signature.
- **Corrected:** `FeaturePage` and the Shell read `me` from a React context (`MeContext`), which `AppLayout` fills from its own query. Only the landing route reads `me` from the router context.
- **Accepted:** the Nginx image and its template carry F-04's additions (§11 and §12):
  - `/assets-stable/`;
  - the blocked and rate-limited `/auth/` locations;
  - `limit_req_zone` and an access-log format without query strings;
  - `NGINX_ENVSUBST_FILTER=^(HTTPS_PORT|KEYCLOAK_LOGIN_RATE_PER_MIN)$`;
  - the `keycloak-theme` build input.
- **Fixed in code:** the comment on platform roles in `packages/shared/src/access/capabilities.ts` now says the role is a grant in PostgreSQL (ADR-0031), not a token claim.

## Drift report (2026-12-17)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `fabee5f`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected:**
  - **The Nginx image and template:**
    - `NGINX_ENVSUBST_FILTER` is `^(HTTPS_PORT|KEYCLOAK_LOGIN_RATE_PER_MIN|ROBOT_HOSTNAME_NAME)$`;
    - the image sets `ENV ROBOT_HOSTNAME_NAME=robots.localhost`;
    - the template has the robot hostname server block, `location = /v1/live`, and a 404 for `/v1/robot-enrollment` on the console hostname (F-07 change targets 29 and 30, F-09).
  - **The `$connection_upgrade` map** is used in the production image by `/v1/live` (F-09).
  - **The `console-image` CI job** runs `dev-robot-ca.sh init` and `dev-robot-ca.sh nginx robots.localhost` after `dev-certs.sh`, and passes `-e ROBOT_HOSTNAME_NAME=robots.localhost` to `docker run` (F-07 change target 32).

## Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected: the Nginx image and template.**
  - F-12 added the signed-file `/files/` locations and a third production include, `files-headers.conf`, copied into the image and mounted into the dev Nginx (F-12 §9).
  - F-13 added the `map-imports` location and the PUT on incoming `.pcd` keys; `NGINX_ENVSUBST_FILTER` is now `^(HTTPS_PORT|KEYCLOAK_LOGIN_RATE_PER_MIN|ROBOT_HOSTNAME_NAME|MAP_MAX_PCD_BYTES)$`, and the image sets `ENV MAP_MAX_PCD_BYTES=67108864` (F-13).
- **Corrected: `sessionStorage`.** Since F-04 phase 5 the console keeps the tab's loaded authority in `sessionStorage` under `humanagi.loaded`: the authority, the tenant ID and the organization alias, which choose the sign-in a signed-out tab offers (F-04 build notes). No name, email or token is kept there. "Nothing is kept in `sessionStorage`" in the privacy requirement no longer holds.
