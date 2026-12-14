# F-05 Audit log

- **Author:** Dragan Stankovski
- **Status:** Draft (EGM review pending)
- **Date:** 2026-12-14
- **Backlog item:** F-05 (milestone M1; designed in the full workflow of CLAUDE.md §5.1: brainstorm, draft, multi-stage review)
- **Implements:** CLAUDE.md §2 rule 16 (every command, configuration change, credential change and support access goes to the append-only, hash-chained audit log); [Architecture Design Document](../architecture/architecture-design.md) Table 8 "Security controls" (the Audit row) and NFR-14 (tamper-evident audit log, at least 12 months); [ADR-0035](../adr/0035-audit-hash-chain.md) (reserved; written in this item).
- **Background:** [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md) (the "Audit chain (F-05)" findings and decision 16), and the F-05 brainstorm held with the author on 2026-12-14, whose decisions are recorded in this document.
- **References:** Rule numbers refer to [CLAUDE.md](../../CLAUDE.md) §2. "The tenant entry point" is `db.tx` in `services/api/src/db` (F-03, [ADR-0037](../adr/0037-database-roles-and-tenant-context.md)). Internal references read "Technical Plan §n".

--------------------------------------------------------------------------------

## Overview

F-05 gives the platform its audit log: a record of who changed what, which nobody can alter without it being detected. It delivers:

- **Two append-only tables in PostgreSQL:**
  - one for tenant events, with one hash chain per tenant;
  - one for platform events (tenants created, super-admin actions, anchors), with one platform chain.
- **A write path that cannot be skipped or forged:**
  - Every audited change writes its audit row in the same database transaction as the change, through a database function.
  - The function takes the next sequence number for the chain, computes the row's SHA-256 hash over the previous row's hash and a fixed byte layout, and inserts the row.
  - No application role may insert, update or delete audit rows directly.
  - If the audit row cannot be written, the change fails.
- **Chain anchors outside the database:**
  - About every 5 minutes, the API checks the rows added since the last anchor and records each chain's latest sequence number and hash in three places: a checkpoint row in the platform chain, a structured log line, and an anchor file.
  - The operator copies that file off the host.
  - A database owner who rewrites history cannot also change the copy.
- **A verifier:** a command that recomputes every chain from its first row and compares it with an anchor file, telling a break apart from a declared restore.
- **A coverage rule:**
  - Every state-changing API route writes an audit row, and a test proves it.
  - Changes to systems that a rollback cannot undo (Keycloak, robots) write an intent row before the call and an outcome row after it.

F-05 writes no audit row for a real user yet. The API has no state-changing route today, and the actor comes from the test database context until F-04 provides the person from the login token. Reading the audit log (an API or a console page) is a later item.

## Inherited decisions

| Decision | Permanent home | How F-05 uses it |
| --- | --- | --- |
| Every command, configuration change, credential change and support access goes to the append-only, hash-chained audit log | CLAUDE.md §2 rule 16; design document Table 8 "Security controls" (Audit row) | The scope of the log. Amended in this item to state that credential changes inside Keycloak are recorded by Keycloak's event store (RFC decision 16) |
| Tamper-evident audit log, kept at least 12 months | Design document NFR-14 | Rows are never deleted (author, 2026-12-14), and the audit tables are exempt from licence-tier retention |
| One chain per tenant plus a platform chain, cross-anchored when a tenant is created | [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md), "Audit chain (F-05)" and decision 16 | Two tables; the cross-anchor goes one way (Technical Plan §4) |
| Chain heads anchored outside the database from the start, in the structured log; signing anchors with the ADR-0027 signing key comes later | RFC decision 16; [ADR-0027](../adr/0027-per-install-robot-ca-and-platform-keys.md) | Anchors as a log line, a checkpoint row and an anchor file (Technical Plan §6); no signing in F-05 |
| Keycloak's own login and credential events are scoped out of the chain; Keycloak's event store is their record | RFC decision 16; [`docs/backlog.md`](../backlog.md) F-05 | Rule 16 and the design document are amended in this item's PR; F-04's realm script keeps Keycloak events for at least 12 months (a new F-04 backlog line) |
| Four database roles; tenant tables reachable only through the tenant entry point, which switches to `humanagi_tenant_rw` and sets the tenant per transaction; policies fail closed; no role has `BYPASSRLS` | [ADR-0037](../adr/0037-database-roles-and-tenant-context.md) (D-37) | The tenant audit table follows the same policy shape; writes go through a `SECURITY DEFINER` function instead of table grants; ADR-0037 gets a note for append-only tables |
| Every state-changing route declares `config.audit` (an action, or `"none"`), or the API refuses to start | `services/api/src/plugins/route-registry.ts` (F-03, for F-05) | The declared action drives the audit write (Technical Plan §5) |
| PostgreSQL 17 + TimescaleDB + PostGIS; tenant on every record, enforced by row-level security | [ADR-0009](../adr/0009-postgresql-timescaledb-postgis.md) (D-09), [ADR-0014](../adr/0014-multi-tenancy-row-level-security.md) (D-14) | Plain tables (no hypertable); hashing with the built-in `sha256(bytea)` |
| Errors as `application/problem+json` with a request ID | CLAUDE.md §5.3; `services/api/src/plugins/problem.ts` (F-03) | A failed audit write answers a retryable 503 problem (Technical Plan §8) |
| Logs are structured JSON, never secrets or personal data | CLAUDE.md §5.3 | The anchor log line and verifier output carry IDs, sequence numbers and hashes only |
| Stop is a software stop request, not an emergency stop | CLAUDE.md §2 rule 3 | A Stop request whose audit row cannot be written fails like any other command; the console's existing hint names the robot's E-stop |
| `humanagi restore` and `backup` in F-29; pg-boss installed in F-12 and run in F-20 | [`docs/backlog.md`](../backlog.md) F-12, F-20, F-29 | F-05 runs its anchor timer inside `api` (no job runner yet) and defines the restore event that F-29's `restore` writes |

## The Problem

Rule 16 promises an append-only, hash-chained audit log, and NFR-14 promises that it is tamper-evident for at least 12 months. Neither exists:

- **No log.** There is no audit table. F-03's route registry makes every state-changing route declare an audit action, but nothing writes a row, and nothing links a declared action to a written row.
- **Tamper evidence is harder than a hash column.**
  - A hash chain inside the database proves only that rows agree with each other. Anyone who can rewrite the table, such as the schema owner, a superuser or a migration run as `postgres`, can also recompute every hash after an edit.
  - Without a copy of the chain head held outside the database, a rewrite is undetectable.
  - In phase 1 there is no log store (Loki is phase 2), and Docker's log files rotate and are deleted when containers are recreated.
- **Concurrent writers.** Two transactions in the same tenant that both append must not take the same sequence number or link to the same previous row. The ordering must hold whatever code calls it.
- **Forgery from inside.** If application code may insert audit rows directly, it can insert any hash it likes. The hash must be computed by the database, from values the database checks.
- **Legitimate history rewrites.** A point-in-time restore (F-29) or a dev reset puts chain heads behind anchors already copied out. A verifier that cannot tell this from tampering raises an alarm after every restore, and people learn to ignore it.
- **Changes that cannot be rolled back.**
  - Writing the audit row in the same transaction as a database change makes the two succeed or fail together.
  - A Keycloak call (F-31, F-39) or a robot command (F-08) cannot be rolled back. If the call succeeds and the commit then fails, the change happened without a record.
- **Rows that outlive what they describe.** Audit rows are never deleted, but the people, grants and robots they name can be. Rows must stay meaningful without holding personal data that would have to be erased.
- **Fixed now, forever.** Rows are never rewritten, so the actor columns and the hashed byte layout chosen now must fit actors that arrive later: integration credentials (F-24), external workers (F-21), robots (F-08), support access (F-40) and the system itself.

Without F-05, F-04, F-31 and F-39 would have nowhere to write their audit entries, and F-08's commands would break rule 16 from their first release.

## Goals

1. **One append-only log with tenant and platform chains.**
   - A tenant table (`app.audit_events`) with one chain per tenant, under the F-03 row-level security policy.
   - A platform table (`app.platform_audit_events`) with one platform chain, with no `tenant_id`.
   - Neither can be updated or deleted by any role the platform logs in as. Triggers refuse UPDATE and DELETE even for the owner and a superuser.
2. **Writes that cannot be skipped, reordered or forged.**
   - Rows are written only through `SECURITY DEFINER` functions.
   - Each locks its chain's head row, takes the next gapless sequence number, computes the SHA-256 hash in the database over a byte layout fixed as hash version 1, and inserts the row.
   - Runtime roles have no INSERT, UPDATE, DELETE or TRUNCATE on the audit tables.
   - Order is defined by the sequence number, not the time.
3. **Every audited change is recorded with it, or not at all.**
   - Inside the tenant entry point, the audit row is the last write before commit, taken from the route's declared action.
   - If it cannot be written, the transaction rolls back. A lock timeout or a lost connection answers a retryable 503; a programming error answers a 500.
   - Changes to systems a rollback cannot undo write an intent row before the outside call and an outcome row after it.
4. **Coverage proven by tests.**
   - A test drives every state-changing route and fails if one commits without its audit row. A fixture route shows the test can fail.
   - `"none"` is allowed only from a reviewed list with a reason for each entry.
   - Action names come from a closed list.
5. **Rows that fit every later actor and outlive what they describe.**
   - Each row has the actor kind (person, support, integration, worker, robot, system), the actor ID, an optional "on behalf of", the request ID, the action, the target kind and ID, a short `reason`, and a `details` field of IDs and fixed values.
   - Rows hold no names, emails or IP addresses.
   - There are no foreign keys to the entities they name, so deleting or erasing those entities never breaks the log.
6. **Cross-anchoring at tenant creation.**
   - A platform row records the creation, and the tenant's first row links to that row's hash.
   - The platform head is always locked before a tenant head.
   - F-05 ships the function and its test; F-04 and F-39 call it when they create tenants.
7. **Anchors outside the database.**
   - About every 5 minutes, one runner in `api` checks the rows added since the last anchor.
   - It then writes each chain's latest sequence number and hash as a checkpoint row in the platform chain, a structured log line, and an anchor file. The operator copies the file off the host, as documented.
   - A status row per chain records the last verified position and state: ok, rolled back by restore, or broken at sequence N.
8. **A verifier that tells tampering from a restore.**
   - `pnpm audit:verify --anchors <file>` (later `humanagi audit verify`) recomputes every chain from its first row, one tenant at a time through the tenant entry point, and compares the heads with the anchor file.
   - It reports four outcomes: edited, deleted, reordered or forged rows; a truncated tail; a declared rollback by restore (its own state); or ok.
   - A shared test-vector file keeps the database hash function and the verifier's own hash code identical.
9. **Documents aligned.**
   - ADR-0035 is written.
   - Rule 16, the design document's Audit row and the backlog say the same scope, with the Keycloak carve-out.
   - The data-model tables list the new entities.
   - ADR-0037 gets a note for append-only tables.
   - F-04, F-29 and a later item gain backlog lines: Keycloak event expiry, the restore event, and reading the log.

## Non-Goals

- **Reading the audit log.** No API route and no console page. F-05 adds the backlog line for the item that owns it.
- **Notifications.** No email or in-app alert on a break; F-22 can alert from the status row.
- **Signed anchors.** Signing with the ADR-0027 signing key comes later.
- **Automatic off-host anchor copies.** Remote syslog, the customer's export destination (F-26), receipts in API responses, and robots as witnesses all come later, without a table change.
- **Importing Keycloak events** into the chain (RFC decision 16).
- **Retention, partitioning or archiving of audit rows.** Rows stay for the life of the install, and the expected volume (about 5 million rows per tenant per year) needs none.
- **Erasure tooling and crypto-shredding.** Rows hold no personal data, so erasing a person needs no change to the log.
- **A job runner.** F-12 installs pg-boss and F-20 runs jobs; until then the anchor runner is a timer in `api`.
- **Audit rows for any real feature.** F-04, F-31, F-39 and later items write their own rows through this mechanism.

## Open Questions

None is open: every decision is in the Technical Plan or under Alternatives Considered. The author decided these in the brainstorm on 2026-12-14:
- fail closed;
- rows never deleted, IDs only;
- about 10 writes per minute per tenant;
- reading the log comes later;
- anchors as checkpoint rows plus an anchor file;
- a restore event;
- a separate platform table;
- writes only through definer functions, plus triggers;
- an intent row, then an outcome row, for outside effects;
- the status kept per chain;
- receipts later;
- hard deletes allowed, with a hashed `details` field;
- a Stop request fails closed.

### Decided by later items

- **F-04:** which actor kinds its tokens produce (person, or support once F-40 exists), and that the realm script keeps Keycloak events for at least 12 months.
- **F-29:** where `humanagi audit verify` and `humanagi audit export-anchors` take and put anchor files on an install, and that `restore` calls `app.audit_record_restore()`.
- **The reading item** (backlog line added by F-05): who may read which rows, and how a row's IDs are shown with names.

## Critical User Journeys (CUJs)

### CUJ 1: An audited change is recorded with it

- **Given:** a site manager is signed in (F-04), and a later item adds a state-changing route that declares `audit: { action: "site.updated" }`.
- **When:** the site manager renames a site.
- **Then:**
  - in one transaction, the site row changes and `app.audit_events` gains one row: actor kind `person`, the person's ID, the request ID, action `site.updated`, target `site` and its ID, the old and new names left out (IDs and fixed values only), the next sequence number of the tenant's chain, and a hash linking it to the previous row;
  - if either write fails, neither is kept.

### CUJ 2: The audit write fails

- **Given:** the tenant's chain head is locked for longer than 5 seconds (for example by a hung transaction).
- **When:** an operator sends a command.
- **Then:**
  - the transaction rolls back, and the API answers `503` with problem type `urn:humanagi:problem:service-unavailable`, `Retry-After: 2` and the request ID;
  - nothing changed and nothing was sent;
  - for a Stop request, the console shows that the stop request was not sent, beside the existing hint to use the robot's E-stop.

### CUJ 3: An operator checks the log after a suspected break-in

- **Given:** someone with database-owner rights edited an old row and recomputed every later hash, and the operator holds an anchor file copied off the host the day before.
- **When:** the operator runs `pnpm audit:verify --anchors anchors-2026-12-13.ndjson`.
- **Then:**
  - the chains are internally consistent, but the head anchored the day before no longer matches the row at that sequence number;
  - the verifier prints the tenant, the sequence number and "anchored hash does not match", records state `broken` at that sequence in the chain's status, and exits with code 1.

### CUJ 4: A restore is not reported as tampering

- **Given:** the database is restored to 09:00 after a disk failure, and anchors up to 10:30 were copied off the host.
- **When:** `restore` (F-29) calls `app.audit_record_restore()`, and the operator runs the verifier with the 10:30 anchors.
- **Then:**
  - every chain carries an `audit.restored` row naming its head at the restored point;
  - anchors after that point are reported as "rolled back by restore", the chain's state is `rolled_back`, and the verifier exits with code 3, not 1;
  - anchors at or before the restored point must still match, or the chain is `broken`.

### CUJ 5: A tenant is created

- **Given:** the super admin creates a tenant (F-39, or `pnpm tenant:create` in F-04).
- **When:** the provisioning transaction calls `app.audit_open_tenant_chain(tenant_id)`.
- **Then:**
  - the platform chain gains `audit.tenant_chain.opened` with the tenant as target;
  - the tenant's chain starts at sequence 1 (`audit.chain.opened`), whose previous hash is that platform row's hash;
  - both commit with the tenant, or neither does.

### CUJ 6: A developer adds a route and forgets the audit

- **Given:** a new `POST` route.
- **When:** it has no `config.audit`, or declares `"none"` without an entry in the reviewed list, or declares an action that is not in the closed list.
- **Then:** the API refuses to start, naming the route.
- **And when:** it declares an action but commits without writing that row.
- **Then:** the coverage test fails for that route, and at run time the API logs `audit.coverage.missing` at error level.

### CUJ 7: An invitation calls Keycloak

- **Given:** a tenant admin invites a person (F-31), which needs a Keycloak call that a rollback cannot undo.
- **When:** the API handles the request.
- **Then:**
  - transaction 1 writes the membership and an audit row with stage `requested`, and commits;
  - the Keycloak call runs;
  - transaction 2 writes an audit row with the same action, stage `succeeded` or `failed`, and `correlates_seq` pointing at the first row;
  - if the process dies between the two, the `requested` row stays without an outcome, visible to whoever reads the log.

## Technical Plan (Architecture)

### Parts and how they connect

```text
 request ──► route (config.audit = action) ──► db.tx(ctx with actor) ─┐
                                                                      │  BEGIN; SET LOCAL ROLE tenant_rw; set tenant, person, request, actor
                                                  handler work (q.query, q.audit(entry) queues)
                                                                      │
                                    after the handler: SELECT app.audit_append(...) per queued entry
                                                                      │   locks app.audit_heads row (FOR UPDATE, lock_timeout 5 s)
                                                                      │   seq = head.seq + 1; hash = sha256(v1 bytes)
                                                                      │   INSERT app.audit_events; UPDATE head
                                                                    COMMIT  (or ROLLBACK: nothing kept)

 anchor runner (in api, every 5 min, one at a time by advisory lock)
   for each tenant (app.audit_tenant_ids()):  db.tx(system) → read rows after verified seq → verify in TypeScript
                                               → app.audit_record_check(seq, hash, state)
   platform chain: read, verify, then app.platform_audit_append('audit.anchor.recorded', digest of all heads)
   → log line per chain + summary;  → append one line to /var/lib/humanagi/audit-anchors/anchors-YYYY-MM-DD.ndjson

 pnpm audit:verify --anchors <file>  (inside the api container)
   every chain from sequence 1 → seq gapless, links, hashes, cross-anchor, head row = last row
   → compare with anchors (restore-aware) → status rows → exit 0 ok / 1 broken / 2 cannot run / 3 rolled back by restore
```

### 1. Tables

All in schema `app`, owned by `humanagi_owner`, created by one forward-only migration.

**`app.audit_events`** (tenant events; one chain per tenant):

| Column | Type | Rule |
| --- | --- | --- |
| `tenant_id` | uuid not null | The chain. No foreign key (Technical Plan §3) |
| `seq` | bigint not null | 1, 2, 3… per tenant, gapless. Primary key `(tenant_id, seq)` |
| `hash_version` | smallint not null | `1` |
| `recorded_at` | timestamptz not null | `clock_timestamp()` at append; informational, the order is `seq` |
| `actor_kind` | text not null | `person`, `support`, `integration`, `worker`, `robot`, `system` (a CHECK that a later item widens by migration) |
| `actor_id` | uuid | Null only for `system`, required otherwise (CHECK) |
| `on_behalf_of` | uuid | The record that authorised the actor: for `support`, the support-access grant (F-40); null in every other kind for hash version 1 |
| `request_id` | text not null | `app.request_id`; for a job, the job ID; 1–128 characters |
| `action` | text not null | `<area>.<object>.<verb>` in lower case (CHECK on the format); the closed list is in the API (§5) |
| `stage` | text not null | `done` (a one-step change), or `requested`, `succeeded`, `failed` (outside effects), or `accepted`, `rejected`, `completed` (robot answers) |
| `correlates_seq` | bigint | The `requested` row an outcome row answers; null otherwise |
| `target_kind` | text not null | For example `site`, `role_grant`, `robot`, `tenant` (format CHECK) |
| `target_id` | uuid | Null when the target has no ID |
| `reason` | text | At most 500 characters; what a person typed as the reason (support access, a reset after a critical error); never filled by code with names or addresses |
| `details` | jsonb not null default `'{}'` | A JSON object of IDs and fixed values only (for example `{"role": "operator", "site_id": "…"}`); at most 2,048 bytes as text (CHECK). The per-action shape is checked in the API |
| `prev_hash` | bytea not null | 32 bytes (CHECK) |
| `hash` | bytea not null | 32 bytes (CHECK) |

RLS enabled and forced, with the F-03 `tenant_isolation` policy for `humanagi_tenant_rw` and `humanagi_owner`. `humanagi_tenant_rw` gets SELECT only.

**`app.audit_heads`** (one row per tenant chain): `tenant_id` primary key, `seq`, `hash`, and the status columns:
- `verified_seq`, `verified_hash` and `verified_at`;
- `state` (`ok`, `rolled_back` or `broken`);
- `broken_at_seq`, and `broken_reason` (a fixed code).

Same RLS policy. No grants to any runtime role: only the definer functions read or change it.

**`app.platform_audit_events`** (the platform chain): the same columns without `tenant_id`; primary key `seq`. No RLS: it holds no tenant data, only IDs. `humanagi_api` and `humanagi_platform` get SELECT, for the verifier and the anchor runner.

**`app.platform_audit_head`**: a single row (`id boolean primary key check (id)`), with the same head and status columns. No grants.

**Append-only enforcement, in layers:**
- No runtime role has INSERT, UPDATE, DELETE or TRUNCATE on any of the four tables.
- A `BEFORE UPDATE OR DELETE` row trigger and a `BEFORE TRUNCATE` statement trigger on both event tables raise `audit rows are append-only` (P0001, hint `humanagi:audit-append-only`). Triggers fire for the owner and for a superuser, so they also stop a migration data step run as `postgres` (ADR-0037 T6).
- Head tables are changed only inside the definer functions.
- A superuser can still disable triggers or rewrite rows; that is what the anchors outside the database are for (§6).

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
4. The `hash_version` is not hashed: the version selects the layout.

**`details` is not re-encoded.** PostgreSQL stores jsonb in one normal form and prints it deterministically: keys sorted by length, then by bytes, with fixed spacing. The verifier hashes the text the database returns; it never builds JSON itself.

A PostgreSQL major upgrade that changed that printing would show as a break on every row with details. F-29's upgrade runs the verifier before and after, and a new hash version would then fix a canonical form. This is recorded in Risks.

**First rows:**
- The platform chain's row 1 links to 32 zero bytes.
- A tenant chain's row 1 links to the hash of the platform row that opened it (§4).

**One definition, two implementations.** The database function `app.audit_hash_v1(...)` computes the hash; the verifier recomputes it in TypeScript (`node:crypto`). `services/api/src/audit/hash-vectors.json` holds input rows and expected hashes (synthetic, under `fixtures/synthetic/`). Both implementations are tested against it, so neither can drift alone.

### 3. What a row may hold

- **IDs and fixed values only.**
  - Rows hold no names, emails, IP addresses or free text written by code.
  - `reason` holds only what a person typed as a reason; the API caps it at 500 characters, and the reading item shows it only to roles that may see it.
  - People are identified by `persons.id`, which is pseudonymous; erasing a person (removing their name and email from `persons`) leaves every audit row valid and still traceable to the same ID.
- **No foreign keys** from the audit tables to tenants, persons, grants, robots, credentials or workers. Deleting any of them never fails because of the log, and never changes it.
- **Self-describing rows.** A row keeps its meaning after its target is deleted, because `details` carries the IDs and fixed values the action needs. For example, revoking a grant records the role and the site ID. Each action's `details` shape is declared beside the action in the closed list (§5) and checked before the append.
- **Retention:**
  - The audit tables are exempt from licence-tier retention.
  - F-28's retention work must skip them; a backlog line says so.
  - Tenant offboarding is not defined in phase 1; until it is, a suspended tenant's chain stays.

### 4. Database functions

All are `SECURITY DEFINER`, owned by `humanagi_owner`, with `SET search_path = pg_catalog, app, pg_temp` and EXECUTE revoked from PUBLIC. Forced RLS still binds the owner, so tenant functions act only on `app.current_tenant()`.

| Function | Granted to | Does |
| --- | --- | --- |
| `app.audit_append(action, stage, correlates_seq, target_kind, target_id, reason, details)` → `(seq, hash)` | `humanagi_tenant_rw` | Reads the tenant, request ID and actor from the transaction settings (`app.tenant_id`, `app.request_id`, `app.actor_kind`, `app.actor_id`, `app.on_behalf_of`); raises `audit actor not set` (P0001, hint `humanagi:audit-actor`) when the actor is missing. With `SET lock_timeout = '5s'`, locks the tenant's head row `FOR UPDATE`. Raises `audit chain not opened` when there is none. Takes `seq + 1`, sets `recorded_at = clock_timestamp()`, computes the hash, inserts the row and moves the head |
| `app.platform_audit_append(...)` → `(seq, hash)` | `humanagi_api`, `humanagi_platform` | The same for the platform chain, with the actor passed as parameters (there is no tenant transaction). Creates the platform head and its row 1 (`audit.chain.opened`, actor `system`) if they do not exist |
| `app.audit_open_tenant_chain(tenant_id)` | `humanagi_platform` (provisioning, F-04/F-39), `humanagi_api` (anchor runner, tests) | Locks the platform head first; appends `audit.tenant_chain.opened` (target `tenant`) to the platform chain. Then, with `app.tenant_id` set to the new tenant for the rest of the function and restored afterwards, creates the tenant's head and its row 1 (`audit.chain.opened`, `details` holding the platform sequence number), linked to the platform row's hash. Refuses a tenant that already has a chain |
| `app.audit_record_check(verified_seq, verified_hash, state, broken_at_seq, broken_reason)` | `humanagi_tenant_rw` | Writes the status columns of the current tenant's head row. The verifier's only write besides anchors |
| `app.platform_audit_record_check(...)` | `humanagi_api` | The same for the platform head |
| `app.audit_tenant_ids()` → setof uuid | `humanagi_api` | Every tenant ID, for the anchor runner and the verifier. IDs only; tested to return nothing else |
| `app.audit_record_restore()` | `humanagi_platform` | Called by `restore` (F-29) after a database restore. For the platform chain, then each tenant chain, appends `audit.restored` with `details` holding the chain's head at the restored point (`seq`, `hash` as hex) and actor `system` |
| `app.audit_hash_v1(...)` → bytea | nobody (internal) | §2 |

**Lock order.**
- Only `app.audit_open_tenant_chain` and `app.audit_record_restore` lock two heads, and both lock the platform head first.
- A tenant transaction never appends to the platform chain, so there is no opposite order and no deadlock between audit writers.

**Existing tenants.** The F-05 migration opens a chain for every tenant that exists, in a `-- data step` after `RESET ROLE` (ADR-0037 T6), with actor `system`.

### 5. The write path in the API

- **Actors in the context.** `TenantContext` gains `actor`, one of:
  - `{ kind: "person", id }`, set by F-04 from the token;
  - `{ kind: "support", id, onBehalfOf }`, from F-40;
  - `{ kind: "integration" | "worker" | "robot", id }`, from F-24, F-21 and F-08;
  - `{ kind: "system" }`.

  `db.tx` sets the matching settings with `set_config(..., true)` beside the tenant and request ID. `withJobTenant` passes `{ kind: "system" }`, or the person who queued the job when the job records one.
- **Queue, then append last.** Inside the callback, `q.audit(entry)` checks the entry and queues it:
  - the action is in the closed list;
  - `details` matches the action's declared shape;
  - `reason` is at most 500 characters.

  After the callback returns, `db.tx` calls `app.audit_append` once per queued entry, in order, and then commits. The head lock is held only for those last statements. If an append fails, `db.tx` rolls back and throws `AuditWriteFailed` with the database error as its cause.
- **The closed list.** `services/api/src/audit/actions.ts` lists every action with its target kind, its allowed stages and its `details` shape (TypeBox). F-05 adds the audit system's own actions:
  - `audit.chain.opened`;
  - `audit.tenant_chain.opened`;
  - `audit.anchor.recorded`;
  - `audit.restored`.

  Later items add theirs. The route registry refuses a route whose declared action is not in the list.
- **`"none"` only from a reviewed list.** `services/api/src/audit/no-audit-routes.ts` lists each state-changing route allowed to declare `"none"`, with its reason. For example, a future logout route that changes nothing on the platform. The registry refuses any other `"none"`. F-05's list is empty.
- **Coverage at run time.** A request on a route with a declared action is marked when a transaction commits an entry with that action.
  - If the route answers 2xx without the mark, an `onResponse` hook logs `audit.coverage.missing` at error level (route, request ID).
  - This catches what tests missed, but cannot undo the commit; the tests are the guarantee.
- **Coverage in tests.** `services/api/test/db/audit-coverage.int.test.ts` lists every state-changing route from the registry. For each, it calls a driver from a per-route table, which every later item extends when it adds a route.
  - The driver checks that the transaction committed the declared action with the right target.
  - A route with no driver fails the test.
  - A fixture route that commits without its row, registered only in the test, proves the test can fail.
- **Writers outside routes.** CLI commands, jobs and robot-link and ingest handlers use the same `db.tx` with their own actor, and write their rows the same way. Each item that adds one adds its driver to the coverage test's non-route table.
- **Migrations write no audit rows.** The upgrade itself is recorded by F-29 (`platform.upgraded`).

### 6. Changes outside the database

Some effects cannot be rolled back:
- Keycloak calls (F-31, F-39, F-04 bootstrap);
- robot commands sent over Robot Link (F-08);
- webhooks and exports (F-25, F-26) when they change something outside.

They follow one rule, stated in this design and cited by those items:

1. **Transaction 1** writes the database change and an audit row with stage `requested`, then commits.
2. **The outside call runs** only after that commit.
3. **Transaction 2** writes an audit row with the same action, a closing stage, and `correlates_seq` set to the `requested` row:
   - `succeeded` or `failed` for a call;
   - `accepted`, `rejected` or `completed` for a robot's answer, which may come much later.
4. **If the process stops between steps 1 and 3,** the `requested` row stays alone. That is the truthful record: the change was attempted and its outcome is unknown. The reading item shows such rows as "outcome not recorded".

F-05 provides the stages and `correlates_seq`, and tests the rule with a fixture that calls a fake outside service.

### 7. Anchors

**Runner.**
- `services/api/src/audit/anchor-runner.ts` starts with the API and runs every 5 minutes (`AUDIT_ANCHOR_INTERVAL_S`, default 300).
- A run first takes a session advisory lock (`pg_try_advisory_lock` on a fixed key, through a new `db.withExclusiveRun` that borrows one pooled connection). If another process holds it, the run is skipped.
- On shutdown the runner stops scheduling and waits up to 10 s for a run in progress.

**A run:**
1. For each ID from `app.audit_tenant_ids()`, a `db.tx` with actor `system`:
   - read the head's status and the rows after `verified_seq`, 1,000 at a time;
   - verify them in TypeScript from `verified_hash` (§8);
   - call `app.audit_record_check`.

   A broken chain is recorded and the run continues.
2. The same for the platform chain.
3. Append `audit.anchor.recorded` to the platform chain. Its `details` hold the number of chains and `heads_sha256`: the SHA-256 of the sorted list of `(chain, seq, hash)`. That list does not fit the 2,048-byte limit for many tenants, so the row holds its digest and the file holds the list.
4. Write the anchor:
   - **Log:** one structured line per chain (`event: "audit.anchor"`, `chain`, `seq`, `hash` as hex, `state`), and one summary line (`event: "audit.anchor.run"`, the platform `seq` and `hash` after step 3, `heads_sha256`, rows verified, duration, outcome).
   - **File:** one JSON line appended to `anchors-YYYY-MM-DD.ndjson` (UTC date) in `AUDIT_ANCHOR_DIR` (default `/var/lib/humanagi/audit-anchors`, a named volume `audit-anchors` mounted into `api`). The line holds `at`, the platform `seq` and `hash`, and every tenant's `{ tenant_id, seq, hash }`. Files are about 3 MB a day at 100 tenants; the runner never deletes them.

**Why the latest copy is enough.**
- One trusted chain head proves every row before it, because each hash covers its predecessor.
- So the operator only has to keep recent anchor files off the host. Older files only narrow down when a change happened.
- The console and `humanagi` (F-29) will offer the copy. Until then the README documents `docker compose cp api:/var/lib/humanagi/audit-anchors/ <dir>`.

**What anchors do not catch.** Rows deleted from the tail since the last anchor copied off the host (up to about 5 minutes of rows, or longer if the copy is older) cannot be told apart from rows never written. Risks records this.

### 8. The verifier

`pnpm audit:verify [--anchors <file>…] [--tenant <id>]` runs `services/api/src/audit/verify-cli.ts` inside the `api` container:
- `docker compose exec api node --import tsx src/audit/verify-cli.ts …`;
- the database is reachable only inside the Docker network (rule 14);
- anchor files are read from a path inside the container, normally the `audit-anchors` volume, or a file the operator copied in.

F-29 wraps it as `humanagi audit verify`.

**For every chain** (the platform chain first, then each tenant through `db.tx` with actor `system`), reading 1,000 rows at a time:
1. `seq` runs 1, 2, 3… with no gap and no duplicate;
2. every `prev_hash` equals the previous row's `hash`;
3. every `hash` recomputes from the row (version 1 layout); an unknown `hash_version` is a break;
4. a tenant chain's row 1 links to a platform `audit.tenant_chain.opened` row for that tenant;
5. the head row's `seq` and `hash` equal the last row's.

**Against the anchors** (each chain's anchored `seq`/`hash` from the given files):
- If the row at that `seq` exists with that `hash`: ok.
- If the chain has an `audit.restored` row recorded after the anchor was taken, and the anchored `seq` is greater than the restored head named in it: **rolled back by restore**. That anchor is not compared; anchors at or below the restored head must still match.
- Otherwise, if the row is missing: **truncated**.
- Otherwise, if the hash differs: **anchored hash does not match**.

**Outcome:**
- One line per chain; status rows updated through the record-check functions.
- Exit code 0 when every chain is ok; 1 when any chain is broken; 2 when the check could not run (database unreachable, unreadable anchor file); 3 when nothing is broken but at least one chain was rolled back by a restore. A rollback stands out because it has its own exit code and state, so a faked restore row is visible to the operator.

The incremental check in the anchor runner is the same code, started from `verified_seq` and `verified_hash` and run without anchors.

### 9. When the audit write fails

`AuditWriteFailed` and the problem plugin:

| Cause (SQLSTATE) | Answer |
| --- | --- |
| `55P03` lock not available (the 5 s lock timeout), `40001`, `40P01`, connection lost (`08xxx`) | `503`, type `urn:humanagi:problem:service-unavailable`, title "Service unavailable" (the existing problem type), `Retry-After: 2`, request ID |
| `P0001` with hint `humanagi:audit-actor` or `audit chain not opened`, a CHECK violation (`23514`), anything else | `500`: a programming error, logged with the request ID |

The same mapping applies to the same SQLSTATEs raised anywhere in a tenant transaction, so a lock timeout is never a 500. The API does not retry the transaction itself, because the request may not be idempotent; the problem body tells the client it may retry. Idempotency keys for state-changing requests are not part of F-05.

### 10. Tests and checks

- **Catalog tests** (`services/api/test/db/catalog.int.test.ts`):
  - the four audit tables have the expected grants (SELECT only where listed, and no INSERT, UPDATE, DELETE or TRUNCATE for any runtime role);
  - both event tables have the append-only triggers, enabled;
  - every audit function is SECURITY DEFINER with a fixed `search_path`, has EXECUTE only for the listed roles, and is not executable by PUBLIC.

  The generic F-03 rule "tenant tables grant SELECT, INSERT, UPDATE, DELETE to `humanagi_tenant_rw`" gains an explicit append-only list.
- **Cross-tenant tests** (`cross-tenant.int.test.ts`): append-only tenant tables are expected to refuse UPDATE, DELETE and direct INSERT (42501) instead of returning zero rows, and are written through `app.audit_append` in their row builder. Reading another tenant's audit rows returns nothing, and `app.audit_append` under tenant A never touches tenant B's chain.
- **Chain tests** (`audit-chain.int.test.ts`):
  - concurrent appends from 20 transactions give gapless sequences;
  - a lock held past 5 s fails the second writer with `55P03`;
  - rollback leaves no row and no head change;
  - triggers refuse UPDATE, DELETE and TRUNCATE as owner and as superuser;
  - cross-anchor order;
  - existing tenants opened by the migration;
  - `app.audit_tenant_ids()` returns IDs only;
  - `app.audit_record_restore()` appends one row per chain.
- **Verifier tests** (`audit-verify.int.test.ts`), each setting up the change as superuser with triggers disabled:
  - an edited row;
  - a deleted middle row;
  - two rows swapped;
  - a forged hash (row and all later hashes recomputed: caught only by the anchor);
  - a truncated tail;
  - a declared restore (exit 3);
  - a faked restore row with earlier anchors that no longer match (exit 1);
  - an unknown hash version.
- **Hash vectors:** the database function and the TypeScript implementation both match `hash-vectors.json`.
- **Write-path unit tests:**
  - the queue;
  - `AuditWriteFailed` mapping;
  - the closed list and `details` shapes;
  - the registry refusing unknown actions and unlisted `"none"`.
- **Coverage test** (§5), with its failing fixture route.
- **Anchor runner tests:**
  - a run writes the checkpoint row, the log lines and the file line;
  - a second process skips while the first holds the lock;
  - shutdown waits for a run.
- **Test reset helper:** `resetTenantTables` runs its TRUNCATE with `SET LOCAL session_replication_role = replica` as superuser, so the TRUNCATE trigger does not fire. Fixtures that create tenants call `app.audit_open_tenant_chain`.
- **Repository check:** `tools/check-audit-migrations.sh` (run in CI with the forward-only check). Any migration after the F-05 migration that names an audit table or function fails, unless the line carries `-- audit-reviewed: <reason>`. This makes "audit rows are never migrated" testable. Adding a column under a new hash version, or widening the `actor_kind` CHECK, is a reviewed change, never a rewrite of rows.

### 11. Contract-first and documentation changes

- **No REST route and no protobuf change.** The new problem mapping uses the existing `service-unavailable` type, and `Retry-After` is documented in the OpenAPI components.
- **ADR-0035** is written from the template and moves from Reserved to Accepted, with D-35 added to CLAUDE.md §17 and the design document's decision log. ADR README row 0035 changes, and the "D-31 to D-36 reserved" sentence becomes "D-31 to D-34 and D-36".
- **Rule 16** (CLAUDE.md §2) and the design document's Table 8 Audit row get the same scope wording: every command, configuration change, credential change made through the platform, and support access. Credential changes made inside Keycloak (logins, password and authenticator changes) are recorded by Keycloak's event store, kept at least 12 months. The F-05 backlog entry is aligned.
- **Data-model tables** (CLAUDE.md §15 and the design document): the AuditEvent row becomes "chain (tenant), sequence, time, actor kind and ID, on behalf of, request ID, action, stage, target, reason, details, previous hash, hash, hash version". New rows: PlatformAuditEvent (Platform) and AuditHead (Tenant; head and verification status). The claude.ai original of the design document gets the same edits (CLAUDE.md, "The originals live in claude.ai").
- **ADR-0037:** a dated note. Append-only tables are tenant tables written only through definer functions; `humanagi_tenant_rw` has SELECT on them, not the full set.
- **Backlog lines:**
  - F-04: realm events kept at least 12 months; tokens produce the `person` actor.
  - F-29: `restore` calls `app.audit_record_restore()`; `humanagi audit verify` and `export-anchors`; the upgrade runs the verifier before and after.
  - F-28: retention skips the audit tables.
  - F-31, F-39, F-08: cite the outside-effects rule (§6).
  - F-10 (owns the StopButton and command bar): a 503 shows "Stop request not sent" with the E-stop hint.
  - A new line for reading the log, in M10 beside F-40 (support access needs it), owned by F-40 unless the author places it elsewhere.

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
- **Reason for rejection:** rejected by author: tenant chains plus a platform chain were decided in the M0/M1 brainstorm (RFC decision 16).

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
- **Reason for rejection:** rejected by author in the F-05 brainstorm: the log line stays, and a checkpoint row and an anchor file the operator copies off the host are added.

### Signing anchors now with the ADR-0027 signing key

- **Pros:** an edited anchor file would be detectable.
- **Cons:** the key is on the same host as the database, so whoever can rewrite the chain can usually sign a new anchor. Signing proves who signed, not that the host was honest.
- **Reason for rejection:** rejected by author for F-05: the protection comes from a copy off the host. Signing follows with ADR-0027's key-handling work.

### Object storage with Object Lock, RFC 3161 timestamping, a public transparency log, or a TPM

- **Pros:** an external or hardware witness.
- **Cons:**
  - Object Lock is a preview-grade RustFS feature (rule 10), on the same host.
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

## Risks & Mitigations

| Risk | Mitigation |
| --- | --- |
| A superuser rewrites the chain and every later hash | Detected by the anchors copied off the host (CUJ 3). Not prevented: rule 16 promises tamper evidence, not tamper-proofing |
| Rows deleted from the tail since the last copy off the host | Not detectable; limited by how often the operator copies anchor files. F-29's `export-anchors`, and later automatic copies (remote syslog, export destination), shorten the window |
| The anchor file volume is lost with the host | Only copies off the host count; the README and F-29 say so. A new install starts a new set of chains |
| A PostgreSQL major upgrade changes jsonb printing | F-29's upgrade runs the verifier before and after. A mismatch on rows with details means: fix the printing with a new hash version, never rewrite rows |
| A stuck transaction holds a tenant's head lock | The 5 s lock timeout fails other writers with a retryable 503; the API's `idle_in_transaction_session_timeout` (60 s) ends the stuck transaction |
| A faked `audit.restored` row hides a rollback | A rollback has its own state and exit code (3), so an operator sees it. Anchors before the restored point must still match |
| A later item forgets to audit a new route or writer | The registry refuses undeclared routes; the coverage test fails a route without a driver or without its row; the run-time hook logs what tests missed |
| Free text in `reason` carries personal data | Only text a person typed as a reason; 500 characters; the reading item shows it only to roles that may see it |
| The anchor runner competes with requests | One connection at a time, 1,000 rows per query, every 5 minutes. At the expected volume a run reads a few hundred rows |

## Non-Functional Requirements

- **Security & privacy:**
  - Rows hold IDs only. The verifier and runner print IDs, sequence numbers and hashes, never secrets.
  - No role gains `BYPASSRLS`. `humanagi_api` gains only the audit functions and SELECT on the platform audit table.
  - Rule 14 is unchanged: the verifier runs inside the Docker network.
- **Performance:**
  - At about 10 writes per minute per tenant, the head lock is held for a few milliseconds per transaction.
  - Expected volume is about 5 million rows per tenant per year, under 1 GB per year at 100 tenants. No partitioning.
  - F-08 re-estimates when robot commands arrive.
- **Rollout:**
  - One forward-only migration. Existing tenants' chains are opened in its data step.
  - Rolling back to an image without F-05 leaves changes in that window unaudited; F-29's upgrade notes say so.
- **Retention:** indefinite (NFR-14 asks for at least 12 months). The audit tables are excluded from tier retention.

### Additional Resources

- [CLAUDE.md](../../CLAUDE.md): §2 rules 3, 8, 14, 15, 16; §5.3; §15; §17.
- [Architecture Design Document](../architecture/architecture-design.md): Table 8 "Security controls", NFR-14, the data model.
- [`RFC-m1-identity-tenancy.md`](RFC-m1-identity-tenancy.md): "Audit chain (F-05)", decision 16.
- [ADR-0027](../adr/0027-per-install-robot-ca-and-platform-keys.md), [ADR-0035](../adr/0035-audit-hash-chain.md), [ADR-0037](../adr/0037-database-roles-and-tenant-context.md).
- [`F-03-tenancy-rls.md`](F-03-tenancy-rls.md): the tenant entry point, the route registry, the catalog and cross-tenant tests.

### Future Improvements

- **Witnesses off the host:**
  - signed anchors (ADR-0027 key);
  - automatic copies to remote syslog or the customer's export destination (F-26);
  - receipts in audited responses;
  - a periodic root of all chain heads sent to robots over the signed config path, so air-gapped sites have outside witnesses too.
- **Crypto-shredding**, if a future action needs personal details in its rows.
- **Idempotency keys** for state-changing requests, so a client can retry after a lost commit acknowledgement without doing the change twice.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

### Build order

1. **Phase 1, the database:**
   - the migration (tables, triggers, functions, the data step);
   - the hash vectors;
   - the catalog, cross-tenant, chain and function tests;
   - the test reset helper.
2. **Phase 2, the API write path:**
   - actors in the context;
   - `q.audit` and the append in `db.tx`;
   - the closed action list and the `"none"` list in the route registry;
   - `AuditWriteFailed` and the 503 mapping;
   - the coverage hook and test;
   - the outside-effects fixture.
3. **Phase 3, anchors and the verifier:**
   - the TypeScript chain verifier;
   - the anchor runner and its volume;
   - the CLI and root script;
   - the verifier tamper tests.
4. **Phase 4, checks and documents:**
   - `tools/check-audit-migrations.sh` in CI;
   - ADR-0035, rule 16, the design document (and its claude.ai original), the data-model rows, the ADR-0037 note, and the backlog lines;
   - the API README section.

Each phase ends with the full gate (`pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm test:db`, `pnpm check:docs`) and build notes in this design.

### Target Files to Create/Modify

#### Phase 1: the database

##### 1. `db/migrations/20261214000000_audit_log.sql` (Create)

- **Type / Scope:** forward-only migration (dbmate), run as `postgres` with `SET LOCAL ROLE humanagi_owner` (ADR-0037 T6).
- **Proposed changes:**
  - The four tables of Technical Plan §1, with their CHECKs, primary keys, RLS and policy on the two tenant tables, and SELECT grants (`humanagi_tenant_rw` on `audit_events`; `humanagi_api` and `humanagi_platform` on `platform_audit_events`).
  - The append-only trigger function and its triggers.
  - The functions of Technical Plan §4, each with `SECURITY DEFINER`, `SET search_path = pg_catalog, app, pg_temp`, EXECUTE revoked from PUBLIC and granted as listed; `app.audit_append` and `app.platform_audit_append` also with `SET lock_timeout = '5s'`.
  - `RESET ROLE`.
  - Then a `-- data step`: open the platform chain, and a chain for every existing tenant, with actor `system`.

##### 2. `services/api/src/audit/fixtures/synthetic/hash-vectors.json` (Create)

- **Type / Scope:** synthetic test data (CLAUDE.md §5.2), with its one-line header in a `"_comment"` field.
- **Proposed changes:** about 8 rows, each with the inputs and the expected hex hash:
  - nulls in every nullable field;
  - non-ASCII text;
  - details with nested keys;
  - the platform chain (null tenant);
  - row 1 of a tenant chain.

  Expected hashes are produced once by the database function and checked by hand against an independent byte dump, documented in the file's comment.

##### 3. `services/api/test/db/audit-chain.int.test.ts` (Create)

- **Type / Scope:** database integration tests (`pnpm test:db`).
- **Proposed changes:** Technical Plan §10, "Chain tests". The database function matches `hash-vectors.json`.

##### 4. `services/api/test/db/catalog.int.test.ts` (Modify)

- **Type / Scope:** catalog tests.
- **Proposed changes:**
  - an append-only list (`audit_events`, `audit_heads`) exempt from the full grant-set rule, with its own expected grants;
  - checks for the four tables, the triggers and every audit function (definer, `search_path`, EXECUTE grants, not PUBLIC);
  - `platform_audit_events` and `platform_audit_head` listed as platform tables.

##### 5. `services/api/test/db/cross-tenant.int.test.ts` (Modify)

- **Type / Scope:** cross-tenant tests.
- **Proposed changes:**
  - `audit_events` gets a row builder that writes through `app.audit_append`;
  - for append-only tables, UPDATE, DELETE and direct INSERT are expected to fail with 42501;
  - `audit_heads` is not readable by `humanagi_tenant_rw` (42501);
  - tenant A's append never changes tenant B's chain.

##### 6. `services/api/test/db/functions.int.test.ts` (Modify)

- **Type / Scope:** definer-function tests (ADR-0037 T2: each function has its own test).
- **Proposed changes:**
  - `app.audit_tenant_ids()` returns IDs only and only to `humanagi_api`;
  - `app.audit_open_tenant_chain` refuses a second open;
  - `app.audit_record_restore` is executable only by `humanagi_platform`;
  - every audit function refuses PUBLIC.

##### 7. `services/api/test/db/fixtures/synthetic/tenants.ts` (Modify)

- **Type / Scope:** test fixtures.
- **Proposed changes:**
  - `resetTenantTables` runs its TRUNCATE inside a transaction with `SET LOCAL session_replication_role = replica` (superuser), so the audit TRUNCATE trigger does not fire;
  - tenant creation calls `app.audit_open_tenant_chain` for each fixture tenant.

#### Phase 2: the API write path

##### 8. `services/api/src/audit/actions.ts` (Create)

- **Type / Scope:** TypeScript module.
- **Proposed changes:**
  - `AUDIT_ACTIONS`: a record from action name to `{ targetKind, stages, details }`, where `details` is a TypeBox object schema of IDs and fixed values;
  - F-05's own actions (Technical Plan §5);
  - `type AuditAction = keyof typeof AUDIT_ACTIONS`;
  - `isAuditAction(name)`.

##### 9. `services/api/src/audit/no-audit-routes.ts` (Create)

- **Type / Scope:** TypeScript module.
- **Proposed changes:** `NO_AUDIT_ROUTES: readonly { method, url, reason }[]`, empty in F-05, with a comment that each entry needs a reason a reviewer accepts.

##### 10. `services/api/src/audit/entry.ts` (Create)

- **Type / Scope:** TypeScript module.
- **Proposed changes:**
  - `AuditEntry` (`action`, `stage` default `done`, `correlatesSeq?`, `target: { kind, id? }`, `reason?`, `details?`);
  - `checkEntry(entry)`: the action is listed, the stage and target kind are allowed, `details` matches the schema and is at most 2,048 bytes as JSON, and `reason` is at most 500 characters;
  - `AuditEntryInvalid` (a programming error, so a 500).

##### 11. `services/api/src/db/index.ts` (Modify)

- **Type / Scope:** the tenant entry point.
- **Proposed changes:**
  - `TenantContext` gains `actor: Actor` (`person`, `support`, `integration`, `worker`, `robot` with `id`; `support` with `onBehalfOf`; `system`). `personId` stays for `app.current_grants()`.
  - `TX_CONTEXT` sets `app.actor_kind`, `app.actor_id` and `app.on_behalf_of`.
  - `Query` gains `audit(entry)`, which checks and queues the entry.
  - After `fn` returns, one `SELECT seq FROM app.audit_append(...)` per queued entry, then `COMMIT`. On a failed append, roll back and throw `AuditWriteFailed`.
  - `tx` accepts an optional `onAudited(actions)` callback, which the coverage hook uses, called after `COMMIT`.
  - New methods:
    - `platformAudit(actor, entry)`, a single `app.platform_audit_append` call;
    - `auditTenantIds()`;
    - `withExclusiveRun(key, fn)`, which takes a session advisory lock on one pooled connection and returns `null` when the lock is held elsewhere.

##### 12. `services/api/src/db/errors.ts` (Modify)

- **Type / Scope:** errors.
- **Proposed changes:**
  - `AuditWriteFailed` (with `cause`);
  - `isRetryableDbError(err)` for SQLSTATE `55P03`, `40001`, `40P01` and `08xxx`, and for the pool's connection errors.

##### 13. `services/api/src/db/jobs.ts` (Modify)

- **Type / Scope:** job helper.
- **Proposed changes:** `withJobTenant` passes `actor: { kind: "system" }`, or the person in `job.data.queued_by` when it is a UUID.

##### 14. `services/api/src/plugins/problem.ts` (Modify)

- **Type / Scope:** problem plugin.
- **Proposed changes:**
  - A retryable database error, or an `AuditWriteFailed` with a retryable cause, answers `service-unavailable` with `Retry-After: 2` and the detail "Try again in a moment.".
  - Any other `AuditWriteFailed`, and `AuditEntryInvalid`, answer `internal`, logged with `audit_write_failed: true`.

##### 15. `services/api/src/plugins/route-registry.ts` (Modify)

- **Type / Scope:** route registry.
- **Proposed changes:**
  - A declared action that is not in `AUDIT_ACTIONS` stops startup.
  - `"none"` on a route not in `NO_AUDIT_ROUTES` stops startup.
  - An `onResponse` hook logs `audit.coverage.missing` (method, URL, request ID) at error level when a route with a declared action answers 2xx and no committed transaction recorded that action. Requests carry the committed actions through a request decoration that `db.tx`'s `onAudited` fills.

##### 16. `services/api/src/plugins/route-registry.test.ts` (Create)

- **Type / Scope:** unit tests.
- **Proposed changes:**
  - unknown action refused;
  - unlisted `"none"` refused;
  - a listed `"none"` accepted;
  - the coverage hook logs for a 2xx without the action, and stays silent for a 4xx or with the action.

##### 17. `services/api/src/audit/entry.test.ts` (Create)

- **Type / Scope:** unit tests.
- **Proposed changes:** `checkEntry` for each rule; the `details` size limit; F-05's actions accept their declared shapes.

##### 18. `services/api/test/db/audit-write.int.test.ts` (Create)

- **Type / Scope:** database integration tests.
- **Proposed changes:**
  - `q.audit` entries are appended after `fn` and before `COMMIT`, in order, with consecutive sequence numbers;
  - an error in `fn` leaves no row;
  - a failed append rolls back the work;
  - a missing actor gives a 500-class error;
  - a lock held by another transaction gives `AuditWriteFailed` with a retryable cause after 5 s;
  - the actor columns match each `Actor` kind;
  - the outside-effects rule with a fake outside call: `requested`, then `succeeded` with `correlates_seq`, and a crash between the two leaves `requested` alone.

##### 19. `services/api/test/db/audit-coverage.int.test.ts` (Create)

- **Type / Scope:** coverage test (Technical Plan §5).
- **Proposed changes:**
  - builds the server with the real registry and a database;
  - iterates over every state-changing route in `listRoutes(app)`;
  - fails for a route with no driver in `services/api/test/db/support/audit-drivers.ts`;
  - for each driver, asserts the declared action was committed with the right target kind;
  - a fixture route that commits without its row makes a nested test fail (an expected failure).

##### 20. `services/api/test/db/support/audit-drivers.ts` (Create)

- **Type / Scope:** test support.
- **Proposed changes:**
  - `ROUTE_DRIVERS: Record<"METHOD url", (ctx) => Promise<void>>`, empty in F-05 apart from the fixture route;
  - `WRITER_DRIVERS` for non-route writers;
  - a comment telling later items to add theirs.

#### Phase 3: anchors and the verifier

##### 21. `services/api/src/audit/hash.ts` and `hash.test.ts` (Create)

- **Type / Scope:** TypeScript module and unit test.
- **Proposed changes:**
  - `hashV1(row, prevHash): Buffer`, implementing Technical Plan §2 with `node:crypto`;
  - the test matches every vector in `hash-vectors.json`.

##### 22. `services/api/src/audit/verify.ts` and `verify.test.ts` (Create)

- **Type / Scope:** TypeScript module and unit tests.
- **Proposed changes:**
  - `verifyRows(rows, from: { seq, hash })` checks sequence, links and hashes, and returns `{ ok, lastSeq, lastHash, broken?: { seq, reason } }`;
  - `compareAnchors(chainRows, anchors, restores)` applies the rules of Technical Plan §8;
  - the result codes are `ok`, `rolled_back`, `broken` with reasons `seq_gap`, `link_mismatch`, `hash_mismatch`, `unknown_hash_version`, `cross_anchor_missing`, `head_mismatch`, `truncated` and `anchor_mismatch`;
  - unit tests cover every reason with in-memory rows.

##### 23. `services/api/src/audit/chains.ts` (Create)

- **Type / Scope:** TypeScript module.
- **Proposed changes:** reads a chain 1,000 rows at a time through `db.tx` (actor `system`) or the platform SELECT; `checkChain(db, chain, { from, anchors })` runs `verifyRows` and `compareAnchors` and writes the status through the record-check functions. Shared by the runner and the CLI.

##### 24. `services/api/src/audit/anchor-runner.ts` (Create)

- **Type / Scope:** TypeScript module.
- **Proposed changes:**
  - `startAnchorRunner({ db, logger, intervalS, dir })` returns `{ stop(): Promise<void> }`;
  - a run follows Technical Plan §7 inside `db.withExclusiveRun("humanagi.audit.anchor")`;
  - the anchor file is written with `appendFile` to a UTC-dated name, creating the directory if missing; the file mode is `0640`.

##### 25. `services/api/src/audit/verify-cli.ts` (Create)

- **Type / Scope:** command-line entry point.
- **Proposed changes:**
  - parses `--anchors <file>` (repeatable) and `--tenant <id>`;
  - reads the configuration like the API does (`config.ts`);
  - runs `checkChain` for the platform chain and each tenant;
  - prints one line per chain and a summary;
  - exits 0, 1, 2 or 3 (Technical Plan §8).

##### 26. `services/api/src/config.ts` and `config.test.ts` (Modify)

- **Type / Scope:** configuration.
- **Proposed changes:**
  - `AUDIT_ANCHOR_INTERVAL_S` (default 300, at least 60);
  - `AUDIT_ANCHOR_DIR` (default `/var/lib/humanagi/audit-anchors`);
  - tests for the defaults and the bounds.

##### 27. `services/api/src/index.ts` (Modify)

- **Type / Scope:** process start-up.
- **Proposed changes:** start the anchor runner after the server listens; on shutdown, `await runner.stop()` before `db.close()`, within the existing shutdown timeout.

##### 28. `services/api/test/db/audit-verify.int.test.ts` and `audit-anchor.int.test.ts` (Create)

- **Type / Scope:** database integration tests.
- **Proposed changes:**
  - the verifier tamper cases of Technical Plan §10, each altering rows as superuser with `session_replication_role = replica`, and checking the CLI's exit code and its line;
  - the runner: a run writes the checkpoint row, two log lines and one file line (into a temporary directory);
  - a second concurrent run is skipped;
  - `stop()` waits for a run in progress.

##### 29. `services/api/Dockerfile` (Modify)

- **Type / Scope:** image.
- **Proposed changes:** in `runtime`, create `/var/lib/humanagi/audit-anchors` owned by `node` with mode `0750` before `USER node`, so the named volume starts with that owner.

##### 30. `deploy/compose/docker-compose.yml` (Modify)

- **Type / Scope:** Compose.
- **Proposed changes:**
  - `api` mounts the named volume `audit-anchors` at `/var/lib/humanagi/audit-anchors`;
  - `api` environment gains `AUDIT_ANCHOR_INTERVAL_S: ${AUDIT_ANCHOR_INTERVAL_S:-300}`;
  - the volume is declared under `volumes:`.

##### 31. `deploy/compose/.env.example` (Modify)

- **Type / Scope:** install configuration.
- **Proposed changes:** a commented `# AUDIT_ANCHOR_INTERVAL_S=300  (seconds between audit anchors; at least 60)`.

##### 32. `package.json` (root) (Modify)

- **Type / Scope:** scripts.
- **Proposed changes:** `"audit:verify": "docker compose --project-directory deploy/compose -f deploy/compose/docker-compose.yml -f deploy/compose/docker-compose.dev.yml exec api node --import tsx src/audit/verify-cli.ts"`. Arguments after `--` pass through.

#### Phase 4: checks and documents

##### 33. `tools/check-audit-migrations.sh` (Create) and `.github/workflows/ci.yml` (Modify)

- **Type / Scope:** repository check.
- **Proposed changes:**
  - The script fails when a migration newer than `20261214000000_audit_log.sql` contains `audit_events`, `audit_heads`, `platform_audit_events`, `platform_audit_head` or `audit_append` on a line without `-- audit-reviewed: <reason>`.
  - CI's `repo-checks` job runs it after the forward-only check.
  - A test in `tools/` uses two fixture migrations.

##### 34. `docs/adr/0035-audit-hash-chain.md` (Modify) and `docs/adr/README.md` (Modify)

- **Type / Scope:** ADR.
- **Proposed changes:**
  - ADR-0035 is written from `template.md`: context, the decision (Technical Plan §§1–8 in brief), the options considered (Alternatives), and consequences. Status Accepted.
  - In the README, row 0035 becomes Accepted, and the reserved-range sentence is updated.

##### 35. `CLAUDE.md` (Modify)

- **Type / Scope:** project instructions.
- **Proposed changes:**
  - rule 16 scope wording (Technical Plan §11);
  - §15 AuditEvent row and the new PlatformAuditEvent and AuditHead rows;
  - §17 adds D-35;
  - the "D-31 to D-36 reserved" sentences;
  - the reference list's ADR range note.

##### 36. `docs/architecture/architecture-design.md` (Modify), and its claude.ai original

- **Type / Scope:** Architecture Design Document.
- **Proposed changes:**
  - the Table 8 Audit row wording;
  - the data-model rows;
  - D-35 in the decision log;
  - the same edits in the claude.ai original (CLAUDE.md, "The originals live in claude.ai").

  `pnpm check:docs` must show no drift.

##### 37. `docs/adr/0037-database-roles-and-tenant-context.md` (Modify)

- **Type / Scope:** ADR note.
- **Proposed changes:** a dated note under the role table: append-only tenant tables are written only through `SECURITY DEFINER` functions, and `humanagi_tenant_rw` has SELECT on them, not the full set (F-05, ADR-0035).

##### 38. `docs/backlog.md` (Modify)

- **Type / Scope:** backlog.
- **Proposed changes:**
  - **F-05:** status (`designing`, `approved`, `building`, `done`) and scope wording aligned with rule 16.
  - **F-04:** realm events kept at least 12 months; tokens produce the `person` actor; `pnpm tenant:create` and the bootstrap call `app.audit_open_tenant_chain`.
  - **F-29:**
    - `restore` calls `app.audit_record_restore()`;
    - `humanagi audit verify` and `humanagi audit export-anchors`;
    - the upgrade runs the verifier before and after;
    - the upgrade notes cover rolling back past F-05.
  - **F-28:** retention skips the audit tables.
  - **F-31, F-39, F-08:** follow the outside-effects rule (F-05 Technical Plan §6).
  - **F-10:** a Stop answered 503 shows "Stop request not sent" with the E-stop hint.
  - **F-40:** reading the audit log (an API route and a console page for tenant admins, with the support-access entries).

##### 39. `docs/designs/README.md` (Modify)

- **Type / Scope:** design index.
- **Proposed changes:** add `F-05-audit-log.md`.

##### 40. `services/api/README.md` (Create)

- **Type / Scope:** workspace README.
- **Proposed changes:** a short API README with an "Audit log" section:
  - how a route declares and writes its action;
  - the closed list and the `"none"` list;
  - the outside-effects rule;
  - the anchor files and copying them off the host (`docker compose cp api:/var/lib/humanagi/audit-anchors/ <dir>`);
  - `pnpm audit:verify` and its exit codes.

##### 41. `docs/designs/F-05-audit-log.md` (Modify, during the build)

- **Type / Scope:** this design.
- **Proposed changes:** build notes per phase, as for F-02 and F-03.

### Verification Plan

- **Compilation/Build:** `pnpm typecheck`; `docker compose build api api-test`.
- **Unit tests** (`pnpm test`): `hash.test.ts`, `verify.test.ts`, `entry.test.ts`, `route-registry.test.ts`, `config.test.ts`.
- **Database tests** (`pnpm test:db`): `audit-chain`, `audit-write`, `audit-coverage`, `audit-verify`, `audit-anchor`, and the modified catalog, cross-tenant and function tests.
- **Static analysis and linting:** `pnpm lint`; `pnpm check:docs`; `pnpm check:workspaces`; `bash tools/check-migrations-forward-only.sh`; `bash tools/check-audit-migrations.sh`.
- **End-to-end** (dev stack):
  - `pnpm dev` is healthy;
  - after 5 minutes the `api` log shows `audit.anchor.run` and the volume holds an anchor file;
  - `pnpm audit:verify -- --anchors /var/lib/humanagi/audit-anchors/anchors-<today>.ndjson` exits 0;
  - `check-isolation.sh` still passes.
- **Negative checks** (each made once, removed, and recorded in the build notes):
  - a route declaring an unlisted action does not start;
  - a migration touching `audit_events` without the marker fails the tools check;
  - an UPDATE on `audit_events` as `postgres` is refused by the trigger;
  - an edited row is reported with exit 1;
  - a direct INSERT as `humanagi_tenant_rw` is refused.
- **CI:** `node`, `repo-checks` and `compose-stack` (which runs `pnpm test:db`) pass.

### Unverified assumptions

- **PostgreSQL's jsonb text output stays stable within the 17.x line.** The F-05 tests pin the vectors; F-29's upgrade check would catch a change.
- **`session_replication_role = replica` stops the audit triggers in the test reset helper.** This holds for triggers that are not `ENABLE ALWAYS`; the test reset is the first check.

--------------------------------------------------------------------------------

*Drafted with EGM*
