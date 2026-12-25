# ADR-0044: `packages/db`, the shared database entry point

- **Status:** Accepted
- **Date:** 2026-12-17
- **Decision log:** none of its own; refines D-37 and D-25 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Written in:** F-08 ([`docs/designs/F-08-robot-link.md`](../designs/F-08-robot-link.md), Technical Plan §3)
- **Amends:** ADR-0037 (where the one entry point lives), ADR-0025 (the repository layout)
- **Amended by:** [ADR-0051](0051-worker-database-access.md) (2026-12-22; see the note below); F-45 ([ADR-0052](0052-robot-state-changes.md), 2026-12-24; see the note below); F-46 (ADR-0052 note, `app.robot_events`, 2026-12-25; see the note below)

## Context

ADR-0037 makes tenant data reachable only through one entry point. That entry point:
- switches to the tenant role and sets the tenant for each transaction;
- checks that every write has an audit row;
- appends to the hash-chained audit log (ADR-0035).

It lives in `services/api/src/db`. ESLint allows the `pg` driver, the audit SQL and the `auditExempt` option only there. ADR-0037's "Revisit when" names the trigger: "a second TypeScript service needs tenant data (F-08, F-11): extract the `db` module into a shared package under its own ADR."

`robot-link` (F-08) is that service. It writes commands' state, robot presence and telemetry, and appends audit rows for robot answers. `ingest` (F-12) will follow.

`robot-link` also faces robots on customer sites. Its database rights must be narrower than `api`'s, so the tenant role cannot stay hard-coded.

## Decision

A new server-only workspace package, `packages/db` (`@humanagi/db`), holds the entry point. `services/api/src/db` keeps `api`'s own methods and builds on it.

**What moves, unchanged:**
- the tenant transaction (`tx`, `runAuditedTx`, `TX_CONTEXT`);
- the audit append and the actor setting;
- the audit entry check, the actions list and `runOutsideEffect`;
- the core error types and `isUuid`;
- `PgLiveBus`, with its constructor and its default of listening on every channel.

**What stays in `api`:**
- sessions, persons, settings, platform and provisioning methods;
- audit status and locks;
- `LockPoolBusy` and `isLastAdminError`;
- the anchor runner and the verifier;
- the `TX_PRELUDE` string the database tests run.

Every moved path in `services/api/src` stays as a one-line re-export, so no importer changes.

**The core API:**
- `createCoreDb(conn, options)` returns `CoreDb`: `tx`, `pool`, `poolConfig` and `close()`.
- The connection settings, the pool size, the `application_name` prefix and **the tenant role** are parameters. `api` passes `humanagi_tenant_rw`; `robot-link` passes its own `humanagi_robot_link_rw`.
- The package never exports a pool of its own.
- `openDedicatedClient(conn, options)` gives a service one connection outside its pool. `robot-link` uses it for its certificate list, so a busy pool cannot starve the list. Errors are wrapped in `DbError`, which keeps the SQLSTATE.

**Exempt writes are named, never passed in.**
- Robot telemetry and presence are written without an audit row, through two named methods in `src/robot-link.ts`, `writeTelemetry` and `writePresence`. Each passes one fixed reason internally.
- No caller can pass its own `auditExempt`.

**Lint:**
- `pg` may be imported in `packages/db/src/**`.
- `auditExempt` and the audit SQL literals are banned in `services/robot-link/**`, and in `packages/db/src/**` except `core.ts`, `audited-tx.ts` and `robot-link.ts`.
- `packages/db/src/audit/**` keeps the rule `services/api/src/audit/**` has today.
- `tools/check_live_events.py` allows NOTIFY and LISTEN in `packages/db/src/live-pg.ts`.

## Options considered

### Option A — A shared package with the tenant role as a parameter (chosen)

- **Pros:** one implementation of the transaction, audit and live-bus code for every service; `robot-link` gets its own narrow tenant role; the lint guards follow the code.
- **Cons:** a refactor of `api`'s database layer before F-08's own work; one more workspace package.

### Option B — Narrow SECURITY DEFINER functions for every `robot-link` write

- **Pros:** no refactor; a small, explicit surface.
- **Cons:**
  - a function for each write path: commands, answers, presence, telemetry, audit;
  - the audit chain and the live-bus publisher would need functions too.
- **Why rejected:** the function set would grow with every robot feature. The narrow tenant role gives the same containment with ordinary transactions. Definer functions are kept only for the cross-tenant reads and writes `robot-link` needs: the certificate list, the presence reset and due commands.

### Option C — A copy of the database code inside `robot-link`

- **Why rejected:** it breaks ADR-0037's single entry point and duplicates the audit-chain code.

## Consequences

**Positive**

- `robot-link` and later `ingest` use the same tested entry point.
- Each service switches to its own tenant role.

**Negative / costs we accept**

- `api`'s database layer is split across two places, joined by re-exports.
- Lint and the live-events check name a new path.

**Follow-up work**

- F-12 `ingest` uses the package with its own tenant role.

## Revisit when

- A third service needs tenant data, and the package's surface grows past what one ADR describes.
- Product phase 2 replaces LISTEN/NOTIFY with a broker (ADR-0011): the live bus moves behind the same interface.

## Note from F-12 (2026-12-19)

F-12 ([`docs/designs/F-12-upload-integrity.md`](../designs/F-12-upload-integrity.md), §8) adds `packages/db/src/ingest.ts`: `ingest`'s entry points, each one transaction under `humanagi_ingest_rw` and a named exempt write with the fixed reason "robot uploads (F-12)". The file joins the files allowed to use `auditExempt`. Entry points that publish take a `LiveBus` and call `publish(event, tx)`.

## Amended by ADR-0051 (2026-12-22)

F-20a adds two things ([ADR-0051](0051-worker-database-access.md)):

- **`enqueue`.** `@humanagi/db` exports `enqueue(q, queue, data, options)`, which adds a job through the caller's open transaction by calling `app.job_enqueue` (ADR-0050). It also exports `isStaleLeaseError`.
- **A Python twin.** `packages/db/python` (`humanagi_db`) is the Python twin of this package. It sends the same opening, context and append statements, and a contract test keeps them in step. It differs on purpose in one place: its audit check also counts audit rows written inside the database, through `app.audit_head_seq`.

The list of audit actions stays in `actions.ts`. A generated `actions.json` carries the action names, target kinds and stages for Python's contract test.

## Note from F-45 (2026-12-24)

F-45 ([ADR-0052](0052-robot-state-changes.md)) adds `recordStateChange` to `src/robot-link.ts`: a third named unaudited write for `robot-link`, after `writeTelemetry` and `writePresence`. It passes the same fixed reason, "robot telemetry and presence", which covers state changes as presence history.

## Note from F-46 (2026-12-25)

F-46 adds `recordEvent` to `src/robot-link.ts`: a fourth named unaudited write for `robot-link`, after `writeTelemetry`, `writePresence` and `recordStateChange`. It passes the same fixed reason, "robot telemetry and presence", which covers events as robot telemetry.

## References

- [ADR-0037](0037-database-roles-and-tenant-context.md), "Revisit when"
- [ADR-0035](0035-audit-hash-chain.md)
- F-08 design, Technical Plan §3 and §4
