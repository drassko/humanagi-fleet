# ADR-0051: Worker database access and the Python entry point

- **Status:** Accepted
- **Date:** 2026-12-22
- **Decision log:** none of its own; refines D-37 and D-25 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-20a ([`docs/designs/F-20a-worker-runtime.md`](../designs/F-20a-worker-runtime.md), Technical Plan §§ 3, 4 and 10)
- **Amends:** ADR-0037 (a second tenant role; the slot table as a recorded relaxation of T2), ADR-0044 (a Python twin of the entry point; the repository layout)
- **Noted by:** F-16 (ADR-0058, 2026-12-27: three more `job_slots` readers; see the note below)

## Context

ADR-0037 makes tenant data reachable only through one entry point. It is built in TypeScript as `@humanagi/db` (ADR-0044). The worker that ADR-0050's queue feeds is written in Python, so it needs the same entry point.

It also needs a way to claim jobs across tenants. ADR-0037's T2 says runtime roles never read platform tables, and that definer functions return only rows of the caller's own tenant. But a claim has to pick the next job before it knows which tenant that job belongs to, and forced row-level security binds the table owner too.

The worker reads and writes map files in object storage. `api` and `ingest` use the object store's root keys, but a bug in a worker sweep's key list must not be able to delete captures.

## Decision

### 1. Two database roles

Both are created by migration as NOLOGIN. `db-provision` gives the login its password (T1).

| Role | Purpose | Grants |
| --- | --- | --- |
| `humanagi_worker` | The worker's login | `INHERIT FALSE, SET TRUE` on `humanagi_worker_rw`. `EXECUTE` on `app.job_claim`, `app.job_cleanup` and `app.job_stats` only. No table rights. Statement timeout 30 s, idle-in-transaction timeout 60 s. |
| `humanagi_worker_rw` | The worker's tenant role | `EXECUTE` on `app.current_tenant`, the tenant-scoped job functions, `app.job_enqueue`, `app.audit_append` and `app.audit_head_seq`. No table rights in F-20a: each feature grants what its handlers need and adds the role to those tables' policies. |

### 2. The slot table: a recorded relaxation of rule 8 and T2

`app.job_slots` holds tenant IDs outside row-level security: each job's tenant, queue, state, clocks, lease token, unique key and correlation ID. It may do so only within four limits:

1. **No grants.** No runtime role has any grant on it.
2. **Definer functions only.** Only definer functions owned by `humanagi_owner` read or change it.
3. **No payloads out.** The cross-tenant functions (`job_claim`, `job_cleanup`, `job_stats`) return no payload and no `last_error`. Payloads and errors live in `app.jobs`, under forced row-level security.
4. **Tenant check everywhere else.** Every other function checks `tenant_id = app.current_tenant()`.

The catalog test names `app.job_slots` as the only table in schema `app` that has a `tenant_id` column and no row-level security, and it checks the four limits. Unique keys and correlation IDs hold IDs only, never personal data or secrets.

Every new definer function sets `search_path = pg_catalog, app, pg_temp` and uses schema-qualified names.

### 3. The Python entry point

`packages/db/python` (`humanagi_db`) is the Python twin of `@humanagi/db`. It is a uv path dependency of `workers/worker`, and later of `exporter` and `worker-gpu`. CLAUDE.md §4 gains it.

**Connection pools** use autocommit and TLS 1.3 with `verify-full`.

**`TenantDb.tx`** does five things:
- **Opens the tenant transaction.** It sends the same opening statement (`BEGIN; SET LOCAL ROLE humanagi_worker_rw`) as the TypeScript entry point.
- **Sets the same six context settings.** The actor is always `system`, and the request ID is the job's correlation ID (1–128 characters).
- **Refuses transaction control.** It rejects statements that begin with transaction control, and any SQL with a `;` outside a literal or comment.
- **Allows one statement per call.** It always uses the extended protocol.
- **Appends queued audit entries last,** just before the commit.

### 4. The audit check in Python

A transaction that wrote must have an audit row, unless it is exempt. An audit row counts if either:
- the code queued one; or
- the tenant's audit chain head moved forward during the transaction (`app.audit_head_seq()`, read at the start and before commit).

The second case covers rows written inside the database by a function the transaction called. One example is F-13's `app.map_import_commit`, an invoker function that calls the definer `app.audit_append`. This deliberately differs from TypeScript, which counts only queued entries.

Two kinds of transaction are exempt:
- the job client's own bookkeeping (`extend`, `fail`, `release`), with the fixed reason `job bookkeeping`;
- the result transaction of a queue declared `AuditNone`.

**Entry checks.** Python checks each audit entry's:
- action and stage;
- target kind, and target UUID;
- `details` size (at most 1,900 bytes) and `reason` length (at most 500);
- correlates rule.

It does not check the shape of `details`, which TypeScript checks with TypeBox. Job audit rows are written by tested platform code, and the database's `audit_append` checks them again.

**The contract test** keeps Python and TypeScript in step on:
- the opening statement, the context statement and the append statement;
- the transaction-control guard;
- the queue names;
- the declared audit actions, checked against `actions.json`, which is generated from `actions.ts`.

**Test-only table.** `app.zz_test_job_results` exists only during test runs. The test harness creates it, never a migration, and the catalog test ignores tables named `zz_test_*`.

### 5. The worker's storage key

The worker has its own object-storage user. Its policy allows `s3:GetObject`, `s3:PutObject` and `s3:DeleteObject` on `arn:aws:s3:::<bucket>/t/*/sites/*/maps/*` only. F-20 widens it to run data.

The user is created by an install step (`objectstore-provision`), using RustFS's admin API through the RustFS CLI `rc`. Only this install step ever calls the admin API; no running service does, so rule 10 holds for the product. Customers who bring their own S3 create an equivalent key, following the install documentation.

The worker's S3 client (minio-py) enforces TLS 1.3 itself, because RustFS also accepts TLS 1.2. It passes a fixed region, so it never needs GetBucketLocation, which the policy doesn't allow.

## Options considered

### Option A — A split slot table with a recorded relaxation, and a Python twin package (chosen)

- **Pros:**
  - one fair, oldest-first claim across tenants;
  - payloads stay under row-level security;
  - one entry point per language, kept in step by a contract test.
- **Cons:**
  - a recorded exception to T2;
  - a second package to keep in step.

### Option B — One tenant table, claimed round-robin over tenants

- **Pros:** no relaxation.
- **Cons:**
  - every idle poll costs one query per tenant;
  - there is no global order;
  - the cost grows with the number of tenants.
- **Why rejected:** the author chose the split.

### Option C — One table with a second, cross-tenant policy for the claiming role

- **Pros:**
  - one row per job;
  - no cascade.
- **Cons:** the claiming role could read payloads and errors across tenants.
- **Why rejected:** it moves the relaxation onto the payloads.

### Option D — The Python entry point inside `workers/worker`

- **Pros:** no change to the layout.
- **Cons:** `exporter` and `worker-gpu` would copy it, which ADR-0044 rejected for TypeScript.
- **Why rejected:** copies of the entry point would drift apart.

### Option E — One ADR for the queue and the access model

- **Pros:** less to write.
- **Cons:** a relaxation of a tenancy rule would be hidden inside a job-queue record.
- **Why rejected:** this record is the one ADR-0037's "Amended by" points to.

### Option F — The object store's root keys, as `api` and `ingest` use

- **Pros:**
  - nothing to provision;
  - no dependence on the admin API.
- **Cons:** a sweep bug could delete any tenant's captures (rule 9).
- **Why rejected:** the narrow key passed its check on RustFS 1.0.7 (F-20a P1).

## Consequences

**Positive**

- Python code reaches tenant data only as TypeScript does, and fails closed the same way.
- The claim is fair and oldest-first across tenants, without exposing payloads.
- A worker bug can't touch captures, runs or staging objects.

**Negative / costs we accept**

- The catalog test now enforces a second kind of table: tenant IDs held without row-level security.
- Two entry points to keep in step, guarded by a contract test that covers statements, not behaviour.
- Python doesn't check the shape of audit `details`.
- An install step depends on RustFS's admin CLI, outside the S3 API.

**Follow-up work**

- F-13's P4: grants for `humanagi_worker_rw` on the map tables, and the role added to their policies.
- F-20: a wider storage policy for run data.
- F-21: a tenant-scoped claim for the Worker API.
- F-29: `humanagi install` and `upgrade` run `objectstore-provision`.

## Note from F-20a P3 (2026-12-22)

"Allows one statement per call. It always uses the extended protocol" (§3) holds only for statements with parameters. psycopg sends a statement without parameters over the simple protocol, which runs several statements in one call, even when it is given an empty parameter tuple. `humanagi_db` therefore prepares those statements, and PostgreSQL refuses to prepare more than one command. The `;` check stays the first guard. The decision is unchanged.

Python also has no copy of the audit action list. A transaction is given the actions it may write (`ActionSpec`: target kind and stages). The worker's contract test checks every declared action against `actions.json` (P4).

## Note from F-16 (2026-12-27)

Three more definer functions read `app.job_slots` ([ADR-0058](0058-route-planning-on-the-graph.md)): `app.job_facts(job)` (no grantee; only `app.route_plan_sweep` calls it) returns a plan job's state, dead reason, deadline, lease and a classified `failure_kind` (`run_limit` or `other`), never the error text, and checks the current tenant (limit 4); `app.job_queue_depth_tenant(queue)` counts the current tenant's queued and active jobs of a queue (limit 4); `app.job_queue_depth(queue)` counts them install-wide (limit 3: a count, no payload, no error text). The last two are granted to `humanagi_tenant_rw` for `api`'s plan caps: a reviewed exception to §2, since an install-wide count of one queue is what a `429 planning-busy` already reveals.

## Revisit when

- A second relaxation of T2 is proposed: review whether this one should become a pattern with its own ADR.
- `rc` or RustFS changes how its admin API handles users and policies.
- A third language needs tenant data.

## References

- [`docs/designs/F-20a-worker-runtime.md`](../designs/F-20a-worker-runtime.md), Technical Plan §§ 3, 4, 10 and 12
- ADR-0037 (amended), ADR-0044 (amended), ADR-0050, ADR-0030, ADR-0028
- CLAUDE.md §2 rules 8, 10, 14 and 15
