# ADR-0037: Database roles and tenant context

- **Status:** Accepted
- **Date:** 2026-12-13
- **Decision log:** D-37 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Refines:** ADR-0009 and ADR-0014 (how row-level security is made to apply)
- **Amends:** ADR-0026 (request step order; RoleGrant keyed by person; where token-based tests live)
- **Amended by:** ADR-0040 (the `humanagi_provisioner` role; see the note below); F-07 (the `humanagi_robot_gateway` role and `app.robot_models`; see the note below); F-08 (ADR-0044, the shared entry point; the `robot-link` roles; see the note below); F-11 (sensor functions and grants; see the note below); F-20a (ADR-0051, the worker's roles and the `app.job_slots` relaxation; see the note below); F-45 (ADR-0052, `app.robot_state_changes`; see the note below); F-46 (ADR-0052 note, `app.robot_events`, 2026-12-25; see the note below)

## Context

ADR-0014 enforces tenant isolation with PostgreSQL row-level security (RLS), and ADR-0009 chose PostgreSQL. Neither says which database roles the platform uses or how a request tells PostgreSQL its tenant, and both matter:

- PostgreSQL skips RLS for superusers, for roles with `BYPASSRLS` and for table owners. Before F-03, migrations ran as `postgres` and there was no application role, so any policy would have passed its tests and protected nothing.
- A query run without a tenant must fail, not return zero rows: zero rows looks like an empty tenant, not a bug.
- That must hold for every path to the database (the API, scripts, Python workers from F-20a, future services), not only for code that remembers to use a helper.
- ADR-0026 ordered the request steps "RoleGrant check, then set the tenant". The RoleGrant table is itself tenant data under RLS, so it cannot be read before the tenant is set. It also keyed RoleGrant by Keycloak subject, but one person can belong to several tenants (Person, Membership and RoleGrant, decided in the M0/M1 brainstorm, `docs/designs/RFC-m1-identity-tenancy.md`).

The full design, with tests and measurements, is [`docs/designs/F-03-tenancy-rls.md`](../designs/F-03-tenancy-rls.md).

## Decision

Four database roles, one entry point for tenant data, and policies that fail closed.

**Roles.** All are created by a migration without login; none is a superuser or has `BYPASSRLS`, `CREATEROLE` or `CREATEDB`.

| Role | Purpose | Logs in |
| --- | --- | --- |
| `humanagi_owner` | Owns schema `app` and every object in it | Never; migrations switch to it with `SET LOCAL ROLE` |
| `humanagi_tenant_rw` | The only role with `SELECT, INSERT, UPDATE, DELETE` on tenant tables | Never |
| `humanagi_api` | The API's login. Member of `humanagi_tenant_rw` with `INHERIT FALSE, SET TRUE`; no direct table access; may call `app.resolve_tenant` | Yes |
| `humanagi_platform` | Platform tables (`tenants`, `persons`) only | Yes |

> **Note, 2026-12-14 (F-05, [ADR-0035](0035-audit-hash-chain.md)).** The audit tables are tenant tables written only through `SECURITY DEFINER` functions, not through table grants. `humanagi_tenant_rw` has SELECT on `app.audit_events` and no rights on `app.audit_heads`, which only the definer functions read and change, instead of the full set of `SELECT, INSERT, UPDATE, DELETE`; triggers refuse UPDATE, DELETE and TRUNCATE on the event tables for every role. `humanagi_api` may list every tenant ID through `app.audit_chains()`, for verification by the anchor runner and the verifier only: a recorded relaxation of T2, whose definer lookups otherwise stay within the caller's tenant.

**Logins (T1).** A one-shot `db-provision` step gives the two login roles their passwords from `.env`, read with `\getenv` so no password reaches a command line or the server log. Role definitions stay in the forward-only migration history.

**Entry point (T5).** All tenant-table access goes through `db.tx` (`services/api/src/db`), which runs `BEGIN; SET LOCAL ROLE humanagi_tenant_rw`, then sets `app.tenant_id`, `app.person_id` and `app.request_id` local to the transaction. `SET LOCAL ROLE` ends with the transaction, so a raw connection, a script, or a pooled connection after `COMMIT` has no rights on tenant tables at all: every query is refused with SQLSTATE `42501`, whether or not the table has rows. A lint rule keeps the PostgreSQL driver out of every other module of the API.

**Policies (T3).** Every tenant table has `tenant_id`, RLS enabled and forced, and one policy, `tenant_isolation`, for `humanagi_tenant_rw` and `humanagi_owner`: `USING` and `WITH CHECK` both `tenant_id = (SELECT app.current_tenant())`. `app.current_tenant()` raises "tenant context not set" (`P0001`, hint `humanagi:tenant-context`) when the setting is missing or empty; the scalar subquery makes PostgreSQL evaluate it once per statement, not once per row.

**Platform lookups (T2).** `humanagi_api` cannot read `tenants` or `persons`. It calls narrow `SECURITY DEFINER` functions instead, starting with `app.resolve_tenant(org_id)`. Every definer function has a fixed `search_path`, its own test, and returns only the caller's own person row or persons with a membership in `app.current_tenant()`; it never takes an arbitrary person ID unchecked.

> **Note, 2026-12-14 (F-04, [ADR-0039](0039-console-session-backend-for-frontend.md)).** The person is resolved at sign-in and read from the session afterwards. F-04 adds definer functions on its platform tables (`console_sessions`, `platform_grants`, `person_settings`), which `humanagi_api` and `humanagi_tenant_rw` cannot reach directly: `upsert_person`, `person_code_used`, `tenant_summary`, `platform_grant_of`, `session_create`/`get`/`touch`/`delete`/`sweep`, `session_person`, `settings_get` and `settings_put`; and for `humanagi_platform`, `session_delete_by_person` and `provision_tenant_admin`, the platform role's only way into tenant tables. A recorded relaxation of T2: `upsert_person`, `person_code_used` and `platform_grant_of` take the subject or person the API has just read from an ID token it verified (or from the session afterwards); the API is trusted for that value, as F-05 trusts it for audit content. Session, person and settings lookups take the session's ID hash, never a person ID. Each function has its own test, and the catalog test checks their security and grants.

**Authorisation lookup.** `app.person_id` holds `persons.id`. `app.current_grants()` runs with the caller's rights inside `db.tx` and returns the grants of the current person from `active` memberships only.

**Request order (amends ADR-0026).** Request ID → (F-04) verified token, organization, tenant resolved through `app.resolve_tenant` and checked `active`, person resolved through `app.upsert_person` → `db.tx`: begin, switch to the tenant role, set tenant, person and request ID → `app.current_grants()` → role and site checks → handler → commit. RoleGrant is keyed by person through Membership, not by Keycloak subject. Cross-tenant tests that use tokens move to F-04; F-03 tests set the database context directly.

**Migrations (T6).** Migrations that create objects start with `SET LOCAL ROLE humanagi_owner` and end with `RESET ROLE`, because dbmate records the migration in `public.schema_migrations` in the same transaction, as `postgres`. Data steps on tenant tables (backfills, fixes) run after `RESET ROLE`, as `postgres`, in a section marked `-- data step`: the policies bind the owner too. Migrations and role provisioning run only as explicit steps: `pnpm dev` in development, `humanagi upgrade` (F-29) on installs, after its backup.

**Extensions.** PostGIS and TimescaleDB stay in schema `public`. The runtime roles keep PostgreSQL's default `USAGE` on it and reach extension functions through `search_path = app, public`; PostgreSQL 15 and later already deny them `CREATE` there.

## Options considered

### Roles created by a migration, logins set by a provisioning step (chosen, T1)

- Pros: role changes reach existing databases without deleting data; roles and grants are reviewed in the migration history; passwords stay out of it.
- Cons: one more one-shot container (`db-provision`), using the PostgreSQL image already pulled.

### Roles created in the PostgreSQL init script (T1-A)

- Pros: follows the existing Keycloak database script; no extra container.
- Cons: the init script runs only on an empty volume, so existing dev stacks and upgraded installs never get new roles.
- Why rejected: role changes must reach existing databases without deleting data.

### The provisioning step creates the roles with their passwords (T1-C)

- Pros: all role handling in one place.
- Cons: a database migrated without the step has no roles, so grants in migrations fail; role definitions sit outside the reviewed migration history.
- Why rejected: roles and grants belong in the forward-only history; only passwords stay out.

### Platform tables without RLS, read-only for the API (T2-A)

- Pros: simplest; new lookups need no migration.
- Cons: any API code could list every tenant and every person's name and email across tenants.
- Why rejected: the API gets only the answers it needs, through narrow functions, at the cost of one function and one test per need.

### Let the uuid cast raise when no tenant is set (T3-B)

- Pros: no function call.
- Cons: the errors are "unrecognized configuration parameter" or "invalid input syntax for type uuid", which say nothing about the tenant, and the behaviour depends on how pooled connections report an unset setting.
- Why rejected: a clear error is worth a function evaluated once per statement.

### Zero rows in the database, the guard in the API (T3-C)

- Pros: no error path in PostgreSQL.
- Cons: a script, worker or future service that forgets the tenant gets zero rows.
- Why rejected: the database itself must fail when the tenant is missing, whichever path reaches it.

### No separate tenant role; rely on the policy raising (T5-A)

- Pros: no extra role.
- Cons: PostgreSQL may skip a policy on an empty table or a lookup that matches nothing, so code outside the entry point can read "nothing there" as a real answer.
- Why rejected: failing must not depend on whether a table has rows.

### `db.tx` checks `app.current_tenant()` once after setting it (T5-C)

- Pros: no extra role; the API's own path always fails without a tenant.
- Cons: only the API's own path is covered.
- Why rejected: the guarantee must hold for every path, which only a privilege check at the transaction start gives.

### Migrations run automatically on every `docker compose up` (T6-B)

- Pros: nobody forgets to migrate.
- Cons: on an install, a restart or a newer image runs migrations that cannot be undone, possibly before the upgrade's backup.
- Why rejected: on installs, migration stays an explicit step of `humanagi upgrade` after the backup.

## Consequences

**Positive**

- RLS applies to the application: nothing that serves requests can bypass it, and the catalog test fails when a tenant table lacks forced RLS, the standard policy or an index led by `tenant_id`.
- Every path that skips `db.tx` is refused, whether or not the table has rows.
- The measured cost of the policy is one function call per statement; on a single-tenant install it adds no measurable cost to a full scan (design build notes).

**Negative / costs we accept**

- Every database client must copy the `INHERIT FALSE` role switch: the API now, the Python workers in F-20a.
- Code that switches to the tenant role itself, without setting a tenant, depends on the second layer (`app.current_tenant()` raising inside policies), which PostgreSQL does not evaluate on an empty table.
- Each new platform lookup needs a `SECURITY DEFINER` function, a migration and a test.
- Migrations run only by explicit steps; a fresh install started without `humanagi install` or `humanagi upgrade` leaves `api` not ready (visible, not silent).

**Follow-up work**

- F-04: `app.upsert_person`, token verification, and cross-tenant tests through tokens.
- F-20a: the Python workers' equivalent of `db.tx`, including the role switch (done: ADR-0051).
- F-29: `humanagi upgrade` runs backup → `migrate` → `db-provision` → restart.

## Revisit when

- A second TypeScript service needs tenant data (F-08, F-11): extract the `db` module into a shared package under its own ADR.
- Connection counts grow past the pool sizing (`max: 10` per process, PostgreSQL's default 100 connections shared with Keycloak).
- PostgreSQL changes how `SET ROLE` interacts with role membership options.

## Note from F-31 (2026-12-17)

New definer functions, each `SECURITY DEFINER` with a fixed `search_path` and its own grants ([`docs/designs/F-31-users-roles-sites.md`](../designs/F-31-users-roles-sites.md), Technical Plan §2):

- for `humanagi_tenant_rw`, answering for the current tenant only (within T2): `app.tenant_people()`, `app.session_delete_for_member(person)`, `app.tenant_email_domains()`, `app.tenant_member_subjects()`, `app.tenant_org_id()`;
- for `humanagi_api`, recorded relaxations: `app.platform_grant_for_email(email)` (one boolean about a person outside the tenant, so a super admin is never invited) and `app.repair_tenants()` (every active tenant and its organization, for the repair step only).

`app.upsert_person` is now also called with a subject the provisioning broker returned (an invitee's account), not only one from a verified ID token. The last-tenant-admin rule is a deferred constraint trigger (`SECURITY INVOKER`, READ COMMITTED required) with its own advisory-lock namespace.

## Amended by ADR-0040 (2026-12-16)

F-39 ([`docs/designs/F-39-super-admin-create-tenant.md`](../designs/F-39-super-admin-create-tenant.md), Technical Plan §1) adds a row to the role table:

| Role | Purpose | Logs in |
| --- | --- | --- |
| `humanagi_provisioner` | The provisioning broker's login. `USAGE` on schema `app`, no table privileges; `EXECUTE` only on the `app.prov_*` functions, `app.prov_platform_audit_append` and `app.upsert_person` | Yes |

A catalog test pins its grants. The definer functions it calls are owned by `humanagi_owner` and set the tenant context themselves, so the tenant tables stay reachable only through owner-defined entry points.

## Note from F-07 (2026-12-17)

F-07 ([`docs/designs/F-07-robot-registration.md`](../designs/F-07-robot-registration.md), Technical Plan §2) adds:

| Role | Purpose | Logs in |
| --- | --- | --- |
| `humanagi_robot_gateway` | Granted to the logins of `robot-link` (F-08) and `ingest` (F-12). `USAGE` on schema `app`; `EXECUTE` only on `app.robot_current_certificates()` | No |

- **A recorded relaxation of T2:** `app.robot_current_certificates()` lists, for every active tenant, each robot's current certificate fingerprint and end date. It is the only cross-tenant read, for the two services that serve every tenant, and reveals identifiers and fingerprints only. The tenant tables force row-level security for `humanagi_owner` too, so the function sets and restores `app.tenant_id` per tenant, as `app.prov_tenants()` does.
- **An exception:** `app.robot_models` is a platform catalogue with no tenant data and no row-level security, which `humanagi_tenant_rw` may only read.
- **Enrollment** runs under row-level security for the tenant named in the token; it needs no cross-tenant lookup.
- **No DELETE** on `app.robots`, `app.robot_certificates` and `app.robot_enrollment_tokens`: they are history.

## Note from F-08 (2026-12-17)

- **The one entry point moves to a shared package.** It now lives in `packages/db` (`@humanagi/db`), as this record's "Revisit when" foresaw ([ADR-0044](0044-shared-database-package.md)). The tenant role is a parameter of the entry point.
- **Two new roles:**
  - `humanagi_robot_link_rw`, NOLOGIN: `robot-link`'s tenant role, with access only to commands, robot presence and telemetry, and `app.audit_append`.
  - `humanagi_robot_link`: the login `robot-link` uses. It holds `humanagi_robot_gateway` (INHERIT) and `humanagi_robot_link_rw` (INHERIT FALSE, SET TRUE).
- **Three new tenant tables name `humanagi_robot_link_rw` in their policies:** `app.robot_presence`, `app.commands` and `app.telemetry_samples`. They also name `humanagi_tenant_rw` and `humanagi_owner`, as the others do.
- **Cross-tenant definer functions** are owned by the schema owner and granted only to `humanagi_robot_link`:
  - `app.robot_link_certificates()`;
  - `app.robot_link_reset_presence()`;
  - `app.robot_link_due_commands()`;
  - `app.robot_link_prune_telemetry()`.

  Each loops over tenants, setting `app.tenant_id` for each.

## Note from F-11 (2026-12-19)

The design of F-11 ([`docs/designs/F-11-sensor-registry.md`](../designs/F-11-sensor-registry.md), Technical Plan §4) adds:

- **Platform functions** `app.platform_assign_sensor_kit` and `app.platform_withdraw_sensor_kit`, executable by `humanagi_platform` only (not by `humanagi_provisioner`). Each sets `app.tenant_id`, `app.actor_kind`, `app.actor_id` and `app.request_id` for the tenant-chain entry and restores the tenant afterwards.
- **Tenant-callable definer functions** `app.attach_sensor_kit` and `app.detach_sensor_kit`, executable by `humanagi_tenant_rw` only. They take no tenant or person argument: they read `app.current_tenant()` and `app.current_person()` and raise if either is unset, and stay bound by forced RLS. They relax nothing in T2. The tenant role has SELECT only on `app.sensor_attachments`, so attaching and detaching go only through them.
- **A trigger on `app.robots`**, `sensor_attachments_end_on_robot_retire` (definer), which ends a retiring robot's kit attachment and writes the audit entry with the session's actor.
- **`SELECT` on `app.robot_models` for `humanagi_platform`**, for the descriptor import's robot-model check. The table is a platform catalogue with no tenant data.

## Note from F-12 (2026-12-19)

F-12 ([`docs/designs/F-12-upload-integrity.md`](../designs/F-12-upload-integrity.md), §5, §8) adds `ingest`'s roles on this pattern:

- `humanagi_ingest` (login; holds `humanagi_robot_gateway`; may `SET ROLE` to `humanagi_ingest_rw` only through `@humanagi/db`) and `humanagi_ingest_rw` (tenant role, never logs in).
- `humanagi_ingest_rw` is added to the `tenant_isolation` policies of `app.robots`, `app.sensor_attachments` and `app.sensor_platform_assignments` (SELECT only, by grant), so `ingest` can resolve a run's sensor kit. The eight upload tables' policies name `humanagi_ingest_rw`, `humanagi_tenant_rw` and `humanagi_owner`.
- Recorded relaxations (SECURITY DEFINER, `search_path` pinned, each iterating every tenant like `app.robot_link_reset_presence()`): `app.ingest_sweep_stale(interval)`, `app.ingest_receiving_uploads()` and `app.ingest_abandoned_captures(timestamptz)`, granted to `humanagi_ingest` only; and the trigger function `app.mission_runs_abandon_on_retire()`.
- `app.robot_link_certificates()` is also granted to `humanagi_ingest`.

## Amended by ADR-0051 (2026-12-22)

F-20a ([ADR-0051](0051-worker-database-access.md); design [`docs/designs/F-20a-worker-runtime.md`](../designs/F-20a-worker-runtime.md), Technical Plan §3) adds:

| Role | Purpose | Logs in |
| --- | --- | --- |
| `humanagi_worker` | The worker's login. `INHERIT FALSE, SET TRUE` on `humanagi_worker_rw`; `EXECUTE` on `app.job_claim`, `app.job_cleanup` and `app.job_stats` only | Yes |
| `humanagi_worker_rw` | The worker's tenant role: the tenant-scoped job functions, `app.job_enqueue`, `app.audit_append`, `app.audit_head_seq`; table rights only as each feature grants them | No |

`app.job_slots` is a recorded relaxation of T2: it holds tenant IDs outside row-level security, reachable only through definer functions owned by `humanagi_owner`, and its cross-tenant functions return no payload. The catalog test enforces the four limits ADR-0051 lists. The Python entry point (`humanagi_db`) copies `db.tx`'s role switch and context settings, checked by a contract test.

## Note from F-45 (2026-12-24)

F-45 ([ADR-0052](0052-robot-state-changes.md); design [`docs/designs/F-45-state-change-recording.md`](../designs/F-45-state-change-recording.md)) adds a fourth tenant table whose policy names `humanagi_robot_link_rw`: `app.robot_state_changes`. The role may only insert into it, as into `app.telemetry_samples`. `app.robot_link_prune_telemetry()` now drops old chunks of both tables.

## Note from F-46 (2026-12-25)

F-46 ([`docs/designs/F-46-robot-event-recording.md`](../designs/F-46-robot-event-recording.md)) adds a fifth tenant table whose policy names `humanagi_robot_link_rw`, after `robot_presence`, `commands`, `telemetry_samples` and `robot_state_changes`: `app.robot_events`. Unlike `telemetry_samples` and `robot_state_changes`, the role may also SELECT from it, for the copy lookup and the insert's `RETURNING`; row-level security limits the read to the robot's tenant.

## References

- Architecture Design Document, sections "Tenancy, identity and roles" and "Data model"
- [`docs/designs/F-03-tenancy-rls.md`](../designs/F-03-tenancy-rls.md)
- ADR-0009, ADR-0014, ADR-0026
- PostgreSQL 17 documentation: row security policies; `GRANT` role membership options (`INHERIT`, `SET`)
