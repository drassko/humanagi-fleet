# @humanagi/api

The Fastify API (TypeScript): REST `/v1`, and later the WebSocket, the Worker API and the Data API `/data/v1`. Tenant data is reached only through `db.tx`, built in [`src/db`](src/db) on the shared entry point in [`@humanagi/db`](../../packages/db) (ADR-0037, [ADR-0044](../../docs/adr/0044-shared-database-package.md), [`docs/designs/F-03-tenancy-rls.md`](../../docs/designs/F-03-tenancy-rls.md)). The moved files in `src/db` and `src/audit` re-export the package.

```bash
pnpm --filter @humanagi/api test       # unit tests
pnpm test:db                           # database tests, inside the Docker network (repository root)
pnpm --filter @humanagi/api typecheck
```

## Sign-in and sessions

The API is the console's OIDC client (backend-for-frontend, [ADR-0039](../../docs/adr/0039-console-session-backend-for-frontend.md)); the design is [`docs/designs/F-04-keycloak-login.md`](../../docs/designs/F-04-keycloak-login.md). The code is in [`src/auth`](src/auth).

- **Every route declares `auth`** beside `audit`, or the API refuses to start:
  - `"public"`: no session (health, the sign-in routes);
  - `{ authority: "any" }`: any session (`/v1/me`);
  - `{ authority: "platform", mfa: true }`: platform routes; `mfa: true` is required;
  - `{ authority: "tenant", capability?: { name, level: "tenant" | "site", siteParam? }, mfa?: true }`: tenant routes. A capability that only a tenant admin holds at that level (`ADMIN_ONLY_CAPABILITIES` in `@humanagi/shared/access`) requires `mfa: true` ([ADR-0032](../../docs/adr/0032-mfa-step-up-for-admin-roles.md)).
- **The principal:** `request.principal` holds the person, the authority, the tenant and its alias, and the second factor's time.
- **Tenant handlers start with `request.tenantTx((q, grants) => …)`.** It opens `db.tx` with the person as the actor, reads the grants under row-level security, and checks the route's capability (403 `forbidden`). A capability route that answers without calling it is turned into a 500.
- **Refusals** are problem types:
  - 401 `unauthenticated`;
  - 403 `wrong-authority`, `step-up-required`, `cross-site` and `forbidden`;
  - 409 `session-changed`.
- **State-changing requests** need `Sec-Fetch-Site: same-origin` (or a matching `Origin`), a JSON body or none, and the tab's `X-HF-Context` header.
- **Strict bodies:** a schema with `additionalProperties: false` refuses unknown properties; they are not silently dropped.
- **Unit tests** use the in-memory fakes in [`src/testing/fakes.ts`](src/testing/fakes.ts).
- **Integration tests** build sessions from real Keycloak tokens with [`test/support/sessions.ts`](test/support/sessions.ts): it creates Keycloak users, gets tokens from `humanagi-test` (direct grants, dev and CI only) and calls the same `sessionFromTokens` the callback uses; `stepUpAt` sets the second factor by a direct UPDATE. `pnpm test:db` therefore needs the stack from `pnpm dev` running.
- **The contract:** [`openapi/v1.json`](openapi/v1.json) is the committed OpenAPI document. After a deliberate change, run `pnpm --filter @humanagi/api openapi:update` and review the diff; CI's `oasdiff breaking` compares it with `main`'s (rule 18).
- **The Keycloak realm** is applied by the realm script ([ADR-0036](../../docs/adr/0036-keycloak-realm-provisioning-script.md)) on every `pnpm dev`. Changes made in Keycloak's admin console to objects the script owns are overwritten on its next run.

## Bootstrap

Tenants and their first admins are created from the command line or, by a super admin, from the console's Tenants page (F-39, below); further people are invited from the console (below) ([ADR-0034](../../docs/adr/0034-tenant-provisioning-keycloak-postgresql.md)). The commands run in the one-shot `provision` container, which alone holds the provisioning secrets:

```bash
pnpm platform:create-super-admin --email ana@example.test --first-name Ana --last-name Admin
pnpm tenant:create --name "Plant A" --alias plant-a \
  --admin-email tara@plant-a.example.test --admin-first-name Tara --admin-last-name Admin \
  --email-domains plant-a.example.test
pnpm tenant:set-email-domains --alias plant-a --email-domains plant-a.example.test,plant-a.example
pnpm person:reset-credentials --email tara@plant-a.example.test
```

- Each prints a sign-in link and a one-time code once, on the terminal only (`--json` for scripts). Send the code separately from the link. The code works for `AUTH_CODE_TTL_S` (72 hours by default); the first sign-in sets a password and an authenticator.
- `tenant:create` resumes from its first missing step when run again, and prints a new code; the tenant cannot be signed in to until its last step. The first admin is invited for 7 days, like any tenant admin; their first sign-in activates the membership.
- `person:reset-credentials` ends every session of the person, replaces the password and the authenticator, clears a lockout, and prints a new code. Use it for a lost authenticator, an expired code, or a person who must lose access now.
- **Keep at least two super admins.** Only a super admin can create tenants, and a lost authenticator is recovered by running `person:reset-credentials` on the host.
- `tenant:create` requires the tenant's email domains: new accounts can be invited only within them. List only domains the customer owns (`deploy/humanagi-cli/README.md`). An admin who already has an account is invited without a code. It refuses `tenant-exists`, `domains-differ` and `domain-taken` (a domain belongs to one tenant).
- Exit codes: 0 done, 1 refused (the message says what to do), 2 could not run.

## Tenants from the console (F-39)

Design: [`docs/designs/F-39-super-admin-create-tenant.md`](../../docs/designs/F-39-super-admin-create-tenant.md); [ADR-0040](../../docs/adr/0040-console-tenant-provisioning.md).

- **Routes** (`src/routes/platform-tenants.ts`), platform sessions with a fresh second factor: `GET /v1/platform/tenants`, `POST /v1/platform/tenants`, and `POST /v1/platform/tenants/:tenantId/admins` (the first admin's re-invite, only while nobody has signed in). The two POST routes share a limit of 20 an hour per super admin, and declare `audit: "none"`: the broker writes the audit rows.
- **The broker's database login.** `provision-broker` runs the provisioning service as `humanagi_provisioner` (`PROVISIONER_DB_PASSWORD`). That login reaches only the `app.prov_*` functions, the audit wrapper and `app.upsert_person`. Its verbs are `tenant.list`, `tenant.create` and `tenant.invite_admin`. Each takes `api`'s request ID as `X-Request-Id`, which becomes the audit request ID.
- **Errors.** Refusals carry a stable code, which `api` maps to a problem type. The broker unreachable, or its lock pool full, answers 503 `provisioning-unavailable`. `api` gives up after 30 s with 504 `provisioning-timeout`; the broker may still finish, so the console refreshes the list and offers the re-invite.
- **New problem types:** `alias-taken`, `tenant-exists`, `domains-differ`, `domain-taken`, `tenant-has-admins`, `tenant-not-active`, `provisioning-in-progress` (409); `provisioning-unavailable` (503); `provisioning-timeout` (504).

## Users, roles and sites (F-31)

Design: [`docs/designs/F-31-users-roles-sites.md`](../../docs/designs/F-31-users-roles-sites.md); ADR-0033 (invitations), ADR-0034's amendment (the broker).

- **Routes:** `/v1/sites`, `/v1/people`, `/v1/sites/:siteId/people`, grants at both levels, `suspend`, `reactivate`, `DELETE /v1/people/:personId` (remove or cancel), `/v1/invitations` and `/v1/sites/:siteId/invitations` with their `reissue`. Tenant-level actions need the second factor; site routes cover operator, analyst and viewer on one named site.
- **The provisioning broker** (`provision-broker`, `src/provision/broker.ts`) holds the Keycloak provisioning secret; `api` calls it over mutual TLS with `certs/api/client.pem` (`PROVISION_BROKER_URL`). Integration tests use `inProcessBroker` instead.
- **Invitations** run under an email lock (tried, never waited for, on a separate pool of `INVITATION_LOCK_CONNECTIONS`), call the broker through `runOutsideEffect` with its `refused` and `complete` hooks, and return a code only for an unused account owned by the tenant. The answer is `Cache-Control: no-store`; the code is never logged.
- **Sign-in** activates an `invited` membership when it creates the session, and refuses `invitation_expired` after `invited_until`.
- **The last active tenant admin** is a database rule (a deferred trigger); the API maps it to 409 `last-admin`.
- **The repair step** (`src/users/repair.ts`) runs every `USERS_REPAIR_INTERVAL_H` hours: it voids expired codes, deletes invitations 30 days after expiry, and removes leftover accounts and organization members. Its per-tenant counts in the log are the operator's signal for leftovers it could not remove.
- **New problem types:** `last-admin`, `site-in-use`, `name-taken`, `already-member`, `member-suspended`, `pending-elsewhere`, `invitation-limit`, `invitation-in-progress` (409); `invite-needs-admin`, `email-domain-not-allowed`, `not-on-self` (403).

## Live events (F-09)

Live events tell the console that something changed; the console then fetches the data over REST. They carry IDs only (ADR-0011) and are best-effort: the console reloads a site's data whenever its subscription is (re)established, so nothing depends on an event arriving.

**Publishing.** Every service publishes and subscribes through the `LiveBus` interface (`@humanagi/shared/live`); `tools/check_live_events.py` (CI, `pnpm check:live`) keeps `NOTIFY` and `LISTEN` out of every file but `packages/db/src/live-pg.ts` (re-exported by `src/db/live-pg.ts`).

- Publish inside the data change's own transaction (`bus.publish(event, q)`): the event is sent only if the transaction commits, and only if its `tenantId` is the transaction's tenant (`LiveTenantMismatch` otherwise).
- Identical events in one transaction may arrive once; order holds only within one transaction or one publisher.
- The payload's JSON Schema and channels, for publishers in other languages, are in `packages/shared/src/live/schema/live-event.schema.json`.
- A phase 2 broker replacing LISTEN/NOTIFY must keep commit-gated delivery with an outbox table, and keep the tenant check at publish. `liveBusContract` is the suite it must pass.

**`GET /v1/live`** (WebSocket, through Nginx's `location = /v1/live`):

1. **Before the upgrade:** `Origin` must be the console's origin, and `Sec-Fetch-Site`, when sent, `same-origin`; otherwise 403 `cross-site`.
2. **After the upgrade:** the session cookie, a tenant session, the query value `context=tenant:<id>` (the tab's `X-HF-Context`), and at most 8 sockets per session. Then the server sends `{"type":"ready"}`.
3. **Client messages:** `{"op":"subscribe","site":"<uuid>"}` and `{"op":"unsubscribe","site":"<uuid>"}`, at most 4 KiB each. A subscribe needs `fleet.view` at that site and a site of the tenant; the answer is `subscribed`, or `refused` with reason `forbidden`, `limit` (50 sites per socket) or `cancelled` (an `unsubscribe` arrived while that site's check ran; nothing to report). One subscribe check runs at a time; more than 10 waiting messages close the socket.
4. **Server messages:** the events themselves, and `resync` (events may have been lost: reload every watched site) and `revoked` (a grant was withdrawn).
5. **Re-check every 30 s:** the session checks of step 2 and the grants. Logout, a sign-in that replaces the session, and a member's suspension or removal close the sockets at once.

| Close code | Meaning | The console |
| --- | --- | --- |
| 1001 | Server shutting down | Reconnects |
| 1011 | Server error: an upgrade, subscribe check or re-check failed | Reconnects and reloads |
| 4008 | Over 1 MiB of unsent output | Reconnects and reloads |
| 4400 | Malformed message, or too many waiting | Stops |
| 4401 | No session, or it ended | Asks `/v1/me`: signed out, or reloads |
| 4403 | Not a tenant session | Stops |
| 4409 | `context` does not match the session | Reloads the page |
| 4429 | Too many sockets for the session | Retries every 30 s |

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

`auditExempt` (the third argument of `db.tx`) is allowed only in `src/audit/` (status bookkeeping by the anchor runner and the verifier), in test fixtures, and in `@humanagi/db`'s named methods for robot telemetry and presence (ADR-0044); lint refuses it anywhere else, including in `services/robot-link`. Lint also keeps the audit SQL functions and `set_config('app.` out of every module outside `src/db/` and the package's `core.ts` and `audited-tx.ts`.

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
