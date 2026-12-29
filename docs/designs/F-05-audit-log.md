# F-05 Audit log

- **Author:** Dragan Stankovski
- **Status:** Done (built in four phases; CI green 2026-12-14). Approved after EGM review stages 5–9 were resolved (2026-12-14; Stage 7 ended at its five-round cap, and Stage 9 was concluded after two rounds by the author, with remaining detail decided during the build and recorded in the build notes)
- **Date:** 2026-12-14
- **Amended by F-08 (2026-12-17):** robot answers close a command's `requested` row as `accepted`, `rejected`, `completed` or `expired` (no `succeeded` row for robot commands), and the correlation CHECK covers every outcome stage ([ADR-0035 amendment](../adr/0035-audit-hash-chain.md), [F-08 §7](F-08-robot-link.md)). The entry point moves to `@humanagi/db` ([ADR-0044](../adr/0044-shared-database-package.md)).
- **Backlog item:** F-05 (milestone M1; designed in the full workflow of CLAUDE.md §5.1: brainstorm, draft, multi-stage review)
- **Implements:** CLAUDE.md §2 rule 16 (every command, configuration change, credential change and support access goes to the append-only, hash-chained audit log); [Architecture Design Document](../architecture/architecture-design.md) Table 8 "Security controls" (the Audit row) and NFR-14 (tamper-evident audit log, at least 12 months); [ADR-0035](../adr/0035-audit-hash-chain.md) (reserved; written in this item).
- **Background:** [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md) (the "Audit chain (F-05)" findings and decision 16), and the F-05 brainstorm held with the author on 2026-12-14, whose decisions are recorded in this document.
- **References:** Rule numbers refer to [CLAUDE.md](../../CLAUDE.md) §2. "The tenant entry point" is `db.tx` in `services/api/src/db` (F-03, [ADR-0037](../adr/0037-database-roles-and-tenant-context.md)). Internal references read "Technical Plan §n"; inside the Technical Plan a bare "§n" means the same. "ADR-0037 T2" is its rule that platform lookups go through narrow `SECURITY DEFINER` functions; "T6" is its rule that migrations create objects as `humanagi_owner` and run data steps as `postgres` afterwards.

--------------------------------------------------------------------------------

## Overview

F-05 gives the platform its audit log: a record of who changed what. A change made inside the database to rows covered by an anchor copy held off the host is detected when the verifier runs against that copy (Technical Plan, "What F-05 guarantees, and against whom"). It delivers:

- **Two append-only tables in PostgreSQL:**
  - one for tenant events, with one hash chain per tenant;
  - one for platform events (tenants created, super-admin actions, anchors), with one platform chain.
- **A single write path that no runtime role can bypass, and in which none can reorder rows or forge a sequence number or hash:** rows go in only through database functions that choose the sequence and compute the hash; the content of a row comes from API code, which is trusted for it.
  - Every audited change writes its audit row in the same database transaction as the change, through a database function.
  - The function takes the next sequence number for the chain, computes the row's SHA-256 hash over the previous row's hash and a fixed byte layout, and inserts the row.
  - No application role may insert, update or delete audit rows directly.
  - If the audit row cannot be written, the change fails.
- **Chain anchors outside the database:**
  - About every 5 minutes, the API checks the rows added since the last anchor and records each chain's latest sequence number and hash in two places: a structured log line and an anchor file.
  - The operator copies that file off the host.
  - A database owner who rewrites history cannot also change copies already taken off the host.
- **A verifier:** a command that recomputes every chain from its first row, or from a trusted anchor, and compares it with anchor files.
- **A coverage rule:**
  - Every tenant transaction that changes data writes an audit row, or the tenant entry point rolls it back. The only exception is an explicit opt-out with a reason. Platform writers get the same check from F-04.
  - A test checks that every state-changing route writes its declared action; a fixture route shows the test can fail.
  - Changes to systems that a rollback cannot undo (Keycloak, robots) write an intent row before the call and an outcome row after it.

F-05 writes no audit row for a real user yet. The API has no state-changing route today, and the actor comes from the test database context until F-04 provides the person from the login token. Reading the audit log (an API or a console page) is a later item.

## Inherited decisions

| Decision | Permanent home | How F-05 uses it |
| --- | --- | --- |
| Every command, configuration change, credential change and support access goes to the append-only, hash-chained audit log | CLAUDE.md §2 rule 16; design document Table 8 "Security controls" (Audit row) | The scope of the log. Amended in this item to state that credential changes inside Keycloak are recorded by Keycloak's event store (RFC decision 16) |
| Tamper-evident audit log, kept at least 12 months | Design document NFR-14 | Rows are never deleted (author, 2026-12-14), and the audit tables are exempt from licence-tier retention |
| One chain per tenant plus a platform chain, cross-anchored when a tenant is created | [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md), "Audit chain (F-05)" and decision 16 | Two tables; the cross-anchor goes one way (Technical Plan §4) |
| Chain heads anchored outside the database from the start, in the structured log; signing anchors with the ADR-0027 signing key comes later | RFC decision 16; [ADR-0027](../adr/0027-per-install-robot-ca-and-platform-keys.md) | Anchors as a log line and an anchor file (Technical Plan §7); no signing in F-05 |
| Keycloak's own login and credential events are scoped out of the chain; Keycloak's event store is their record | RFC decision 16; [`docs/backlog.md`](../backlog.md) F-05 | Rule 16 and the design document are amended in this item's PR; F-04's realm script keeps Keycloak events for at least 12 months (a new F-04 backlog line) |
| Four database roles; tenant tables reachable only through the tenant entry point, which switches to `humanagi_tenant_rw` and sets the tenant per transaction; policies fail closed; no role has `BYPASSRLS` | [ADR-0037](../adr/0037-database-roles-and-tenant-context.md) (D-37) | The tenant audit table follows the same policy shape; writes go through a `SECURITY DEFINER` function instead of table grants; ADR-0037 gets a note for append-only tables |
| Every state-changing route declares `config.audit` (an action, or `"none"`), or the API refuses to start | `services/api/src/plugins/route-registry.ts` (F-03, for F-05) | The declared action drives the audit write (Technical Plan §5) |
| PostgreSQL 17 + TimescaleDB + PostGIS; tenant on every record, enforced by row-level security | [ADR-0009](../adr/0009-postgresql-timescaledb-postgis.md) (D-09), [ADR-0014](../adr/0014-multi-tenancy-row-level-security.md) (D-14) | Plain tables (no hypertable); hashing with the built-in `sha256(bytea)` |
| Errors as `application/problem+json` with a request ID | CLAUDE.md §5.3; `services/api/src/plugins/problem.ts` (F-03) | A failed audit write answers a retryable 503 for lock and connection failures, and a 500 for programming errors (Technical Plan §9) |
| Logs are structured JSON, never secrets or personal data | CLAUDE.md §5.3 | The anchor log line and verifier output carry IDs, sequence numbers and hashes only |
| Stop is a software stop request, not an emergency stop | CLAUDE.md §2 rule 3 | A Stop request whose audit row cannot be written fails like any other command; the console's existing hint names the robot's E-stop |
| `humanagi restore` and `backup` in F-29; pg-boss installed in F-12 and run in F-20 | [`docs/backlog.md`](../backlog.md) F-12, F-20, F-29 | F-05 runs its anchor timer inside `api` (no job runner yet). Restore handling in the chains and the verifier is F-29's (its backlog line) |

## The Problem

Rule 16 promises an append-only, hash-chained audit log, and NFR-14 promises that it is tamper-evident for at least 12 months. Neither exists:

- **No log.** There is no audit table. F-03's route registry makes every state-changing route declare an audit action, but nothing writes a row, and nothing links a declared action to a written row.
- **Tamper evidence is harder than a hash column.**
  - A hash chain inside the database proves only that rows agree with each other. Anyone who can rewrite the table, such as the schema owner, a superuser or a migration run as `postgres`, can also recompute every hash after an edit.
  - Without a copy of the chain head held outside the database, a rewrite is undetectable.
  - In phase 1 there is no log store (Loki is phase 2), and Docker's log files rotate and are deleted when containers are recreated.
- **Concurrent writers.** Two transactions in the same tenant that both append must not take the same sequence number or link to the same previous row. The ordering must hold whatever code calls it.
- **Forgery from inside.** If application code may insert audit rows directly, it can insert any hash it likes. The hash must be computed by the database, from values the database checks.
- **Legitimate history rewrites.** A point-in-time restore (F-29) or a dev reset puts chain heads behind anchors already copied out. A verifier that cannot tell this from tampering raises an alarm after every restore, and people learn to ignore it. Telling the two apart is F-29's (see Non-Goals and Technical Plan §8).
- **Changes that cannot be rolled back.**
  - Writing the audit row in the same transaction as a database change makes the two succeed or fail together.
  - A Keycloak call (F-31, F-39) or a robot command (F-08) cannot be rolled back. If the call succeeds and the commit then fails, the change happened without a record.
- **Rows that outlive what they describe.** Audit rows are never deleted, but the people, grants and robots they name can be. Rows must stay meaningful without holding personal data that would have to be erased.
- **Fixed for every row written now.** Rows are never rewritten, so the actor columns and the hashed byte layout chosen now must fit actors that arrive later: integration credentials (F-24), external workers (F-21), robots (F-08), support access (F-40) and the system itself.

F-04, F-31 and F-39 need F-05 to write their audit entries, and F-08's commands would break rule 16 from their first release without it.

## Goals

1. **One append-only log with tenant and platform chains.**
   - A tenant table (`app.audit_events`) with one chain per tenant, under the F-03 row-level security policy.
   - A platform table (`app.platform_audit_events`) with one platform chain, with no `tenant_id`.
   - Neither can be updated or deleted by any role the platform logs in as. Triggers refuse UPDATE, DELETE and TRUNCATE even for the owner and a superuser, until one of them explicitly disables the triggers.
2. **A single write path that no runtime role can bypass, and in which none can reorder rows or forge a sequence number or hash.** The content of a row comes from API code, which is trusted for it.
   - Rows are written only through `SECURITY DEFINER` functions.
   - Each locks its chain's head row, takes the next gapless sequence number, computes the SHA-256 hash in the database over a byte layout fixed as hash version 1, and inserts the row.
   - Runtime roles have no INSERT, UPDATE, DELETE or TRUNCATE on the audit tables.
   - Order is defined by the sequence number, not the time.
3. **Every audited change is recorded with it, or not at all.**
   - Inside the tenant entry point, the audit row is the last write before commit, taken from the route's declared action.
   - If it cannot be written, the transaction rolls back. A lock timeout or a lost connection answers a retryable 503; a programming error answers a 500.
   - Changes to systems a rollback cannot undo write an intent row before the outside call and an outcome row after it.
4. **No change without an entry, and coverage proven by tests.**
   - The tenant entry point refuses to commit a tenant transaction that changed data without queuing an audit entry, unless the caller opts out with a reason written in the code. Platform writers get the same check from F-04, which builds the first of them.
   - A test drives every state-changing route and fails if one writes a different action from the one it declares. A fixture route shows the test can fail.
   - `"none"` is allowed only from a reviewed list with a reason for each entry.
   - Action names come from a closed list.
5. **Rows that fit every later actor and outlive what they describe.**
   - Each row has the actor kind (person, support, integration, worker, robot, system), the actor ID, an optional "on behalf of", the request ID, the action, the target kind and ID, a short `reason`, and a `details` field of IDs and fixed values.
   - Rows hold no names, emails or IP addresses, except what a person typed into `reason`, which the console asks them not to fill with names or contact details (Risks).
   - There are no foreign keys to the entities they name, so deleting or erasing those entities never breaks the log.
6. **Cross-anchoring at tenant creation.**
   - A platform row records the creation, and the tenant's first row links to that row's hash.
   - The platform head is always locked before a tenant head.
   - F-05 ships the function and its test; F-04 and F-39 call it when they create tenants.
7. **Anchors outside the database.**
   - About every 5 minutes, one runner in `api` checks the rows added since the last anchor.
   - It then writes each chain's latest sequence number and hash as a structured log line and as a line in an anchor file. The operator copies the file off the host, as documented.
   - Each chain's head row records the last verified position and state (ok, or broken at sequence N), for display (`humanagi status`, F-29) and alerting (F-22). It is not the resume point (Technical Plan §7) and not evidence; only anchors held off the host count as evidence.
8. **A verifier that finds tampering.**
   - The verifier (`pnpm audit:verify -- --anchors <file>` in dev, the `docker compose exec` form on installs, later `humanagi audit verify`; Technical Plan §8) checks every chain from row 1, or from a trusted anchor with `--from-anchor`, one tenant at a time through the tenant entry point, and compares the heads with the anchor file.
   - It reports edited, deleted, reordered or forged rows, a truncated tail, or ok. Telling a database restore apart from tampering is F-29's (it owns restore).
   - A shared test-vector file keeps the database hash function and the verifier's own hash code identical.
9. **Documents aligned.**
   - ADR-0035 is written.
   - Rule 16, the design document's Audit row and the backlog say the same scope, with the Keycloak carve-out.
   - The data-model tables list the new entities.
   - ADR-0037 gets a note for append-only tables.
   - Backlog lines for F-04, F-05, F-08, F-10, F-28, F-29, F-31, F-39 and F-40, as listed in Technical Plan §11.

## Non-Goals

- **Reading the audit log.** No API route and no console page. F-05 adds the backlog line for the item that owns it.
- **Notifications.** No email or in-app alert on a break; F-22 can alert from the status row.
- **Signed anchors.** Signing with the ADR-0027 signing key comes later.
- **Automatic off-host anchor copies.** Remote syslog, the customer's export destination (F-26), receipts in API responses, and robots as witnesses all come later, without a table change.
- **Importing Keycloak events** into the chain (RFC decision 16).
- **Retention, partitioning or archiving of audit rows.** Rows stay for the life of the install. The expected volume is about 1 million rows per tenant per year at the assumed average (5 million at a sustained peak); a plain table serves it until the threshold in Non-Functional Requirements.
- **Erasure tooling and crypto-shredding.** Rows hold IDs, not names or contact details, so erasing a person needs no change to the log. Text a person typed into `reason` is the exception (Risks).
- **A job runner.** F-12 installs pg-boss and F-20 runs jobs; until then the anchor runner is a timer in `api`.
- **Audit rows for any real feature.** F-04, F-31, F-39 and later items write their own rows through this mechanism.

## Open Questions

None is open: every decision is in the Technical Plan or under Alternatives Considered. The author decided these in the brainstorm and in review on 2026-12-14:
- fail closed;
- rows never deleted, IDs only;
- about 10 writes per minute per tenant at peak;
- reading the log comes later;
- anchors as a log line plus an anchor file (the brainstorm's checkpoint row was dropped in review Stage 5);
- restore handling moved to F-29, which owns restore (review Stage 5);
- a separate platform table;
- writes only through definer functions, plus triggers;
- an intent row, then an outcome row, for outside effects;
- the status kept per chain, as a convenience, not evidence;
- receipts later;
- hard deletes allowed, with a hashed `details` field;
- a Stop request fails closed;
- free text in `reason` is an accepted risk (review Stage 7, round 1);
- API code is trusted for row content, as the guarantees table states (review Stage 7, round 1);
- a rolling sweep of 50,000 rows per anchor run (review Stage 7, round 2);
- a verification budget of 200,000 new rows per anchor run, and a full verifier pass stops anchoring while it runs (review Stage 7, round 3).

### Decided by later items

- **F-04:** which actor kinds its tokens produce (person, or support once F-40 exists), and that the realm script keeps Keycloak events for at least 12 months.

  > **Answered, 2026-12-14 (F-04, [`F-04-keycloak-login.md`](F-04-keycloak-login.md)).** The realm script keeps user and admin events for 400 days. Sessions (created from verified tokens at sign-in) produce the `person` actor through `request.tenantTx`; `support` waits for F-40. The platform transaction helper is `platformDb.platformTx` (`src/db/platform.ts`), with the same commit check as `db.tx`; no `auditExempt` is used outside tests. Provisioning from the command line uses actor `system` until F-39's screen supplies the super admin. `pnpm tenant:create` opens the tenant's chain (`app.audit_open_tenant_chain`). `runOutsideEffect` now takes a transaction runner instead of `db.tx` and a tenant context, so provisioning runs it on `platformDb.platformTx`. Login itself is not audited in the chain (Keycloak's event store records it); the callback and logout routes are in `NO_AUDIT_ROUTES` with their reasons, and so is `PUT /v1/me/settings` (a display preference). The audit coverage test's harness sends same-origin requests and can take sessions from real tokens (`test/support/sessions.ts`); F-04 adds no audited route, so it has no driver yet.
- **F-29:** where `humanagi audit verify` and `humanagi audit export-anchors` take and put anchor files on an install; how a restore is recorded in the chains and reported by the verifier apart from tampering; whether anchor exports are recorded, so a stale copy off the host can be reported.
- **F-40, reading the log** (backlog line added by F-05). F-40 owns support access, and reading the log joins its scope, because support access must appear in the tenant's own log view: who may read which rows, how a row's IDs are shown with names, and how `requested` rows without an outcome are shown.

## Critical User Journeys (CUJs)

### CUJ 1: An audited change is recorded with it

- **Given:** a site manager is signed in (F-04), and a later item adds a state-changing route that declares `audit: { action: "site.updated" }`.
- **When:** the site manager renames a site.
- **Then:**
  - in one transaction, the site row changes and `app.audit_events` gains one row: actor kind `person`, the person's ID, the request ID, action `site.updated`, target `site` and its ID, the old and new names left out (IDs and fixed values only), the next sequence number of the tenant's chain, and a hash linking it to the previous row;
  - if either write fails, neither is kept.

### CUJ 2: The audit write fails

- **Given:** the tenant's chain head is locked for longer than 5 seconds (for example by a hung transaction).
- **When:** an operator sends a command, and the transaction that records the request (transaction 1 of Technical Plan §6) cannot write its audit row.
- **Then:**
  - the transaction rolls back, and the API answers `503` with problem type `urn:humanagi:problem:service-unavailable`, `Retry-After: 2` and the request ID;
  - nothing changed and nothing was sent, because the outside call runs only after transaction 1 commits;
  - for a Stop request, the console shows that the stop request was not sent, beside the existing hint to use the robot's E-stop.

### CUJ 3: An operator checks the log after a suspected break-in

- **Given:** someone with database-owner rights edited an old row and recomputed every later hash, and the operator holds an anchor file copied off the host the day before.
- **When:** the operator copies that file into the `api` container and runs the verifier against it (the exact steps are in Technical Plan §8, "Running it on an install").
- **Then:**
  - the chains are internally consistent, but the head anchored the day before no longer matches the row at that sequence number;
  - the verifier prints the tenant, the sequence number and "anchored hash does not match", records state `broken` at that sequence in the chain's status, and exits with code 1.

### CUJ 4: A change without an audit row is refused

- **Given:** a job, a CLI command or a route handler runs a tenant transaction that changes a row.
- **When:** its code forgets to queue an audit entry, and did not opt out with a reason.
- **Then:**
  - before committing, the tenant entry point sees that the transaction changed data (it has a transaction ID) and that no entry was queued;
  - it rolls back and throws `AuditMissing`, which the API answers as a 500, logged with the request ID;
  - nothing changed.

### CUJ 5: A tenant is created

- **Given:** the super admin creates a tenant (F-39, or `pnpm tenant:create` in F-04).
- **When:** the provisioning transaction calls `app.audit_open_tenant_chain(tenant_id, actor_kind, actor_id, request_id)` with the super admin as actor.
- **Then:**
  - the platform chain gains `audit.tenant_chain.opened` with the tenant as target;
  - the tenant's chain starts at sequence 1 (`audit.chain.opened`), whose previous hash is that platform row's hash;
  - both commit with the tenant, or neither does.

### CUJ 6: A developer adds a route and forgets the audit

- **Given:** a new `POST` route.
- **When:** it has no `config.audit`, or declares `"none"` without an entry in the reviewed list, or declares an action that is not in the closed list.
- **Then:** the API refuses to start, naming the route.
- **And when:** it writes data without queuing any audit entry.
- **Then:** the tenant entry point rolls the transaction back (CUJ 4).
- **And when:** it queues a different action than the one it declares.
- **Then:** the coverage test fails for that route.

### CUJ 7: An invitation calls Keycloak

- **Given:** a tenant admin invites a person (F-31), which needs a Keycloak call that a rollback cannot undo.
- **When:** the API handles the request.
- **Then:**
  - transaction 1 writes the membership and an audit row with stage `requested`, and commits;
  - the Keycloak call runs;
  - transaction 2 writes an audit row with the same action, stage `succeeded` or `failed`, and `correlates_seq` pointing at the first row;
  - if the process dies between the two, the `requested` row stays without an outcome, visible to whoever reads the log.

## Technical Plan (Architecture)

### What F-05 guarantees, and against whom

| Who | What they can do to the log | What stops or detects it |
| --- | --- | --- |
| A runtime role (`humanagi_api`, `humanagi_tenant_rw`, `humanagi_platform`): an application bug, a mistaken query | Nothing outside the definer functions: no INSERT, UPDATE, DELETE or TRUNCATE on audit tables. Through the functions it can only append, and the database chooses the sequence and computes the hash | Grants, triggers, and the functions computing sequence and hash themselves |
| Code inside the API | Decides a row's content: actor, target, details. It could set the actor settings or call `app.audit_append` through `q.query` | It is trusted for content. A lint rule keeps `audit_append`, `platform_audit_append`, `audit_record_status`, `platform_audit_record_status`, `audit_open_tenant_chain` and `set_config('app.` out of every module of `src/` but `src/db/` (the pattern ADR-0037 uses for the database driver); the runner and the verifier call named methods in `src/db/` instead. For a person, `db.tx` derives the actor ID from the person ID, so the two cannot disagree. A handler that ends the transaction itself is caught at run time (§5) |
| The schema owner or a superuser | Anything inside the database: disable the triggers, rewrite rows and recompute every hash | Not prevented. Detected by an anchor copy taken off the host before the change (§7). Rows deleted from the tail since the last such copy are not detectable |

Rule 16 asks for tamper evidence, not tamper-proofing: this table is the exact claim.

### Parts and how they connect

**A request that changes data:**
1. The route declares its action (`config.audit`) and calls `db.tx` with a context that holds the actor.
2. `db.tx` begins, switches to `humanagi_tenant_rw`, and sets tenant, person, request ID and actor for the transaction.
3. The handler does its work through `q.query`, and queues entries with `q.audit(entry)`.
4. After the handler: if the transaction wrote or locked a row and nothing is queued, `db.tx` rolls back with `AuditMissing`.
5. Otherwise `db.tx` calls `app.audit_append` once per queued entry. The function:
   - locks the chain's head row (`FOR UPDATE`, lock timeout 5 s);
   - takes `head.seq + 1`, computes the version 1 hash, inserts the row and moves the head.
6. `COMMIT`, or `ROLLBACK`, in which case nothing is kept.

**The anchor runner** (in `api`, every 5 minutes, one at a time by advisory lock):
1. Read the last anchor line on the volume.
2. For each chain from `app.audit_chains()`, and the platform chain:
   - read the head;
   - verify new rows from the anchored position, in TypeScript, sharing a budget of 200,000 rows per run across all chains (§7);
   - record the result with `app.audit_record_status(verified_seq, state, broken_at_seq, broken_reason)` (or its platform twin).
3. Sweep up to 50,000 older rows across all chains.
4. Write a log line per chain and a summary line, and append one line to `/var/lib/humanagi/audit-anchors/anchors-YYYY-MM-DD.ndjson`.

**The verifier** (`verify-cli`, inside the `api` container, holding the runner's lock):
1. For every chain, from row 1 or from a trusted anchor, check sequence, links, hashes, the cross-anchor and the head.
2. Compare with the given anchor files.
3. Record any break in the head rows, then exit 0 (ok), 1 (broken) or 2 (cannot run).

### 1. Tables

All in schema `app`, owned by `humanagi_owner`, created by one forward-only migration.

**`app.audit_events`** (tenant events; one chain per tenant):

| Column | Type | Rule |
| --- | --- | --- |
| `tenant_id` | uuid not null | The chain. No foreign key (§3) |
| `seq` | bigint not null | 1, 2, 3… per tenant, gapless. Primary key `(tenant_id, seq)` |
| `hash_version` | smallint not null | `1` |
| `recorded_at` | timestamptz not null | `clock_timestamp()` at append; informational, the order is `seq` |
| `actor_kind` | text not null | `person`, `support`, `integration`, `worker`, `robot`, `system` (a CHECK that a later item widens by migration) |
| `actor_id` | uuid | Null only for `system`, required otherwise (CHECK) |
| `on_behalf_of` | uuid | The record that authorised the actor: for `support`, the support-access grant (F-40); null in every other kind for hash version 1 |
| `request_id` | text not null | `app.request_id`; for a job, the job ID; 1–128 characters |
| `action` | text not null | `<area>.<object>.<verb>` in lower case (CHECK on the format); the closed list is in the API (§5) |
| `stage` | text not null | `done` (a one-step change), or `requested`, `succeeded`, `failed` (outside effects). A CHECK that F-08 widens by a reviewed migration for robot answers (`accepted`, `rejected`, `completed`) |
| `correlates_seq` | bigint | The `requested` row an outcome row answers; null otherwise. A partial unique index on `(tenant_id, correlates_seq, stage)` allows one row per outcome stage per request, so `accepted` and then `completed` are both possible, but neither twice (§6) |
| `target_kind` | text not null | For example `site`, `role_grant`, `robot`, `tenant` (format CHECK) |
| `target_id` | uuid | Null when the target has no ID |
| `reason` | text | At most 500 characters; what a person typed as the reason (support access, a reset after a critical error); never filled by code with names or addresses |
| `details` | jsonb not null default `'{}'` | A JSON object of IDs and fixed values only (for example `{"role": "operator", "site_id": "…"}`); at most 2,048 bytes as text (CHECK). The per-action shape is checked in the API |
| `prev_hash` | bytea not null | 32 bytes (CHECK) |
| `hash` | bytea not null | 32 bytes (CHECK) |

RLS enabled and forced, with the F-03 `tenant_isolation` policy for `humanagi_tenant_rw` and `humanagi_owner`. `humanagi_tenant_rw` gets SELECT only.

**`app.audit_heads`** (one row per tenant chain): `tenant_id` primary key, `seq`, `hash`, and the status columns:
- `verified_seq` and `verified_at`;
- `state` (`ok` or `broken`; F-29 adds a restore state with restore handling);
- `broken_at_seq`, and `broken_reason`, one of the fixed codes `seq_gap`, `link_mismatch`, `hash_mismatch`, `unknown_hash_version`, `cross_anchor_missing`, `head_mismatch`, `truncated` or `anchor_mismatch` (a CHECK). A chain missing whole has no head to hold a reason; the verifier and the log report it as `chain_missing`.

Same RLS policy. No grants to any runtime role: only the definer functions read or change it.

The status columns are for display (`humanagi status`, F-29) and alerting (F-22). The incremental check does not resume from them; it resumes from the anchor file (§7). They are not evidence. Whoever can rewrite the chain can rewrite them too, so the verifier never trusts them; it checks every chain from row 1, or from an anchor held off the host (`--from-anchor`), against the anchors held off the host.

**`app.platform_audit_events`** (the platform chain): the same columns without `tenant_id`; primary key `seq`. No RLS: it holds no tenant data, only IDs. `humanagi_api` gets SELECT for the anchor runner and the verifier; `humanagi_platform` gets SELECT so provisioning code and its tests can read the platform rows they wrote.

**`app.platform_audit_head`**: a single row (`id boolean primary key check (id)`), with the same head and status columns. No grants.

**Append-only enforcement, in layers:**
- No runtime role has INSERT, UPDATE, DELETE or TRUNCATE on any of the four tables.
- A `BEFORE UPDATE OR DELETE` row trigger and a `BEFORE TRUNCATE` statement trigger on both event tables raise `audit rows are append-only` (P0001, hint `humanagi:audit-append-only`). They are marked `ENABLE ALWAYS`, so they fire for the owner, a superuser, and also in `session_replication_role = replica` sessions. They therefore stop a migration data step run as `postgres` (ADR-0037 T6), and a replication tool's session. Only an explicit `ALTER TABLE … DISABLE TRIGGER` by the owner or a superuser turns them off.
- Head tables are changed only inside the definer functions.
- A superuser can still disable triggers or rewrite rows; that is what the anchors outside the database are for (§7).

### 2. The hash, version 1

`hash = sha256(bytes)`, where `bytes` is the concatenation, in this order, of:

1. the domain prefix: the 17 bytes of the UTF-8 text `humanagi.audit.v1` followed by one `0x00` byte;
2. `prev_hash`, 32 bytes;
3. the fields below, each encoded as `0x00` when null, or `0x01` followed by its length as a 4-byte big-endian unsigned integer and then its bytes:
   - the chain: the tenant ID (16 bytes, `uuid_send`), or null for the platform chain;
   - `seq`: 8 bytes, big-endian two's complement (`int8send`);
   - `recorded_at`: microseconds since 1970-01-01 00:00 UTC, 8 bytes big-endian;
   - `actor_kind`, `actor_id`, `on_behalf_of`, `request_id`, `action`, `stage`, `correlates_seq`, `target_kind`, `target_id`, `reason`: text as its UTF-8 bytes unchanged (no normalisation), UUIDs as 16 bytes, integers as 8 bytes big-endian;
   - `details`: the UTF-8 bytes of `details::text` as PostgreSQL returns it.

The `hash_version` is not hashed: the version selects the layout.

**`details` is not re-encoded.** PostgreSQL stores jsonb in one normal form and prints it deterministically: keys sorted by length, then by bytes, with fixed spacing. The verifier hashes the text the database returns; it never builds JSON itself.

A PostgreSQL major upgrade that changed that printing would show as a break on every row with details. F-29's upgrade runs the verifier before and after, and a new hash version would then fix a canonical form. This is recorded in Risks.

**First rows:**
- The platform chain's row 1 links to 32 zero bytes.
- A tenant chain's row 1 links to the hash of the platform row that opened it (§4).

**One definition, two implementations.** The database function `app.audit_bytes_v1(...)` builds the bytes and `app.audit_hash_v1(...)` hashes them (both internal, with no grants); the verifier recomputes it in TypeScript (`node:crypto`). `services/api/test/fixtures/synthetic/hash-vectors.json` holds input rows and expected hashes (synthetic). It lives outside `src/` so it is not shipped, and outside `test/db/` because unit tests without a database also use it. Both implementations are tested against it, so neither can drift alone.

### 3. What a row may hold

- **IDs and fixed values only.**
  - Rows hold no names, emails, IP addresses or free text written by code.
  - `reason` holds only what a person typed as a reason; the API caps it at 500 characters, and the reading item shows it only to roles that may see it. Every console field that collects a reason says "Don't include names or contact details" (the reading item and F-40 apply this). Text typed there anyway cannot be erased without breaking the chain; Risks records this.
  - People are identified by `persons.id`, which is pseudonymous; erasing a person (removing their name and email from `persons`) leaves every audit row valid and still traceable to the same ID.
- **No foreign keys** from the audit tables to tenants, persons, grants, robots, credentials or workers. Deleting any of them never fails because of the log, and never changes it.
- **Self-describing rows.** A row keeps its meaning after its target is deleted, because `details` carries the IDs and fixed values the action needs. For example, revoking a grant records the role and the site ID. Each action's `details` shape is declared beside the action in the closed list (§5) and checked before the append.
- **Retention:**
  - The audit tables are exempt from licence-tier retention.
  - F-28's retention work must skip them; a backlog line says so.
  - Tenant offboarding is not defined in phase 1; until it is, a suspended tenant's chain stays.

### 4. Database roles and functions

**Who connects as which role** (ADR-0037; F-05 adds only the audit rights in the last column). The two login roles have the same limits: `statement_timeout` 30 s and `idle_in_transaction_session_timeout` 60 s, on `humanagi_api` from F-03's roles migration and on `humanagi_platform` from the F-05 migration. §7, §9 and Risks rely on them.

| Role | Logs in | Used by | Audit rights after F-05 |
| --- | --- | --- | --- |
| `humanagi_owner` | Never | Owns schema `app`; migrations switch to it | Owns the audit tables and functions |
| `humanagi_tenant_rw` | Never | The tenant entry point switches to it inside each transaction (`SET LOCAL ROLE`) | SELECT on `audit_events`; EXECUTE on `audit_append`, `audit_chain_status`, `audit_record_status` |
| `humanagi_api` | Yes | The `api` process: requests, the anchor runner, and the verify CLI (which runs inside the `api` container with its configuration) | SELECT on `platform_audit_events`; EXECUTE on `audit_chains`, `platform_audit_status`, `platform_audit_record_status`, `platform_audit_page`, `platform_audit_rows_at`. It cannot append to the platform chain |
| `humanagi_platform` | Yes | Platform-level work on `tenants` and `persons`: provisioning from F-04 and F-39 (`pnpm tenant:create`, the bootstrap command, the create-tenant screen), and tests | SELECT on `platform_audit_events`; EXECUTE on `platform_audit_append`, `audit_open_tenant_chain` |

All functions are `SECURITY DEFINER`, owned by `humanagi_owner`, with `SET search_path = pg_catalog, app, pg_temp` and EXECUTE revoked from PUBLIC. Forced RLS still binds the owner, so tenant functions act only on `app.current_tenant()`.

| Function | Granted to | Does |
| --- | --- | --- |
| `app.audit_append(action, stage, correlates_seq, target_kind, target_id, reason, details)` → `(seq, hash)` | `humanagi_tenant_rw` | Reads the tenant, request ID and actor from the transaction settings (`app.tenant_id`, `app.request_id`, `app.actor_kind`, `app.actor_id`, `app.on_behalf_of`); raises `audit actor not set` (P0001, hint `humanagi:audit-actor`) when the actor is missing. With `SET lock_timeout = '5s'`, locks the tenant's head row `FOR UPDATE`. Raises `audit chain not opened` (P0001, hint `humanagi:audit-chain`) when there is none. Refuses a `correlates_seq` that does not name an existing `requested` row of the same action in the same chain (a primary-key lookup). Takes `seq + 1`, sets `recorded_at = clock_timestamp()`, computes the hash, inserts the row and moves the head |
| `app.audit_init_platform_chain()` | nobody (run as owner or superuser) | The one place the platform chain is created: its head and row 1 (`audit.chain.opened`, actor `system`, linked to 32 zero bytes). Does nothing if the head exists. Called by the F-05 migration and by the test reset helper |
| `app.platform_audit_append(action, stage, correlates_seq, target_kind, target_id, reason, details, actor_kind, actor_id, on_behalf_of, request_id)` → `(seq, hash)` | `humanagi_platform` | The same as `app.audit_append` for the platform chain, with the actor and request ID passed as parameters (there is no tenant transaction). There is no person check: no person setting exists outside a tenant transaction, so the actor is taken from the caller, F-04's platform helper being the trusted caller. Raises `audit chain not opened` when the platform head is missing. The API cannot append to the platform chain |
| `app.audit_open_tenant_chain(tenant_id, actor_kind, actor_id, request_id)` | `humanagi_platform` (provisioning, F-04/F-39; tests) | The actor and request ID go on both rows it writes: provisioning passes the super admin (`person`, from F-04 on) or `system` for a command run by an operator before F-04; the F-05 migration passes `system` and the request ID `migration:20261214000000`. Locks the platform head first; appends `audit.tenant_chain.opened` (target `tenant`) to the platform chain. Then, with `app.tenant_id` set to the new tenant for the rest of the function and restored afterwards, creates the tenant's head and its row 1 (`audit.chain.opened`, `details` holding the platform sequence number), linked to the platform row's hash. Refuses a tenant that already has a chain. Like `platform_audit_append`, it takes the actor from its caller, with no person check |
| `app.audit_record_status(verified_seq, state, broken_at_seq, broken_reason)` | `humanagi_tenant_rw` | Writes the status columns of the current tenant's head row: the only writes the anchor runner and the verifier make in the database (both `auditExempt`). Three rules: `broken` is never set back to `ok`; `broken_at_seq` only goes down; `verified_seq` never goes backwards (a lower value keeps the stored one, so a runner catching up after a lost anchor file is never refused). `SET lock_timeout = '5s'`. Clearing a broken state is a separate function that F-29 adds with `humanagi audit acknowledge` |
| `app.platform_audit_record_status(...)` | `humanagi_api` | The same for the platform head, with the same rules |
| `app.audit_chain_status()` → head row | `humanagi_tenant_rw` | The current tenant's head: `seq`, `hash` and the status columns. Read by the runner and the verifier |
| `app.platform_audit_status()` → head row | `humanagi_api` | The same for the platform head |
| `app.platform_audit_page(after_seq, limit)` and `app.platform_audit_rows_at(seqs)` | `humanagi_api` | Platform rows for the runner and the verifier: a page in `seq` order, and `(seq, hash)` for given positions |
| `app.audit_chains()` → `(tenant_id uuid, in_tenants boolean, opened_seq bigint)` | `humanagi_api` | One row per ID in the union of `app.tenants.id` and the targets of the platform's `audit.tenant_chain.opened` rows: `in_tenants` says whether the tenant row exists, and `opened_seq` is the platform row that opened its chain (null if none). A tenant row deleted later never hides its chain. It reads platform tables only, so forced RLS on the tenant tables does not apply. IDs and sequence numbers only; tested to return nothing else. Listing every tenant ID to `humanagi_api` relaxes ADR-0037 T2 (definer lookups stay within the caller's scope); the ADR-0037 note records it |
| `app.audit_hash_v1(...)` → bytea | nobody (internal) | §2 |

**Lock order.**
- Only `app.audit_open_tenant_chain` locks two heads, and it locks the platform head first.
- A tenant transaction never appends to the platform chain, so there is no opposite order and no deadlock between audit writers.

**Existing tenants.** The F-05 migration calls `app.audit_init_platform_chain()` and opens a chain for every tenant that exists, in a `-- data step` after `RESET ROLE` (ADR-0037 T6), with actor `system`.

### 5. The write path in the API

- **Actors in the context.** `TenantContext` gains a required `actor`: in F-05, `{ kind: "person" }` (F-04 sets it from the token) or `{ kind: "system" }`. For a person, `db.tx` takes the actor ID from the context's `personId`, so it is carried once and cannot disagree. The database CHECK already allows all six kinds, because the hash layout and the column are fixed now. Each later item adds its kind to the TypeScript type when it first produces it: `support` with `onBehalfOf` (F-40), `integration` (F-24), `worker` (F-21) and `robot` (F-08).

  `db.tx` sets the matching settings with `set_config(..., true)` beside the tenant and request ID. `withJobTenant` passes `{ kind: "system" }`: a job does not act as the person who queued it (that person's ID, when a later item needs it, goes in `details`). Existing `db.tx` callers in the F-03 tests (`fail-closed`, `jobs`, and `underA` in `cross-tenant`) pass `{ kind: "system" }`; the plan lists them.
- **Queue, then append last.** Inside the callback, `q.audit(entry)` checks the entry and queues it:
  - the action is in the closed list;
  - `details` matches the action's declared shape;
  - `reason` is at most 500 characters.

  A failed check throws `AuditEntryInvalid`, a programming error (500).

  After the callback returns, `db.tx` calls `app.audit_append` once per queued entry, in order, and then commits. The head lock is held only for those last statements. If an append fails, `db.tx` rolls back and throws `AuditWriteFailed` with the database error as its cause.

  `q.audit` returns an `AuditRef`. After `db.tx` has committed, `ref.seq` holds the appended row's sequence number; reading it before the commit throws. The outside-effects rule uses it (§6).

  `db.tx(ctx, fn, options?)` takes the context (tenant, request ID, person, actor), the callback, and optional settings; `auditExempt` is the only option in F-05.
- **No change without an entry.** Before the appends, `db.tx` asks the database whether the transaction wrote or locked a row: `SELECT pg_current_xact_id_if_assigned()` is not null once a row was written or locked. A row lock counts as a change: a transaction that only runs `SELECT … FOR UPDATE` must queue an entry or pass `auditExempt`.
  - If it wrote or locked a row and no entry is queued, `db.tx` rolls back and throws `AuditMissing` (a programming error, so a 500).
  - A caller that changes data with nothing to audit passes `{ auditExempt: "<reason>" }` as the third argument of `db.tx`. Exemptions are allowed in two places only: the anchor runner and the verifier (`src/audit/`), which write the status columns, and test fixtures under `services/api/test/` (`auditExempt: "test fixture seed"`), which seed tenant rows. The lint rule refuses `auditExempt` in every other module.
  - Each exemption's reason is a fixed string in the code, so review sees it.
  - The check is exactly this: a tenant transaction through `db.tx` that is not `auditExempt` and wrote or locked a row cannot commit without a queued entry, whether it comes from a route, a job or a CLI command. It does not judge whether the entry describes the change; the coverage test does that for routes.
- **Platform writers.** Changes to platform tables (`tenants`, `persons`) are made as `humanagi_platform`, outside `db.tx`: provisioning (F-04, F-39) and tenant lifecycle (F-28). F-05 has none.
  - The first of them, F-04, builds a platform transaction helper with the same commit check and `auditExempt` rule, appending through `app.platform_audit_append` (its backlog line).
  - That item decides which platform changes are audited, for example whether a `persons` refresh at login is exempt.
  - Until then, platform coverage rests on review (Risks).
- **Keeping the write path in one module.** An ESLint rule (`no-restricted-syntax` on string and template literals, beside ADR-0037's driver rule) refuses `audit_append`, `platform_audit_append`, `audit_record_status`, `platform_audit_record_status`, `audit_open_tenant_chain` and `set_config('app.` in `services/api/src/**` except `src/db/`. Tests under `services/api/test/` call these functions in SQL and are outside the rule, except for its `auditExempt` part. The anchor runner and the verifier call named methods there instead: `db.auditChains`, `db.auditChainStatus`, `db.platformAuditStatus`, `db.recordAuditStatus`, `db.recordPlatformAuditStatus`.
- **A handler cannot end the transaction.** `q.query` sends every statement through the driver's extended protocol (`queryMode: "extended"`), which refuses more than one statement per call, and refuses a statement whose first keyword is a transaction-control keyword (`BEGIN`, `START`, `COMMIT`, `END`, `ROLLBACK`, `ABORT`, `SAVEPOINT`, `RELEASE`, `PREPARE`) with `TransactionControlRefused`. So handler code cannot commit around the commit check; no lint rule on these statements is needed.
- **The closed list.** `services/api/src/audit/actions.ts` lists every action with its target kind, its allowed stages and its `details` shape (TypeBox). F-05 adds the audit system's own actions:
  - `audit.chain.opened`;
  - `audit.tenant_chain.opened`.

  Later items add theirs. The route registry refuses a route whose declared action is not in the list.
- **`"none"` only from a reviewed list.** `services/api/src/audit/no-audit-routes.ts` lists each state-changing route allowed to declare `"none"`, with its reason. For example, a future logout route that changes nothing on the platform. The registry refuses any other `"none"`. F-05's list is empty. `"none"` is for routes that write nothing to tenant tables: a route that writes must audit, and the commit check refuses it otherwise.
- **Coverage in tests.** The commit check above refuses a missing row. The test adds the check that a route writes the action it declares. `services/api/test/db/audit-coverage.int.test.ts` lists every state-changing route from the registry. For each, it calls a driver from a per-route table, which every later item extends when it adds a route.
  - The driver checks that the transaction committed the declared action with the right target.
  - A route with no driver fails the test.
  - A fixture route that queues a different action from the one it declares, registered only in the test, proves the test can fail.
- **Writers outside routes.** CLI commands, jobs and robot-link and ingest handlers use the same `db.tx` with their own actor, and write their rows the same way. The commit check covers them (tenant transactions), so they need no table of their own in the coverage test.
- **Later migrations write no audit rows.** Only F-05's own migration does, in its data step, to open the chains (§4). The upgrade itself is recorded by F-29 (`platform.upgraded`).

### 6. Changes outside the database

Some effects cannot be rolled back:
- Keycloak calls (F-31, F-39, F-04 bootstrap);
- robot commands sent over Robot Link (F-08);
- webhooks and exports (F-25, F-26) when they change something outside.

They follow one rule, stated in this design and cited by those items:

1. **Transaction 1** writes the database change and an audit row with stage `requested`, then commits. The caller keeps the `AuditRef`'s `seq`. If transaction 1 ends in `CommitOutcomeUnknown` (§9), the outside call is not made.
2. **The outside call runs** only after that commit.
3. **Transaction 2** writes an audit row with the same action, a closing stage, and `correlates_seq` set to the `requested` row:
   - `succeeded` or `failed` for a call;
   - for a robot's answer, which may come much later, the stages F-08 adds (`accepted`, `rejected`, `completed`).
4. **If the process stops between steps 1 and 3,** the `requested` row stays alone: the change was attempted and its outcome is unknown. The reading item shows such rows as "outcome not recorded".
5. **If transaction 2 fails on a running process** (a lock timeout, a lost connection), the caller retries transaction 2 up to 3 times. It never repeats the outside call. A partial unique index allows one row per outcome stage per `requested` row: `(tenant_id, correlates_seq, stage)` on the tenant table, and `(correlates_seq, stage)` on the platform table. So a retry after a commit that did succeed gets a unique violation, which the caller treats as "already recorded". If it still fails:
   - the caller logs `audit.outcome.unrecorded` at error level, with the `requested` row's `seq`;
   - it answers with the outside call's own result, never `service-unavailable`, because the outside change has happened;
   - the reading item shows the row as "outcome not recorded".

F-05 provides the stages, `correlates_seq`, and the helper `runOutsideEffect` (`services/api/src/audit/outside-effect.ts`), which runs steps 1 to 5. F-08, F-31 and F-39 use it, and it is tested with a fake outside service.

### 7. Anchors

**Runner.**
- `services/api/src/audit/anchor-runner.ts` starts with the API and runs every 5 minutes (`AUDIT_ANCHOR_INTERVAL_S`, default 300, at least 60).
- A run first takes a session advisory lock (`pg_try_advisory_lock` on a fixed key, through a new `db.withExclusiveRun` that borrows one pooled connection). If another process holds it (another runner, or the verifier during a full pass), the run is skipped and logs `audit.anchor.run` with `outcome: "skipped"` and the reason. `last_success_at` does not move, so `humanagi status` shows the gap.
- On shutdown the runner stops scheduling and waits up to 5 s for a run in progress.
- Each run verifies at most 200,000 new rows across all chains (about 7 s at the §8 estimate). When a chain has more new rows than that, its anchor line records the last verified position, not the head. A long first run, after the anchor file was lost, therefore proceeds across runs, and a restarted process resumes from the last anchor line written.
- The anchor directory is created in the image and owned by `node`, the user the API runs as, so a new named volume mounted there inherits that owner.

**A run:**
1. **Find where each chain was last anchored.** The runner reads the last line of the newest anchor file on the volume. A last line that does not parse (a crash during a write) is logged, and the previous valid line is used. That line holds each chain's last anchored `seq` and `hash`. For a chain it lists, the run starts from that point. For a chain it does not list (a new tenant, the first run, or an empty volume), the run starts from row 1.

   The database's `verified_seq` is not the starting point. Whoever rewrites the chain can rewrite them, but cannot also change copies of the file already taken off the host.
2. **Check each tenant chain.** For each ID from `db.auditChains()`, with actor `system` and `auditExempt: "audit status bookkeeping"`:
   - read the head first (`db.auditChainStatus()`): its `seq` is where this run stops. Rows appended while the run reads are left for the next run, so ordinary traffic never causes a false break;
   - check that the row at the anchored `seq` still has the anchored `hash`;
   - read the rows after it up to the head's `seq`, within the run's budget, 1,000 at a time, each page in its own short `db.tx` (one statement; about 35 ms per 1,000-row page at the §8 rate, which the build measures), and verify them in TypeScript (§8);
   - record the result with `db.recordAuditStatus` (calling `app.audit_record_status`).

   An error on one chain (a lock timeout, a statement timeout) is logged; that chain's anchor line records its last verified position, and the run continues. The run's outcome is then `partial`, and `last_success_at` moves only on a complete run.
3. **The same for the platform chain:** `db.platformAuditStatus()` (calling `app.platform_audit_status()`) gives the head where the run stops and the status shown by `humanagi status`, and `db.recordPlatformAuditStatus` records the result.
4. **Sweep.** Re-verify up to 50,000 older rows per run, shared across all chains: chains are taken in order of the lowest swept fraction of their history, ties broken by chain ID, each continuing from its sweep position. Broken chains are still swept. A chain whose sweep reaches its head starts again from row 1. Each chain's sweep position is kept in the anchor line (`swept`), which the run writes anyway; if the anchor file is lost, the sweep restarts from row 1, which is harmless.
5. **A broken chain:**
   - Its status becomes `broken` through `db.recordAuditStatus`, with `broken_at_seq` and the reason, and an error-level log line `audit.chain.broken`.
   - A listed chain with no head row is logged as `audit.chain.missing` at error level, with its `opened_seq`, and the run is `partial`. Nothing is written to the platform head, which stays a statement about the platform chain only; the verifier reports the missing chain with exit code 1.
   - The state stays `broken`. Later runs keep checking the rows after the current head, so new writes are still linked and verified, but they never set the chain back to `ok`.
   - Only a person can do that, after investigating, with an acknowledgement command that F-29 adds (`humanagi audit acknowledge`, audited in the platform chain).
   - The anchor line records the current head with `state: "broken"`. The verifier compares only `seq` and `hash` from anchor lines and ignores the recorded state.
6. **Write the anchor:**
   - **Log:** one structured line per chain (`event: "audit.anchor"`, `chain`, `seq`, `hash` as hex, `state`), and one summary line (`event: "audit.anchor.run"`, the number of chains, rows verified, duration and outcome).
   - **File:** one JSON line, written with a single `write` call and then `fsync` (if the file does not end in a newline, after a torn write, the runner writes one first, so the next line never merges with a partial one), appended to `anchors-YYYY-MM-DD.ndjson` (UTC date) in `AUDIT_ANCHOR_DIR` (default `/var/lib/humanagi/audit-anchors`, a named volume `audit-anchors` mounted into `api`). The line holds `at`, the platform `{ seq, hash, state, swept }`, and every tenant's `{ tenant_id, seq, hash, state, swept }`, with hashes as lowercase hex. A tenant entry is about 150 bytes, so files are about 4.4 MB a day at 100 tenants; the runner never deletes them.

**Why the sweep.** Steps 2 and 3 check the anchored row and the rows after it. An in-place edit of an older row that leaves its stored hash alone, or a deleted middle row, is found only by recomputing old rows. The sweep does that on a schedule:
- the sweep covers 14.4 million rows a day (288 runs × 50,000 rows), so its cycle grows with history: about 7 days at 100 million rows (one year at 100 tenants), about 35 days after 5 years. The cycle is the detection window for such edits when the file on the host is intact; a full verifier pass closes it at once;
- the sweep position is a schedule, not evidence: rewriting it only delays the sweep;
- a full verifier pass (§8) checks everything at once.

**When a run fails** (an unwritable directory, a full disk, a database error):
- it logs `audit.anchor.run` at error level with `outcome: "failed"` and the cause;
- every run's summary line carries `last_success_at`, the time of the last successful run;
- the next scheduled run tries again;
- a skipped or partial run is logged with its outcome, and does not move `last_success_at`;
- F-29's `humanagi status` shows the age of the last successful anchor (its backlog line);
- a test proves an unwritable directory is reported, not swallowed.

Anchors are the only tamper evidence, so a stopped runner must be visible.

**What detects a rewrite.**
- Each hash covers its predecessor, so an anchored head proves every row up to it, as long as that anchor was taken before the rewrite.
- After a rewrite, the database holds a forged head. If the runner's own file was also rewritten, later anchors record the forged head, and copies taken afterwards match the forgery. Only a copy taken off the host before the rewrite exposes it (CUJ 3).
- So the operator keeps every copy taken off the host, not only the latest. About 1.6 GB a year at 100 tenants.
- F-29's `humanagi audit export-anchors` will make the copy. Until then the README documents `docker compose cp api:/var/lib/humanagi/audit-anchors/ <dir>`, run at least daily.

**What anchors do not catch.** Rows deleted from the tail since the last copy taken off the host cannot be told apart from rows never written. That is up to about 5 minutes of rows if the file on the host survives, or back to the last copy if it was also changed. Risks records this.

### 8. The verifier

`services/api/src/audit/verify-cli.ts [--anchors <file>…] [--from-anchor <file>]` runs inside the `api` container:
- the database is reachable only inside the Docker network (rule 14);
- it connects as `humanagi_api`, with the container's own configuration;
- the runtime image already runs TypeScript through `tsx`, so no build step is needed;
- anchor files are read from a path inside the container: the `audit-anchors` volume, or a file the operator copied in.

**In dev:** `pnpm audit:verify -- --anchors <path in the container>` (a root script around `docker compose exec`).

**Running it on an install** (before F-29 wraps it as `humanagi audit verify`), in the install's Compose folder:
1. `docker compose cp anchors-2026-12-13.ndjson api:/tmp/anchors-2026-12-13.ndjson`;
2. `docker compose exec api node --import tsx src/audit/verify-cli.ts --anchors /tmp/anchors-2026-12-13.ndjson`;
3. read the exit code and the lines printed (below).

The README gives the same steps.

**For every chain** (the platform chain first, then each ID from `app.audit_chains()` through `db.tx` with actor `system`), the head is read first, and the rows up to its `seq` are read 1,000 at a time, each page in its own short transaction (§7). Rows appended during the check are left out, so they never cause a false break. The checks:
1. `seq` runs 1, 2, 3… with no gap and no duplicate;
2. every `prev_hash` equals the previous row's `hash`;
3. every `hash` recomputes from the row (version 1 layout); an unknown `hash_version` is a break;
4. a tenant chain's row 1 links to a platform `audit.tenant_chain.opened` row for that tenant;
5. the row at the head's `seq` exists and has the head's `hash`;
6. every target of a platform `audit.tenant_chain.opened` row has a chain, and every tenant in `app.tenants` has such a platform row. A chain deleted whole is reported as missing.

**How rows are read.** The SELECTs cast each column so the TypeScript hash sees exactly what the database hashed:
- `recorded_at` as int8 microseconds since the epoch, because the driver's `Date` holds only milliseconds;
- `seq` and `correlates_seq` as text, parsed to `bigint`;
- `details::text`, never the driver's parsed object;
- `prev_hash` and `hash` as `bytea`, which arrive as a `Buffer`.

**Starting from a trusted anchor.** `--from-anchor <file>` starts each chain at the last line of a file the operator held off the host, and verifies only the rows after it. F-29's upgrade uses this mode before and after an upgrade. The full pass from row 1 stays the default.

**Cost.** The estimate is about 30,000 rows a second, read and hashed in one process; the build measures it. That makes a full pass about 1 hour for 100 million rows (about 1 year at 100 tenants at the assumed average), and about 5 hours at 5 years. Anchor comparisons stream: the verifier reads the anchor files line by line and checks the anchored points against the database in batches of 1,000 per chain, so memory stays at a few MB whatever the files' size. About 10.6 million points a year at 100 tenants take about 6 minutes at the same rate. A full pass also stops anchoring while it holds the runner's lock (skipped runs are logged, §7). That is why upgrades use `--from-anchor`, and why the README advises running a full pass when a gap in anchoring is acceptable.

**Anchors.** The verifier writes no anchors and no log anchor lines; only the runner does. The F-05 backlog entry's "and on every verifier run" is amended (§11).

**Against the anchors.** Every line of every given file is compared, not only the last. A line that does not parse (a torn write) is reported and skipped; if no line of the given files parses, the verifier exits 2. For each line and each chain it lists, the anchored `seq` and `hash` are compared; the recorded `state` is ignored. One line per run makes about 288 lines a day, about 105,000 a year.
- If the row at that `seq` exists with that `hash`: ok.
- Otherwise, if the row is missing, or the whole chain is missing from the database: **truncated**.
- Otherwise, if the hash differs: **anchored hash does not match**.

**Running beside the anchor runner.** The verifier takes the runner's advisory lock in every mode, so no anchor line is written while it checks, and the two never write status at the same time; a full pass is the case that causes long gaps in anchoring. It polls `pg_try_advisory_lock` every 5 s for up to 10 minutes (then exit 2), so no statement waits on the lock against the 30 s statement timeout.

**Outcome:**
- One line per chain.
- The verifier writes status only to record a break (`ok` → `broken`, or a lower `broken_at_seq`), through `app.audit_record_status` or its platform twin in `auditExempt` transactions. Its rules allow that in every case, including after an edited anchored row or a truncated tail. A chain missing whole is reported by exit code 1 and the `audit.chain.missing` line, not written to any head. Moving `verified_seq` forward stays the runner's job.
- Exit code 0 when every chain is ok; 1 when any chain is broken; 2 when the check could not run (database unreachable, unreadable anchor file).
- A database restore (F-29) puts chain heads behind anchors already copied out, and this verifier reports that as broken. F-29, which owns restore, records the restore in the chains and teaches the verifier to report it apart from tampering (its backlog line). The platform offers no restore before F-29's `humanagi restore`, and a dev reset removes the anchor volume with the database.

The anchor runner's check is the same code, started from the last anchor line on the volume (§7).

### 9. When the audit write fails

`AuditWriteFailed` and the problem plugin:

| Cause (SQLSTATE) | Answer |
| --- | --- |
| `55P03` lock not available (the 5 s lock timeout), `57014` statement timeout (the 30 s limit), `40001`, `40P01`, connection lost (`08xxx`) before `COMMIT` was sent | `503`, type `urn:humanagi:problem:service-unavailable`, title "Service unavailable" (the existing problem type), `Retry-After: 2`, request ID |
| A programming error: P0001 with hint `humanagi:audit-actor` ("audit actor not set", "audit actor is not the current person"), `humanagi:audit-chain` ("audit chain not opened", "audit chain already open"), `humanagi:audit-correlates` ("audit outcome has no request"), `humanagi:audit-status` ("audit status cannot go from broken to ok", "audit broken_at_seq only goes down") or `humanagi:audit-append-only` ("audit rows are append-only"); a CHECK violation (`23514`); `AuditMissing`; `AuditEntryInvalid`; `TransactionControlRefused`; anything else | `500`, logged with the request ID |
| A connection error raised by the `COMMIT` statement itself: the commit may have succeeded (`CommitOutcomeUnknown`) | `500`, type `urn:humanagi:problem:internal`, with this detail instead of the default `INTERNAL_DETAIL` sentence: "The change may or may not have been saved. Check before trying again."; not retryable. A retry could repeat a change, or an outside call, that already happened |

The same mapping applies to the same SQLSTATEs raised anywhere in a tenant transaction, so a lock timeout is never a 500. The API does not retry the transaction itself, because the request may not be idempotent; the problem body tells the client it may retry. Idempotency keys for state-changing requests are not part of F-05.

### 10. Tests and checks

- **Catalog tests** (`services/api/test/db/catalog.int.test.ts`):
  - the four audit tables have the expected grants (SELECT only where listed, and no INSERT, UPDATE, DELETE or TRUNCATE for any runtime role);
  - both event tables have the append-only triggers, `ENABLE ALWAYS`;
  - every audit function is SECURITY DEFINER with a fixed `search_path`, has EXECUTE only for the listed roles, and is not executable by PUBLIC.

  The generic F-03 rule "tenant tables grant SELECT, INSERT, UPDATE, DELETE to `humanagi_tenant_rw`" gains an explicit append-only list.
- **Cross-tenant tests** (`cross-tenant.int.test.ts`): the generic table loop skips the append-only tables, which get their own cases. `audit_events` rows are written through `app.audit_append` and identified by `(tenant_id, seq)`, not an `id` column; UPDATE, DELETE and direct INSERT are refused with 42501; `audit_heads` is unreadable by `humanagi_tenant_rw` (42501). Fixture seeding (`seedTenantData`, the row builders) passes `auditExempt: "test fixture seed"` (§5). Reading another tenant's audit rows returns nothing, and `app.audit_append` under tenant A never touches tenant B's chain.
- **Chain tests** (`audit-chain.int.test.ts`):
  - concurrent appends from 20 transactions give gapless sequences;
  - a lock held past 5 s fails the second writer with `55P03`;
  - rollback leaves no row and no head change;
  - triggers refuse UPDATE, DELETE and TRUNCATE as owner, as superuser, and in a `session_replication_role = replica` session;
  - the status functions refuse `broken` → `ok` and a higher `broken_at_seq`, and keep the stored `verified_seq` when given a lower one; a break is recorded after an edited anchored row and after a truncated tail;
  - after the anchor file is lost, catch-up runs restart from row 1, progress over several runs within the 200,000-row budget, and end `ok`, not `partial`;
  - an unwritable anchor directory is reported (`outcome: "failed"`); a lock timeout on one chain makes the run `partial`; an unparseable last anchor line falls back to the previous one; a file without a final newline gets one before the next line;
  - the sweep position in the anchor line restarts from row 1 after reaching the head, and after the file is lost;
  - a chain missing whole is reported by the verifier (exit code 1) and logged, and no head is written;
  - `app.audit_append` refuses a `person` actor that is not the current person, and a `correlates_seq` with no matching `requested` row;
  - an append during a verifier run still gives `ok`;
  - a chain deleted whole is reported as missing;
  - cross-anchor order;
  - existing tenants opened by the migration;
  - `app.audit_chains()` returns IDs only;
  - `app.audit_init_platform_chain()` is idempotent, and `app.platform_audit_append` refuses `humanagi_api`.
- **Verifier tests** (`audit-verify.int.test.ts`), each setting up the change as superuser with the triggers disabled by `ALTER TABLE … DISABLE TRIGGER` and re-enabled afterwards:
  - an edited row;
  - a deleted middle row;
  - two rows swapped;
  - a forged hash (row and all later hashes recomputed: caught only by the anchor);
  - a truncated tail;
  - an unknown hash version.
- **Hash vectors:** the database function and the TypeScript implementation both match `hash-vectors.json`.
- **Outcome failure** (`audit-write.int.test.ts`): transaction 2 failing after a successful fake outside call is retried 3 times, then logged as `audit.outcome.unrecorded` with the `requested` row's `seq`, and the caller returns the outside result.
- **Lint rule:** a fixture file outside `src/db/` that calls `audit_append` fails lint.
- **Commit check** (`audit-write.int.test.ts`):
  - a transaction that changes a row and queues nothing is rolled back with `AuditMissing`;
  - a read-only transaction commits without an entry;
  - `auditExempt` with a reason commits without an entry.
- **Write-path unit tests:**
  - the queue;
  - `AuditWriteFailed` mapping;
  - the closed list and `details` shapes;
  - the registry refusing unknown actions and unlisted `"none"`.
- **Coverage test** (§5), with its failing fixture route.
- **Anchor runner tests:**
  - a run writes the log lines and the file line, and changes no audit row;
  - a second process skips while the first holds the lock;
  - shutdown waits for a run.
- **Test reset helper:** `resetTenantTables`, as superuser in one transaction, disables the audit triggers (`ALTER TABLE … DISABLE TRIGGER`), runs its TRUNCATE, re-enables them with `ALTER TABLE … ENABLE ALWAYS TRIGGER` (a plain `ENABLE TRIGGER` would drop the `ALWAYS` setting), and calls `app.audit_init_platform_chain()`. Fixtures that create tenants call `app.audit_open_tenant_chain`.
- **Repository check:** `tools/check-audit-migrations.sh` (run in CI with the forward-only check). Any migration after the F-05 migration that names an audit table or function fails, unless the line carries `-- audit-reviewed: <reason>`. This makes "audit rows are never migrated" testable. It complements the triggers: the triggers stop row changes when a statement runs, while this check stops schema changes (`ALTER`, `DROP`, a replaced function) before they are merged. Adding a column under a new hash version, or widening the `actor_kind` CHECK, is a reviewed change, never a rewrite of rows.

### 11. Contract-first and documentation changes

- **No REST route and no protobuf change.** The new problem mapping uses the existing `service-unavailable` type, and `Retry-After` is documented in the OpenAPI components.
- **ADR-0035** is written from the template and moves from Reserved to Accepted, with D-35 added to CLAUDE.md §17 and the design document's decision log. ADR README row 0035 changes, and the "D-31 to D-36 reserved" sentence becomes "D-31 to D-34 and D-36".
- **Rule 16** (CLAUDE.md §2) and the design document's Table 8 Audit row get the same scope wording: every command, configuration change, credential change made through the platform, and support access. Credential changes made inside Keycloak (logins, password and authenticator changes) are recorded by Keycloak's event store, kept at least 12 months. The F-05 backlog entry is aligned.
- **Data-model tables** (CLAUDE.md §15 and the design document): the AuditEvent row becomes "chain (tenant), sequence, time, actor kind and ID, on behalf of, request ID, action, stage, target, reason, details, previous hash, hash, hash version". New rows: PlatformAuditEvent (Platform) and AuditHead (Tenant; head and verification status). The claude.ai original of the design document gets the same edits (CLAUDE.md, "The originals live in claude.ai").
- **ADR-0037:** a dated note. `humanagi_api` may list every tenant ID through `app.audit_chains()`, for verification only: a recorded relaxation of T2. The audit tables are tenant tables written only through definer functions. `humanagi_tenant_rw` has SELECT on `audit_events` and no rights on `audit_heads`, which only the definer functions read and change, instead of the full set.
- **Backlog lines:**
  - F-04: realm events kept at least 12 months; tokens produce the `person` actor; a platform transaction helper with the same commit check as `db.tx` (Technical Plan §5), and a decision on which platform changes are audited; `pnpm tenant:create` and the bootstrap call `app.audit_open_tenant_chain`; the coverage test's drivers authenticate with tokens.
  - F-05 itself: the entry's "and on every verifier run" is removed, because only the anchor runner writes anchors (§8).
  - F-29:
    - restore handling: `restore` records the restore in every chain, and the verifier reports a declared restore apart from tampering, with its own state and exit code;
    - `humanagi audit verify` (using `--from-anchor` around upgrades) and `export-anchors`, recording each export so `status` reports a stale copy off the host;
    - `humanagi status` shows the age of the last successful anchor run, and `humanagi audit acknowledge` clears a broken state through its own function;
    - the upgrade runs the verifier before and after, and its notes say that rolling back to an image without F-05 leaves changes in that window unaudited.
  - F-28: retention skips the audit tables.
  - F-31, F-39, F-08: use `runOutsideEffect` for changes outside the database (§6); F-08 widens the `stage` CHECK for robot answers.
  - F-10 (owns the StopButton and command bar): a 503 shows "Stop request not sent" with the E-stop hint.
  - F-40: reading the log (an API route and a console page for tenant admins, with the support-access entries), including how `requested` rows without an outcome are shown.

--------------------------------------------------------------------------------

## Alternatives Considered

### pgaudit, immudb, Trillian or logical decoding

- **Pros:** existing tools; immudb and Trillian give verifiable logs out of the box.
- **Cons:**
  - pgaudit writes statement logs with no chain and no tenant scope;
  - immudb and Trillian are new services to run, back up and secure for about 10 writes a minute;
  - logical decoding records row changes, not who did what or why, and needs a consumer service.
- **Reason for rejection:** rejected by author: none records a tenant-scoped, actor-attributed change in the same transaction as the change, and each adds a service to every install.

### A hash computed in the application

- **Pros:** simpler SQL; one implementation, in TypeScript.
- **Cons:** any code inside the tenant entry point could insert any hash and sequence number; ordering would depend on every caller locking correctly.
- **Reason for rejection:** rejected by author: the database must compute the hash from values it checks, under its own lock (RFC "Audit chain (F-05)").

### One chain for the whole install

- **Pros:** one head, one anchor, simpler verification.
- **Cons:** it serialises every tenant's writes; it leaks the order and volume of one tenant's changes to anyone verifying another's; it cannot sit under row-level security.
- **Reason for rejection:** rejected by author: tenant chains plus a platform chain were decided in the M0/M1 brainstorm ([RFC decision 16](RFC-m1-identity-tenancy.md)), for the reasons in Cons.

### Platform rows in the tenant table, with a nullable `tenant_id`

- **Pros:** one table, one function.
- **Cons:** the F-03 catalog test requires one `tenant_isolation` policy on every table with `tenant_id`, and a null tenant would need an exemption to that rule. The platform role would need rights on a tenant table. The data-model tables say AuditEvent belongs to Tenant.
- **Reason for rejection:** rejected by author: a separate platform table keeps every F-03 rule unchanged.

### Append-only by grants only, or by triggers only

- **Pros:** one mechanism instead of two.
- **Cons:**
  - Grants alone leave the owner and a superuser free to change rows. That includes a migration data step run as `postgres`, by mistake.
  - Triggers alone leave runtime roles able to insert rows with any hash, unless INSERT is also revoked.
- **Reason for rejection:** rejected by author: both, plus definer functions as the only write path. Each layer stops a different mistake, and anchors cover the superuser who disables all of them.

### An advisory lock per chain instead of a head row

- **Pros:** no mutable row inside an append-only design.
- **Cons:** the next sequence and previous hash would come from `max(seq)` on the event table on every append, and the status columns would need their own table.
- **Reason for rejection:** rejected by author: the head row gives the previous hash at once, holds the verification status, and is changed only by definer functions; the verifier checks it equals the last row.

### Anchors in the structured log only

- **Pros:** decided in RFC decision 16; no new file or volume.
- **Cons:** phase 1 has no log store; Docker's log files rotate and are deleted when an upgrade recreates containers; the verifier has nothing durable to read.
- **Reason for rejection:** rejected by author in the F-05 brainstorm: the log line stays, and an anchor file the operator copies off the host is added.

### A checkpoint row in the platform chain at every anchor run

- **Pros:** the platform head would commit to every tenant head, so one platform hash would anchor everything.
- **Cons:** the anchor file and the log already hold every chain head; the API would need the right to append to the platform chain; a row every 5 minutes for no extra detection.
- **Reason for rejection:** accepted in the brainstorm, then rejected by author in review Stage 5 (2026-12-14): anchors are the log line and the file; only the platform role appends to the platform chain.

### Restore handling in F-05

- **Pros:** the verifier would tell a restore from tampering from the start.
- **Cons:** no real restore can happen before F-29 builds `restore`, and a dev reset removes the anchor volume with the database; the function, the state and the exit code would have no caller.
- **Reason for rejection:** accepted in the brainstorm, then moved to F-29 by author in review Stage 5 (2026-12-14), as a backlog line.

### Logging a missing audit row after the response

- **Pros:** cheap; no change to how transactions end.
- **Cons:** it cannot undo the commit, and covers only routes, not jobs or CLI writers.
- **Reason for rejection:** rejected by author in review Stage 5: the tenant entry point refuses to commit a change without an entry (Technical Plan §5).

### Signing anchors now with the ADR-0027 signing key

- **Pros:** an edited anchor file would be detectable.
- **Cons:** the key is on the same host as the database, so whoever can rewrite the chain can usually sign a new anchor. Signing proves who signed, not that the host was honest.
- **Reason for rejection:** rejected by author for F-05: the protection comes from a copy off the host. Signing follows with ADR-0027's key-handling work.

### Object storage with Object Lock, RFC 3161 timestamping, a public transparency log, or a TPM

- **Pros:** an external or hardware witness.
- **Cons:**
  - Object Lock in the bundled store is on the same host as the database, so whoever controls the host controls both; rule 10 also keeps object storage to the S3 API with no preview features.
  - Timestamping services and transparency logs need the internet, which air-gapped installs do not have.
  - TPM or HSM signing is deferred by ADR-0027.
- **Reason for rejection:** rejected by author: none works on every install type in phase 1.

### Two-way cross-anchoring between the platform and a new tenant chain

- **Pros:** each chain would hold the other's hash.
- **Cons:** impossible by construction: a tenant's first row cannot contain the hash of a platform row that itself contains that first row's hash.
- **Reason for rejection:** rejected by author: one way: the tenant's first row links to the platform row that opened it.

### Recording outside effects after the fact (an outbox)

- **Pros:** one audit row per change.
- **Cons:** the row would be written after the outside call, so a crash between the call and the write leaves a change with no record, which rule 16 does not allow.
- **Reason for rejection:** rejected by author: an intent row committed before the call, and an outcome row after it (Technical Plan §6).

### Forbidding hard deletes of audited entities

- **Pros:** an ID in an audit row would always resolve to a record.
- **Cons:** it changes F-03's `role_grants` cascade and every later delete, and keeps data that people may need erased.
- **Reason for rejection:** rejected by author: deletes stay allowed; each row's `details` carries the IDs and fixed values it needs to keep its meaning.

### Crypto-shredding of personal details

- **Pros:** rows could hold names and still allow erasure, by destroying a per-person key.
- **Cons:** key management, a side table and a new failure mode, for data the log does not need.
- **Reason for rejection:** rejected by author for phase 1: rows hold IDs only. Crypto-shredding stays a future option.

### Receipts (`chain`, `seq`, `head_hash`) in audited API responses now

- **Pros:** every client becomes a witness.
- **Cons:** nothing checks them yet.
- **Reason for rejection:** rejected by author for F-05: adding the field later is an additive change to `/v1`.

### Re-encoding `details` canonically in the verifier

- **Pros:** the verifier would not depend on PostgreSQL's jsonb printing.
- **Cons:** a second JSON canonicalisation to write and keep identical to the first, for no gain while one PostgreSQL major version runs.
- **Reason for rejection:** rejected by author: the verifier hashes the text the database returns. A change in printing is caught by F-29's verifier run around upgrades, and would be fixed with a new hash version.

--------------------------------------------------------------------------------

## Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| A superuser rewrites the chain and every later hash | Detected by the anchors copied off the host (CUJ 3). Not prevented: rule 16 promises tamper evidence, not tamper-proofing |
| Rows deleted from the tail since the last copy off the host | Not detectable; limited by how often the operator copies anchor files. F-29's `export-anchors`, and later automatic copies (remote syslog, export destination), shorten the window |
| A rewrite is anchored before anyone copies the file off the host | If the anchor file on the host is unchanged: the runner catches a change to an anchored row at the next run, and the sweep catches other changes within its cycle (Technical Plan §7). If that file was rewritten too: only an earlier copy held off the host detects it. So the operator keeps every copy, at least daily; F-29's `export-anchors` records each export |
| The anchor file volume is lost with the host | Only copies off the host count; the README and F-29 say so. A new install starts a new set of chains |
| A PostgreSQL major upgrade changes jsonb printing | F-29's upgrade runs the verifier before and after. A mismatch on rows with details means: fix the printing with a new hash version, never rewrite rows |
| A stuck transaction holds a chain's head lock | The 5 s lock timeout fails other writers with a retryable 503. An idle-in-transaction timeout of 60 s ends the stuck transaction: on `humanagi_api`, set by F-03's roles migration; on `humanagi_platform`, set by the F-05 migration. A lock failure on one chain during an anchor run makes the run `partial`, not failed (Technical Plan §7) |
| A later item forgets to audit a new route or writer | The tenant entry point refuses to commit a tenant change without an entry; the registry refuses undeclared routes; the coverage test fails a route without a driver or with a different action |
| Free text in `reason` carries personal data | Accepted risk. Only text a person typed as a reason; 500 characters; every console field that collects a reason says "Don't include names or contact details"; the reading item shows it only to roles that may see it. Such text cannot be erased without breaking the chain. If erasure of a reason is ever required, the fix is to hash a digest of the reason and keep the text in an erasable side table, under a new hash version (Future Improvements) |
| A platform write is not audited before F-04 builds its helper | F-05 has no platform writer. Until F-04's platform transaction helper exists, platform coverage rests on review; F-04's backlog line makes the helper part of its acceptance |
| An anchor run fails and nobody notices | Every failure is logged at error level with `last_success_at`; F-29's `humanagi status` shows the age of the last successful anchor (Technical Plan §7) |
| The anchor runner competes with requests | Two connections: one holding the advisory lock, one for each page's short transaction; 1,000 rows per query, every 5 minutes. At 100 tenants a run reads the new rows (about 1,000 at the assumed average, about 5,000 at peak everywhere at once; at most 200,000) plus up to 50,000 swept rows: about 2 s of work at the Technical Plan §8 estimate, at most about 8 s |

## Non-Functional Requirements

- **Security & privacy:**
  - Rows hold IDs only. The verifier and runner print IDs, sequence numbers and hashes, never secrets.
  - No role gains `BYPASSRLS`. `humanagi_api` gains only the audit functions and SELECT on the platform audit table.
  - Rule 14 is unchanged: the verifier runs inside the Docker network.
- **Performance:**
  - At the peak of about 10 writes per minute per tenant, the head lock is held for an estimated few milliseconds per transaction (the appends are the last statements before commit); the build measures it.
  - **Volume.** The peak is not the average. Assume an average of 2 writes per minute per tenant: about 1 million rows per tenant per year. At about 300 bytes per row with its indexes (most rows carry small `details`), that is about 300 MB per tenant per year, or about 30 GB a year at 100 tenants.
  - **Partitioning.** A plain table serves this for about 5 years at 100 tenants before it reaches 500 million rows. Partitioning by tenant or time is reconsidered when the table passes about 500 million rows, or when F-08's robot commands change the estimate. Adding it later changes no row and no hash.
- **Rollout:**
  - One forward-only migration. Existing tenants' chains are opened in its data step.
  - Rolling back to an image without F-05 leaves changes in that window unaudited; F-29's upgrade notes say so.
- **Retention:** indefinite (NFR-14 asks for at least 12 months). The audit tables are excluded from tier retention.

## Additional Resources

- [CLAUDE.md](../../CLAUDE.md): §2 rules 3, 10, 14, 16; §5.3; §15; §17.
- [Architecture Design Document](../architecture/architecture-design.md): Table 8 "Security controls", NFR-14, the data model.
- [`docs/backlog.md`](../backlog.md): F-04, F-08, F-10, F-28, F-29, F-31, F-39, F-40.
- [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md): "Audit chain (F-05)", decision 16.
- [ADR-0009](../adr/0009-postgresql-timescaledb-postgis.md), [ADR-0014](../adr/0014-multi-tenancy-row-level-security.md), [ADR-0027](../adr/0027-per-install-robot-ca-and-platform-keys.md), [ADR-0035](../adr/0035-audit-hash-chain.md), [ADR-0037](../adr/0037-database-roles-and-tenant-context.md).
- [`F-03-tenancy-rls.md`](F-03-tenancy-rls.md): the tenant entry point, the route registry, the catalog and cross-tenant tests.

## Future Improvements

- **Witnesses off the host:**
  - signed anchors (ADR-0027 key);
  - automatic copies to remote syslog or the customer's export destination (F-26);
  - receipts in audited responses;
  - a periodic root of all chain heads sent to robots over the signed config path, so air-gapped sites have outside witnesses too.
- **Crypto-shredding, or an erasable side table for `reason`**, if a future action needs personal details in its rows, or erasure of a reason is required.
- **Idempotency keys** for state-changing requests, so a client can retry after a lost commit acknowledgement without doing the change twice.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Build order

Each phase ends with the full gate:
- `pnpm lint`, `pnpm typecheck` and `pnpm test`;
- `pnpm test:db`;
- `pnpm check:docs` and `pnpm check:workspaces`;
- `bash tools/check-migrations-forward-only.sh`;
- build notes in this design.

Each phase leaves the repository green; nothing in a phase depends on a later one.

1. **Phase 1, the database and the tenant entry point:**
   - the migration;
   - the hash vectors;
   - `db.tx` with actors, `q.audit`, the commit check and the statement guard;
   - the closed action list and entry checks;
   - the changes to every existing database test that calls `db.tx` or lists tenant tables;
   - the chain and write tests.
2. **Phase 2, the API around it:**
   - the route registry's action and `"none"` rules;
   - the problem mapping and OpenAPI;
   - the lint rule;
   - the coverage test;
   - the outside-effects helper and its tests.
3. **Phase 3, anchors and the verifier:**
   - the TypeScript hash and chain checks;
   - the anchor runner and its volume;
   - the CLI and root script;
   - the runner and verifier tests.
4. **Phase 4, checks and documents:**
   - `tools/check-audit-migrations.sh`, its test and CI;
   - ADR-0035, CLAUDE.md, the design document, the ADR-0037 note and the backlog lines;
   - the design index and the API README.

**Manual step outside the repository (the author):** the same edits to the claude.ai original of the Architecture Design Document (CLAUDE.md, "The originals live in claude.ai").

### Target Files to Create/Modify

#### Phase 1: the database and the tenant entry point

##### 1. `db/migrations/20261214000000_audit_log.sql` (Create)

- **Type / Scope:** forward-only migration (dbmate), run as `postgres`.
- **Proposed changes, in this order:**
  1. **As `postgres`, before the owner block** (`humanagi_owner` is `NOCREATEROLE` and cannot alter roles):
     - `ALTER ROLE humanagi_platform SET statement_timeout = '30s'`;
     - `ALTER ROLE humanagi_platform SET idle_in_transaction_session_timeout = '60s'`.
  2. `SET LOCAL ROLE humanagi_owner`.
  3. **Tables** (Technical Plan §1):
     - `app.audit_events`: columns and CHECKs as in §1; primary key `(tenant_id, seq)`; the partial unique index `audit_events_one_outcome` on `(tenant_id, correlates_seq, stage) WHERE correlates_seq IS NOT NULL`; `details` CHECK `jsonb_typeof(details) = 'object' AND octet_length(details::text) <= 2048`.
     - `app.platform_audit_events`: the same columns without `tenant_id`; primary key `seq`; the partial unique index `platform_audit_events_one_outcome` on `(correlates_seq, stage) WHERE correlates_seq IS NOT NULL`.
     - `app.audit_heads`: `tenant_id uuid PRIMARY KEY`, `seq bigint NOT NULL`, `hash bytea NOT NULL`, `verified_seq bigint NOT NULL DEFAULT 0`, `verified_at timestamptz`, `state text NOT NULL DEFAULT 'ok' CHECK (state IN ('ok', 'broken'))`, `broken_at_seq bigint`, `broken_reason text CHECK (broken_reason IN ('seq_gap', 'link_mismatch', 'hash_mismatch', 'unknown_hash_version', 'cross_anchor_missing', 'head_mismatch', 'truncated', 'anchor_mismatch'))`.
     - `app.platform_audit_head`: `id boolean PRIMARY KEY CHECK (id)` and the same columns from `seq` on.
     - A chain missing whole has no head, so its reason (`chain_missing`) is reported by the verifier and the log only, and never stored (Technical Plan §7, §8).
  4. **Row-level security:** enabled and forced on `audit_events` and `audit_heads`, with the F-03 `tenant_isolation` policy for `humanagi_tenant_rw` and `humanagi_owner`.
  5. **Grants:**
     - SELECT on `audit_events` to `humanagi_tenant_rw`;
     - SELECT on `platform_audit_events` to `humanagi_api` and `humanagi_platform`;
     - nothing on the head tables.
  6. **Append-only triggers.** `app.audit_refuse_change()` (`SECURITY INVOKER`, no grants; raises P0001 "audit rows are append-only", hint `humanagi:audit-append-only`), attached to both event tables as:
     - `<table>_append_only_row`, `BEFORE UPDATE OR DELETE FOR EACH ROW`;
     - `<table>_append_only_truncate`, `BEFORE TRUNCATE FOR EACH STATEMENT`.

     Then `ALTER TABLE … ENABLE ALWAYS TRIGGER` for each of the four triggers.
  7. **Hash functions** (`SECURITY INVOKER`, `IMMUTABLE`, no EXECUTE grants; only the definer functions below, run as the owner, call them):
     - `app.audit_bytes_v1(chain uuid, seq bigint, recorded_at timestamptz, actor_kind text, actor_id uuid, on_behalf_of uuid, request_id text, action text, stage text, correlates_seq bigint, target_kind text, target_id uuid, reason text, details jsonb, prev_hash bytea) → bytea`: the byte layout of Technical Plan §2;
     - `app.audit_hash_v1(<the same parameters>) → bytea`: `sha256(app.audit_bytes_v1(...))`.
  8. **The definer functions of Technical Plan §4.** All functions are `LANGUAGE plpgsql`, with output columns prefixed `out_` to avoid name clashes with table columns, except `audit_bytes_v1` and `audit_hash_v1`, which are `LANGUAGE sql`. Each is `SECURITY DEFINER`, with `SET search_path = pg_catalog, app, pg_temp`, EXECUTE revoked from PUBLIC and granted only as listed:
     - `app.audit_append(p_action text, p_stage text, p_correlates_seq bigint, p_target_kind text, p_target_id uuid, p_reason text, p_details jsonb) → TABLE (seq bigint, hash bytea)` to `humanagi_tenant_rw`, with `SET lock_timeout = '5s'`. It checks, in order:
       1. the actor settings are present: `app.actor_kind` is non-empty and one of the six kinds, and `app.actor_id` is non-empty for every kind except `system` (otherwise P0001 "audit actor not set", hint `humanagi:audit-actor`);
       2. for `actor_kind = 'person'`, `actor_id` equals `app.current_person()` (P0001 "audit actor is not the current person", same hint);
       3. a non-null `p_correlates_seq` names a `requested` row of the same action in the same chain (P0001 "audit outcome has no request", hint `humanagi:audit-correlates`);
       4. the head row exists, locked `FOR UPDATE` (P0001 "audit chain not opened", hint `humanagi:audit-chain`).
     - `app.platform_audit_append(p_action, p_stage, p_correlates_seq, p_target_kind, p_target_id, p_reason, p_details, p_actor_kind text, p_actor_id uuid, p_on_behalf_of uuid, p_request_id text) → TABLE (seq bigint, hash bytea)` to `humanagi_platform`, with `SET lock_timeout = '5s'`. Checks 3 and 4 only; the actor is taken from the caller.
     - `app.audit_init_platform_chain()`: no grants. It creates the platform head and row 1 (`audit.chain.opened`, actor `system`, request ID `audit:init`, linked to 32 zero bytes) if the head does not exist.
     - `app.audit_open_tenant_chain(p_tenant uuid, p_actor_kind text, p_actor_id uuid, p_request_id text)` to `humanagi_platform`, as in §4. It saves `app.tenant_id`, sets it to `p_tenant` for its tenant writes, and restores it before returning. It raises P0001 "audit chain already open" (hint `humanagi:audit-chain`) for a second open.
     - `app.audit_record_status(p_verified_seq bigint, p_state text, p_broken_at_seq bigint, p_broken_reason text)` to `humanagi_tenant_rw`, and `app.platform_audit_record_status(<the same>)` to `humanagi_api`, both with `SET lock_timeout = '5s'`. Their three rules are in §4: no `broken` → `ok`; `broken_at_seq` only goes down; a lower `verified_seq` keeps the stored one.
     - `app.audit_chain_status() → TABLE (seq bigint, hash bytea, verified_seq bigint, verified_at timestamptz, state text, broken_at_seq bigint, broken_reason text)` to `humanagi_tenant_rw`, and `app.platform_audit_status()` with the same columns to `humanagi_api`.
     - `app.audit_chains() → TABLE (tenant_id uuid, in_tenants boolean, opened_seq bigint)` to `humanagi_api`.
     - `app.platform_audit_page(p_after_seq bigint, p_limit int) → SETOF` the row shape of item 6's `AuditRow`, to `humanagi_api`. It returns platform rows in `seq` order with the casts of §8, because the API reads the platform chain only through the database module.
     - `app.platform_audit_rows_at(p_seqs bigint[]) → TABLE (out_seq bigint, out_hash bytea)` to `humanagi_api`, for batched anchor comparisons.
     - `app.audit_open_missing_chains()`: no grants. It calls `app.audit_open_tenant_chain(id, 'system', NULL, 'migration:20261214000000')` for every tenant without a head, in `id` order. The data step calls it, and the chain test calls it as the superuser.
  9. `RESET ROLE`.
  10. **`-- data step`, as `postgres`:** `SELECT app.audit_init_platform_chain()`, then `SELECT app.audit_open_missing_chains()`.

  **CHECK expressions** on both event tables (these never change for rows already written):
  - `action ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){2,}$'` and `target_kind ~ '^[a-z][a-z0-9_]*$'`;
  - `length(request_id) BETWEEN 1 AND 128`;
  - `actor_kind IN ('person', 'support', 'integration', 'worker', 'robot', 'system')`;
  - `(actor_kind = 'system') = (actor_id IS NULL)`;
  - `(actor_kind = 'support') = (on_behalf_of IS NOT NULL)`;
  - `stage IN ('done', 'requested', 'succeeded', 'failed')`;
  - `(stage IN ('succeeded', 'failed')) = (correlates_seq IS NOT NULL)`;
  - `reason IS NULL OR length(reason) <= 500`;
  - `octet_length(prev_hash) = 32 AND octet_length(hash) = 32`;
  - `hash_version = 1`.

  **Opening rows:**
  - Platform row 1: action `audit.chain.opened`, stage `done`, actor `system`, request ID `audit:init`, target `tenant` with a null ID, `details` `{}`, linked to 32 zero bytes.
  - Platform `audit.tenant_chain.opened`: stage `done`, the caller's actor and request ID, target `tenant` with the new tenant's ID, `details` `{}`.
  - Tenant row 1: action `audit.chain.opened`, stage `done`, the same actor and request ID, target `tenant` with the tenant's ID, `details` `{"opened_seq": "<platform seq>"}`, linked to that platform row's hash.

##### 2. `services/api/test/fixtures/synthetic/hash-vectors.json` (Create)

- **Type / Scope:** synthetic test data (CLAUDE.md §5.2).
- **Proposed changes:**
  - Shape: `{ "_comment": "Synthetic test data, not real audit rows (F-05). Check a hash with: xxd -r -p <<< \"$bytes_hex\" | openssl dgst -sha256", "vectors": [ … ] }`.
  - Each vector is `{ "name", "input": { "chain", "seq", "recorded_at_us", "actor_kind", "actor_id", "on_behalf_of", "request_id", "action", "stage", "correlates_seq", "target_kind", "target_id", "reason", "details_text", "prev_hash_hex" }, "bytes_hex", "hash_hex" }`:
    - `seq`, `recorded_at_us` and `correlates_seq` are decimal strings;
    - `details_text` is already in PostgreSQL's jsonb text form;
    - absent values are `null`.
  - Exactly six vectors, one per case:
    - every nullable field null;
    - non-ASCII text;
    - nested `details` keys;
    - the platform chain (null `chain`);
    - row 1 of a tenant chain;
    - every field set.
  - `bytes_hex` is built by hand from §2 and confirmed with the `openssl` command in the comment before the SQL is trusted; the SQL and TypeScript are then tested against it. `recorded_at_us` is `(extract(epoch FROM t) * 1000000)::bigint`.

##### 3. `services/api/src/audit/actions.ts` (Create)

- **Type / Scope:** TypeScript module (needed by `q.audit` in Phase 1).
- **Proposed changes:**
  - `AUDIT_ACTIONS`, declared `as const satisfies Record<string, { targetKind: string; stages: readonly Stage[]; details: TObject }>`, so action names narrow.
  - F-05's entries:
    - `audit.chain.opened`: target kind `tenant`; stages `["done"]`; `details` an object with `opened_seq` (string of digits) for a tenant chain, or empty for the platform chain.
    - `audit.tenant_chain.opened`: target kind `tenant`; stages `["done"]`; `details` empty.
  - The SQL in item 1 writes exactly these shapes.
  - `type AuditAction = keyof typeof AUDIT_ACTIONS`; `isAuditAction(name)`.
  - `withTestActions(extra, fn)`: a test-only helper that adds actions for the duration of `fn` and is refused outside `NODE_ENV=test`. The fixtures use it to add `test.item.updated` (target `test_item`, stages `done`) and `test.outside.called` (target `test_item`, stages `requested`, `succeeded`, `failed`).

##### 4. `services/api/src/audit/entry.ts` and `entry.test.ts` (Create)

- **Type / Scope:** TypeScript module and unit test.
- **Proposed changes:**
  - `AuditEntry = { action: AuditAction; stage?: Stage; correlatesSeq?: bigint; target: { kind: string; id?: string }; reason?: string; details?: Record<string, unknown> }`.
  - `checkEntry(entry)` checks:
    - the action is listed;
    - the stage and target kind are allowed;
    - `details` matches the schema;
    - `details` is at most 1,900 bytes as UTF-8 `JSON.stringify` output. The margin covers the wider separators of jsonb's text form, which the database's 2,048-byte CHECK measures; with IDs and short values, the jsonb form is about 5–10 % longer at most, which the 148-byte margin covers;
    - `reason` is at most 500 characters.
  - It throws `AuditEntryInvalid` (a 500).
  - Tests cover each rule and both of F-05's actions.

##### 5. `services/api/src/db/errors.ts` (Modify) and `services/api/src/db/errors.test.ts` (Create)

- **Type / Scope:** errors.
- **Proposed changes:** new classes, each with `cause` where one exists:
  - `AuditWriteFailed`;
  - `AuditMissing`;
  - `AuditEntryInvalid` (defined in `src/audit/entry.ts` and re-exported here);
  - `CommitOutcomeUnknown`;
  - `TransactionControlRefused`.

  `commitError(err)` returns `CommitOutcomeUnknown` for a connection error (below) and the error itself otherwise; `errors.test.ts` (Create) covers it with constructed errors.

  `isRetryableDbError(err)` is true for:
  - SQLSTATE `55P03`, `57014`, `40001`, `40P01`, `57P01` (terminated by the administrator), and any `08xxx`;
  - and, before `COMMIT`, a node-postgres connection error with no SQLSTATE: the message "Connection terminated unexpectedly" or "Client has encountered a connection error and is not queryable", or a Node error code `ECONNRESET`, `EPIPE` or `ETIMEDOUT`.

##### 6. `services/api/src/db/index.ts` (Modify)

- **Type / Scope:** the tenant entry point.
- **Proposed changes:**
  - **Types:**
    - `Actor = { kind: "person" } | { kind: "system" }`;
    - `TenantContext` gains the required `actor: Actor`;
    - `personId` stays in the context for `app.current_grants()`, and a `person` actor without `personId` throws `TenantContextMissing("person actor without personId")`;
    - `TxOptions = { auditExempt?: string }`;
    - `AuditRef = { readonly seq: bigint }`, whose getter throws before commit and after a rollback;
    - `Stage = "done" | "requested" | "succeeded" | "failed"`; an entry's default stage is `done`.
  - **Settings.** `TX_CONTEXT` also sets `app.actor_kind`, `app.actor_id` (the `personId` for a person, `''` for system) and `app.on_behalf_of` (`''`).
  - **`q.query`** sends every statement with `queryMode: "extended"`. The extended protocol refuses more than one statement per call. Before sending, it finds the first keyword (case-insensitive, after skipping whitespace, `--` comments, `/* */` comments and opening parentheses) and refuses a statement whose first keyword is `BEGIN`, `START`, `COMMIT`, `END`, `ROLLBACK`, `ABORT`, `SAVEPOINT`, `RELEASE` or `PREPARE`, with `TransactionControlRefused` (a 500). Together these keep handler code from ending the transaction, and they replace any lint rule on transaction-control statements.
  - **`q.audit(entry): AuditRef`** runs `checkEntry` and queues the entry.
  - **`tx(ctx, fn, options?: TxOptions)`**, after `fn` returns:
    1. `SELECT pg_current_xact_id_if_assigned() IS NOT NULL AS wrote`; if it is true, nothing is queued and there is no `auditExempt`, roll back and throw `AuditMissing`;
    2. one `SELECT seq FROM app.audit_append($1, …)` per queued entry; on an error, roll back and throw `AuditWriteFailed` with the cause;
    3. `COMMIT`. An error raised by `COMMIT` itself goes through `commitError(err)` (item 5): a connection error becomes `CommitOutcomeUnknown`, anything else is rethrown. After a successful `COMMIT`, each `AuditRef` gets its `seq`.
  - **Methods for the anchor runner and the verifier**, the only code that reads audit state outside a request's own transaction:
    - `auditChains(): Promise<{ tenantId: string; inTenants: boolean; openedSeq: bigint | null }[]>`;
    - `auditChainStatus(tenantId: string): Promise<ChainStatus | null>`;
    - `auditPage(tenantId: string, afterSeq: bigint, limit: number): Promise<AuditRow[]>`;
    - `platformAuditStatus(): Promise<ChainStatus>`;
    - `platformAuditPage(afterSeq: bigint, limit: number): Promise<AuditRow[]>`;
    - `recordAuditStatus(tenantId: string, status: StatusUpdate): Promise<void>`;
    - `recordPlatformAuditStatus(status: StatusUpdate): Promise<void>`;
    - `auditRowsAt(tenantId: string, seqs: bigint[]): Promise<Map<bigint, Buffer>>` and `platformAuditRowsAt(seqs: bigint[]): Promise<Map<bigint, Buffer>>`, for batched anchor comparisons;
    - `withExclusiveRun<T>(key: string, fn: () => Promise<T>): Promise<T | null>`.

    Their transactions use the request ID `audit-runner:<run id>` or `audit-verify:<run id>`.
  - Each tenant method runs its own short `db.tx` with actor `system` and `auditExempt: "audit status bookkeeping"`.
  - `ChainStatus`, `StatusUpdate` and `AuditRow` are exported types. `AuditRow` holds every column with `seq` and `correlates_seq` as `bigint`, `recorded_at_us` as `bigint`, `details_text` as `string` and the hashes as `Buffer`, using the casts of Technical Plan §8.
  - `withExclusiveRun` takes `pg_try_advisory_lock(hashtextextended($1, 0))` on one pooled connection, runs `fn` (whose queries use other pooled connections), unlocks and releases. It returns `null` when the lock is held elsewhere.

##### 7. `services/api/src/db/jobs.ts` (Modify)

- **Type / Scope:** job helper.
- **Proposed changes:** `withJobTenant` passes `actor: { kind: "system" }`.

##### 8. `services/api/test/db/support/connections.ts` (Modify)

- **Type / Scope:** test support.
- **Proposed changes:**
  - `AUDIT_TABLES = ["audit_events", "audit_heads"]` (the tenant audit tables).
  - `tenantTables(client)` gains an option `{ includeAppendOnly?: boolean }`, default `false`, so the generic loops skip the audit tables.
  - `resetAudit(superuser)`, used by the reset helper, runs these in one transaction, re-enabling in a `finally`:
    - `ALTER TABLE app.audit_events DISABLE TRIGGER audit_events_append_only_row, DISABLE TRIGGER audit_events_append_only_truncate` (and the same for `platform_audit_events`);
    - `TRUNCATE app.audit_events, app.audit_heads, app.platform_audit_events, app.platform_audit_head`;
    - `ALTER TABLE … ENABLE ALWAYS TRIGGER …` for the same four triggers;
    - `SELECT app.audit_init_platform_chain()`.

##### 9. `services/api/test/db/fixtures/synthetic/tenants.ts` (Modify)

- **Type / Scope:** test fixtures.
- **Proposed changes:**
  - `resetTenantTables` leaves the four audit tables out of its TRUNCATE list, then calls `resetAudit`.
  - Tenant creation calls `app.audit_open_tenant_chain(id, 'system', NULL, 'test:seed')`.
  - `seedTenantData`'s `db.tx` calls pass `actor: { kind: "system" }` and `auditExempt: "test fixture seed"`.
  - The row builders are unchanged; they return SQL, and the tests that run it pass the options.

##### 10. Existing database tests (Modify)

- **Type / Scope:** F-03 tests that call `db.tx` or loop over tenant tables.
- **Proposed changes:**
  - **`services/api/test/db/cross-tenant.int.test.ts`:**
    - `underA(fn, options?)` passes `actor: { kind: "system" }` and forwards `options`;
    - the calls that write, including the insert through a row builder and the DELETE of a role grant in the last test, pass `{ auditExempt: "test fixture seed" }`;
    - the generic loops use `tenantTables` without the audit tables;
    - a new `describe("audit tables")` covers them:
      - `audit_events` rows written through `app.audit_append` and identified by `(tenant_id, seq)`;
      - UPDATE, DELETE and direct INSERT refused with 42501 for `humanagi_tenant_rw`;
      - `audit_heads` unreadable (42501);
      - tenant A's append never changing tenant B's chain.
  - **`services/api/test/db/fail-closed.int.test.ts`:**
    - its table loop uses `tenantTables` without the audit tables;
    - a new case expects 42501 from `audit_heads` and P0001 from `audit_events` without a tenant;
    - its `db.tx` calls pass `actor: { kind: "system" }`.
  - **`services/api/test/db/functions.int.test.ts`:**
    - every `db.tx` call (in `grantsOf` and the three tests that seed grants) passes `actor: { kind: "system" }`;
    - the three that write pass `{ auditExempt: "test fixture seed" }`;
    - `grantsOf` keeps `personId` for `app.current_grants()` and uses actor `system`, because it writes nothing.
  - **`services/api/test/db/jobs.int.test.ts`:** expects the actor `system` from `withJobTenant`.

##### 11. `services/api/test/db/catalog.int.test.ts` (Modify)

- **Type / Scope:** catalog tests (new assertions; the existing file has no grant-set rule to exempt from).
- **Proposed changes:**
  - The four audit tables: no INSERT, UPDATE, DELETE or TRUNCATE for `humanagi_api`, `humanagi_tenant_rw` or `humanagi_platform`. SELECT exactly as in item 1. RLS forced on the two tenant tables.
  - The four append-only triggers exist with `tgenabled = 'A'` (ALWAYS).
  - Every function named `app.audit_%` or `app.platform_audit_%`:
    - EXECUTE not granted to PUBLIC;
    - EXECUTE granted exactly as listed in item 1;
    - `prosecdef` true, and `proconfig` containing `search_path=pg_catalog, app, pg_temp`, except `audit_bytes_v1`, `audit_hash_v1` and `audit_refuse_change`, which are `SECURITY INVOKER` with no grants;
    - `lock_timeout=5s` in `proconfig` for the two append functions and the two record-status functions.
  - The `humanagi_platform` role settings include the two timeouts.

##### 12. `services/api/test/db/audit-chain.int.test.ts` (Create)

- **Type / Scope:** database tests for the migration and the functions (Phase 1).
- **Proposed changes:**
  - **Concurrency and locking:**
    - 20 concurrent appends give gapless sequences;
    - a lock held past 5 s fails the second writer with 55P03;
    - a rollback leaves no row and no head change.
  - **Triggers:** they refuse UPDATE, DELETE and TRUNCATE as the owner, as the superuser, and in a `session_replication_role = replica` session.
  - **Chains:**
    - the cross-anchor and the lock order;
    - existing tenants opened by the migration;
    - `app.audit_init_platform_chain()` is idempotent;
    - a second `app.audit_open_tenant_chain` is refused.
  - **Access:**
    - `app.platform_audit_append` and `app.audit_open_tenant_chain` are refused to `humanagi_api`;
    - `app.audit_chains()` returns IDs, `in_tenants` and `opened_seq` only;
    - `app.audit_chain_status()` returns only the current tenant's head.
  - **Append checks:**
    - a `person` actor that is not the current person is refused;
    - a `correlates_seq` with no `requested` row is refused;
    - a second `succeeded` for the same request is refused (unique violation); the `accepted`-then-`completed` case moves to F-08 with its CHECK widening;
    - the cross-anchor: tenant row 1's `prev_hash` equals the platform `audit.tenant_chain.opened` row's `hash`;
    - `app.audit_open_missing_chains()`, called as the superuser after creating a tenant without a chain, opens it.
  - **Status rules:**
    - `broken` → `ok` is refused;
    - a higher `broken_at_seq` is refused;
    - a lower `verified_seq` keeps the stored one.
  - **Hash vectors:** `app.audit_bytes_v1` and `app.audit_hash_v1` (called as the superuser) match `bytes_hex` and `hash_hex` for every vector.

##### 13. `services/api/test/db/audit-write.int.test.ts` (Create)

- **Type / Scope:** database tests for the tenant entry point (Phase 1).
- **Proposed changes:**
  - **Appends:**
    - `q.audit` entries are appended after `fn` and before `COMMIT`, in order, with consecutive sequence numbers;
    - an error in `fn` leaves no row;
    - a failed append rolls back the work (`AuditWriteFailed`);
    - an actor setting cleared by the test through a raw `set_config` inside `fn` gives `AuditWriteFailed` with hint `humanagi:audit-actor`;
    - a lock held by another transaction gives `AuditWriteFailed` with a retryable cause after 5 s;
    - the actor columns match `person` (from `personId`) and `system`;
    - `AuditRef.seq` throws before the commit and holds the sequence number after it.
  - **The commit check:**
    - a change with nothing queued is rolled back with `AuditMissing`;
    - a read-only transaction commits;
    - `auditExempt` with a reason commits.
  - **The statement guard:**
    - `q.query("COMMIT")`, `q.query("end")` and `q.query("SELECT 1; COMMIT")` are refused, and the handler's earlier writes are not kept;
    - a connection terminated by the test (`pg_terminate_backend` from the superuser) before `COMMIT` gives a retryable error. A failure during `COMMIT` cannot be produced reliably in a test, so the classification is a pure function, `commitError(err)` in `src/db/errors.ts`, with unit tests in `src/db/errors.test.ts`.

#### Phase 2: the API around it

##### 14. `services/api/src/plugins/route-registry.ts` and `services/api/src/server.ts` (Modify)

- **Type / Scope:** route registry and server options.
- **Proposed changes:**
  - `routeRegistryPlugin` takes `{ noAuditRoutes: readonly { method: string; url: string; reason: string }[] }`. `ServerOptions` gains `noAuditRoutes?`, defaulting to `NO_AUDIT_ROUTES` (item 15), so tests can pass their own list.
  - For state-changing methods only (`STATE_CHANGING`):
    - a missing `config.audit` stops startup, as today;
    - a declared action not in `AUDIT_ACTIONS` stops startup;
    - `"none"` on a route not in the list stops startup.
  - GET routes (health, readiness, OpenAPI) keep `audit: "none"` without a list entry.

##### 15. `services/api/src/audit/no-audit-routes.ts` (Create)

- **Type / Scope:** TypeScript module.
- **Proposed changes:**
  - `NO_AUDIT_ROUTES`: empty in F-05;
  - a comment saying that an entry needs a reason a reviewer accepts, and that `"none"` is for routes that write nothing to tenant tables.

##### 16. `services/api/src/server.test.ts` (Modify)

- **Type / Scope:** unit tests (the existing `describe("route registry")`).
- **Proposed changes:**
  - the existing POST test routes declaring `"none"` are passed in `noAuditRoutes`;
  - new cases:
    - an unknown action is refused;
    - an unlisted `"none"` on a POST is refused;
    - a listed one is accepted;
    - a GET with `"none"` needs no entry.

##### 17. `services/api/src/plugins/problem.ts` (Modify)

- **Type / Scope:** problem plugin.
- **Proposed changes:** the checks run in this order:
  1. `CommitOutcomeUnknown` → `internal`, with the detail "The change may or may not have been saved. Check before trying again." in place of `INTERNAL_DETAIL`, and no `Retry-After`;
  2. an `AuditWriteFailed` whose cause is retryable, or any retryable database error → `service-unavailable`, with `Retry-After: 2` and the detail "Try again in a moment.";
  3. `AuditWriteFailed`, `AuditMissing`, `AuditEntryInvalid` and `TransactionControlRefused` → `internal`, logged with `audit_error: <class name>`.

  Tests in `server.test.ts` cover each branch.

##### 18. `services/api/src/plugins/openapi.ts` (Modify)

- **Type / Scope:** OpenAPI.
- **Proposed changes:**
  - `components.headers.RetryAfter` (integer seconds);
  - `components.responses.ServiceUnavailable`: `application/problem+json` with the `Retry-After` header;
  - later items reference it from their routes.

##### 19. `eslint.config.js` (Modify)

- **Type / Scope:** lint configuration.
- **Proposed changes:** three new config objects after the existing colour rule, with non-overlapping `files`. In flat config a later `no-restricted-syntax` replaces an earlier one for the same file, so each object repeats `...COLOUR_LITERAL, RESERVED_LITERAL`:
  - **(a)** `files: ["services/api/src/**/*.ts"]`, `ignores: ["services/api/src/db/**", "services/api/src/audit/**"]`. The selectors are:
    - `Literal[value=/\b(platform_)?audit_(append|record_status|open_tenant_chain)\b|set_config\('app\./]`;
    - `TemplateElement[value.raw=/…same…/]`;
    - `Property[key.name='auditExempt']`.
  - **(b)** `files: ["services/api/src/audit/**/*.ts"]`: the two literal selectors only (`auditExempt` allowed).
  - **(c)** `files: ["services/api/test/**/*.ts"]`, `ignores: ["services/api/test/db/fixtures/**", "services/api/test/db/audit-*.int.test.ts", "services/api/test/db/outside-effect.int.test.ts", "services/api/test/db/cross-tenant.int.test.ts", "services/api/test/db/functions.int.test.ts"]`: `Property[key.name='auditExempt']` only. Tests may call the audit functions in SQL.
  - `services/api/src/db/**` keeps only the existing colour rule. Its methods pass `auditExempt` to `db.tx` internally.
  - The messages are "Audit writes go through services/api/src/db (F-05)" and "auditExempt is only for the anchor runner, the verifier and test fixtures (F-05)".

##### 20. `services/api/src/audit/outside-effect.ts` and `services/api/test/db/outside-effect.int.test.ts` (Create)

- **Type / Scope:** a reusable helper for F-08, F-31 and F-39, and its tests.
- **Proposed changes:**
  - **The helper:** `runOutsideEffect<R>(db, ctx, { action, target, details }, change: (q) => Promise<void>, call: () => Promise<R>): Promise<R>`.
    1. Transaction 1 runs `change` and `q.audit({ action, stage: "requested", target, details })`. If it ends in `CommitOutcomeUnknown`, `call` is not made and the error is rethrown.
    2. `call` runs.
    3. Transaction 2 writes `succeeded` (or `failed`, rethrowing `call`'s error afterwards) with `correlatesSeq` from transaction 1's `AuditRef`.
    4. Transaction 2 is attempted up to 3 times in total; a unique violation (23505 on the `one_outcome` index) counts as recorded.
    5. After that, it logs `audit.outcome.unrecorded` at error level with the `requested` row's `seq`, and returns `call`'s result.
  - **Tests** (with `withTestActions` and `test.outside.called`):
    - success;
    - `call` failing;
    - transaction 2 failing 3 times, then the log line and the returned result;
    - a unique violation on retry treated as recorded;
    - transaction 1 failing means `call` is never made.

##### 21. `services/api/test/db/audit-coverage.int.test.ts` and `services/api/test/db/support/audit-drivers.ts` (Create)

- **Type / Scope:** coverage test (Technical Plan §5).
- **Proposed changes:**
  - **Drivers:** `ROUTE_DRIVERS: Record<"METHOD url", (h: DriverHarness) => Promise<{ requestId: string }>>`, empty in F-05. `DriverHarness` gives:
    - `app` (a server built with a real `Db`, logged in as `humanagi_api`);
    - `tenantId` (a seeded tenant);
    - `inject(opts)`, which sends the request with an `X-Request-Id` the test chooses.

    Server code gains no way for a request to choose its tenant. Before F-04, only the fixture route exists, and it builds its `TenantContext` from its own request body, which is test code. Later items' drivers authenticate with F-04's tokens.
  - **The test:**
    - lists every state-changing route from `listRoutes(app)`, and fails for a route with no driver;
    - for each driver, reads `app.audit_events` as the superuser by `(tenant_id, request_id)`, and asserts the declared action and target kind.
  - **The fixture route** (`POST /v1/test/coverage`): registered on a second server instance built only inside its own test, through `routes` and `withTestActions`, with its driver defined locally and not in `ROUTE_DRIVERS`. The main coverage pass builds the app without it, so the fixture never fails the pass. It declares `test.item.updated` but queues a different listed action. A direct call of the assertion helper is expected to throw, which proves the check can fail.

#### Phase 3: anchors and the verifier

##### 22. `services/api/src/audit/hash.ts` and `hash.test.ts` (Create)

- **Type / Scope:** TypeScript module and unit test.
- **Proposed changes:**
  - `bytesV1(row: HashInput): Buffer` and `hashV1(row: HashInput): Buffer`. `HashInput` holds every hashed field, with `seq`, `recordedAtUs` and `correlatesSeq` as `bigint | null`, text fields as `string | null`, UUIDs as `string | null`, `detailsText: string` and `prevHash: Buffer`.
  - The test matches `bytes_hex` and `hash_hex` for every vector in `hash-vectors.json`.

##### 23. `services/api/src/audit/verify.ts` and `verify.test.ts` (Create)

- **Type / Scope:** TypeScript module and unit tests.
- **Proposed changes:**
  - `verifyRows(rows: AsyncIterable<AuditRow>, from: { seq: bigint; hash: Buffer }, upTo: bigint): Promise<VerifyResult>` checks sequence, links and hashes up to `upTo`. `VerifyResult = { ok: true; lastSeq; lastHash } | { ok: false; seq; reason }`, with the reasons of item 1's CHECK.
  - `compareAnchors(points: AsyncIterable<AnchorPoint>, lookup: (chain, seqs: bigint[]) => Promise<Map<bigint, Buffer>>)` streams anchor points, looks them up in batches of 1,000 per chain, and yields mismatches (`truncated`, `anchor_mismatch`). Unparseable lines are reported and skipped.
  - `runVerifier({ db, anchors: string[], fromAnchor?: string, lockKey, logger }): Promise<0 | 1 | 2>`: the whole verifier (lock polling, every chain, `checkChainSet`, anchor comparison, exit code). The CLI only loads the configuration and calls it; the tests call it directly.
  - Unit tests cover every reason, with in-memory rows and a fake lookup.

##### 24. `services/api/src/audit/chains.ts` (Create)

- **Type / Scope:** TypeScript module shared by the runner and the CLI.
- **Proposed changes:**
  - `checkChain(db, chain: "platform" | { tenantId }, opts: { from: { seq, hash } | "start"; budget: number; recordStatus: "all" | "breaks" }): Promise<ChainResult>`:
    - reads the head, then pages rows through `db.auditPage` or `db.platformAuditPage` up to the head's `seq` or the budget, whichever comes first;
    - runs `verifyRows`;
    - records the result through `db.recordAuditStatus` or `db.recordPlatformAuditStatus`. With `recordStatus: "breaks"` (the verifier), only a break is written; with `"all"` (the runner), progress is written too.
  - `sweepChains(db, positions: Map<ChainKey, bigint>, budget: number): Promise<Map<ChainKey, bigint>>`: the §7 sweep order and budget.
  - `checkChainSet(db): Promise<ChainSetResult>`: checks 4, 5 and 6 of §8 (the cross-anchor, the head, missing chains).
  - Anchor mismatches found by `compareAnchors` are recorded through `db.recordAuditStatus` as `broken` with `anchor_mismatch` or `truncated`.
  - Types: `ChainKey = "platform" | string` (a tenant ID); `ChainStatus` (the columns of `app.audit_chain_status()`); `StatusUpdate = { verifiedSeq: bigint; state: "ok" | "broken"; brokenAtSeq?: bigint; brokenReason?: BreakReason }`; `AnchorPoint = { chain: ChainKey; seq: bigint; hash: Buffer; line: number }`.

##### 25. `services/api/src/audit/anchor-runner.ts` (Create)

- **Type / Scope:** TypeScript module.
- **Proposed changes:**
  - `startAnchorRunner({ db, logger, intervalS, dir, lockKey = "humanagi.audit.anchor", newRowBudget = 200_000, sweepBudget = 50_000 })` returns `{ stop(timeoutMs = 5_000): Promise<void>; runOnce(): Promise<RunOutcome> }`. `runOnce` is for tests.
  - The first run starts one interval after start-up.
  - The new-row budget is spent in chain-ID order, the platform chain first, starting after the last chain the previous run reached. A chain this run did not reach repeats its previous anchor entry.
  - After a restart, `last_success_at` is taken from the last anchor line.
  - A run follows Technical Plan §7 inside `db.withExclusiveRun(lockKey)`.
  - Anchor write:
    1. `open(path, "a+", 0o640)` (read and append);
    2. if the file is not empty, read its last byte with a positioned read at `size - 1`, and write `"\n"` when it is not a newline;
    3. one `write` of the JSON line and `"\n"`;
    4. `fsync`;
    5. `close`.

##### 26. `services/api/src/audit/verify-cli.ts` (Create)

- **Type / Scope:** command-line entry point.
- **Proposed changes:**
  - Parses `--anchors <file>` (repeatable) and `--from-anchor <file>`, ignoring a leading `--` that pnpm passes through.
  - Reads the configuration like the API does (`loadConfig`), and calls `runVerifier` (item 23) with the default lock key.
  - `runVerifier` polls `db.withExclusiveRun` every 5 s for up to 10 minutes (exit 2 if it cannot get the lock), runs `checkChain` with `recordStatus: "breaks"` for every chain, `checkChainSet` and `compareAnchors`, prints one line per chain and a summary, and returns 0, 1 or 2 (Technical Plan §8).

##### 27. `services/api/src/config.ts` and `config.test.ts` (Modify)

- **Type / Scope:** configuration.
- **Proposed changes:**
  - `Config` gains `audit: { anchorIntervalS: number; anchorDir: string }`, from `AUDIT_ANCHOR_INTERVAL_S` (default 300) and `AUDIT_ANCHOR_DIR` (default `/var/lib/humanagi/audit-anchors`).
  - A value below 60 throws "AUDIT_ANCHOR_INTERVAL_S must be at least 60".
  - Tests cover the defaults and the bound.

##### 28. `services/api/src/index.ts` (Modify)

- **Type / Scope:** process start-up.
- **Proposed changes:**
  - Start the anchor runner after the server listens.
  - On shutdown, `await runner.stop(5_000)` before `app.close()` and `db.close()`.
  - `SHUTDOWN_TIMEOUT_MS` rises from 10 s to 14 s, inside Compose's `stop_grace_period` of 15 s.

##### 29. `services/api/test/db/audit-anchor.int.test.ts` and `audit-verify.int.test.ts` (Create)

- **Type / Scope:** database tests for the runner and the verifier (Phase 3).
- **Proposed changes:** each uses its own `lockKey`, a temporary directory, small budgets (`newRowBudget: 50`, `sweepBudget: 20`) and `runOnce`, so no test waits on the live runner. That runner, in `compose-stack`, uses the default key; it may read test chains and record status for them. Tests reset the audit tables and assert only through their own runs, so its writes never affect an assertion. The verifier tests call `runVerifier` directly.
  - **Runner:**
    - one log line per chain plus one summary line, and one file line;
    - a second `runOnce` with the lock held elsewhere is `skipped`;
    - `stop()` waits for a run in progress;
    - an unwritable directory gives `failed` with `last_success_at`;
    - a lock timeout on one chain gives `partial`;
    - an unparseable last line falls back to the previous one;
    - a file without a final newline gets one before the next line;
    - after the file is deleted, catch-up runs restart from row 1, proceed within the budget over several runs, and end `ok`;
    - the sweep records its position in the anchor line, wraps after the head, and finds an in-place edit that kept the stored hash.
  - **Verifier**, each tamper set up as the superuser with the triggers disabled and then re-enabled with `ENABLE ALWAYS TRIGGER`:
    - an edited row;
    - a deleted middle row;
    - two rows swapped;
    - a forged hash, caught only by the anchor;
    - a truncated tail;
    - an unknown hash version;
    - a chain missing whole (exit 1, no head written);
    - an append during a verifier run still gives `ok`;
    - an unparseable anchor line is reported and skipped;
    - `--from-anchor` checks only the rows after the anchor.

##### 30. `services/api/Dockerfile` (Modify)

- **Type / Scope:** image.
- **Proposed changes:** in `runtime`, `RUN mkdir -p /var/lib/humanagi/audit-anchors && chown node:node /var/lib/humanagi/audit-anchors && chmod 0750 /var/lib/humanagi/audit-anchors`, before `USER node`.

##### 31. `deploy/compose/docker-compose.yml` and `deploy/compose/.env.example` (Modify)

- **Type / Scope:** Compose and install configuration.
- **Proposed changes:**
  - `api` mounts the named volume `audit-anchors` at `/var/lib/humanagi/audit-anchors`, and gains `AUDIT_ANCHOR_INTERVAL_S: ${AUDIT_ANCHOR_INTERVAL_S:-300}`; the volume is declared.
  - `.env.example` gains `# AUDIT_ANCHOR_INTERVAL_S=300  (seconds between audit anchors; at least 60)`.

##### 32. `package.json` (root) (Modify)

- **Type / Scope:** scripts.
- **Proposed changes:**
  - `"audit:verify": "docker compose --project-directory deploy/compose -f deploy/compose/docker-compose.yml -f deploy/compose/docker-compose.dev.yml exec -T api node --import tsx src/audit/verify-cli.ts"`.

#### Phase 4: checks and documents

##### 33. `tools/check-audit-migrations.sh`, `tools/test_check_audit_migrations.py` and `tools/fixtures/audit-migrations/` (Create); `.github/workflows/ci.yml` (Modify)

- **Type / Scope:** repository check.
- **Proposed changes:**
  - **The script:** `check-audit-migrations.sh [migrations-dir]` (default `db/migrations`) fails when a migration whose timestamp is later than `20261214000000_audit_log.sql`'s contains a match for `app\.(platform_)?audit_` on a line without `-- audit-reviewed: <reason>`. It catches schema-qualified names only; F-05's migrations always qualify names, and the catalog test checks the result.
  - **The test** (pytest, run by CI's existing `pytest tools/`): runs the script against `tools/fixtures/audit-migrations/` folders that cover a clean later migration, an unmarked `CREATE OR REPLACE FUNCTION app.audit_append`, and a marked line.
  - **CI:** `repo-checks` runs the script after the forward-only check.
  - **Root script** (`package.json`): `"check:audit-migrations": "bash tools/check-audit-migrations.sh"`.

##### 34. `docs/adr/0035-audit-hash-chain.md` and `docs/adr/README.md` (Modify)

- **Type / Scope:** ADR.
- **Proposed changes:**
  - ADR-0035 is written from `template.md` (context, decision, options, consequences), with status Accepted.
  - In the README, row 0035 becomes Accepted, and the reserved-range sentence becomes "D-31 to D-34 and D-36".

##### 35. `CLAUDE.md` and `docs/architecture/architecture-design.md` (Modify)

- **Type / Scope:** project instructions and the Architecture Design Document.
- **Proposed changes:**
  - Rule 16 and the design document's Table 8 Audit row, worded as in Technical Plan §11.
  - The AuditEvent rows in CLAUDE.md §15 and the design document's data model, and the new PlatformAuditEvent and AuditHead rows.
  - D-35 in CLAUDE.md §17 and the decision log, and the "D-31 to D-36 reserved" sentences.
  - `pnpm check:docs` must show no drift.

##### 36. `docs/adr/0037-database-roles-and-tenant-context.md` (Modify)

- **Type / Scope:** ADR note.
- **Proposed changes:** a dated note under the role table, worded as in Technical Plan §11.

##### 37. `docs/backlog.md` (Modify)

- **Type / Scope:** backlog.
- **Proposed changes:**
  - Every line listed in Technical Plan §11, which is the single source for them.
  - F-05's status moves `designing` → `approved` → `building` → `done` as the work proceeds.

##### 38. `docs/designs/README.md` (Modify)

- **Type / Scope:** design index.
- **Proposed changes:** the existing F-05 row's status, as it moves from Draft to Approved and then Done.

##### 39. `services/api/README.md` (Create)

- **Type / Scope:** workspace README.
- **Proposed changes:** a short API README with an "Audit log" section:
  - how a route declares and writes its action, and the closed list and the `"none"` list;
  - `runOutsideEffect`;
  - copying anchor files off the host (`docker compose cp api:/var/lib/humanagi/audit-anchors/ <dir>`, at least daily);
  - `pnpm audit:verify -- --anchors …` in dev, and the install steps of Technical Plan §8, with the exit codes;
  - when to run a full pass (it pauses anchoring).

##### 40. `docs/designs/F-05-audit-log.md` (Modify, during the build)

- **Type / Scope:** this design.
- **Proposed changes:** build notes per phase, as for F-02 and F-03.

### Verification Plan

- **Compilation/Build:** `pnpm typecheck`; `docker compose build api api-test` (with `--project-directory deploy/compose` and both Compose files).
- **Unit tests** (`pnpm test`): `entry.test.ts`, `hash.test.ts`, `verify.test.ts`, `config.test.ts`, `server.test.ts`.
- **Database tests** (`pnpm test:db`):
  - `audit-chain`, `audit-write`, `outside-effect`, `audit-coverage`, `audit-anchor`, `audit-verify`;
  - the modified `catalog`, `cross-tenant`, `fail-closed`, `functions` and `jobs` tests.
- **Static analysis and linting:**
  - `pnpm lint`, `pnpm check:docs`, `pnpm check:workspaces`;
  - `bash tools/check-migrations-forward-only.sh`, `pnpm check:audit-migrations`;
  - `uv run --no-project --with pytest pytest tools/`.
- **End-to-end** (dev stack):
  - `pnpm dev` is healthy;
  - one anchor interval (5 minutes) after `api` starts, its log shows `audit.anchor.run` and the volume holds an anchor file;
  - `pnpm audit:verify -- --anchors /var/lib/humanagi/audit-anchors/anchors-<today>.ndjson` exits 0;
  - `check-isolation.sh` still passes.
- **Negative checks** (each made once, removed, and recorded in the build notes):
  - a route declaring an unlisted action does not start;
  - a call of `audit_append` in a module outside `src/db/` fails lint;
  - `auditExempt` in a route module fails lint;
  - a migration touching `app.audit_events` without the marker fails the tools check;
  - an UPDATE on `audit_events` as `postgres` is refused by the trigger;
  - an edited row is reported with exit 1;
  - a direct INSERT as `humanagi_tenant_rw` is refused.
- **CI:** `node`, `repo-checks` and `compose-stack` (which runs `pnpm test:db`) pass.

### Unverified assumptions

- **PostgreSQL's jsonb text output stays stable within the 17.x line.** The vectors pin it; F-29's upgrade check would catch a change.
- **A failed reset leaves no trigger disabled.** `resetAudit` runs its `DISABLE`, TRUNCATE and `ENABLE ALWAYS` in one transaction, and DDL is transactional, so a failure rolls the disable back. Trigger DDL runs only in `resetAudit` and in the verifier tamper tests, and both re-enable the triggers in a `finally` within the same transaction. The catalog test, which checks `tgenabled = 'A'`, would catch a leftover only if it runs after such a test, so the build notes record the test order it was verified with.


## Build notes

**Phase 1 (the database and the tenant entry point), 2026-12-14.**

- **Beside the plan:**
  - The migration has two internal helpers the plan did not list, both with no grants:
    - `app.audit_field_v1(bytea)` encodes one hashed field (a null tag, or a length plus the bytes), which keeps `app.audit_bytes_v1` readable;
    - `app.audit_platform_insert(...)` is the platform append shared by `app.platform_audit_append` and `app.audit_open_tenant_chain`, so the second does not need the first's grant.
  - The catalog test lists both, beside the other internal functions.
  - `app.audit_open_tenant_chain` also has `lock_timeout = 5s`, because it locks the platform head.
  - The record-status functions raise P0001 with the hint `humanagi:audit-status` for their two refusals; the §9 table maps them to a 500 like the other audit hints.
  - All of plan item 6 is built now, including the runner and verifier methods; phase 3 tests them further.
  - `firstKeyword` has its own unit test file, `src/db/index.test.ts`.
- **Found:**
  - A checked-out `pg` client emits `error` when its connection is cut, and Node crashes without a listener. `db.tx` now attaches a no-op listener for the transaction's lifetime; the failing query still reports the error. The connection-kill test covers it.
  - node-postgres does not parse `name[]` arrays (the catalog test casts role names to `text[]`), and `text || "char"` is ambiguous (it casts `tgenabled` to text).
- **Hash vectors:**
  - The six vectors were built by an independent Python script from §2, and confirmed with `openssl`.
  - The database functions matched them before the SQL was trusted.
  - Each `details_text` is already in jsonb's normal form (checked against `::jsonb::text`).
- **Data step:** on the dev database the migration opened the platform chain (row 1) and a chain for each of the two existing tenants; every stored hash recomputes and every link holds.
- **Gate:**
  - `pnpm test:db`: 107 tests in 7 files (57 existing, 50 new);
  - `pnpm test`: the API has 59 unit tests;
  - lint, typecheck, the forward-only check, `check:docs` and `check:workspaces` pass.
- **Negative checks**, as tests:
  - an UPDATE, DELETE or TRUNCATE on `audit_events` as `postgres`, as the owner and in a replica session is refused by the triggers;
  - a direct INSERT as `humanagi_tenant_rw` is refused (42501);
  - a change without an entry is rolled back (`AuditMissing`).


**Phase 2 (the API around it), 2026-12-14.**

- **Route registry:** for state-changing methods only, a missing declaration, an action outside the closed list, and an unlisted `"none"` each stop startup. GET routes declare `"none"` freely. `ServerOptions.noAuditRoutes` passes the reviewed list; the unit tests pass their own for their POST test routes.
- **Problem mapping** (in the order of §9):
  - `CommitOutcomeUnknown` answers a 500 with "The change may or may not have been saved. Check before trying again." and no `Retry-After`;
  - a retryable database error, including a retryable cause behind `AuditWriteFailed`, answers a 503 with `Retry-After: 2`;
  - the other audit errors answer a 500, logged with `audit_error` and the class name.
- **OpenAPI:** `components.headers.RetryAfter` and `components.responses.ServiceUnavailable`.
- **Lint:** three non-overlapping objects (`src/**` except `src/db` and `src/audit`; `src/audit`; the API tests outside the allowed files), each repeating the colour rules. Negative check with throwaway files: the four expected errors appeared (audit SQL in a route module, in a template literal and in `src/audit`; `auditExempt` in a route module and in an unlisted test), and the two allowed uses passed (`auditExempt` in `src/audit`, audit SQL in a test).
- **Beside the plan:**
  - `runOutsideEffect` takes a logger as its last argument, because step 5 logs `audit.outcome.unrecorded`.
  - Retries wait 100 ms, then 200 ms, between outcome attempts.
  - A unique violation counts as "already recorded" only on the `audit_events_one_outcome` index.
- **Outside-effects tests:** a wrapper around `db.tx` makes chosen attempts fail, so the tests do not depend on timing: three failed outcome attempts; an acknowledgement lost after a commit, then a unique violation on the retry; and transaction 1 failing or ending with its outcome unknown.
- **Coverage test:**
  - The main pass finds no state-changing route in F-05, so `ROUTE_DRIVERS` is empty.
  - The fixture route, on a second server built only inside its own test, writes the declared action once (the check passes) and a different listed test action once (the check fails).
- **Gate:** `pnpm test:db` 114 tests in 9 files; the API's 66 unit tests; lint, typecheck, the forward-only check, `check:docs` and `check:workspaces` pass.


**Phase 3 (anchors and the verifier), 2026-12-14.**

- **Beside the plan:**
  - `src/audit/anchors.ts` (new) holds the anchor-line format, reading the last valid line, the torn-write-safe append, and line parsing. The runner and the verifier share it.
  - The anchor line also carries `next` (the last chain the run reached, where the next run's budget starts) and `last_success_at`.
  - `startAnchorRunner` takes a second argument, `schedule` (default `true`); the tests pass `false` and call `runOnce`.
  - The CLI's argument parser has its own unit test, `verify-cli.test.ts`.
  - `src/index.ts` holds the runner in a small object, so the shutdown handler, set up before the server listens, can stop it.
- **Found:**
  - `auditPage` selected `seq::text AS seq` and ordered by `seq`. In PostgreSQL, ORDER BY resolves to the output column first, so rows came back in text order (1, 10, 100, …, 2), giving a false `seq_gap` at row 2. The query now orders by `e.seq`. The catch-up and sweep tests found it.
  - **Sweep starvation:** with one chain wrapping to 0 as soon as it reached its head, a small chain stayed first in every run and a large one was never swept. The sweep now runs in cycles: a chain that reaches its head waits there until every chain has, and then all start again from row 1. A chain found broken is parked at its head until the next cycle. This refines §7's "a chain whose sweep reaches its head starts again from row 1".
  - **The tamper "unknown hash version" cannot be made in the database:** the table's `CHECK (hash_version = 1)` refuses it even with the triggers disabled. The unit test of `verifyRows` covers that reason instead.
- **Unit tests:** the TypeScript hash matches all six vectors. The `verifyRows` and `compareAnchors` tests cover every reason, and the batching at 1,000 per chain. Anchor files cover parsing, the newest file, torn last lines and newline repair. The API now has 96 unit tests.
- **Database tests:** `audit-anchor` (8) and `audit-verify` (11). Together with the earlier files, `pnpm test:db` is 133 tests in 11 files.
- **End to end on the dev stack:**
  - The image creates `/var/lib/humanagi/audit-anchors` owned by `node`; the named volume inherits it.
  - With `AUDIT_ANCHOR_INTERVAL_S=60` set for the check only, the first run came after 60 s: outcome `ok`, three chains, 5 rows verified in 41 ms. It wrote `anchors-2026-12-14.ndjson`, mode 0640.
  - `pnpm audit:verify -- --anchors …` reported every chain ok and exited 0.
  - `check-isolation.sh` still passes, and the API is back on the default 300 s.
- **Gate:** lint, typecheck, `pnpm test`, the forward-only check, `check:docs`, `check:workspaces` and the Compose configuration check pass.

**Phase 4 (checks and documents), 2026-12-14.**

- **Migrations check:**
  - `tools/check-audit-migrations.sh` compares the migration timestamps as text against `20261214000000`. It skips files without a numeric timestamp. A marker counts only when it has a reason after `audit-reviewed:`.
  - Five pytest tests: the real migrations, a clean later migration, an unmarked `CREATE OR REPLACE FUNCTION app.audit_append`, a marked line, and a marker without a reason.
  - CI's `repo-checks` runs the script after the forward-only check. The root script is `check:audit-migrations`.
  - **Negative check:** a copy of `db/migrations` plus a throwaway migration running `UPDATE app.audit_events …` without the marker failed with exit 1 and named the file and line. The copy was removed.
- **Documents:**
  - ADR-0035 is Accepted. The ADR index row and the reserved range now read "D-31 to D-34 and D-36".
  - Changed in both CLAUDE.md and the design document:
    - rule 16 and the Table 8 Audit row;
    - the AuditEvent data-model row, with new PlatformAuditEvent and AuditHead rows;
    - D-35 in §17 and in Table 24, where the decision count is now 33.
  - CLAUDE.md's reference list says ADR-0035 was written in F-05.
  - ADR-0037 has the dated note under its role table.
  - The backlog has the §11 lines for F-04, F-05, F-08, F-10, F-28, F-29, F-31, F-39 and F-40.
  - The design index row says the item is built; it becomes Done once CI is green.
  - `services/api/README.md` has the audit log guide.
- **Beside the plan:**
  - The Table 8 Audit row in the design document lacked "credential change" before this item; the §11 wording adds it.
  - The design document's NFR-14 row ("Append-only table with a hash chain") is unchanged.
  - F-05's backlog status stayed `building` until CI passed on the pushed branch (definition of done); CI was green on 2026-12-14 and the author marked it `done`.
- **Not done by Claude Code:** the claude.ai original of the Architecture Design Document still needs the same edits: the Table 8 Audit row, the AuditEvent, PlatformAuditEvent and AuditHead rows, the decision-log sentence and the D-35 row. Until then the next re-export would undo them.
- **Test order** (the unverified assumption on disabled triggers): `pnpm test:db` ran the files one at a time in this order: `catalog`, `audit-chain`, `audit-verify`, `audit-write`, `audit-anchor`, `cross-tenant`, `outside-effect`, `fail-closed`, `audit-coverage`, `functions`, `jobs`. Because `catalog` runs first, it does not see what later tests leave behind. After the full run, a query on the dev database showed all four audit triggers with `tgenabled = 'A'`.
- **Gate:**
  - Tests: `pnpm test:db` (133 tests in 11 files), `pnpm test`, and pytest on `tools/` (19 tests) pass.
  - Static checks: lint, typecheck, Prettier on the changed files, and Ruff on the new test pass.
  - Repository checks: `check:docs` (no drift), `check:workspaces`, the forward-only check and `check:audit-migrations` pass.

--------------------------------------------------------------------------------

*Drafted with EGM*

## Drift report (2026-12-16)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `9a1fe75`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Fixed in code:**
  - A skipped anchor run, or one that fails before reading the anchor file under the lock, now reads the last anchor line outside the lock, so its summary line carries `last_success_at` as §6 says. A new test in `test/db/audit-anchor.int.test.ts` covers the skipped case.
  - The replica-session trigger test now checks DELETE and TRUNCATE as well as UPDATE, as the Phase 1 build note states.

## Drift report (2026-12-17)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `fabee5f`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected:**
  - **The `robot` actor kind** came with F-07, not F-08. Its shape is `{ kind: "robot"; robotId }`: `db.tx` writes `app.actor_id` from `robotId` and refuses a non-UUID with `TenantContextMissing`. Enrollment's audit entries name the robot as actor.
  - **The transaction core has an `afterCommit(fn)` hook** on `Query`, for `db.tx` and `platformTx`. Callbacks run after a successful COMMIT, and their errors go to `onAfterCommitError` and are never thrown. Live events use it (F-09). The order of audit appends and the `AuditRef` sequence assignment are unchanged.

### Note from F-20a (2026-12-22)

pg-boss was replaced by job tables of our own ([ADR-0050](../adr/0050-job-queue-in-postgresql.md)). `withJobTenant` is deleted in F-20a's P2. A job still acts as the system: the Python entry point `humanagi_db` sets `actor_kind = 'system'` (ADR-0051). The anchor runner stays a timer in `api`. The text above is kept as built.

## Drift report (2026-12-28)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `ac22266`. The text above is kept as approved.

- **Accepted: transactions that write without an audit row, by a named exemption.** Since F-15a (`DRAFT_EXEMPT`, a draft's working copy) and F-16, a route may declare `"none"` and still write, when its transaction passes a fixed `auditExempt` reason defined in `services/api/src/db/`: F-16's plan request (`PLAN_REQUEST_EXEMPT`: a plan row is a short-lived proposal; F-17's route-version publish is audited) and the leg lookup's enqueue of a `routes.tables` job (`TABLES_ENQUEUE_EXEMPT`: derived data). The commit check still refuses any write without an audit row or a named exemption. The rule "`none` is for routes that write nothing" and the list of places allowed to pass `auditExempt` are wider in practice; F-16 TP §11 and ADR-0058 record the plan case, and `NO_AUDIT_ROUTES` keeps each route's reason.

## Drift report (2026-12-29)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `54c7cb0`. The text above is kept as approved.

- **Accepted: three more named exemptions (F-17a).** `VALIDITY_EXEMPT` (the route list, version and validity GETs that may store a derived validity answer), `DRAFT_EXEMPT` for a route draft's autosave and renewal (`PUT …/draft` and `POST …/draft/lease` are in `NO_AUDIT_ROUTES`), and `PUBLISH_EXEMPT` (a route publish that answers pending keeps its `routes.tables` enqueue; a published version is audited). The draft findings GET uses F-16's `TABLES_ENQUEUE_EXEMPT`. All are constants in `services/api/src/db/routes.ts`.
- **Accepted: a system audit row inside a person's request (F-17a TP §3, ADR-0059).** `app.route_validity_put` appends `routes.validity.flagged` as the system when it stores a `needs_replan` answer, then restores the request's actor settings, as `app.route_plan_sweep` does; the row keeps the request ID. `route-validity-put.int.test.ts` checks the restore.
