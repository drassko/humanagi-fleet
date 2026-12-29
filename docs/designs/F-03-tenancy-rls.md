# F-03 Tenancy and row-level security

*   **Author:** Dragan Stankovski
*   **Status:** Done (approved and built; CI green on `develop`, 2026-12-13)
*   **Date:** 2026-12-13
*   **Backlog item:** F-03 (milestone M1; EGM Full mode)
*   **Implements:** Architecture Design Document sections "Tenancy, identity and roles" and "Data model" (Tenant, Site, Person, Membership, RoleGrant); decisions D-09 and D-14; [ADR-0014](../adr/0014-multi-tenancy-row-level-security.md); [ADR-0026](../adr/0026-keycloak-shared-realm-organizations.md)
*   **Background:** [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md) and [`RFC-m1-keycloak-spike.md`](RFC-m1-keycloak-spike.md). Decisions are cited at their permanent homes (see Inherited decisions), not at the RFC.
*   **References:** Rule numbers refer to CLAUDE.md §2. D-numbers refer to the decision log, kept identical in CLAUDE.md §17, Architecture Design Document Table 24 and [`docs/adr/README.md`](../adr/README.md) by `pnpm check:docs`. The Architecture Design Document is [`docs/architecture/architecture-design.md`](../architecture/architecture-design.md), a copy exported from its claude.ai original; an edit is made in both.

--------------------------------------------------------------------------------

## Overview

F-03 makes PostgreSQL enforce tenant isolation before any feature stores customer data. It delivers:

- the PostgreSQL roles that make row-level security (RLS) apply;
- the first data model for tenancy: the platform tables Tenant and Person, and the tenant tables Site, Membership and RoleGrant;
- a single entry point for tenant data, which sets the tenant for each transaction; the database refuses tenant tables to any other path;
- tests showing that, for every tenant table, select, insert, update and delete under one tenant's context cannot read or change another tenant's rows, and that any query outside the entry point is refused.

It also brings the `api` service into the Compose stack, behind Nginx at `/v1` over TLS 1.3, so later items have a running API to build on.

F-03 does not log anyone in. Tokens arrive in F-04. Until then, the tenant context is supplied directly in tests, and the API exposes only health endpoints.

## Inherited decisions

| Decision | Permanent home | How F-03 uses it |
| --- | --- | --- |
| Shared schema; tenant and site on every record; enforced by RLS | [ADR-0014](../adr/0014-multi-tenancy-row-level-security.md) (D-14), [ADR-0009](../adr/0009-postgresql-timescaledb-postgis.md) (D-09) | Basis for every tenant table |
| Tenant = Keycloak Organization; store the organization ID, not the alias | [ADR-0026](../adr/0026-keycloak-shared-realm-organizations.md) (D-26); spike defaults in ADR-0034 (reserved) | `tenants.keycloak_org_id`, `resolve_tenant` |
| Super admin is a platform role, not a tenant role | ADR-0031 (reserved) | `role_grants.role` has no super-admin value |
| No licence fields in M1 | `docs/backlog.md` F-03 and F-28 | `tenants` columns |
| Person (platform), Membership and RoleGrant instead of one per-tenant User | `RFC-m1-identity-tenancy.md` problem 13 (Alternative S1). This design records it in ADR-0037 and updates CLAUDE.md §15 and Table 19 | Schema |
| Site scope is enforced in the API, not in the database | [ADR-0014](../adr/0014-multi-tenancy-row-level-security.md) | Non-goal |
| TLS 1.3 with the internal CA on every internal hop | [ADR-0030](../adr/0030-tls-on-internal-hops.md) (D-30) | `api` TLS and its PostgreSQL connection |

## The Problem

Every later feature stores data that belongs to one customer: sites, robots, maps, captures, alarms. The platform serves many customers from one database (D-14, ADR-0014). If a single query forgets its `WHERE tenant_id = …`, one customer sees another's data. Code review alone cannot prevent that, so the rule is that PostgreSQL itself filters every row by tenant, with checks in the API as a second layer (rule 8).

Today nothing enforces it.

- **Bypassed RLS.** Migrations run as `postgres`, a superuser, and there is no application database user. PostgreSQL skips RLS for superusers and for table owners. Policies written today would pass their tests and still protect nothing.
- **No defined way to set the tenant.** Nothing defines how a request or a background job tells PostgreSQL which tenant it acts for, or what happens when it forgets. A query with no tenant set must not silently return zero rows, because zero rows looks like an empty tenant, not a bug.
- **An unresolved data model.** The Architecture Design Document puts `User` under Tenant, but a person's Keycloak identity is global. One person can work for several tenants with different roles, so a person, their membership of a tenant, and their role grants are different things.
- **ADR-0026 is wrong in three places.** Its request steps check the RoleGrant before setting the tenant, but the RoleGrant table is itself tenant data under RLS, so that order cannot work. It keys RoleGrant by Keycloak subject, and it plans token-based cross-tenant tests in F-03.
- **No API.** The `api` service only writes a startup log line. Compose has no `api` container, and Nginx has no `/v1` route.

F-03 fixes these in the database and the API foundation, and its ADR-0037 amends ADR-0026. F-05 (audit), F-04 (login), F-31 (users and sites) and every later feature then inherit isolation instead of re-implementing it.

## Goals

1.  **RLS applies to the application.**
    - Separate database roles:
      - a schema owner that never logs in;
      - an `api` runtime role that owns nothing and has no direct access to tenant tables;
      - a tenant role, without login, that holds all tenant-table access and is used only inside the entry point;
      - a platform role limited to platform tables.
    - No role is a superuser or has `BYPASSRLS`; a test checks each one.
2.  **The tenancy data model exists.**
    - Tables: Tenant (name, Keycloak organization ID, status, timestamps; no licence fields) and Person at platform level; Site, Membership and RoleGrant per tenant.
    - Every tenant table has `tenant_id`, RLS enabled and forced, and a policy.
    - CLAUDE.md §15 and Architecture Design Document Table 19 describe the same entities; the drift check passes.
3.  **The tenant context fails closed.**
    - All tenant-table access goes through one entry point, `db.tx`, which opens a transaction, switches to the tenant role and sets the tenant for that transaction only. The API's only other database calls are `resolveTenant` and `ping`, which touch no tenant table.
    - Any query on a tenant table outside `db.tx` is refused with "permission denied", whether or not the table has rows.
    - Inside `db.tx`, a missing or empty tenant raises "tenant context not set".
    - The same helper serves background jobs, tested with a dummy job.
4.  **Isolation is tested.**
    - A catalog test fails when any table with `tenant_id` lacks RLS, forced RLS or the standard policy, when any object in schema `app` has the wrong owner or a wider grant than designed, or when any role has more rights than designed.
    - Cross-tenant tests show that reading, inserting, updating and deleting another tenant's rows fails for every tenant table.
5.  **The API runs in the stack.**
    - `api` runs in Compose and serves TLS 1.3 on its internal port, verified against the internal CA (ADR-0030).
    - Nginx proxies `/v1` to it.
    - Errors are `application/problem+json` with the request ID.
    - `check-isolation.sh` covers the new hop, and a test checks that `api` reaches PostgreSQL over TLS 1.3.
    - CI's `compose-stack` job runs the database tests.
6.  **The request-context order is defined.**
    - The order: request ID → (from F-04: verified token, organization, tenant resolved and checked `active`, person resolved through `app.upsert_person`) → `db.tx`: begin, switch to the tenant role, set tenant, person and request ID → RoleGrant lookup through `app.current_grants()` → role and site checks → handler → commit.
    - F-04 runs the steps from `db.tx` onward in one request hook that opens the transaction for the whole request; F-03 provides `db.tx` and `app.current_grants()`.
    - ADR-0037 records this order and amends ADR-0026 on three points: the order of the request steps; RoleGrant keyed by person through Membership; cross-tenant tests with tokens moved to F-04. F-04's ADR fills in only token verification.

## Non-Goals

*   Login, token verification, MFA and `/v1/me` (F-04).
*   Audit entries and the hash chain (F-05). F-03 leaves a place for the audit write in the transaction, but writes nothing.
*   Endpoints for sites, users, invitations or tenants (F-31, F-39 "Super admin: create tenant and first tenant admin") and the bootstrap command (F-04).
*   Licence fields on tenants (F-28).
*   Object-storage tenant prefixes (first used in F-12), WebSocket filtering (F-09), and the job queue: F-12 installs pg-boss and F-20 processes jobs.
*   Per-person settings (F-04 adds that table).
*   Site-scope enforcement inside the database. ADR-0014 keeps site scope in the API, and F-03 provides the data (RoleGrant site scope) for it.

## Open Questions

*   None open. Decisions T1–T6 in the Technical Plan answer the questions on database roles, tenant lookup, fail-closed behaviour, API foundation scope, failing at the transaction start, and when migrations run.

## Critical User Journeys (CUJs)

### CUJ 1: A developer adds a tenant table

*   **Given**: the F-03 catalog test runs in CI.
*   **When**: a migration adds a table with a `tenant_id` column but forgets `FORCE ROW LEVEL SECURITY` or the policy.
*   **Then**: the catalog test fails and names the table and what is missing. The table cannot reach `develop` unprotected.

### CUJ 2: Code queries without a tenant

*   **Given**: a handler, background job or script that reads a tenant table.
*   **When**: it runs without going through `db.tx`, including on a reused pooled connection after an earlier `db.tx` committed.
*   **Then**: PostgreSQL refuses the query with "permission denied", whether or not the table has rows. It never returns zero rows instead of an error.

### CUJ 3: One tenant tries to reach another's data

*   **Given**: tenants A and B, each with sites, memberships and grants.
*   **When**: a transaction with tenant A's context selects, inserts, updates or deletes tenant B's rows, by ID or in bulk.
*   **Then**: selects return no B rows, and writes fail or affect zero rows. This holds for every tenant table.

### CUJ 4: The stack starts with the API

*   **Given**: a fresh clone and `pnpm dev`.
*   **When**: the stack starts.
*   **Then**:
    *   `api` becomes healthy within the existing 120 s budget;
    *   `https://localhost:8443/v1/health` answers through Nginx over TLS 1.3 (8443 is the dev host port published for Nginx's 443, `HTTPS_PORT`);
    *   `api` connects to PostgreSQL as its runtime role over TLS 1.3 with `verify-full`;
    *   `check-isolation.sh` passes, including the new probes.

## Technical Plan (Architecture)

### Decisions

| ID | Question | Decision |
| --- | --- | --- |
| T1 (T1-B) | Who creates the database roles and their passwords | A migration creates the roles without login. A provisioning step gives the login roles their login and password from `.env`. |
| T2 (T2-B) | How the API turns an organization ID into a tenant before a tenant context exists | The `api` role cannot read `tenants` or `persons`. It may only call narrow `SECURITY DEFINER` functions, starting with `app.resolve_tenant(org_id)`. |
| T3 (T3-A) | What happens when no tenant is set inside a transaction | Every policy calls `(SELECT app.current_tenant())`, which raises "tenant context not set" when the setting is missing or empty. |
| T4 (T4-A) | How much API foundation F-03 builds | The full foundation: TLS 1.3, request and correlation IDs, problem+json, OpenAPI from route schemas, a rate-limit plugin wired in but unused, health and readiness, graceful shutdown and a route-registry hook for F-05. |
| T5 (T5-B) | How a path that skips `db.tx` fails | A tenant role, `humanagi_tenant_rw`, holds all tenant-table access. `humanagi_api` can switch to it but does not inherit its rights; `db.tx` switches with `SET LOCAL ROLE`. Every other path gets "permission denied". |
| T6 (T6-A) | When migrations and role provisioning run | Automatically in dev only (`pnpm dev`). Installs run them only through `humanagi upgrade` (F-29), after its backup. |

These refine D-09 and D-14 without changing them. No existing ADR covers database roles or the tenant context, so F-03 writes **ADR-0037 "Database roles and tenant context"** (decision D-37; D-31 to D-36 are reserved for ADR-0031 to ADR-0036): T1–T3, T5, T6, the rule that all tenant-table access goes through `db.tx`, the rule for definer functions (T2), the request-context order (Goal 6) and the amendments to ADR-0026.

### Overall shape

```text
 browser / test client
        │ HTTPS 443 (published as HTTPS_PORT, 8443 in dev), TLS 1.3
        ▼
 ┌──────────────┐  /auth/  ──────────────────────────▶ keycloak:8443
 │    nginx     │  /v1/ready ──▶ 404 (readiness is internal only)
 │              │  /v1/  (proxy_ssl_verify, TLS 1.3, X-Request-Id,
 └──────┬───────┘         X-Forwarded-For = $remote_addr)
        ▼
 ┌────────────────────────────────────────────────────────────────┐
 │ api (Fastify, HTTPS on internal port api:8443, not published)  │
 │                                                                │
 │  onRequest: request ID ──▶ [F-04: verify token, resolve tenant]│
 │  route config: schema, audit action (registry), rate limit     │
 │  db.tx(ctx, fn) ──▶ BEGIN; SET LOCAL ROLE humanagi_tenant_rw   │
 │                     set tenant, person, request ID (local)     │
 │                     [F-04: app.current_grants(), role checks]  │
 │                     fn(query) = handler   [F-05: audit row]    │
 │                     COMMIT / ROLLBACK                          │
 │  error handler ──▶ application/problem+json + request ID       │
 └──────┬─────────────────────────────────────────────────────────┘
        │ TLS 1.3, verify-full, user humanagi_api
        ▼
 ┌────────────────────────────────────────────────────────────────┐
 │ postgres, schema app (owned by humanagi_owner)                 │
 │   platform tables: tenants, persons   (no grant to api)        │
 │   tenant tables:   sites, memberships, role_grants             │
 │     privileges only for humanagi_tenant_rw                     │
 │     FORCE RLS; policy for tenant_rw and owner:                 │
 │     tenant_id = (SELECT app.current_tenant())                  │
 │   functions: current_tenant(), current_person(),               │
 │              current_grants(), resolve_tenant(org_id)          │
 └────────────────────────────────────────────────────────────────┘
        ▲                         ▲
   migrate (dbmate, one-shot)   db-provision (psql, one-shot)
   creates roles NOLOGIN,       sets LOGIN + passwords for
   schema, tables, policies     humanagi_api, humanagi_platform
   (dev: run by pnpm dev; installs: run by humanagi upgrade)
```

### Database roles (T1, T5)

Four roles, all created by the first F-03 migration with `NOLOGIN` *(Changed later; see "Drift report (2026-12-17)" at the end.)*:

| Role | Owns | May do | Logs in |
| --- | --- | --- | --- |
| `humanagi_owner` | Schema `app` and every table, view, function and sequence in it | Everything in `app`; nothing else | Never. Migrations switch to it with `SET LOCAL ROLE` |
| `humanagi_tenant_rw` | Nothing | `SELECT, INSERT, UPDATE, DELETE` on tenant tables; `EXECUTE` on `current_tenant`, `current_person`, `current_grants` | Never. `humanagi_api` switches to it inside `db.tx` |
| `humanagi_api` | Nothing | `USAGE` on `app`; `EXECUTE` on `resolve_tenant`; member of `humanagi_tenant_rw` with `INHERIT FALSE, SET TRUE`; no direct access to any table | Yes, from `db-provision` |
| `humanagi_platform` | Nothing | `SELECT, INSERT, UPDATE` on `tenants` and `persons`; no tenant tables | Yes, from `db-provision` (used by F-04's bootstrap commands and by F-03's test fixtures) |

- None of the four is a superuser or has `BYPASSRLS`, `CREATEROLE` or `CREATEDB`.
- **Why a separate tenant role (T5).** `INHERIT FALSE` means `humanagi_api` does not get the tenant role's rights just by being a member; it must run `SET ROLE` first (PostgreSQL 16 and later; the stack runs 17). `SET LOCAL ROLE` ends with the transaction. A raw connection, a script, or a pooled connection after `COMMIT` therefore has no access to tenant tables at all.
- `migrate` keeps connecting as `postgres`, because it creates roles and extensions. Every migration that creates objects starts with `SET LOCAL ROLE humanagi_owner`, so the owner, not `postgres`, owns what it creates. It ends with `RESET ROLE`: dbmate writes its own row in `public.schema_migrations` in the same transaction, and that write must run as `postgres`. The catalog test checks that every object in `app` is owned by `humanagi_owner`.
- **Data steps.** The policies also bind `humanagi_owner` (see Schema → RLS), so a backfill or data fix on a tenant table run as the owner would see no rows or raise "tenant context not set". Data steps on tenant tables therefore run after `RESET ROLE`, as `postgres`, in a section of the migration marked `-- data step`. A superuser bypasses RLS, so the step sees every tenant. Schema changes stay under `humanagi_owner`.
- The role migration is safe to run on a cluster where the roles already exist (a `DO` block checks `pg_roles` first), because roles belong to the cluster, not the database.
- PostgreSQL grants `EXECUTE` on new functions to `PUBLIC` by default. The migration runs `ALTER DEFAULT PRIVILEGES FOR ROLE humanagi_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`, and each function grants `EXECUTE` only to the roles that need it.
- `humanagi_api` has `search_path = app, public`, `statement_timeout = 30s` (30 seconds) and `idle_in_transaction_session_timeout = 60s`, set on the role (`ALTER ROLE … SET`). `humanagi_platform` has `search_path = app, public`. Settings made at login stay in force after `SET ROLE`.
- **Extensions.** PostGIS and TimescaleDB live in schema `public`. The runtime roles keep PostgreSQL's default `USAGE` on `public` and reach extension functions through `search_path`. PostgreSQL 15 and later already deny them `CREATE` there, so F-03 changes no privilege on `public`.

**Provisioning.** A one-shot service, `db-provision`, sets the login and passwords. It uses the PostgreSQL image already pulled for `postgres`, so it adds no image. It connects as `postgres` with `verify-full` and runs `deploy/compose/postgres/provision-roles.sql` through `psql`:

- `SET log_statement = 'none'` and `SET log_min_error_statement = panic` first, as `020_keycloak_db.sh` does, so a password never reaches the server log;
- it reads `API_DB_PASSWORD` and `PLATFORM_DB_PASSWORD` from its environment with `\getenv`, so no password appears on a command line, and stops with a message naming any variable that is missing or empty;
- `ALTER ROLE humanagi_api LOGIN PASSWORD :'api_password'` and the same for `humanagi_platform`.

Running it again changes nothing except a password that changed in `.env`. Both passwords are new `# secret` keys in `.env.example`. On an existing `.env`, `dev-secrets.sh` appends any missing key with a newly generated value and leaves existing keys untouched, so existing clones get them without a reset.

**When migrations and provisioning run (T6).**

- The base `docker-compose.yml` keeps `migrate` and `db-provision` in profile `tools`. `api` does not depend on them.
- In dev, `pnpm dev` (`dev.sh`) runs `migrate up` and then `db-provision` as explicit one-shot steps after `postgres` is healthy, and only then starts the rest of the stack. A failed step stops `pnpm dev` with that step's log.
- On installs, `humanagi upgrade` (F-29) runs: backup → `migrate` → `db-provision` → restart. A restart or a new image never migrates on its own.
- `pnpm db:migrate` keeps working.

### Schema

All tables live in schema `app`. IDs are `uuid` with a server default (`gen_random_uuid()`). Timestamps are `timestamptz`, UTC.

| Table | Kind | Columns (F-03) | Notes |
| --- | --- | --- | --- |
| `tenants` | Platform | `id`, `name`, `keycloak_org_id` (unique), `status` (`active` \| `suspended`), `created_at`, `updated_at` | No licence fields (F-28). F-39 (ADR-0034, reserved) adds `provisioning` with a migration. No grant to `api` |
| `persons` | Platform | `id`, `keycloak_subject` (unique), `display_name`, `email`, `created_at`, `updated_at` | One row per human, global across tenants. No grant to `api` |
| `sites` | Tenant | `id`, `tenant_id`, `name`, `timezone` (IANA name), `address` (nullable), `created_at`, `updated_at` | A site is a plant or building where robots work. Escalation contacts arrive with alarms (F-22) |
| `memberships` | Tenant | `id`, `tenant_id`, `person_id`, `status` (`invited` \| `active` \| `suspended`), `created_at`, `updated_at` | Unique (`tenant_id`, `person_id`). F-31 creates memberships as `invited` when it sends an invitation. Only `active` memberships grant access (see Authorisation lookup) |
| `role_grants` | Tenant | `id`, `tenant_id`, `person_id`, `role`, `site_id` (nullable), `created_at` | `role` is one of `tenant_admin`, `site_manager`, `operator`, `analyst`, `viewer`. `site_id` null means the whole tenant, including future sites. A `tenant_admin` grant is always tenant-wide. Super admin is not a tenant role (ADR-0031, reserved) |

**Columns.**

- Enumerated values are `text` with a `CHECK` constraint, not PostgreSQL enums, so adding a value later (F-39's `provisioning`) replaces one constraint.
- `created_at` and `updated_at` are `timestamptz NOT NULL DEFAULT now()`; a trigger keeps `updated_at` current.
- Every `id` is `uuid PRIMARY KEY DEFAULT gen_random_uuid()`; every `tenant_id` and `person_id` is `uuid NOT NULL`.

| Table | Column specifications |
| --- | --- |
| `tenants` | `name text NOT NULL`, 1–200 characters; `keycloak_org_id text NOT NULL UNIQUE`; `status text NOT NULL DEFAULT 'active'` |
| `persons` | `keycloak_subject text NOT NULL UNIQUE`; `display_name text NOT NULL`; `email text`, nullable and not unique: Keycloak owns identity, and an email can be missing, can change, or can be shared by a service account |
| `sites` | `name text NOT NULL`, 1–200 characters, `UNIQUE (tenant_id, name)`; `timezone text NOT NULL`, checked as an IANA name by the API that writes sites (F-31), not by the database, because `pg_timezone_names` changes with tzdata updates; `address text`, nullable |
| `memberships` | `status text NOT NULL DEFAULT 'invited'` |
| `role_grants` | `role text NOT NULL`; `site_id uuid`, nullable; `created_at` only: a grant is never edited, it is deleted and re-created |

- **Foreign keys cannot cross tenants.** `role_grants` references `memberships` and `sites` through composite keys: (`tenant_id`, `person_id`) → `memberships (tenant_id, person_id)` and (`tenant_id`, `site_id`) → `sites (tenant_id, id)`. A grant therefore cannot exist without a membership of the same person in the same tenant, and never points at another tenant's membership or site, even through a bug in a `SECURITY DEFINER` function. Removing a membership removes its grants.
- **Indexes.** Every tenant table has an index whose first column is `tenant_id`. Unique constraints that start with `tenant_id` count.
- **RLS.** Every tenant table has `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY` and one policy, `tenant_isolation`, for `humanagi_tenant_rw` and `humanagi_owner`, with `USING` and `WITH CHECK` both `tenant_id = (SELECT app.current_tenant())`.
  - Inside `db.tx` the policy limits every statement to the current tenant.
  - With `FORCE`, the policy also applies to the owner, including migrations running as the owner; data steps therefore run as `postgres` (see Database roles).
  - Because the policy applies to the owner, a `SECURITY DEFINER` function owned by `humanagi_owner` that touches a tenant table therefore sees only the tenant in `app.tenant_id`, and fails when none is set. This is how platform-side writes reach tenant tables, for example the first admin's membership written when a tenant is created (F-39).
- **CLAUDE.md §15 and Architecture Design Document Table 19** replace "User, RoleGrant" with Person (Platform), Membership (Tenant) and RoleGrant (person and role in a tenant, optional Site; requires a Membership).

### Tenant lookup (T2)

`app.resolve_tenant(org_id text) RETURNS TABLE (tenant_id uuid, status text)`:

- `SECURITY DEFINER`, owned by `humanagi_owner`, with a fixed `search_path = pg_catalog, app, pg_temp`;
- returns at most one row from `tenants`; returns no row for an unknown organization;
- `EXECUTE` granted to `humanagi_api` only.

F-04 calls it after verifying the token and before opening the tenant transaction. It returns the status; F-04 accepts requests only for `active` tenants and refuses any other status with 403. F-04 adds `app.upsert_person(subject, name, email)`, returning `persons.id`, the same way.

**Rule for definer functions.** A `SECURITY DEFINER` function that reads `persons` returns only the caller's own row (matched by Keycloak subject) or persons with a membership in `app.current_tenant()`. It never takes an arbitrary person ID without that check. Every definer function has a fixed `search_path` and its own test, including a cross-tenant test where it reads tenant or person data and a check that `PUBLIC` cannot call it.

### Tenant context and failing closed (T3, T5)

There are two layers.

1. **The door (T5).** Outside `db.tx`, `humanagi_api` has no rights on tenant tables. Any query on them is refused with SQLSTATE `42501` "permission denied", whether or not the table has rows and whatever the plan.
2. **The row (T3).** Inside `db.tx`, every policy calls `app.current_tenant()`, a `STABLE` PL/pgSQL function owned by `humanagi_owner`:
   - it reads `current_setting('app.tenant_id', true)`;
   - if the result is null or an empty string, it raises `tenant context not set`. The SQLSTATE is PL/pgSQL's generic `P0001`; the fixed `HINT` `humanagi:tenant-context` is what identifies it;
   - otherwise it returns the value cast to `uuid`. A value that is not a UUID raises the cast error (`22P02`), which is also a failure, not zero rows.

An empty string matters because `set_config(…, true)` is local to the transaction. After `COMMIT`, a pooled connection still knows the setting name and returns `''`, not null.

**Limit.** The second layer runs only when PostgreSQL evaluates the policy, which it may skip on an empty table. This matters only for code that switches to `humanagi_tenant_rw` without setting a tenant. `db.tx` always sets a validated tenant ID before running anything else, so in practice the first layer decides.

**Performance.** Policies call the function as a scalar subquery, `(SELECT app.current_tenant())`. PostgreSQL evaluates it once per statement as an InitPlan, whatever the plan, and can use the result as an index key on `tenant_id`. Without the subquery, a full-table scan would call the PL/pgSQL function once per row. That matters on single-tenant installs (dedicated and self-hosted), where every row has the same `tenant_id` and PostgreSQL scans the whole table. F-03 records the plans once: 200,000 `sites` rows across 20 tenants, and the same number in a single tenant, with `EXPLAIN (ANALYZE, BUFFERS)` for a tenant-wide select. The results go into this design's build notes. It is a measurement, not a CI gate; the catalog test checks the policy form.

**Authorisation lookup.** F-03 provides the function F-04's RoleGrant step must call.

- `app.current_person()` reads `app.person_id`, which holds `persons.id`, and raises "person context not set" if it is missing or empty.
- `app.current_grants() RETURNS TABLE (role text, site_id uuid)` is a SQL function that runs with the caller's rights (`SECURITY INVOKER`, `STABLE`). It returns the grants from `role_grants` joined to `memberships`, for `person_id = (SELECT app.current_person())` and `memberships.status = 'active'`.
- It runs inside `db.tx` as `humanagi_tenant_rw`, so RLS also limits it to the current tenant. An `invited` or `suspended` member gets no grants, so suspending someone takes effect on their next request.
- `EXECUTE` is granted to `humanagi_tenant_rw` only.

### Database access from the API

All database code lives in `services/api/src/db/`. The repository layout (ADR-0025) has no shared database package. When `robot-link` or `ingest` need the same code (F-08, F-11), that item extracts it under an ADR.

The module exports a factory, not a pool:

- `createDb(config)` returns `{ tx, resolveTenant, ping, close }`.
- `tx(ctx, fn)`:
  - takes `ctx = { tenantId, requestId, personId? }`, and checks that the IDs are UUIDs before touching the database;
  - opens the transaction and switches to the tenant role, then sets the tenant, person and request ID local to the transaction;
  - calls `fn(q)`, where `q` exposes only parameterised `query`;
  - commits, or rolls back on any thrown error;
  - always releases the connection.
- `tx` has no option to skip the tenant. `fn` must not keep `q` after it returns; `q` refuses calls once the transaction has ended.
- `resolveTenant(orgId)` calls `app.resolve_tenant` outside a tenant transaction.
- `ping()` runs `SELECT 1` as `humanagi_api`, for readiness.
- `close()` drains the pool, for shutdown.

**Single entry point.** An ESLint `no-restricted-imports` rule forbids importing the PostgreSQL driver anywhere in `services/api` except `src/db/` and the database tests. The raw pool is never exported. Outside `services/api`, the database itself refuses tenant tables to any path that does not switch to the tenant role (T5).

**Jobs.** `withJobTenant(db, job, fn)` reads `tenant_id` from the job's payload, refuses a job without one, and calls `db.tx({ tenantId, requestId: job.id }, fn)`. F-03 tests it with a dummy job object. F-12 installs pg-boss; F-20 runs every job through this helper and adds the Python workers' equivalent, including the role switch (backlog: "Stub until F-20").

**Driver.** `pg` (node-postgres), with `ssl: { ca, rejectUnauthorized: true, servername: 'postgres' }` and TLS 1.3 minimum. It supports per-connection TLS options and transaction-local `set_config`, which `db.tx` needs.

**Errors.** A refused query (any `42501`; the driver does not report which table) and "tenant context not set" both become an internal problem type. The client sees a generic 500 with the request ID; the log records the cause.

### API foundation (T4)

Fastify 5, TypeScript, entry point `services/api/src/index.ts`.

- **TLS.** HTTPS on the internal port `api:8443`, `minVersion: 'TLSv1.3'`, certificate from `/etc/humanagi/tls`. No plain HTTP listener. The port is not published.
- **Request and correlation IDs.**
  - Nginx sets `X-Request-Id $request_id`. The API accepts an incoming `X-Request-Id` only if it is 1–64 characters of `[A-Za-z0-9-]`; otherwise it generates a UUID.
  - `X-Correlation-Id` is passed through under the same rule, and defaults to the request ID.
  - Both are returned as response headers and bound to the request logger, the logger from F-00 (repository scaffolding), which redacts secrets.
  - One log line per request, "request completed", with method, path (no query string, which may hold secrets), status, duration and both IDs. Fastify's own request logging is off: it logs before the correlation ID is bound, and the shared redaction flattens the raw request objects it logs (found during the build). `/v1/health` and `/v1/ready` log at `debug`, because the container health check polls them.
- **Errors.** One error handler and one not-found handler return `application/problem+json` (RFC 9457) with `type`, `title`, `status`, `detail` and `request_id`.
  - `type` is a stable URN, `urn:humanagi:problem:<slug>`.
  - Starting slugs: `not-found`, `validation`, `bad-request`, `internal`, `service-unavailable`, `rate-limited`. `bad-request` covers Fastify's own client errors (malformed JSON, unsupported media type, body too large), which would otherwise become 500s; it was added during the build.
  - For 5xx responses, `detail` is a fixed sentence, never the error's message, so secrets and SQL never reach a client (rule 15).
- **Schemas and OpenAPI.**
  - Every route declares JSON Schema for its request and response, written with TypeBox, which is Fastify's TypeScript type provider.
  - `@fastify/swagger` builds OpenAPI 3.1 from them.
  - The document is served at `/v1/openapi.json` only when `NODE_ENV=development`.
  - The OpenAPI diff check in CI (CLAUDE.md §21) starts in F-04, when there is a real endpoint to compare.
- **Rate limiting.**
  - `@fastify/rate-limit` is registered with `global: false` and an in-memory store; limits are per process, which matches the single-host deployment.
  - The key is the client address. Nginx overwrites `X-Forwarded-For` with `$remote_addr`, and Fastify trusts exactly one proxy hop, so a client cannot choose its own key. The trust is a function, `trustNginxHop`: it reads `X-Forwarded-For` only when the immediate peer (hop 0) has a private address, which is the Docker network Nginx connects from. A numeric `trustProxy: 1` cannot be used: Fastify 5.12 deliberately treats any hop count as "trust nothing", because a hop count cannot check who the peer is (found during the build).
  - A route opts in through `config.rateLimit`. Going over the limit returns 429 problem+json with `Retry-After`.
  - No F-03 route uses it; a test route proves the wiring and the key. F-31 applies it to invitation acceptance, and the Data API (F-27) adds its own tiers.
- **Route registry.** An `onRoute` hook records every route. A route declares `config.audit` as either `{ action: '<name>' }` or `'none'`. A `POST`, `PUT`, `PATCH` or `DELETE` route without it stops the server at startup with a message naming the route. F-03 has no state-changing routes; a test proves the check. F-05 turns the declared action into the audit write.
- **Health.**
  - `GET /v1/health`: liveness; 200 if the process is serving; no database call. Public through Nginx.
  - `GET /v1/ready`: readiness; 200 only if `db.ping()` succeeds as `humanagi_api` and the server is not shutting down; otherwise 503 problem+json. Not reachable through Nginx, which answers 404, so the database state is visible only inside the Docker network.
  - Neither returns version or configuration details.
- **Graceful shutdown.** On `SIGTERM` or `SIGINT`: readiness switches to 503; `fastify.close()` stops accepting connections and waits for requests in flight, for at most 10 s; then `db.close()`; then exit. Compose gives the container `stop_grace_period: 15s`.

### Container, proxy and checks

- **Image.** `services/api/Dockerfile`, multi-stage: install with pnpm, then `pnpm deploy --prod --legacy` the api workspace onto a pinned Node 24 image, running as a non-root user. `--legacy` copies `@humanagi/shared` into the image. pnpm 10's default `deploy` needs `injectWorkspacePackages: true` instead, which would also copy workspace packages in local development, so edits to `packages/shared` would not reach `api` until the next install (changed during the build). The `files` field of both packages keeps tests out of the image, and the copied files are owned by root, so the service cannot change its own code.
- **Runtime.** The image runs the TypeScript source through `tsx` (`node --import tsx src/index.ts`); there is no compile step, and `tsx` is a production dependency. Node's own type stripping is not used: it does not map the `.js` import specifiers the code uses to `.ts` files, and it refuses files under `node_modules`, where `@humanagi/shared` is deployed.
- **Test stage.** A `test` stage of the same Dockerfile keeps the dev dependencies and the workspace source; `api-test` is built from it.
- **Dev.** The dev override mounts the source and runs `tsx watch` (CLAUDE.md §18).
- **Health check.** A Node script requests `https://localhost:8443/v1/ready` inside the container, trusting `ca.pem`.
- **Configuration**, from `.env`: database host, name and user `humanagi_api`, `API_DB_PASSWORD`, TLS paths, `NODE_ENV`, log level. `restart: unless-stopped`. Networks: `internal` only.
- **Certificate.** `dev-certs.sh issue api "DNS:api"` writes `certs/api/`. The container mounts only that folder.
- **Nginx.** A `location /v1/` block follows `/auth/`, with these settings:
  - a variable upstream with the Docker resolver, so Nginx starts without `api`;
  - `proxy_ssl_verify on`, `proxy_ssl_name api`, TLS 1.3 only;
  - sets `X-Request-Id`, `X-Forwarded-Proto`, and `X-Forwarded-For $remote_addr` (overwritten, unlike `/auth/`, which appends).
- **Nginx `location = /v1/ready`** returns 404 with a fixed `application/problem+json` body of type `not-found`.
- **Port 80** stays redirect-only.
- **`check-isolation.sh` gains:**
  - `api` has no route out;
  - `api:8443` refuses TLS 1.2 and plain HTTP;
  - TLS 1.3 to `api:8443/v1/health` and `api:8443/v1/ready` verifies against the CA from inside `nginx`, and both answer 200;
  - `https://localhost:${HTTPS_PORT}/v1/health` answers 200 through Nginx, and `/v1/ready` answers 404;
  - an unknown `/v1/…` path answers 404 with `Content-Type: application/problem+json`;
  - `http://…/v1/health` answers 301 to `https://`.

### Tests

The database is not published outside the Docker network (rule 14), so database tests run inside it.

- **Where they run.** A one-shot `api-test` service (profile `tools`), built from the `test` stage of `services/api/Dockerfile`, runs Vitest on the `internal` network. It mounts nothing from the host except its CA folder. `pnpm test:db` builds and starts it. Unit tests that need no database stay in `pnpm test`.
- **What each test file proves.** The cases are listed once, in files 30–37 of the implementation plan.
  - Catalog and role test (file 33): every table with `tenant_id` has forced RLS, the standard policy for exactly `humanagi_tenant_rw` and `humanagi_owner`, and an index led by `tenant_id`; every object in `app` is owned by `humanagi_owner` and grants no more than designed; no role has more rights than designed; an unprotected table is named (CUJ 1); `api` connects over TLS 1.3.
  - Cross-tenant test (file 34): for every tenant table, taken from the catalog, no select, insert, update or delete under tenant A's context reaches tenant B's rows (CUJ 3).
  - Fail-closed test (file 35): every path outside `db.tx` is refused with `42501`, whether or not the table has rows; the tenant role with no tenant set raises "tenant context not set" (CUJ 2).
  - Function tests (file 36): `resolve_tenant` and `current_grants` follow the rule for definer functions and the membership status.
  - Job test (file 37), and API unit tests without a database (files 30–31): problem+json, request IDs, the route-registry check, the rate-limit key, readiness during shutdown.
- **CI.** The `compose-stack` job runs `pnpm test:db` after `check-isolation.sh`.

## Risks & Mitigations

| Risk | Effect | Mitigation |
| --- | --- | --- |
| `migrate` or `db-provision` fails | `api` never becomes ready | Dev: `pnpm dev` stops at the failed step with its log. Installs: `humanagi upgrade` stops before restarting, with the backup already taken (T6) |
| A fresh install starts without running the upgrade step | `api` fails readiness, because its role cannot log in | Install documentation and F-29's `humanagi install` run the same steps. The failure is visible, not silent |
| A migration ends without `RESET ROLE` | dbmate cannot record it; the migration rolls back and `migrate` fails | The rule in Database roles; the first `migrate up` in the build checks it |
| A data step on a tenant table runs as the owner | It silently changes no rows, or fails with "tenant context not set" | Data steps run as `postgres` in a marked `-- data step` section (Database roles); review checks for the marker |
| A migration forgets `SET LOCAL ROLE humanagi_owner` | An object owned by `postgres`; a superuser-owned definer function would bypass RLS | Catalog ownership and definer-owner checks |
| `SECURITY DEFINER` functions grow into a bypass around RLS | Data leaks across tenants | The rule for definer functions, fixed `search_path`, catalog checks, and one test per function |
| A code path skips `db.tx` (script, worker, future service) | Without T5: a cross-tenant read, or a silent empty result | "Permission denied" from the tenant role design (T5). F-20 copies the role switch for Python workers |
| Running out of database connections on a cluster shared with Keycloak | Requests wait or fail | Pool `max: 10` against PostgreSQL's default `max_connections` of 100; revisited when `robot-link` and `ingest` connect |
| Long transactions hold pooled connections | Pool exhaustion | `statement_timeout = 30s` and `idle_in_transaction_session_timeout = 60s` on `humanagi_api`. Handlers do not call Keycloak or other services inside `db.tx` |
| Passwords on a command line or in the server log | Exposure in process lists or logs | `\getenv` in the provisioning script; statement logging off first. Passwords exist only in `.env` (mode 600) and the containers that need them |
| Superuser credentials in a second container (`db-provision`) | Wider exposure | Same exposure as `migrate`. Accepted: both are one-shots on the internal network |
| An error message reaches a client | Leaks SQL or secrets | 5xx problem details carry a fixed sentence (rule 15) |
| The OpenAPI layout or rate-limit settings turn out wrong (T4) | Rework in F-04 or F-31 | Rate limiting is wired but not applied; OpenAPI is served only in development |
| Rollout and rollback | A migration cannot be undone by rolling back the images | Migrations are forward-only (ADR-0025); a mistake is fixed by a new migration. Existing dev stacks get the new roles without a volume reset. Changes to start order are reverted by reverting the Compose and script files |

## Alternatives Considered

`RFC-m1-identity-tenancy.md`'s "Alternatives Weighed" list covers invitations, components and Keycloak, not F-03. The alternatives below are the options put to the author while drafting and reviewing this design (T1–T6). In each group, the missing letter is the chosen option. S1 and S2 were settled earlier, and this design depends on them.

### Database roles (T1)

#### Alternative T1-A: Create the roles in the Postgres init script

*   **Pros**: Follows the existing `020_keycloak_db.sh` pattern. No extra one-shot container. Migrations only grant privileges.
*   **Cons**: The init script runs only on an empty volume. Existing dev stacks and every upgraded install never run it, so adding or changing a role means `pnpm dev:down -v` in dev and a second, separate path for `humanagi upgrade` (F-29).
*   **Reason for Rejection**: Rejected by author: role changes must reach existing databases without deleting data, which an init-only script cannot do.

#### Alternative T1-C: The provisioning step creates the roles with their passwords

*   **Pros**: All role handling in one place. Migrations stay free of `CREATE ROLE`.
*   **Cons**: A database migrated without the step, for example in a test harness, has no roles, so the grants in migrations fail. Role definitions live outside the forward-only migration history, where review and the forward-only check do not see them.
*   **Reason for Rejection**: Rejected by author: roles and their grants belong in the versioned, forward-only history; only passwords stay out of it.

### Tenant lookup (T2)

#### Alternative T2-A: Platform tables without RLS, read-only for the API

*   **Pros**: Simplest to write. New lookups, such as "list my tenants" for the tenant switcher, need no migration.
*   **Cons**: Any API code, through a bug or a careless query, can list every tenant's name and status and every person's name and email across tenants. That is personal data the API never needs in bulk.
*   **Reason for Rejection**: Rejected by author: the API gets only the answers it needs, through narrow functions. The cost is one function and one test per new need.

### Failing closed inside a transaction (T3)

#### Alternative T3-B: Let the type cast raise

*   **Pros**: No function call.
*   **Cons**: The errors say "unrecognized configuration parameter" or "invalid input syntax for type uuid", not "tenant context not set". The API must translate two unrelated error codes, a developer reading the database log sees a cryptic message, and the design depends on the empty-string behaviour of pooled connections staying as it is.
*   **Reason for Rejection**: Rejected by author: a clear error is worth the function call, which runs once per statement because policies call it as a scalar subquery.

#### Alternative T3-C: Zero rows in the database, the guard in the API

*   **Pros**: No error path in PostgreSQL. Relies on `db.tx` being the only way into tenant tables, which the lint rule enforces inside `services/api` only.
*   **Cons**: Code that reaches the database by another path (a script, a Python worker, a future service) gets zero rows when it forgets the tenant. That looks like an empty tenant, not a bug (see The Problem).
*   **Reason for Rejection**: Rejected by author: the database itself must fail when the tenant is missing, whichever code path reaches it.

### API foundation (T4)

#### Alternative T4-B: Only what F-03 needs

*   **Pros**: A smaller F-03 and a lighter review. OpenAPI layout and rate-limit tiers are decided when a real endpoint exists (F-04's `/v1/me`, F-31's invitation acceptance).
*   **Cons**: F-04, F-05 and F-31 each add a piece of the foundation, so three designs must agree on conventions, and the route-registry hook waits for F-05.
*   **Reason for Rejection**: Rejected by author: later items should plug into one existing pattern. The risk that OpenAPI layout or rate-limit settings need rework in F-04 or F-31 is accepted; rate limiting is wired without being applied, and OpenAPI is served only in development.

### Paths that skip the entry point (T5)

#### Alternative T5-A: Reword the goal to "raises an error whenever the query evaluates a row"

*   **Pros**: No new role; the design stays as first drafted.
*   **Cons**: Code outside `db.tx` that queries an empty table, or looks up an ID that does not exist, gets no rows and no error, and can read "nothing there" as a real answer.
*   **Reason for Rejection**: Rejected by author: failing must not depend on whether a table has rows.

#### Alternative T5-C: `db.tx` calls `app.current_tenant()` once after setting it

*   **Pros**: No new role; the API's own path always fails when the tenant is missing.
*   **Cons**: Only the API's own path is covered. Scripts, workers and future services would still depend on the second layer (`app.current_tenant()` raising inside policies), which does not run on an empty table.
*   **Reason for Rejection**: Rejected by author: the guarantee must hold for every path, which only a privilege check at the transaction start gives.

### When migrations run (T6)

#### Alternative T6-B: Automatic on every `docker compose up`

*   **Pros**: One start command everywhere; nobody forgets to migrate.
*   **Cons**: On an install, a restart or a newer image runs migrations that cannot be undone, possibly before `humanagi upgrade` takes its backup. A failed migration keeps `api` down until someone fixes it.
*   **Reason for Rejection**: Rejected by author: on installs, migration stays an explicit step of `humanagi upgrade` after the backup (CLAUDE.md §18).

### Settled before this design

#### Alternative S1: One `users` table under Tenant, as the Architecture Design Document's data model has it

*   **Pros**: Matches Table 19 and CLAUDE.md §15 as written. One table instead of three.
*   **Cons**: A Keycloak identity is global, and one person can hold different roles in different tenants (ADR-0026). A per-tenant user row duplicates the person for each tenant, and disabling or renaming them has to touch every copy.
*   **Reason for Rejection**: Rejected by author in the M0/M1 brainstorm (`RFC-m1-identity-tenancy.md`, problem 13): Person (platform), Membership (tenant) and RoleGrant (tenant, person, role, optional site; requires a membership) separate identity from access. F-03 updates Table 19 and CLAUDE.md §15 to match.

#### Alternative S2: Schema or database per tenant

*   **Pros**: Separation by schema or database; no RLS policies to get wrong.
*   **Cons**: Migrations multiply per tenant, a query across tenants needs a union over every tenant's schema, and the shared cloud mode with many tenants pays per-tenant overhead.
*   **Reason for Rejection**: Decided in ADR-0014 (D-14): a shared schema with RLS. A dedicated install per customer remains available as a deployment mode. F-03 does not reopen it.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Versions: every new npm dependency is added to the pnpm catalog at its latest release on the day of the build and pinned exactly there (ADR-0025). The Node image is pinned to the version in the root `package.json` `engines` field (24.11.1).

### Build order

Each phase ends with a check that must pass before the next starts.

1. **Database.** Files 1–3, 7, and the `db-provision` part of file 4. Check: `migrate up` and `db-provision` exit 0, and `dbmate status` lists both migrations as applied.
2. **Database module and tests.** Files 15–19, the `api-test` part of files 4 and 29, and files 32–37. Check: `pnpm test:db` passes.
3. **API.** Files 12–14, 15a, 12a, 20–28, 30 and 31. Check: `pnpm test` and `pnpm typecheck` pass. Delete `index.test.ts` only once `server.test.ts` exists.
4. **Stack and CI.** The `api` part of files 4 and 29, files 5, 6, 8–11 and 39–41. Check: `pnpm dev` and `check-isolation.sh` pass.
5. **Documents.** Files 42–48. Check: `pnpm check:docs` passes.

### Target Files to Create/Modify

#### Database

##### 1. `db/migrations/20261213000000_database_roles.sql` (Create)

*   **Type / Scope**: dbmate migration, runs as `postgres`; starts with `-- migrate:up`.
*   **Proposed Changes**:
    *   A `DO` block creates `humanagi_owner`, `humanagi_tenant_rw`, `humanagi_api` and `humanagi_platform` if they are missing from `pg_roles`: all `NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`.
    *   `GRANT humanagi_tenant_rw TO humanagi_api WITH INHERIT FALSE, SET TRUE` (T5).
    *   `CREATE SCHEMA app AUTHORIZATION humanagi_owner`.
    *   `GRANT USAGE ON SCHEMA app` to `humanagi_api`, `humanagi_tenant_rw` and `humanagi_platform`.
    *   `ALTER ROLE humanagi_api SET search_path = app, public`, `SET statement_timeout = '30s'` and `SET idle_in_transaction_session_timeout = '60s'`; `ALTER ROLE humanagi_platform SET search_path = app, public`.
    *   `ALTER DEFAULT PRIVILEGES FOR ROLE humanagi_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`.
    *   An empty `migrate:down` section with the forward-only comment.

##### 2. `db/migrations/20261213000100_tenancy.sql` (Create)

*   **Type / Scope**: dbmate migration; starts with `-- migrate:up` and `SET LOCAL ROLE humanagi_owner`, and ends with `RESET ROLE` before the `-- migrate:down` section.
*   **Proposed Changes**:
    *   **`app.current_tenant() RETURNS uuid`**: `STABLE`, PL/pgSQL. Reads `current_setting('app.tenant_id', true)`. Null or `''` raises `tenant context not set`, with `ERRCODE = 'P0001'` and `HINT = 'humanagi:tenant-context'`. Otherwise returns the value cast to `uuid`. `EXECUTE` is granted to `humanagi_tenant_rw`.
    *   **`app.current_person() RETURNS uuid`**: the same pattern for `app.person_id`; raises `person context not set` with `HINT = 'humanagi:person-context'`. `EXECUTE` is granted to `humanagi_tenant_rw`.
    *   **Platform tables**: `app.tenants` and `app.persons`, with the columns, types and defaults from the Technical Plan (Schema → Columns).
        *   `status` has a `CHECK` constraint.
        *   `keycloak_org_id` and `keycloak_subject` are unique and not null.
        *   `SELECT, INSERT, UPDATE` are granted to `humanagi_platform`. Nothing is granted to `humanagi_api` or `humanagi_tenant_rw`.
    *   **Tenant tables**: `app.sites`, `app.memberships` and `app.role_grants`, with the columns, types and defaults from the Technical Plan (Schema → Columns).
        *   Every table has `tenant_id uuid NOT NULL REFERENCES app.tenants(id)`.
        *   `sites` and `memberships` have `UNIQUE (tenant_id, id)`, so composite foreign keys can target them.
        *   `memberships` has `UNIQUE (tenant_id, person_id)`, `person_id REFERENCES app.persons(id)` and a `CHECK` constraint on `status` (`invited`, `active`, `suspended`).
        *   `role_grants` has these keys:
            *   `FOREIGN KEY (tenant_id, person_id) REFERENCES app.memberships (tenant_id, person_id) ON DELETE CASCADE`, so removing a membership removes its grants;
            *   `FOREIGN KEY (tenant_id, site_id) REFERENCES app.sites (tenant_id, id) ON DELETE CASCADE`;
            *   a `CHECK` constraint on `role`;
            *   `CHECK (role <> 'tenant_admin' OR site_id IS NULL)`, because a tenant admin grant is always tenant-wide;
            *   a unique index on `(tenant_id, person_id, role, coalesce(site_id, '00000000-0000-0000-0000-000000000000'))`, so the same grant cannot be stored twice. The all-zero UUID stands for "whole tenant", because a unique index treats two nulls as different.
        *   `sites` has `UNIQUE (tenant_id, name)`. All three tables are therefore covered by unique constraints that start with `tenant_id`.
        *   For each table:
            *   `ENABLE` and `FORCE ROW LEVEL SECURITY`;
            *   policy `tenant_isolation` `FOR ALL TO humanagi_tenant_rw, humanagi_owner USING (tenant_id = (SELECT app.current_tenant())) WITH CHECK (tenant_id = (SELECT app.current_tenant()))`;
            *   `GRANT SELECT, INSERT, UPDATE, DELETE` to `humanagi_tenant_rw` only.
    *   **`updated_at`**: `app.touch_updated_at()`, a trigger function that sets `updated_at = now()`. It is attached `BEFORE UPDATE` on every table that has the column.
    *   **`app.resolve_tenant(org_id text) RETURNS TABLE (tenant_id uuid, status text)`**: `LANGUAGE sql`, `SECURITY DEFINER`, `STABLE`, `SET search_path = pg_catalog, app, pg_temp`. Its body is `SELECT t.id, t.status FROM app.tenants t WHERE t.keycloak_org_id = org_id LIMIT 1`. It is SQL, not PL/pgSQL, because in PL/pgSQL the output columns `tenant_id` and `status` would clash with table columns. `EXECUTE` is granted to `humanagi_api` only.
    *   **`app.current_grants() RETURNS TABLE (role text, site_id uuid)`**: SQL, `SECURITY INVOKER`, `STABLE`. Selects from `role_grants` joined to `memberships` on (`tenant_id`, `person_id`), where `person_id = (SELECT app.current_person())` and `memberships.status = 'active'`. `EXECUTE` is granted to `humanagi_tenant_rw` only.
    *   An empty `migrate:down` section.

##### 3. `deploy/compose/postgres/provision-roles.sql` (Create)

*   **Type / Scope**: `psql` script, run by `db-provision` as `postgres`.
*   **Proposed Changes**:
    *   `\set ON_ERROR_STOP on`.
    *   `\getenv api_password API_DB_PASSWORD` and `\getenv platform_password PLATFORM_DB_PASSWORD`. `\getenv` sets nothing for a missing variable and does not stop, so each is followed by a guard: `\if :{?api_password}` … `\else`, `\echo 'API_DB_PASSWORD is not set'` and a deliberately failing statement, which `ON_ERROR_STOP` turns into a non-zero exit … `\endif`. A second guard, `SELECT length(:'api_password') > 0 AS api_ok \gset` then `\if :api_ok`, rejects an empty value the same way. The same two guards apply to `platform_password`.
    *   `SET log_statement = 'none'` and `SET log_min_error_statement = panic`.
    *   `ALTER ROLE humanagi_api LOGIN PASSWORD :'api_password'` and `ALTER ROLE humanagi_platform LOGIN PASSWORD :'platform_password'`.
    *   It prints nothing that contains a value.

#### Compose stack

##### 4. `deploy/compose/docker-compose.yml` (Modify)

*   **Type / Scope**: Compose services.
*   **Proposed Changes**:
    *   **`migrate`**: stays in profile `tools` (T6). No other change.
    *   **New `db-provision`**:
        *   `profiles: [tools]`;
        *   image `timescale/timescaledb-ha:pg17.12-ts2.32.3`, the same image as `postgres`;
        *   `depends_on: postgres: service_healthy`;
        *   `entrypoint: ["psql"]`, so the image's own start script is skipped;
        *   runs `psql "host=postgres dbname=$POSTGRES_DB user=postgres sslmode=verify-full sslrootcert=/etc/humanagi/tls/ca.pem" -f /provision/provision-roles.sql`, with no password arguments;
        *   environment: `PGPASSWORD=${POSTGRES_PASSWORD:?}`, `API_DB_PASSWORD=${API_DB_PASSWORD:?API_DB_PASSWORD missing}` and `PLATFORM_DB_PASSWORD=${PLATFORM_DB_PASSWORD:?PLATFORM_DB_PASSWORD missing}`, the `${VAR:?}` form the other services use;
        *   mounts `./postgres/provision-roles.sql:/provision/provision-roles.sql:ro` and `./certs/db-provision:/etc/humanagi/tls:ro`;
        *   network `internal`.
    *   **New `api`**:
        *   `build: { context: ../.., dockerfile: services/api/Dockerfile }`, image `humanagi/api:dev`;
        *   `restart: unless-stopped`;
        *   `depends_on: postgres: service_healthy` only. It does not depend on `migrate` or `db-provision` (T6);
        *   environment:
            *   `NODE_ENV=production`;
            *   `LOG_LEVEL=info`;
            *   `DB_HOST=postgres`, `DB_PORT=5432`, `DB_NAME=$POSTGRES_DB`, `DB_USER=humanagi_api`, `DB_PASSWORD=${API_DB_PASSWORD:?}`;
            *   `TLS_DIR=/etc/humanagi/tls`;
            *   `NODE_EXTRA_CA_CERTS=/etc/humanagi/tls/ca.pem`;
        *   mounts `./certs/api`;
        *   health check `node /app/healthcheck.mjs`: interval 5s, timeout 4s, retries 20;
        *   `stop_grace_period: 15s`;
        *   network `internal`; no published ports.
    *   **New `api-test`**:
        *   `profiles: [tools]`;
        *   `build: { context: ../.., dockerfile: services/api/Dockerfile, target: test }`, image `humanagi/api-test:dev`. Dependencies are installed at build time, when the build has network access; the `internal` network has none;
        *   command `["pnpm", "--filter", "@humanagi/api", "run", "test:db"]`, an exec form with no shell;
        *   environment:
            *   `DB_HOST=postgres`, `DB_PORT=5432`, `DB_NAME=${POSTGRES_DB}`, `CA_FILE=/etc/humanagi/tls/ca.pem`;
            *   `TEST_SUPERUSER_PASSWORD=${POSTGRES_PASSWORD:?}`, for user `postgres`, used only for test setup: creating the throwaway table in the negative catalog case and truncating tables between cases;
            *   `API_DB_PASSWORD=${API_DB_PASSWORD:?}` and `PLATFORM_DB_PASSWORD=${PLATFORM_DB_PASSWORD:?}`;
            *   every connection uses `verify-full`;
        *   mounts only `./certs/api-test:/etc/humanagi/tls:ro` (CA only); nothing else from the host;
        *   network `internal`.
    *   The header comment says that `migrate` and `db-provision` run as explicit steps: `pnpm dev` in dev, `humanagi upgrade` on installs.

##### 5. `deploy/compose/docker-compose.dev.yml` (Modify)

*   **Type / Scope**: dev override.
*   **Proposed Changes**: `api` gets:
    *   `NODE_ENV=development`, which serves OpenAPI;
    *   read-only mounts `../../services/api/src:/app/src:ro` and `../../packages/shared/src:/app/node_modules/@humanagi/shared/src:ro`;
    *   the command `node_modules/.bin/tsx watch src/index.ts` (hot reload, CLAUDE.md §18). `tsx watch` does not reload on files under `node_modules`, so after editing `packages/shared`, restart `api`.

##### 6. `deploy/compose/.env.example` (Modify)

*   **Type / Scope**: configuration.
*   **Proposed Changes**: two new keys, `API_DB_PASSWORD` and `PLATFORM_DB_PASSWORD`. Each is written as its one-line comment, then `# secret`, then `KEY=change-me`: `dev-secrets.sh` generates a value only for a key directly below `# secret`. On an existing `.env`, `dev-secrets.sh` appends any missing key with a newly generated value and leaves existing keys untouched.

##### 7. `deploy/compose/scripts/dev-certs.sh` (Modify)

*   **Type / Scope**: dev certificates.
*   **Proposed Changes**:
    *   `issue api "DNS:api"`;
    *   CA-only folders for `db-provision` and `api-test`, as for `migrate`.

##### 8. `deploy/compose/scripts/wait-healthy.sh` (Modify)

*   **Type / Scope**: start-up check.
*   **Proposed Changes**: add `api` to `services`.

##### 9. `deploy/compose/scripts/dev.sh` (Modify)

*   **Type / Scope**: dev entry point (T6).
*   **Proposed Changes**:
    *   `pull --quiet --ignore-buildable`, then `build api`, both before `started=`, so the 120 s budget excludes image pulls and the image build;
    *   then `run --rm migrate up`, then `run --rm db-provision`. Each starts `postgres` and waits for it to be healthy through `depends_on`. A non-zero exit stops the script (`set -e`) after Compose has printed that step's output;
    *   the 120 s budget starts before these steps;
    *   then `up -d`;
    *   the final message adds `API: https://localhost:${port}/v1/health`.

##### 10. `deploy/compose/nginx/default.conf.template` (Modify)

*   **Type / Scope**: proxy.
*   **Proposed Changes**:
    *   `set $api_upstream api:8443;`
    *   `location = /v1/ready` (readiness is internal only) with `default_type application/problem+json` and `return 404 '{"type":"urn:humanagi:problem:not-found","title":"Not found","status":404}'`;
    *   a `location /v1/` block with:
        *   `proxy_pass https://$api_upstream`;
        *   `proxy_ssl_verify on`, `proxy_ssl_trusted_certificate /etc/humanagi/tls/ca.pem`, `proxy_ssl_name api`, `proxy_ssl_server_name on`, `proxy_ssl_protocols TLSv1.3`;
        *   `proxy_set_header X-Request-Id $request_id`;
        *   `proxy_set_header X-Forwarded-For $remote_addr`, with a comment that it overwrites on purpose, unlike `/auth/`, so a client cannot choose its rate-limit key;
        *   `X-Forwarded-Proto`, `X-Forwarded-Host` and `X-Forwarded-Port` as in `/auth/`.
    *   The port 80 server stays redirect-only.

##### 11. `deploy/compose/scripts/check-isolation.sh` (Modify)

*   **Type / Scope**: isolation and TLS probes.
*   **Proposed Changes**: a new helper, `probe_content_type URL EXPECTED`, beside the existing `probe`; then new probes:
    *   `api` has no route out;
    *   TLS 1.2 to `api:8443` is refused;
    *   plain HTTP to `api:8443` gives `000`, curl's code for no HTTP response;
    *   TLS 1.3 from inside `nginx` to `https://api:8443/v1/health` and `https://api:8443/v1/ready` with `--cacert` gives 200;
    *   through the published port, `/v1/health` gives 200 and `/v1/ready` gives 404;
    *   `/v1/does-not-exist` gives 404 with `content-type: application/problem+json` (checked with `probe_content_type`), and so does `/v1/ready`;
    *   port 80 `/v1/health` gives 301 to `https://`.

#### API service

##### 12. `pnpm-workspace.yaml` (Modify)

*   **Type / Scope**: catalog.
*   **Proposed Changes**:
    *   catalog: add `fastify`, `fastify-plugin`, `@fastify/swagger`, `@fastify/rate-limit`, `@fastify/type-provider-typebox`, `typebox`, `pg`, `@types/pg` and `tsx`;
    *   no `injectWorkspacePackages` setting: the Dockerfile uses `pnpm deploy --legacy` instead (see Container, proxy and checks).

##### 12a. `packages/shared/src/logger.ts` and `packages/shared/src/logger.test.ts` (Modify)

*   **Type / Scope**: shared logging, reused by the API.
*   **Proposed Changes**: `correlationId(incoming)` accepts an incoming ID only if it is 1–64 characters of `[A-Za-z0-9-]`, and otherwise returns a new UUID. The test covers a valid ID, an empty one, a 65-character one and one with other characters.

##### 13. `services/api/package.json` (Modify)

*   **Type / Scope**: workspace manifest.
*   **Proposed Changes**:
    *   the dependencies above, from the catalog; `tsx` is under `dependencies`, not `devDependencies`, because the image runs with it;
    *   scripts:
        *   `dev`: `tsx watch src/index.ts`;
        *   `start`: `node --import tsx src/index.ts`;
        *   `test`: `vitest run`, which reads `vitest.config.ts` (file 15a) and runs unit tests only;
        *   `test:db`: `vitest run --config vitest.int.config.ts`.

##### 14. `services/api/tsconfig.json` (Modify)

*   **Type / Scope**: TypeScript project.
*   **Proposed Changes**: include `test/**/*.ts`, `vitest.config.ts` and `vitest.int.config.ts`.

##### 15. `services/api/vitest.int.config.ts` (Create)

*   **Type / Scope**: test configuration.
*   **Proposed Changes**:
    *   includes `test/db/**/*.int.test.ts`;
    *   `fileParallelism: false`, because the tests share one database;
    *   a 30 s test timeout.

##### 15a. `services/api/vitest.config.ts` (Create)

*   **Type / Scope**: unit-test configuration.
*   **Proposed Changes**: `include: ['src/**/*.test.ts']` and `exclude: ['test/**']`, so `pnpm test` never runs the database tests.

##### 16. `services/api/src/config.ts` (Create)

*   **Type / Scope**: configuration loader.
*   **Proposed Changes**:
    *   `loadConfig(env): Config` reads the variables listed in file 4 and returns `{ db: DbConfig, tls, logLevel, nodeEnv }`; `logLevel` comes from `LOG_LEVEL`, default `info`, and is applied to the logger;
    *   `DbConfig` is `{ host, port, database, user, password, caFile }`; the database tests build it directly from their own variables (file 4, `api-test`);
    *   a missing variable throws an error that names it and never prints any value;
    *   reads `tls.pem`, `tls.key` and `ca.pem` from `TLS_DIR`;
    *   exports the `Config` type.

##### 17. `services/api/src/db/index.ts` (Create)

*   **Type / Scope**: the only database module.
*   **Proposed Changes**: `createDb(cfg: DbConfig)` takes only the database part of the configuration and builds a `pg.Pool` with:
    *   `ssl: { ca, rejectUnauthorized: true, servername: host, minVersion: 'TLSv1.3' }`;
    *   `max: 10`.

    It returns `{ tx, resolveTenant, ping, close }`, with the behaviour from the Technical Plan:
    *   `tx<T>(ctx: TenantContext, fn: (q: Query) => Promise<T>): Promise<T>`:
        *   `TenantContext` is `{ tenantId: string; requestId: string; personId?: string }`; `tenantId` and `personId` must be UUIDs, checked before any query (`TenantContextMissing` otherwise);
        *   on the connection: one unparameterised query `BEGIN; SET LOCAL ROLE humanagi_tenant_rw`, then one parameterised `SELECT set_config('app.tenant_id', $1, true), set_config('app.request_id', $2, true), set_config('app.person_id', $3, true)` (`$3` is `''` when there is no person);
        *   `Query` is `{ query<R>(sql: string, params?: unknown[]): Promise<R[]> }`, returning rows only; after the transaction commits or rolls back, every call to `q.query` throws;
        *   `COMMIT`, or `ROLLBACK` on any thrown error; the connection is always released;
    *   `resolveTenant(orgId): Promise<{ tenantId: string; status: string } | null>`, as `humanagi_api` outside a transaction;
    *   `ping(): Promise<void>`;
    *   `close(): Promise<void>`.

    The pool is not exported.

##### 18. `services/api/src/db/errors.ts` (Create)

*   **Type / Scope**: error mapping.
*   **Proposed Changes**:
    *   `isTenantContextError(err)` matches SQLSTATE `P0001` with hint `humanagi:tenant-context` or `humanagi:person-context`, or any SQLSTATE `42501`; node-postgres does not report the schema or table of a `42501`;
    *   `TenantContextMissing` is an error class that the problem handler maps to the `internal` type, with a log field `tenant_context_missing: true` so the case can be counted.

##### 19. `services/api/src/db/jobs.ts` (Create)

*   **Type / Scope**: job tenant helper.
*   **Proposed Changes**:
    *   `withJobTenant(db, job: { id: string; data: { tenant_id?: string } }, fn)`;
    *   a missing or non-UUID `tenant_id` throws `TenantContextMissing`;
    *   otherwise it calls `db.tx({ tenantId, requestId: job.id }, fn)`.

##### 20. `services/api/src/plugins/request-id.ts` (Create)

*   **Type / Scope**: Fastify plugin, wrapped with `fastify-plugin` so it applies to the whole app.
*   **Proposed Changes**:
    *   exports `genReqId(req)`, which file 26 passes to the Fastify constructor: it returns `correlationId(req.headers['x-request-id'])` from `@humanagi/shared` (file 12a), so a valid incoming `X-Request-Id` is kept and anything else is replaced by a UUID;
    *   `X-Correlation-Id` follows the same rule and defaults to the request ID;
    *   `onSend` sets both response headers;
    *   the request logger is `withContext(logger, …)` from `@humanagi/shared`, with `request_id` and `correlation_id`.

##### 21. `services/api/src/plugins/problem.ts` (Create)

*   **Type / Scope**: errors; a plugin wrapped with `fastify-plugin`.
*   **Proposed Changes**:
    *   exports `PROBLEM_TYPES`, which maps each slug to `{ type: 'urn:humanagi:problem:<slug>', title, status }`: `not-found` "Not found" 404, `validation` "Invalid request" 400, `internal` "Internal error" 500, `service-unavailable` "Service unavailable" 503, `rate-limited` "Too many requests" 429;
    *   `setErrorHandler`:
        *   a Fastify validation error becomes `validation`, with `errors: [{ path, message }]`, one entry per failing field;
        *   a rate-limit error becomes `rate-limited` and keeps `Retry-After`;
        *   everything else becomes `internal`, with the fixed `detail` "An internal error occurred. Quote the request ID when reporting it." and the error logged with `err`;
    *   `setNotFoundHandler` returns `not-found`;
    *   every body carries `request_id`, and the content type is `application/problem+json`.

##### 22. `services/api/src/plugins/openapi.ts` (Create)

*   **Type / Scope**: contract.
*   **Proposed Changes**:
    *   registers `@fastify/swagger` with `openapi: { openapi: '3.1.0', info: { title: 'HumanAGI Fleet API', version: '1' }, servers: [{ url: '/' }] }`; routes register their full `/v1/...` paths, so paths are not prefixed twice;
    *   when `NODE_ENV=development`, `GET /v1/openapi.json` returns `fastify.swagger()`; otherwise the route does not exist.

##### 23. `services/api/src/plugins/rate-limit.ts` (Create)

*   **Type / Scope**: rate limiting.
*   **Proposed Changes**:
    *   registers `@fastify/rate-limit` with `global: false`;
    *   `keyGenerator` returns `request.ip`, which with `trustNginxHop` (file 26) is the address Nginx wrote into `X-Forwarded-For`;
    *   `errorResponseBuilder` produces the `rate-limited` problem.

##### 24. `services/api/src/plugins/route-registry.ts` (Create)

*   **Type / Scope**: route rules for F-05; a plugin wrapped with `fastify-plugin`, so its `onRoute` hook sees every route.
*   **Proposed Changes**:
    *   adds `config.audit?: { action: string } | 'none'` to Fastify's route config type;
    *   an `onRoute` hook throws `Route <METHOD> <url> must declare config.audit` for `POST`, `PUT`, `PATCH` and `DELETE` routes without it;
    *   exports `listRoutes()`, which F-05 uses.

##### 25. `services/api/src/routes/health.ts` (Create)

*   **Type / Scope**: endpoints.
*   **Proposed Changes**:
    *   `GET /v1/health` responds `{ status: 'ok' }`;
    *   `GET /v1/ready` responds `{ status: 'ready' }` or the 503 `service-unavailable` problem;
    *   both have TypeBox response schemas.

##### 26. `services/api/src/server.ts` (Create)

*   **Type / Scope**: app assembly.
*   **Proposed Changes**:
    *   `buildServer({ config, db, logger })` returns a Fastify instance with:
        *   `https: { key, cert, minVersion: 'TLSv1.3' }`, or no `https` when `config.tls` is absent, which only tests use with `inject`;
        *   `trustProxy: trustNginxHop`, trusting exactly one hop (Nginx): hop 0 only, and only from a private address;
        *   the constructor options `genReqId` (file 20), `requestIdHeader: false`, `requestIdLogLabel: 'request_id'` and `loggerInstance: logger`;
        *   the plugins in this order: request-id, problem, route-registry, openapi, rate-limit, then routes;
        *   the shutting-down flag read by `/v1/ready`.
    *   Used by `index.ts` and by the tests.

##### 27. `services/api/src/index.ts` (Modify)

*   **Type / Scope**: entry point, replacing the placeholder.
*   **Proposed Changes**: `main()`:
    *   `loadConfig`;
    *   `createDb`;
    *   `buildServer`;
    *   `listen({ host: '0.0.0.0', port: 8443 })`;
    *   on `SIGTERM` or `SIGINT`: set shutting down, `close()` with a 10 s timer, `db.close()`, exit 0; exit 1 if the timer fires.

    `index.ts` calls `main()` only when it is the entry point (`import.meta.url` matches the started file), so tests can import it. `SERVICE_NAME` stays.

##### 28. `services/api/healthcheck.mjs` (Create)

*   **Type / Scope**: container health check.
*   **Proposed Changes**:
    *   `https.get('https://localhost:8443/v1/ready')`, with the CA trusted through `NODE_EXTRA_CA_CERTS` and `servername: 'api'`;
    *   exits 0 on 200 and 1 otherwise, with a 3 s timeout.

##### 29. `services/api/Dockerfile` (Create) and `.dockerignore` (Create, repository root)

*   **Type / Scope**: image.
*   **Proposed Changes**:
    *   `install` stage `node:24.11.1-alpine`, `corepack enable`, copy the workspace, then `pnpm install --frozen-lockfile --filter @humanagi/api...`;
    *   `test` stage from `install`: keeps dev dependencies and the workspace source, working directory `/repo`; `api-test` builds this target;
    *   `deploy` stage from `install`: `pnpm --filter @humanagi/api deploy --prod --legacy /tmp/out`; `services/api` and `packages/shared` list `files` so tests are not deployed;
    *   the runtime stage copies the output with `--chown=root:root`;
    *   runtime stage on the same base, `USER node`, copying `/out` and `healthcheck.mjs` to `/app`, `CMD ["node", "--import", "tsx", "src/index.ts"]`;
    *   `.dockerignore` excludes `**/node_modules`, `.git`, `deploy/compose/.env`, `deploy/compose/certs`, `deploy/compose/dev-ca`, `docs`, `*_report*.md`, `design_draft.md`, `concepts_brief.md` and `egm_lite_checklist.md`.

#### Tests

##### 30. `services/api/src/index.test.ts` (Delete) and `services/api/src/server.test.ts` (Create)

*   **Type / Scope**: unit tests using `inject` with a fake `db`, no database.
*   **Proposed Changes**: cases:
    *   `/v1/health` returns 200;
    *   `/v1/ready` returns 200 when `ping` resolves, 503 problem when it rejects, and 503 after shutdown starts;
    *   an unknown path gives a 404 problem with `request_id`;
    *   a valid incoming `X-Request-Id` is echoed, and an invalid one is replaced;
    *   a thrown error containing a fake secret gives a 500 whose body has no part of the message;
    *   a validation failure gives the `validation` problem;
    *   a `POST` test route without `config.audit` makes startup throw, and one with `'none'` starts;
    *   a test route with `rateLimit: { max: 1 }` gives 429 problem with `Retry-After` on the second call;
    *   with `remoteAddress` set to a proxy address, a request with `X-Forwarded-For: 1.2.3.4, 5.6.7.8` is limited under `5.6.7.8`, and changing the first entry does not reset the limit;
    *   `/v1/openapi.json` exists only in development.

##### 31. `services/api/src/config.test.ts` (Create)

*   **Type / Scope**: unit test.
*   **Proposed Changes**: a missing variable throws an error naming it; the error text never contains any provided value.

##### 32. `services/api/test/db/fixtures/synthetic/tenants.ts` (Create)

*   **Type / Scope**: synthetic fixtures (CLAUDE.md §5.2), with the one-line "synthetic" header.
*   **Proposed Changes**:
    *   row builders `seedTenant` and `seedPerson` (as `humanagi_platform`), and `seedSite`, `seedMembership` and `seedGrant` (through `db.tx`); file 34 looks up a builder by table name;
    *   `seedTwoTenants(platformClient, db)` uses them to create tenants A and B, two persons, and per tenant two sites, two memberships and grants, one of them site-scoped; it returns the IDs;
    *   `resetTenantTables(superuserClient)` runs `TRUNCATE … CASCADE` on every table in `app`;
    *   lifecycle: each test file calls `resetTenantTables` then `seedTwoTenants` in `beforeEach`, so no case depends on another's writes.

##### 33. `services/api/test/db/catalog.int.test.ts` (Create)

*   **Type / Scope**: catalog and role test (CUJ 1).
*   **Proposed Changes**:
    *   `findCatalogGaps(client)` returns a list of `{ object, gap }` from `pg_class`, `pg_namespace`, `pg_proc`, `pg_policy`, `pg_attribute`, `pg_index`, `pg_roles`, `pg_auth_members` and `aclexplode(...)`, for these rules:
        *   tenant tables: `relrowsecurity`, `relforcerowsecurity`, policy `tenant_isolation` with `polroles` exactly `humanagi_tenant_rw` and `humanagi_owner`, an index led by `tenant_id`;
        *   policy expression: inside the test transaction, as the superuser, a reference table and a policy with the required expression are created; under `SET LOCAL search_path = pg_catalog`, `pg_get_expr(polqual, polrelid)` and `pg_get_expr(polwithcheck, polrelid)` of every tenant table must equal the reference's; the transaction rolls back. PostgreSQL stores the expression in its own form, `( SELECT app.current_tenant() AS current_tenant)`, so a literal text match cannot work;
        *   every object in `app` and the schema itself owned by `humanagi_owner`;
        *   no grant to `PUBLIC` on any table or function in `app`;
        *   no `TRUNCATE`, `REFERENCES` or `TRIGGER` for `humanagi_api`, `humanagi_tenant_rw` or `humanagi_platform`;
        *   no privilege for `humanagi_api` or `humanagi_platform` on any tenant table;
        *   every `prosecdef` function has a `search_path` in `proconfig` and an owner that is neither a superuser nor `BYPASSRLS`;
        *   the four roles: no superuser, `BYPASSRLS`, `CREATEROLE` or `CREATEDB`; no `LOGIN` for `humanagi_owner` and `humanagi_tenant_rw`; `humanagi_api`'s membership in `humanagi_tenant_rw` has `inherit_option = false`.
    *   Asserts the list is empty.
    *   Negative case: inside a superuser transaction, `SET LOCAL ROLE humanagi_owner`, create `app.zz_unprotected (tenant_id uuid)`, expect the gaps to name it, then roll back.
    *   Connection case: `pg_stat_ssl` joined to `pg_stat_activity`, for a connection opened through `createDb` as `humanagi_api`, shows `ssl = true` and `version = 'TLSv1.3'`.

##### 34. `services/api/test/db/cross-tenant.int.test.ts` (Create)

*   **Type / Scope**: isolation (CUJ 3).
*   **Proposed Changes**: the list of tenant tables comes from the catalog. For each table, under A's context, there are five cases:
    *   select B's row by ID: 0 rows;
    *   bulk select: only A's rows;
    *   insert with B's `tenant_id`: RLS violation;
    *   update or delete B's row with `RETURNING id`: no rows returned;
    *   update A's row to B's `tenant_id`: RLS violation.

    Each table has a row builder in the fixture file. A table without a builder fails the test with "add a builder for <table>".

    Constraint cases under A's context:
    *   a `role_grants` row for a person without a membership in A fails the foreign key;
    *   a site-scoped `tenant_admin` grant fails the `CHECK`;
    *   deleting a membership removes that person's grants in A only.

##### 35. `services/api/test/db/fail-closed.int.test.ts` (Create)

*   **Type / Scope**: CUJ 2.
*   **Proposed Changes**:
    *   A direct `humanagi_api` connection, outside `db.tx`, gets SQLSTATE `42501` for `SELECT`, `INSERT`, `UPDATE` and `DELETE` on every tenant table, once with rows seeded and once after the superuser truncates every tenant table.
    *   The same on a pooled connection reused after a committed `db.tx`.
    *   A `humanagi_platform` connection gets `42501` on every tenant table.
    *   As `humanagi_api` after `SET ROLE humanagi_tenant_rw` with no `app.tenant_id`, or with `''`, a query on a seeded table raises "tenant context not set"; a non-UUID value raises the cast error (`22P02`).
    *   `tx` with a non-UUID `tenantId` throws `TenantContextMissing` before any query; so does `withJobTenant` with no `tenant_id`.

##### 36. `services/api/test/db/functions.int.test.ts` (Create)

*   **Type / Scope**: function checks.
*   **Proposed Changes**:
    *   `resolve_tenant`: a known organization, an unknown one (null) and a suspended tenant (status returned);
    *   `humanagi_api` gets "permission denied" on `SELECT` from `tenants` and `persons`;
    *   a role without `EXECUTE` cannot call `resolve_tenant`;
    *   a temporary object named like a table in `pg_temp` does not change its result;
    *   `current_grants` inside `db.tx`: an `active` member gets their grants; `invited` and `suspended` members get none; the same person's grants in tenant B never appear under A; a missing `personId` raises "person context not set".

##### 37. `services/api/test/db/jobs.int.test.ts` (Create)

*   **Type / Scope**: job helper.
*   **Proposed Changes**: a dummy job for tenant A reads only A's sites; a job for B reads only B's.

##### 38. `services/api/test/db/measure-rls-scan.sql` (Create)

*   **Type / Scope**: one-off measurement, not run in CI.
*   **Proposed Changes**:
    *   case 1: inserts 200,000 sites across 20 tenants;
    *   case 2: inserts 200,000 sites in one tenant, as on a single-tenant install;
    *   for each case, runs `EXPLAIN (ANALYZE, BUFFERS)` for a tenant-wide select as `humanagi_tenant_rw` with a tenant set, and as `postgres` with `WHERE tenant_id = …`; the plans must show `app.current_tenant()` in an InitPlan, not in a per-row filter;
    *   rolls back.

    It is run once by hand from the host, `docker compose --project-directory deploy/compose exec -T postgres psql -U postgres -d "$POSTGRES_DB" -f - < services/api/test/db/measure-rls-scan.sql`, and the numbers are recorded in the saved design's build notes.

#### Repository wiring

##### 39. `eslint.config.js` (Modify)

*   **Type / Scope**: lint.
*   **Proposed Changes**:
    *   `no-restricted-imports` for the packages `pg` and `pg-pool` by name (a `pg-*` pattern would also block `pg-boss`) in all `**/*.ts`, with the message "Use services/api/src/db (ADR-0037)";
    *   an override turns the rule off for `services/api/src/db/**` and `services/api/test/db/**`.

##### 40. `package.json` (Modify, repository root)

*   **Type / Scope**: scripts.
*   **Proposed Changes**: `test:db` runs `docker compose --project-directory deploy/compose -f … -f … build api-test`, then `… run --rm api-test`.

##### 41. `.github/workflows/ci.yml` (Modify)

*   **Type / Scope**: CI.
*   **Proposed Changes**: `compose-stack` job:
    *   `dev.sh` now runs `migrate` and `db-provision` itself (T6);
    *   the "Apply migrations" step becomes "Check migrations": `dbmate status` reports no pending migrations;
    *   a new step "Database tenancy tests", `docker compose … run --rm api-test`, after `check-isolation.sh`.

#### Documents

##### 42. `docs/adr/0037-database-roles-and-tenant-context.md` (Create) and `docs/adr/README.md` (Modify)

*   **Type / Scope**: ADR, status Accepted when this design is approved.
*   **Proposed Changes**:
    *   **Decision log**: D-37.
    *   **Decision**: T1–T3, T5 and T6; the rule that all tenant-table access goes through `db.tx`; the rule for `SECURITY DEFINER` functions; `app.person_id` holds `persons.id`; the authorisation lookup through `app.current_grants()`; the request-context order from Goal 6, including the person resolved through `app.upsert_person`; the migration rules (`RESET ROLE` at the end, data steps as `postgres`); extensions stay in `public` and runtime roles reach them through `search_path = app, public`, while PostgreSQL 15 and later already deny them `CREATE` there.
    *   **Amends ADR-0026**: the request step order; RoleGrant keyed by person through Membership, not by Keycloak subject; cross-tenant tests with tokens move to F-04.
    *   **Options**: the rejected alternatives from this design.
    *   **Consequences**: the `INHERIT FALSE` role switch every database client must copy (F-20 for Python); code that switches to the tenant role itself depends on the second layer (`app.current_tenant()` raising inside policies), which does not run on an empty table; one function and one test per new definer lookup; migrations run only by explicit steps.
    *   **Links**: refines ADR-0009 and ADR-0014; amends ADR-0026.
    *   **Index**: a row `0037 | D-37 | …` and a D-37 entry in the decision log. D-31 to D-36 stay with the reserved ADR-0031 to ADR-0036; numbers are never reused. The README's "decision log (D-01 to D-30)" text becomes "D-01 to D-37; D-31 to D-36 are reserved".

##### 43. `docs/adr/0009-postgresql-timescaledb-postgis.md`, `docs/adr/0014-multi-tenancy-row-level-security.md` and `docs/adr/0026-keycloak-shared-realm-organizations.md` (Modify)

*   **Type / Scope**: cross-references.
*   **Proposed Changes**: add "Refined by: ADR-0037" to the headers of ADR-0009 and ADR-0014, and "Amended by: ADR-0037" to the header of ADR-0026.

##### 44. `CLAUDE.md` (Modify)

*   **Type / Scope**: working rules (must match the design document).
*   **Proposed Changes**:
    *   **§15**: replace the "User, RoleGrant" row with Person (Keycloak subject, name, email · Platform), Membership (person, status · Tenant) and RoleGrant (person, role, optional site · Tenant; requires a Membership).
    *   **§17**: add the D-37 row "Database roles: schema owner and tenant role never log in; tenant tables reachable only through one entry point that switches to the tenant role and sets the tenant per transaction; policies fail closed".
    *   **§4 commands**: add `pnpm test:db`.
    *   **§17 heading**: "Decision log (D-01 … D-37)", with a line saying D-31 to D-36 are reserved for ADR-0031 to ADR-0036.
    *   **Line 15**: the ADR range becomes ADR-0001 … ADR-0037, and the parenthesis "one per decision D-01 … D-30" becomes "one per decision D-01 … D-37; ADR-0031 to ADR-0036 are reserved".

##### 45. `docs/architecture/architecture-design.md` (Modify) and the claude.ai original (Update)

*   **Type / Scope**: source of truth.
*   **Proposed Changes**:
    *   Table 19 gets the same three rows as CLAUDE.md §15.
    *   Table 24 gets D-37.
    *   The intro says "31 decisions" (D-01 to D-30 and D-37; D-31 to D-36 are reserved and not yet listed).
    *   The same edits go to the claude.ai original, so the next export does not undo them.

##### 46. `README.md` (Modify)

*   **Type / Scope**: developer docs.
*   **Proposed Changes**:
    *   the prose command sentence "`pnpm lint`, `pnpm typecheck` and `pnpm test` run the checks CI runs" gains `pnpm test:db`, which runs the database tests inside the Docker network;
    *   the `pnpm dev` sentence in the same paragraph adds that the API answers at `https://localhost:8443/v1/health`;
    *   the `docs/adr/` row "(D-01 … D-30)" becomes "(D-01 … D-37; D-31 to D-36 reserved)".

##### 47. `docs/backlog.md` (Modify)

*   **Type / Scope**: tracking.
*   **Proposed Changes**:
    *   F-03 moves to `approved` when this design is saved, then `building` and `done`.
    *   The criterion "its object-storage client requires TLS 1.3" moved to F-12, the first item where `api` uses object storage (signed capture links). Decided by the author at reconciliation. Already applied to the backlog; only the status changes during the build.

##### 48. `docs/designs/F-03-tenancy-rls.md` (Modify) and `docs/designs/README.md` (Modify)

*   **Type / Scope**: approved design.
*   **Proposed Changes**: the design exists by the time of the build (written at EGM draft Step 6 and registered in the index). The build adds a "Build notes" section for the scan measurement and sets the status.

### Verification Plan

*   **Compilation/Build**:
    *   `pnpm typecheck`;
    *   `docker compose build api`;
    *   `pnpm dev`: `migrate` and `db-provision` exit 0, `dbmate status` lists both migrations as applied, then all services are healthy within 120 s.
*   **Unit Tests**: `pnpm test`, including the new `server.test.ts` and `config.test.ts`.
*   **Static Analysis & Linting**:
    *   `pnpm lint`; a deliberate `import pg` outside `src/db` must fail and is then removed;
    *   `pnpm check:docs`, the drift check, which needs D-37 in CLAUDE.md §17, Architecture Design Document Table 24 and `docs/adr/README.md`;
    *   `pnpm check:migrations`;
    *   `pnpm check:workspaces`.
*   **Database integration**: `pnpm test:db`, with all of files 33–37 passing.
*   **E2E/Integration**:
    *   `bash deploy/compose/scripts/check-isolation.sh` passes with the new probes;
    *   negative check: stopping `api` makes `/v1/health` through Nginx answer 504 (the resolver cannot find `api`; the design first expected 502), and the probe fails;
    *   after a second `pnpm db:migrate`, `dbmate status` reports no pending migrations;
    *   an existing dev stack, without `down -v`, starts with the new roles after `pnpm dev`;
    *   starting only the base `docker-compose.yml` on a fresh volume, without the explicit steps, leaves `api` not ready (T6 behaviour, checked once by hand);
    *   CI's `compose-stack` job is green on `develop`.
*   **Measurement**: `measure-rls-scan.sql` is run once by hand (file 38), and the results are recorded in the build notes.

## Build notes

### RLS scan measurement (file 38)

Run by hand on 2026-12-13 against the dev stack (PostgreSQL 17.12, TimescaleDB 2.32.3, Docker Desktop on macOS), with `services/api/test/db/measure-rls-scan.sql`. Times are single runs on a warm cache, so read them as orders of magnitude.

| Case | Query | Plan | Rows | Buffers (shared hit) | Execution time |
| --- | --- | --- | --- | --- | --- |
| 200,000 sites across 20 tenants | `humanagi_tenant_rw`, tenant set, policy applied | Bitmap index scan on `(tenant_id, id)`; `app.current_tenant()` once, in InitPlan 1 | 10,000 | 213 | 1.4 ms |
| 200,000 sites across 20 tenants | `postgres`, explicit `WHERE tenant_id = …` | Same bitmap index scan | 10,000 | 191 | 0.7 ms |
| 200,000 sites in one tenant | `humanagi_tenant_rw`, tenant set, policy applied | Sequential scan; filter `tenant_id = (InitPlan 1).col1` | 200,000 | 4,546 | 14.8 ms |
| 200,000 sites in one tenant | `postgres`, explicit `WHERE tenant_id = …` | Same sequential scan | 200,000 | 4,546 | 14.1 ms |

The policy's function runs once per statement, never once per row, and the planner uses the `tenant_id` index as it does for a literal value. On a single-tenant install the policy adds no measurable cost to a full scan. The extra 0.7 ms in the first case is the InitPlan's first call, which reads the function's catalog entries.

--------------------------------------------------------------------------------

*Drafted with EGM*

## Drift report (2026-12-16)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `9a1fe75`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected:**
  - The `provisioning` tenant status was added by F-04's migration (`20261214100000_identity.sql`), not by F-39.
  - The `api-test` service has no Compose `command`; the same command is the `CMD` of the Dockerfile's `test` stage.
- **Accepted (later designs):**
  - `TenantContext` has a required `actor`, and the prelude also sets `app.actor_kind`, `app.actor_id` and `app.on_behalf_of`; `q` carries the audit write (F-05).
  - `db` exposes more non-tenant calls than `resolveTenant` and `ping`: the sign-in, session and audit definer calls, and `src/db/platform.ts` (F-04, F-05). Each is a narrow definer function that the catalog test pins.
  - There is a fifth role, `humanagi_provisioner`, with its login from `PROVISIONER_DB_PASSWORD` (F-39, ADR-0040).

## Drift report (2026-12-17)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `fabee5f`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected (Medium):** there is one cross-tenant read. F-07 added the role `humanagi_robot_gateway` (no login, `USAGE` on `app`) and the `SECURITY DEFINER` function `app.robot_current_certificates()`, which only that role may execute. The function loops over every active tenant and returns its robots' current certificate fingerprints, for `robot-link`'s cache in F-08. It is a recorded relaxation of this design's rule that definer functions serve only the caller's own tenant or person (ADR-0037, "Note from F-07"). The catalog test pins it.
- **Corrected:**
  - **No DELETE on three tables.** `robots`, `robot_certificates` and `robot_enrollment_tokens` grant `humanagi_tenant_rw` SELECT, INSERT and UPDATE but not DELETE: robots are retired, never deleted. The cross-tenant test expects error 42501 for DELETE on them (its `NO_DELETE` set). A new table that is never deleted joins that set.
  - **One platform table.** `app.robot_models` is a platform catalogue table with no `tenant_id` and no row-level security, and `humanagi_tenant_rw` may read it (F-07 §1).
  - **`Query` gains `afterCommit(fn)`.** Callbacks run after COMMIT, and their errors go to the new `onAfterCommitError` option of `createDb` and `createPlatformDb` (F-09).
  - **A third actor kind.** `TenantContext.actor` gains `{ kind: "robot"; robotId }`. `db.tx` refuses a robot ID that is not a UUID with `TenantContextMissing`, and records the robot ID as `app.actor_id` (F-07).

### Note from F-20a (2026-12-22)

pg-boss was never installed: F-20a replaced it with job tables of our own ([ADR-0050](../adr/0050-job-queue-in-postgresql.md)). `withJobTenant` and `services/api/src/db/jobs.ts` are deleted in F-20a's P2. Background jobs now run in Python through `humanagi_db` (ADR-0051), which copies `db.tx`'s role switch and context settings. The text above is kept as built.

## Drift report (2026-12-28)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `ac22266`. The text above is kept as approved.

- **Accepted: two more cross-tenant definer functions (F-16, ADR-0058).** `humanagi_tenant_rw` may execute `app.job_queue_depth(queue)`, an install-wide count of one queue's queued and active jobs, for `api`'s planning cap: a count only, which a `429 planning-busy` already reveals. `humanagi_worker` executes `app.route_plan_sweep()`, which visits each tenant in turn. The 2026-12-17 note's "one cross-tenant read" now has these beside it; ADR-0051's F-16 note records both, and the catalog test pins their grants.

## Drift report (2026-12-29)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `54c7cb0`. The text above is kept as approved.

- **Accepted: one more definer function, with its own test (F-17a, ADR-0059).** `app.route_validity_put` (SECURITY DEFINER, fixed `search_path`, `EXECUTE` for `humanagi_tenant_rw` only) stores a route version's validity answer. It reads only the caller's tenant (`app.current_tenant()`) and refuses a route version and map version not on one site. Its own test, `services/api/test/db/route-validity-put.int.test.ts`, has the cross-tenant case; `catalog.int.test.ts` pins its owner, `search_path` and grantees.
