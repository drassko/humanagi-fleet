# @humanagi/api

The Fastify API (TypeScript): REST `/v1`, and later the WebSocket, the Worker API and the Data API `/data/v1`. Tenant data is reached only through `db.tx` in [`src/db`](src/db) (ADR-0037, [`docs/designs/F-03-tenancy-rls.md`](../../docs/designs/F-03-tenancy-rls.md)).

```bash
pnpm --filter @humanagi/api test       # unit tests
pnpm test:db                           # database tests, inside the Docker network (repository root)
pnpm --filter @humanagi/api typecheck
```

## Audit log

Every command, configuration change, credential change made through the platform, and support access goes to the append-only, hash-chained audit log (CLAUDE.md rule 16, [ADR-0035](../../docs/adr/0035-audit-hash-chain.md)). The design is [`docs/designs/F-05-audit-log.md`](../../docs/designs/F-05-audit-log.md).

### Declaring and writing an action

1. **Add the action to the closed list** in [`src/audit/actions.ts`](src/audit/actions.ts): its name (`<area>.<object>.<verb>`, lower case), its target kind, the stages it may be written with, and the TypeBox shape of its `details`. `details` holds IDs and fixed values only: never names, emails, IP addresses or free text written by code. A row must keep its meaning after its target is deleted, so put in `details` the IDs and values the action needs (for example the role and site ID of a revoked grant).
2. **Declare it on the route:** every state-changing route sets `config: { audit: "<action>" }`, or the API refuses to start. An action that is not in the closed list is refused too.
3. **Queue the entry inside the transaction:**

   ```ts
   await db.tx(ctx, async (q) => {
     await q.query("UPDATE app.sites SET name = $1 WHERE id = $2", [name, siteId]);
     q.audit({ action: "site.site.renamed" /* example; not in the list yet */, target: { kind: "site", id: siteId }, details: { site_id: siteId } });
   });
   ```

   `db.tx` appends the queued rows last, then commits. If the append fails, the change is rolled back: a lock timeout or a lost connection answers a retryable 503, a programming error a 500. A tenant transaction that wrote or locked a row without queuing an entry is rolled back with `AuditMissing`.
4. **Add a driver** for the route to [`test/db/support/audit-drivers.ts`](test/db/support/audit-drivers.ts). The coverage test fails for a state-changing route without one, or one that writes a different action from the one it declares.

`reason` holds only what a person typed as a reason, at most 500 characters. A field that collects it says "Don't include names or contact details": text in a written row can never be erased.

### The `"none"` list

A state-changing route that writes nothing to tenant tables (for example a logout) may declare `audit: "none"`, but only if it is listed with a reason in [`src/audit/no-audit-routes.ts`](src/audit/no-audit-routes.ts). The list is reviewed like code; a route that writes must audit, and the commit check refuses it otherwise.

`auditExempt` (the third argument of `db.tx`) is allowed only in `src/audit/` (status bookkeeping by the anchor runner and the verifier) and in test fixtures; lint refuses it anywhere else. Lint also keeps the audit SQL functions and `set_config('app.` out of every module outside `src/db/`.

### Changes outside the database

A Keycloak call or a robot command cannot be rolled back with the transaction. Use `runOutsideEffect` from [`src/audit/outside-effect.ts`](src/audit/outside-effect.ts):

```ts
const result = await runOutsideEffect((fn) => db.tx(ctx, fn), { action, target, details }, async (q) => { /* database change */ }, () => keycloak.call(), logger);
```

The first argument runs one transaction: `(fn) => db.tx(ctx, fn)` for a tenant change, or `(fn) => platformDb.platformTx(pctx, fn)` for a platform one (F-04). It commits the change with a `requested` row, makes the call only after that commit, then writes `succeeded` or `failed` pointing at the request. The outcome write is retried up to 3 times and never repeats the call; if it still fails, `audit.outcome.unrecorded` is logged and the call's own result is returned.

### Anchors: copy them off the host

About every 5 minutes (`AUDIT_ANCHOR_INTERVAL_S`, default 300, at least 60) the anchor runner checks the rows added since the last anchor and writes each chain's latest sequence number and hash as a structured log line (`audit.anchor`, `audit.anchor.run`) and as a line in `/var/lib/humanagi/audit-anchors/anchors-YYYY-MM-DD.ndjson` (UTC date), on the `audit-anchors` volume.

The files on the host prove nothing against someone who controls the host. Only copies taken off the host detect a rewrite, so **copy the folder off the host at least daily and keep every copy**, not only the latest. In the install's Compose folder:

```bash
docker compose cp api:/var/lib/humanagi/audit-anchors/ <dir>
```

F-29's `humanagi audit export-anchors` will replace this step. A failed, skipped or partial run is logged with `last_success_at`; watch for `audit.anchor.run` at error level.

### Running the verifier

The verifier recomputes every chain, compares it with the given anchor files, and records any break in the chain's status.

**In dev** (repository root; the path is inside the `api` container):

```bash
pnpm audit:verify -- --anchors /var/lib/humanagi/audit-anchors/anchors-<YYYY-MM-DD>.ndjson
```

**On an install**, in the install's Compose folder, with an anchor file kept off the host:

1. `docker compose cp anchors-2026-12-13.ndjson api:/tmp/anchors-2026-12-13.ndjson`
2. `docker compose exec api node --import tsx src/audit/verify-cli.ts --anchors /tmp/anchors-2026-12-13.ndjson`
3. Read the exit code and the line printed per chain.

`--anchors` may be repeated; every line of every file is compared. `--from-anchor <file>` starts each chain at the last line of a trusted file instead of row 1.

| Exit code | Meaning |
| --- | --- |
| 0 | Every chain is ok |
| 1 | A chain is broken: an edited, deleted, reordered or forged row, a truncated tail, an anchored hash that does not match, or a missing chain. Investigate; the state stays broken until F-29's `humanagi audit acknowledge` |
| 2 | The check could not run: database unreachable, no readable anchor file, or the anchor runner's lock not free within 10 minutes |

A database restore is reported as broken until F-29 teaches the verifier to recognise it.

**When to run a full pass.** A full pass reads every row from row 1, about 1 hour per 100 million rows, and holds the anchor runner's lock, so no anchors are written while it runs (the skipped runs are logged). Run it when a gap in anchoring is acceptable, for example in a maintenance window, or after a suspected break-in. Around upgrades, use `--from-anchor` with the latest copy held off the host.
