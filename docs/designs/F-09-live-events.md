# F-09 Live events and WebSocket

*   **Author:** Dragan Stankovski
*   **Status:** Approved (2026-12-16); done (CI green, 0522d6a)
*   **Backlog item:** F-09 (Lite), [`docs/backlog.md`](../backlog.md), milestone M2
*   **Amended by F-08 (2026-12-17):** `robot.pose` carries a pose and goes to its own channel, `hf_live_pose`, by an explicit override; every other event stays IDs-only ([ADR-0011 amendment](../adr/0011-live-events-listen-notify.md), [F-08 §9](F-08-robot-link.md)). The LISTEN/NOTIFY bus moves to `packages/db/src/live-pg.ts` ([ADR-0044](../adr/0044-shared-database-package.md)).
*   **Amended by F-10 (2026-12-18):** `api` does not listen on `hf_live_pose` until F-14 ([ADR-0011 amendment](../adr/0011-live-events-listen-notify.md)); the registry callback receives the whole event; `LiveClient` reports its status (`onStatus`) and site reloads (`onSiteReload`) ([F-10](F-10-fleet-dashboard.md), Technical Plan §4).
*   **Record:** the approved EGM Lite checklist (CLAUDE.md §5.1 step 4), after three spec review rounds and four diff review rounds.

> **BLUF:** F-09 ships the internal live-event interface, with in-memory and LISTEN/NOTIFY implementations that pass one shared test suite, including commit-gated delivery. It adds an authenticated WebSocket endpoint `GET /v1/live` that filters every event by tenant and site and tells the console why it closed. It adds a console client that reloads a site's data once its subscription is in place. No real events are published yet: `test.ping` is the only event type, and F-08 adds robot events. Updated after spec review rounds 1 (13 findings), 2 (11) and 3 (10), all accepted.

---

**Backlog item:** F-09 (Lite), `docs/backlog.md`, milestone M2. Implements: System architecture (live events); D-11; ADR-0011 (LISTEN/NOTIFY now, broker in phase 2); ADR-0039 (the session cookie authenticates the console). Depends on F-03 and F-04 (both done). Inputs: none.

**Acceptance (from the backlog):**
- LISTEN/NOTIFY behind one internal publisher interface; WebSocket subscriptions filtered by tenant and site; the console reloads state on reconnect.
- The publisher interface is the only way services publish or subscribe; tests run the same suite against an in-memory implementation, proving the phase 2 broker can replace LISTEN/NOTIFY without changing callers (rule 19, D-11).

**Review baseline:** commit `c0593cd` on `develop`, recorded at `exec` (2026-12-16). Clean working tree; only git-ignored EGM files at the root.

## Decisions

- **Channel layout (A1, `egm_lite_alternatives.md`):**
  - One fixed PostgreSQL channel per event family: `hf_live_robot`, `hf_live_mission`, `hf_live_guide`, `hf_live_alarm`, `hf_live_test`. They are listened to once at start-up, with no dynamic `LISTEN` and no channel names derived from tenant IDs.
  - Every `api` process sees every tenant's event IDs and filters them. This is acceptable at phase 1 volume on one host.
- **Authorization (B2):**
  - Checked when a site is subscribed, with the same grants REST uses.
  - Re-checked every 30 s per socket: a revoked site is dropped, and an ended session closes the socket.
  - When `api` itself ends a session, its sockets close at once (change target 2, `sessions.ts`).
  - Every event is matched against the socket's tenant and authorized sites before it is sent.
- **Payload, IDs only (ADR-0011):**
  - `{ v: 1, type, tenantId, siteId, robotId?, missionRunId?, alarmId?, at }`, at most 1 KiB encoded; NOTIFY's own limit is 8,000 bytes.
  - Large data stays in tables, and the console fetches it over REST.
- **Commit-gated delivery is an interface guarantee:**
  - An event published inside a transaction is delivered only if that transaction commits. Both implementations honour this, and the shared suite tests it.
  - A phase 2 broker implementation must use an outbox table to keep the guarantee, and must keep the tenant check below. This design records both requirements for the phase 2 work.
- **The tenant is checked where the event is written (pg only):**
  - A publish inside a tenant transaction fails unless `event.tenantId` equals the transaction's `app.tenant_id`.
  - This is a second defence below the hub's filter (rule 8). It is not part of the shared contract: the memory bus has no transaction tenant, and callers never rely on the error.
  - A phase 2 broker implementation must keep an equivalent check. This is recorded next to the outbox requirement.
- **WebSocket authentication is built here, not in F-10.**
  - `docs/designs/F-04-keycloak-login.md` lists "WebSocket authentication with the session cookie" under F-10. F-09 builds the endpoint, so it authenticates it; F-10 only consumes it.
  - Recorded here; F-04's done design is not edited.
- **How the console learns about a refusal:**
  - A browser sees a refused WebSocket handshake only as close code 1006. So only the cross-site check (`Origin` / `Sec-Fetch-Site`) runs before the upgrade; a cross-site page needs no explanation.
  - The session, context and limit checks run after the upgrade and close with defined codes: 4401 unauthenticated or session ended, 4403 wrong authority, 4409 session-changed, 4429 too many sockets, 4400 malformed message, 4008 too slow.
  - For a bare 1006, the console asks `GET /v1/me` why.
- **The LISTEN/NOTIFY bus lives in `services/api/src/db/live-pg.ts`.** ADR-0037 makes `services/api/src/db` the only module that talks to PostgreSQL, and lint enforces it. `packages/shared` keeps only the interface, the in-memory bus, the contract suite and the schema. F-08 decides where `robot-link`'s publisher lives: it is a second process and needs its own reviewed home.
- **Subscriptions are per site.** CLAUDE.md §16 says "subscribed per site or robot". Per-robot subscriptions need a robot-to-site lookup, which arrives with robots (F-07, F-08); F-08 or F-10 adds them as a new message type.
- **New capability `fleet.view`:**
  - CLAUDE.md §6 gives "View fleet, live map, reports" to every tenant role.
  - The capability vocabulary only grows (the header of `capabilities.ts`), so `fleet.view` is added as a new site-level entry for all five roles.
- **No new ADR:**
  - ADR-0011 already decides LISTEN/NOTIFY, ID-only payloads and one small internal interface.
  - ADR-0039 already decides that the WebSocket authenticates with the same session cookie.
  - The WebSocket's Origin / `Sec-Fetch-Site` check is decided in this design. It extends ADR-0039's guard on state-changing routes to the upgrade.
  - Channel names, close codes, the re-check interval, the limits and the broker requirements are recorded in this design.
- **The wire contract for other languages:**
  - The payload's JSON Schema and the channel map are committed in `packages/shared`, generated from the TypeBox schema (CLAUDE.md §4: shared JSON Schemas for events).
  - Python publishers (`worker`, `exporter`, F-20 onward) implement the same interface against that file.

## Change targets

### 1. The interface and its implementations (`packages/shared`, and the pg bus in `services/api/src/db`)

- [x] **`packages/shared/src/live/events.ts`** (Create; browser-safe, no TypeBox):
  - the `LiveEvent` type and the event-type union, which has only `"test.ping"` in F-09; later items add types without changing existing ones;
  - each type's family and each family's channel;
  - `parseLiveEventClient`, a hand-written lenient parser that keeps unknown types as unknown and never throws, for the console.
- [x] **`packages/shared/src/live/schema.ts`** (Create; server only):
  - the TypeBox schema for `LiveEvent`;
  - `encodeLiveEvent`, which validates the event and enforces the 1 KiB limit (throwing `LiveEventInvalid`);
  - `decodeLiveEvent`, which returns `null` for a malformed or oversize payload. A bad NOTIFY payload is logged and dropped, never thrown into the listener.
- [x] **`packages/shared/src/live/bus.ts`** (Create; browser-safe types only). The one interface services use (ADR-0011; rule 19):
  ```ts
  /** A transaction a publish joins; delivery happens only if it commits. */
  interface LiveTx {
    query(sql: string, params?: unknown[]): Promise<unknown[]>; // returns the rows, like Query.query
    afterCommit(fn: () => void): void;
  }
  interface LiveBus {
    publish(event: LiveEvent, tx?: LiveTx): Promise<void>;
    subscribe(handler: (event: LiveEvent) => void, onGap: () => void): () => void; // unsubscribe
    close(): Promise<void>;
  }
  ```
  - `onGap` fires when events may have been lost (the listener reconnected); subscribers then ask their clients to reload.
  - Identical events published in one transaction may be coalesced into one delivery, as PostgreSQL does. Order holds only within one transaction, or within one publisher's non-transactional publishes. Callers must not rely on counts.
  - The pg bus uses `tx.query`, so NOTIFY rides on the transaction itself. The memory bus uses `tx.afterCommit`. Both deliver only after a commit.
- [x] **`services/api/src/db/audited-tx.ts`** (Modify). The tenant transaction's `Query` gains `afterCommit(fn)`. With `Query.query` already returning the rows, this makes any `Query` a `LiveTx`.
  - Callbacks run after `COMMIT` succeeds, in order, and are dropped on rollback.
  - Each callback runs in its own try/catch. An error is logged, never thrown, and never affects the transaction's result or its connection: the change is already committed.
  - `services/api/test/db/audit-write.int.test.ts` (Modify; `pnpm test:db`): callbacks run after commit, are dropped on rollback, and a throwing callback leaves the result and the connection intact (real transactions; there is no unit harness for `runAuditedTx`).
- [x] **Hand-built `Query` objects** (Modify) gain `afterCommit`: `services/api/src/testing/fakes.ts` (`FakeDb.tx` queues callbacks and runs them after `fn` resolves, drops them if it throws), `services/api/src/audit/outside-effect.test.ts`, `services/api/src/provision/service.test.ts`.
- [x] **`packages/shared/src/live/memory.ts`** (Create). The in-memory `LiveBus` for one process:
  - delivery after the current task, or after `tx.afterCommit` when a transaction is given, with identical payloads in one transaction coalesced, as PostgreSQL does;
  - `simulateGap()` for the contract factory.
- [x] **`packages/shared/src/live/contract.ts`** (Create; exported only as `./live/contract`). `liveBusContract(name, factory)` is the shared Vitest suite. The factory provides the bus, a way to run a transaction that commits or rolls back, and `simulateGap()`. Cases:
  - delivery to every subscriber;
  - unsubscribe stops delivery;
  - payload round trip;
  - oversize and malformed events refused by `publish`;
  - ordering of events from one publisher;
  - `close` stops delivery;
  - `onGap` after a simulated listener loss;
  - delivered after a commit, never after a rollback;
  - identical events in one transaction are delivered at most once.
- [x] **`packages/shared/src/live/memory.test.ts`** (Create). Runs the contract on the in-memory bus, with a fake transaction.
- [x] **`services/api/src/db/live-pg.ts`** (Create; inside ADR-0037's single PostgreSQL module). The LISTEN/NOTIFY `LiveBus`:
  - **Listener.** One dedicated `pg.Client` that `LISTEN`s on every channel.
  - **Publisher.** One persistent `pg.Client` for publishes made outside a transaction, opened lazily and closed in `close()`. It is never a new connection per event: F-08 publishes poses at 2–5 Hz per robot.
  - **Publishing in a transaction** runs `SELECT pg_notify($1, $2) WHERE current_setting('app.tenant_id', true) = $3` on `tx`, and throws `LiveTenantMismatch` when the result has no rows.
  - **Publishing outside a transaction** (for system publishers; `robot-link` will hold its tenant from the robot's certificate) runs `pg_notify` on the publisher connection.
  - **Reconnects.** On a listener error it reconnects with backoff (1 s doubling to 30 s), re-issues `LISTEN` and calls `onGap`. On a publisher error, the failed publish throws and the next publish reconnects.
  - **TLS.** It uses the same `ssl` options as `createDb`.
- [x] **`packages/shared/src/live/schema/live-event.schema.json`** (Create, generated, committed). The payload JSON Schema plus a `channels` map (family to channel), for non-TypeScript publishers.
  - `packages/shared/src/live/schema.test.ts` regenerates it in memory and fails on drift.
  - `UPDATE_SCHEMAS=1` rewrites it.
- [x] **`packages/shared/package.json`** (Modify):
  - exports `./live` (events, bus types and the in-memory bus: browser-safe), `./live/schema` and `./live/contract` (server or test only);
  - no new dependency: `pg` stays out of `packages/shared`.
- [x] **`eslint.config.js`** (Modify):
  - the console's `no-restricted-imports` gains `@humanagi/shared/live/schema` and `@humanagi/shared/live/contract`;
  - `packages/shared/src/live/{events,bus,memory,index}.ts` join the browser-safe block that refuses TypeBox, like `src/access/**`.
- [x] **`packages/shared/src/live/index.ts`** (Create). The `./live` export: events, bus types and the in-memory bus.

### 2. The WebSocket endpoint (`services/api`)

- [x] **`pnpm-workspace.yaml`, `pnpm-lock.yaml`** (Modify). Catalog `"@fastify/websocket": 11.3.8` (it brings `ws` 8) and `"@types/ws": 8.18.2`.
- [x] **`packages/shared/src/access/capabilities.ts`** and its test (Modify). Add `fleet.view` (site level) for all five tenant roles.
- [x] **`services/api/src/live/protocol.ts`** (Create). The messages, as TypeBox schemas:
  - client to server: `{ op: "subscribe", site }` and `{ op: "unsubscribe", site }`, where `site` is a UUID;
  - server to client: `{ type: "ready" }`, `{ type: "subscribed", site }`, `{ type: "refused", site, reason }`, `{ type: "revoked", site }`, `{ type: "resync" }`, and the events themselves (`LiveEvent`);
  - the close codes as named constants, shared with the console through `packages/shared/src/live/events.ts`: 4400, 4401, 4403, 4409, 4429 and 4008.
- [x] **`services/api/src/live/sessions.ts`** (Create). A process-local registry `liveSessions` with `closeSession(idHash)` and `closePerson(tenantId, personId)`. Both close the matching sockets with 4401 at once. It is called where `api` itself ends sessions:
  - `POST /v1/auth/logout` (`auth/routes.ts`);
  - a sign-in that replaces the current session (`auth/routes.ts`, the `previous` session deleted in the callback);
  - a session refused in `authenticate` (`auth/authenticate.ts`, `endSession`). `authenticate.ts` (Modify) also gets the session checks (session ended, tenant `active`, authority) extracted into a helper the live route shares;
  - member suspension and removal (`routes/people.ts`, both `app.session_delete_for_member` calls), after commit through `afterCommit`.

  The 30 s re-check remains the backstop: for another `api` process, the session sweeper, and changes made outside `api`, such as credential resets in the provisioning CLI and `provision-broker` (`provision/service.ts`).
- [x] **`services/api/src/live/hub.ts`** (Create):
  - subscribes once to the `LiveBus`, and holds the open sockets;
  - routes each event to sockets whose tenant matches and whose authorized sites contain `event.siteId`;
  - on `onGap`, sends `resync` to every socket;
  - back-pressure: closes a socket whose `bufferedAmount` exceeds 1 MiB, with 4008.
- [x] **`services/api/src/live/route.ts`** (Create). `GET /v1/live` with `@fastify/websocket`; declared `auth: "public"` (the route does its own session check below), `audit: "none"` (a GET that changes no state) and `schema: { hide: true }` (kept out of OpenAPI, as `plugins/openapi.ts` does for its own route).
  - **A plain GET** (no upgrade headers) or one without `Origin` gets 403 `cross-site`.
  - **Before the upgrade:** refuses with a 403 problem+json `cross-site` unless `Origin` equals `PUBLIC_ORIGIN` and `Sec-Fetch-Site`, when present, is `same-origin`. Browsers send `Origin` on every WebSocket upgrade, so this blocks cross-site WebSocket hijacking with the session cookie.
  - **After the upgrade, checks in this order,** each closing on failure and each with its own close code:
    1. the session, through the same functions `authenticate` uses (`sessionGet`, `sessionEnded`, tenant still `active`), or 4401;
    2. a tenant authority, or 4403;
    3. the query value `context`, which must equal `tenant:<session tenant>`, since the browser cannot send `X-HF-Context` on an upgrade; or 4409;
    4. at most 8 open sockets per session, or 4429. Every tab of a browser shares one session, and a tab closed without a close frame counts until the ping timeout reaps it.

    On success it sends `ready`.
  - **Limits:** at most 50 subscribed sites per socket (a 51st is `refused`, reason `limit`), and client messages of at most 4 KiB (`maxPayload`). A message that fails the schema closes the socket with 4400. The server pings every 25 s; with no pong within 10 s, the socket is terminated.
  - **Subscribing an already-subscribed site** answers `subscribed` with no database work. A socket has at most one subscribe check in flight; messages arriving meanwhile queue, up to 10, and beyond that the socket closes with 4400.
  - **Subscribe** checks, in a tenant transaction (`db.tx` with `app.current_grants()`), that the site exists in the tenant and that `canAtSite(grants, "fleet.view", site)` holds. It answers `subscribed` or `refused` with reason `forbidden`. A site that doesn't exist, or belongs to another tenant, gets the same answer as a forbidden one.
  - **Re-check every 30 s:**
    - runs the same session checks as step 1, through a helper shared with `authenticate`: session not ended, tenant still `active`, tenant authority. On failure it deletes the session as `endSession` does, and closes with 4401;
    - re-reads the grants; each site no longer allowed is removed, and `revoked` is sent.
  - **Logs:** connect, close (code and reason) and refusals, with the request ID, tenant ID and person ID. Never the cookie.
- [x] **`services/api/src/server.ts` and `services/api/src/index.ts`** (Modify):
  - register `@fastify/websocket` and the live route;
  - `buildServer` takes an optional `liveBus` option, defaulting to the in-memory bus, so existing callers don't change;
  - `index.ts` creates the pg `LiveBus` (dedicated connections as `humanagi_api`), and on shutdown closes the sockets with 1001, then the bus.
- [x] **`services/api/src/live/route.test.ts`** (Create), with `injectWS` and the in-memory bus:
  - **Before the upgrade:** a cross-site `Origin`, `Sec-Fetch-Site: cross-site`, a missing `Origin` or a plain GET gets 403 `cross-site`, with no upgrade.
  - **Subscribing:** a repeated subscribe does no database work; the in-flight queue limit closes with 4400.
  - **Close codes after the upgrade:** no session or an ended session closes with 4401; a platform session with 4403; a missing or wrong `context` with 4409; a ninth socket with 4429; a malformed message with 4400.
  - **Delivery:** subscribing to an allowed site receives its events.
  - **Cross-tenant:** an event for another site, or for **another tenant** with the same site ID value, is never delivered.
  - **Refusals:** a forbidden site, a non-existent site, a non-UUID site (4400) and a 51st site.
  - **Revocation:** a revoked grant is dropped at the next re-check (fake clock); an ended session, and a tenant that is no longer `active`, are closed with 4401 at the re-check; logout closes the session's sockets with 4401 at once.
  - **Back-pressure and gaps:** a slow socket is closed with 4008; a gap sends `resync`.
- [x] **`services/api/test/auth/sessions.int.test.ts`** (Modify). `EXPECTED["GET /v1/live"]`: 403 `cross-site` for every persona (its injects send no `Origin`).
- [x] **`services/api/test/db/live-bus.int.test.ts`** (Create). Runs `liveBusContract` on the pg bus inside the Docker network (`pnpm test:db`). Commit and rollback go through real tenant transactions, and the factory's `simulateGap()` terminates the listener backend as superuser, as `audit-write.int.test.ts` already does. Plus:
  - publishing in a committed tenant transaction (`humanagi_tenant_rw`) is delivered;
  - publishing with a `tenantId` other than the transaction's throws `LiveTenantMismatch`, and nothing is delivered;
  - a member suspension in `people.ts` closes that person's sockets, through `afterCommit`.
- [x] **`services/api/README.md`** (Modify). A "Live events" section covering:
  - the endpoint, its messages, close codes and limits;
  - that events are best-effort, so the console reloads;
  - commit-gated delivery, and the phase 2 broker requirements: an outbox, and the tenant check at publish.

### 3. Nginx and the content security policy

- [x] **`deploy/compose/nginx/default.conf.template`** (Modify). `location = /v1/live` repeats everything the `/v1/` location sets, because a location inherits none of its sibling's `proxy_set_header` lines:
  - `proxy_pass https://$api_upstream`;
  - `proxy_ssl_verify on`, `proxy_ssl_trusted_certificate`, `proxy_ssl_name api`, `proxy_ssl_server_name on` and `proxy_ssl_protocols TLSv1.3`;
  - `X-Request-Id $request_id` and `X-Forwarded-For $remote_addr` (overwritten, as the API's `trustNginxHop` requires);
  - `X-Forwarded-Proto https`, `X-Forwarded-Host $host:${HTTPS_PORT}` and `X-Forwarded-Port ${HTTPS_PORT}`;
  - `error_page 502 503 504 = @api_unavailable`;
  - and, for the upgrade: `proxy_http_version 1.1`, `Upgrade $http_upgrade`, `Connection $connection_upgrade` (the `map` already exists at `http` level), and `proxy_read_timeout 1h` (the server pings every 25 s).
- [x] **The CSP is not changed.** `connect-src 'self'` covers same-origin `wss:` (CSP Level 3). Verified: `e2e/auth/live.spec.ts` opens `/v1/live` through Nginx under the dev headers.
  - **Existing evidence:** Vite's hot reload already runs over same-origin `wss:` under `console-dev-headers.conf`, which has the same `connect-src` as production's `console-headers.conf`.
  - **New evidence:** the stack test in section 4 opens `/v1/live` under the dev headers.
  - **Not tested:** the production image's own header file has no live-API test; its `connect-src` is identical.

### 4. The console

- [x] **`apps/console/src/shell/live.ts`** (Create). `LiveClient`:
  - **Connecting.** Opens `wss://<host>/v1/live?context=<contextOf(loaded)>` and subscribes the sites asked for.
  - **Reloading.** Invalidates a site's live-backed TanStack queries when that site's `subscribed` arrives: on every connect and reconnect, and for sites added later. Also invalidates all of them on `resync`. A refetch started before the subscription is in place could miss an event.
  - **Reconnecting.** Reconnects with backoff (1 s doubling to 30 s, with jitter) after 1006, 1001 or 4008.
  - **Close codes:**
    - 4401: asks `GET /v1/me` with `X-HF-Context`, so the existing REST handling chooses between signed out and a reload (a sign-in in another tab replaces the session);
    - 4409: reloads the page, as REST does for `session-changed`;
    - 4429: keeps retrying with the long backoff (30 s) until stale sockets are reaped;
    - 4403 and 4400: stops reconnecting, and logs once.
  - **A bare 1006 three times in a row** makes it call `GET /v1/me` with `X-HF-Context`, so the existing REST handling (signed out, session changed) explains a refusal the browser can't see.
  - **`revoked`** drops the site and invalidates its queries.
  - **Parsing.** Server messages are parsed leniently with `parseLiveEventClient` and a small hand-written message parser, with no TypeBox.
  - **Registry.** The event-type to query-key registry holds only `test.ping` in tests; F-10 adds entries.
- [x] **`apps/console/src/shell/live.test.ts`** (Create), with a fake `WebSocket`. Cases:
  - subscribe on open;
  - invalidation when `subscribed` arrives, including after a reconnect;
  - an event that arrives before `subscribed` does not prevent the reload;
  - invalidation on `resync`;
  - the backoff schedule;
  - 4401 probing `/v1/me` (signed out, or reload after another tab's sign-in), 4409, 4403 and 4400 handling, and 4429 retrying at 30 s;
  - the `/v1/me` probe after repeated 1006s;
  - `revoked`.
- [x] **`apps/console/e2e/auth/live.spec.ts`** (Create), in the stack config's `auth` project, run with `pnpm test:stack` (CI job `console-stack`):
  - the test creates a site in the signed-in tenant admin's tenant with the existing `sql()` helper in `e2e/auth/stack.ts`;
  - the tenant admin's page opens `/v1/live` through Nginx, under the dev headers, and subscribes that site;
  - the test publishes a `test.ping` for that site with `sql()` (`SELECT pg_notify(...)`), and the page receives it.

  The cross-tenant case stays in `route.test.ts`, which has two tenants without new stack fixtures.

### 5. Enforcing the one interface

- [x] **`tools/check_live_events.py`** and **`tools/test_check_live_events.py`** (Create; ADR-0025).
  - The check fails when TypeScript source outside `services/api/src/db/live-pg.ts` contains, inside a string or template literal (comments stripped), a match for `pg_notify\s*\(` or `\b(LISTEN|NOTIFY)\s+[a-z_"]`, case-insensitive. So "the publisher interface is the only way services publish or subscribe" is enforced, not just intended.
  - Excluded: `**/*.test.ts`, `**/*.spec.ts`, `**/test/**`, `**/e2e/**`, `node_modules`, generated code.
  - The tests cover a clean tree, a violation, the allowed file, a comment mentioning LISTEN/NOTIFY, `app.listen` and `addEventListener`.
- [x] **`.github/workflows/ci.yml`** (Modify). The `repo-checks` job runs `python3 tools/check_live_events.py`; its tests run in the existing `pytest tools/` step.
- [x] **`package.json`** (Modify). `check:live` runs the check locally.

### 6. Documents

- [x] **`docs/backlog.md`** (Modify). F-09 goes to `approved` at approval, then `building`, then `done`.
- [x] **`docs/designs/F-09-live-events.md`** (Create at approval). This approved checklist, copied again after the diff review if it changes (CLAUDE.md §5.1 step 4), plus a row in `docs/designs/README.md`.

## Commands (the gate)

- `pnpm lint`, `pnpm typecheck`, `pnpm test` and `pnpm check:workspaces`.
- `pnpm test:db`, which includes `live-bus.int.test.ts`.
- `pnpm test:e2e`, so that console story and shell tests stay green.
- `pnpm test:stack`, which includes `e2e/auth/live.spec.ts`.
- `pnpm check:docs`, `pnpm check:live`, and `uv run --no-project --with pytest pytest tools/`.
- The console's production build (`pnpm --filter @humanagi/console build`), whose forbidden-module check proves no TypeBox reached the bundle.
- The OpenAPI snapshot test, unchanged: WebSocket routes are hidden from OpenAPI.

## Deferred tests, risks and exclusions

- **Verified (was `[⚠️ UNVERIFIED]`):** **`injectWS` with `auth: "public"` and the cross-site check before the upgrade.** `@fastify/websocket` 11 runs the route's hooks before the upgrade; a 403 reaches `injectWS` as an HTTP response (`route.test.ts`). That `@fastify/websocket` 11 runs the route's `preValidation` before the upgrade, so a 403 is an HTTP response. Verified by the first route test; if it fails, the cross-site check moves to an `onRequest` hook scoped to the route.
- `[⏳ ACK]` **Fan-out cost of A1.** Every `api` process decodes every tenant's event IDs. Accepted for phase 1 on one host. F-09 has no load test; NFR-02 (≤ 5 s on screen) is measured end to end in F-10.
- `[⏳ ACK]` **Sessions ended outside this `api` process** close at the next 30 s re-check. These include another `api` process, the sweeper, and credential resets in the provisioning CLI and `provision-broker`. Accepted: phase 1 runs one `api` per host. The re-check is tested with a fake clock.
- `[⏳ ACK]` **The Nginx headers on `/v1/live`** (request ID, client address) are checked by review, not by a test: the stack has no helper that reads `api` logs. The stack spec proves the upgrade passes through Nginx.
- **Excluded by agreement:**
  - robot, mission, guide and alarm event types, and their publishers (F-08 onward);
  - Python publisher implementations (F-20 onward, against the committed JSON Schema);
  - any screen using live data (F-10);
  - per-robot subscriptions (F-08, F-10);
  - MQTT and the broker's outbox (phase 2);
  - integration clients on the WebSocket (bearer tokens, F-21, F-24);
  - persistence or replay of missed events (ADR-0011: best-effort, reload on reconnect).

## Spec review round 1 (2026-12-16): all 13 findings accepted

1. TypeBox kept out of the browser-safe `./live` export (`events.ts` / `schema.ts` split, lint rules).
2. Only the cross-site check before the upgrade; the other checks close with defined codes; the console's reaction is specified per code; the `/v1/me` probe after repeated 1006s.
3. The stack test sits at `e2e/auth/live.spec.ts`; `pnpm test:stack` is named in the gate; the CSP evidence is corrected.
4. The console reloads a site when its `subscribed` arrives, not when the socket opens.
5. Commit-gated delivery is an interface guarantee (`LiveTx.afterCommit`) in the shared suite; a broker must use an outbox.
6. One persistent publisher connection, not a connection per event.
7. Publishing in a transaction checks `app.tenant_id` against the event's tenant.
8. Sockets close at once when `api` ends a session; the 30 s re-check remains the backstop.
9. The Nginx location repeats every header and the `error_page` of `/v1/`.
10. A committed, drift-checked JSON Schema plus channel map for non-TypeScript publishers.
11. `audit: "none"` on the GET route, with no `NO_AUDIT_ROUTES` entry.
12. The test suite is exported as `./live/contract`, outside the runtime export.
13. `site` must be a UUID and must exist in the tenant.

## Spec review round 2 (2026-12-16): all 11 findings accepted

1. The pg bus moves to `services/api/src/db/live-pg.ts` (ADR-0037, lint); `packages/shared` holds no `pg`.
2. `LiveTx.query` returns rows like `Query.query`; the tenant check tests for an empty result.
3. The `provision/service.ts` call site is dropped: it runs in the CLI and the broker; credential resets join the re-check `[⏳ ACK]`.
4. The re-check runs the upgrade's session checks (tenant `active`, authority) through a shared helper.
5. 8 sockets per session; 4429 retries at 30 s instead of stopping.
6. The tenant check at publish is a pg-only defence and a phase 2 broker requirement, not a contract case.
7. The contract factory provides `simulateGap()`; the pg factory terminates the listener backend.
8. `afterCommit` callbacks are isolated: logged, never thrown; tested in `audited-tx.test.ts`.
9. The stack spec creates its own site with `sql()`; the cross-tenant case stays in `route.test.ts`; the Nginx headers are an `[⏳ ACK]`.
10. A `tools/` check enforces that only `live-pg.ts` uses `pg_notify`, `NOTIFY` or `LISTEN`.
11. The Origin check on the upgrade is decided here, extending ADR-0039's guard.

## Spec review round 3 (2026-12-16): all 10 findings accepted

1. `sessions.int.test.ts` gets an entry for `GET /v1/live`; a plain or `Origin`-less GET is 403 `cross-site`.
2. The hand-built `Query` objects gain `afterCommit`; `FakeDb.tx` runs the callbacks after `fn`.
3. The `afterCommit` cases go in `audit-write.int.test.ts`, against real transactions.
4. `schema: { hide: true }` keeps the route out of OpenAPI.
5. NOTIFY coalescing and per-path ordering are part of the interface; the memory bus coalesces too.
6. A sign-in that replaces a session closes its sockets; on 4401 the console probes `/v1/me`.
7. The repository check's patterns and exclusions are specified.
8. `memory.ts` and a new `index.ts` join the browser-safe block.
9. `authenticate.ts` gets the shared helper; `liveBus` is optional with an in-memory default.
10. A repeated subscribe is free; one subscribe check in flight per socket, a queue of 10.

## Execution notes (2026-12-16)

Built against baseline `c0593cd`. Where the build differs from the text above:

- **`sessions.ts` was not created.** `closeSession` and `closePerson` are methods of the hub (`live/hub.ts`), reached as `app.live`, a Fastify decorator. A module-level registry would be shared by every server a test builds.
- **The suspension case is tested in `routes/people.test.ts`,** not `live-bus.int.test.ts`. It registers a socket for the target member with the hub, and checks that the suspension closes it with 4401 after commit. `FakeDb` runs `afterCommit` callbacks after `fn`; the real-database behaviour of `afterCommit` is in `audit-write.int.test.ts`.
- **`schema: { hide: true }` is not written in `route.ts`:** `@fastify/websocket` sets it on every WebSocket route, and the OpenAPI snapshot test passes unchanged.
- **Events refresh only the registry's queries.** A site's queries reload on `subscribed`, `resync` and `revoked`, not on every event, which can arrive several times a second once F-08 publishes poses.
- **4401 also schedules a retry at 30 s,** after the `/v1/me` probe, so a session that is still valid (a sign-in to the same tenant in another tab) reconnects.
- **`afterCommit` errors** are reported through a new `DbOptions.onAfterCommitError`, logged by `index.ts`. The platform transaction gets `afterCommit` too, through `runAuditedTx`.
- **The JSON Schema drift test compares parsed JSON,** because Prettier formats the committed file.
- **The stack spec creates its site through `POST /v1/sites`** from the signed-in page, not with `sql()`: the same tenant admin, the same row-level security, and no tenant ID to copy into SQL. It still publishes the `test.ping` with `sql()`.
- **Gate:**
  - **Passed:** lint, typecheck, `pnpm test` (API 430, shared 85, console 63, robot-sim 125), `pnpm test:db` (340), `pnpm test:stack` (24, run locally with `STACK_TRUST_ANY_CERT=1`), `check:workspaces`, `check:docs`, `check:live`, `pytest tools/` (40), the console build and `check:budget`.
  - **`pnpm test:e2e`:** stories, components and 40 of 41 console end-to-end tests passed. `e2e/shell/keyboard.spec.ts` ("every avatar menu item is reachable with the arrow keys") failed once on a focus race: it read the avatar button before focus moved into the menu. It passed on two reruns. It is unrelated to F-09, which changes no console screen.
- **The dev stack was rebuilt with `pnpm dev`.** The running `api` had hot-reloaded the new source without the new package exports and dependency.

## Diff review round 1 (2026-12-16): all 12 findings accepted and fixed

- [x] **An unhandled rejection could crash `api`.** The route handler now returns `accept`'s promise with a `catch` that logs and closes with 1011 (`LIVE_CLOSE.serverError`); the console reconnects with backoff. Tested with a failing session lookup: the socket closes with 1011 and `/v1/health` still answers.
- [x] **Subscribe bursts could close a tab for good.**
  - The console sends subscribes only after `ready`, one at a time, each after the previous `subscribed` or `refused`.
  - The server parses each message on arrival, answers an already-subscribed site at once, and drops a subscribe for a site already queued or in flight.
  - More than 10 messages during the checks close with 4400, as the spec says.
  - Tested: 12 sites in one burst; `watch()` before `ready`; 20 subscribes to one site (one lookup, no close); the early overflow.
- [x] **The logout test is now strict.** It runs with a 10-minute re-check, so only an immediate close passes.
  - New cases: an ended session found by a REST request (`authenticate`), a sign-in that replaces the session (`flow.test.ts`), and member removal (`people.test.ts`).
- [x] **The contract's close case publishes.** `publish` after `close` rejects in both buses, and nothing is delivered.
  - A new contract case: a throwing subscriber doesn't stop the others. The memory bus now isolates errors, as the pg bus does.
- [x] **The pg bus's connections:**
  - `dropPublisher` clears the slot only for its own client, so a late failure can't leak a newer connection.
  - Both clients use TCP keepalive.
  - `start()` hands a failed first connection to the reconnect loop, so `api` starts while PostgreSQL is down.
  - The unused `clientConfig` option is gone.
- [x] **`drain` stops when the socket closes,** and a close clears the queue.
- **Gate after the fixes:**
  - lint, typecheck, and `pnpm test` (API 434, shared 86, console 65);
  - `pnpm test:db` (341) and `pnpm test:stack` (24);
  - `check:live`, `check:docs` and `pytest tools/` (40).

## Diff review round 2 (2026-12-16): all 6 findings accepted and fixed

- [x] **A failed subscribe check was never answered.** It now closes the socket with 1011, so the client reconnects, subscribes again and reloads. Tested with a failing transaction during a subscribe.
- [x] **An unsubscribe during a site's check was undone.** The check is marked cancelled; the server answers `refused` with the new reason `cancelled`, and never subscribes the site. The console doesn't log a refusal for a site it no longer watches. Tested: an unsubscribe during a slow check, after which no event arrives.
- [x] **Sockets mid-upgrade escaped the cap and the close.**
  - The hub reserves a slot before the first `await` (`LiveHub.reserve`). The cap counts reservations, and `closeSession` and `closePerson` cancel them.
  - A cancelled reservation is refused with 4401 instead of being registered.
  - Tested: 10 parallel upgrades leave exactly 8 open; a logout during the checks refuses the socket.
- [x] **Ending a session from the socket path now closes all its sockets** (`endSessionNow`: delete, then `hub.closeSession`), at the upgrade and at the re-check. Tested: an expiry found by a new upgrade closes the session's other socket.
- [x] **A failing re-check closes with 1011** (fails closed). Tested.
- [x] **`afterCommit` errors in platform transactions are logged.** `PlatformDbOptions.onAfterCommitError` is wired in `provision/broker.ts` and `provision/cli.ts`.
- **Gate after the fixes:**
  - lint, typecheck, and `pnpm test` (API 440, shared 86, console 65);
  - `pnpm test:db` (341) and `pnpm test:stack` (24);
  - `check:live` and `check:docs`.

## Diff review round 3 (2026-12-16): all 6 findings accepted and fixed

- [x] **The console logs no refusal with reason `cancelled`** ([live.ts](apps/console/src/shell/live.ts)), even for a site watched again. Test: unwatch during a check, watch again, `cancelled` answer: nothing logged, the site resubscribes.
- [x] **`closePerson` reaches sockets whose session check is still running** ([hub.ts](services/api/src/live/hub.ts), [route.ts](services/api/src/live/route.ts)). The hub counts `closePerson` calls per tenant and person; a reservation notes the count when made; once the IDs are known the route closes with 4401 if the count moved. Counts are cleared when no reservation is pending. Test: `closePerson` during a slow `checkSession` refuses the socket.
- [x] **The re-check tests only the sites present before it reads grants, and a tick is skipped while one runs** ([route.ts](services/api/src/live/route.ts)). Tests for both.
- [x] **README:** 1011 in the close-code table; `cancelled` among the refusal reasons ([README.md](services/api/README.md)).
- [x] **`PgLiveBus.listen` ends its client when a `LISTEN` fails**, then rethrows so the retry runs ([live-pg.ts](services/api/src/db/live-pg.ts)). Integration tests ([live-bus.int.test.ts](services/api/test/db/live-bus.int.test.ts)): `start()` resolves when the first connection fails and the retry runs (a wrong password, so every attempt fails before any `LISTEN`; the cleanup itself is tested in round 4); a publisher whose backend is ended reconnects on a later publish and delivers.
- [x] **Execution notes record that the stack spec creates its site through `POST /v1/sites`**, then the design copy is refreshed.
- **Each new route test was checked to fail with its fix removed.**
- **Gate after the fixes:**
  - lint, typecheck, and `pnpm test` (API 443, shared 86, console 66);
  - `pnpm test:db` (343) and `pnpm test:stack` (24);
  - `check:live` and `check:docs`. `pytest tools/` was not rerun: `tools/` is unchanged since round 1.

## Diff review round 4 (2026-12-16): 2 findings (tests only), accepted and fixed

- [x] **The cleanup after a failed `LISTEN` gets its own test** ([live-bus.int.test.ts](services/api/test/db/live-bus.int.test.ts)): the first `LISTEN` fails after a real connection (a spy on `pg.Client.prototype.query`); the failed connection's backend is gone from `pg_stat_activity`, and the retry connects.
- [x] **A person closed earlier can open a socket with a new session** while another upgrade keeps the hub's reservations pending ([route.test.ts](services/api/src/live/route.test.ts)); checked to fail if `identify` ignores when the close happened.
- **Both tests were checked to fail without the code they cover** (the `LISTEN` cleanup removed; `identify` comparing with "ever closed").
- **Gate after the fixes:** lint, typecheck, `pnpm test` (API 444, shared 86, console 66) and `pnpm test:db` (344). `test:stack` was not rerun: only tests changed since round 3.
- **Review stopped here, as agreed:** round 4 found no code defect, only these two test gaps; F-09 closes without a fifth review.

---
### 🔍 Assumption Lifecycle Legend:
- `[⚠️ UNVERIFIED]`: Siloed external contract. Requires indisputable evidence to verify.
- `[⏳ ACK]`: Acknowledged assumption. Factual evidence unavailable; risk accepted and opaque-box empirical test strictly scheduled.

## Drift report (2026-12-17)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `fabee5f`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Fixed in code:** the logs carry what the design lists:
  - refusals after the upgrade name the tenant and person once they are known;
  - the close log has the reason;
  - the hub's `live.too_slow` line has the request, tenant and person IDs (a test in `hub.test.ts`).

  The request ID comes from the request's logger.
- **Corrected:**
  - `buildServer` takes `live: { bus, timings }`, not a top-level `liveBus`; the default is still the in-memory bus.
  - Only the client-to-server messages have a TypeBox schema (`ClientMessageSchema`). The server-to-client messages are a TypeScript union (`ServerMessage`), because nothing validates outgoing messages.
  - The console calls `GET /v1/me` after three consecutive closes before `ready` with any code that has no special meaning (1006, 1001, 1011, 4008, …), not only bare 1006.
  - The Nginx `/v1/live` location also sets `proxy_send_timeout 1h`.
- **Accepted:**
  - The first robot event type, `robot.certificate.changed`, and its publishers (revoke, retire and enrollment, each inside its tenant transaction) came with F-07, not F-08 (F-07 change target 13). They stay within this design's contract: IDs only, the robot channel, published through `LiveBus` and delivered on commit.
  - The cap of 8 sockets per session is checked first, before the session, authority and context checks (diff review round 2). So a ninth socket of an ended session closes with 4429 instead of 4401, and the console's 30 s retry recovers.

## Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. The text above is kept as approved.

- **Corrected: amended by F-14a.** F-14a added the `site` family on `hf_live_site`; `api` listens on `hf_live_pose` again; the client ops `positions` and `positions-off` and the server messages `positions` and `positions-refused` are new, and `ready` carries `features`. `site.maps.changed` is also sent with `pg_notify` from SQL functions (F-13's import commit, and since F-15a the publish and rollback functions), outside the TypeScript `LiveBus`. ADR-0011's "Amendment from F-14a" records this; F-14a's Technical Plan has the protocol.

## Drift report (2026-12-28)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `ac22266`. The text above is kept as approved.

- **Accepted: `planId` and a second type sent from SQL (F-16).** The payload gains an optional `planId`, allowed only on `site.route_plan.finished` (the `site` family, `hf_live_site`). That type is published with `pg_notify` by `app.route_plan_finish` and `app.route_plan_sweep`, outside the TypeScript `LiveBus`, as `site.maps.changed` is. F-16 plan item 22 and ADR-0058 record it.

## Drift report (2026-12-29)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `54c7cb0`. The text above is kept as approved.

- **Accepted: `routeId` and a third type sent from SQL (F-17a TP §8).** The payload gains an optional `routeId`, allowed only on (and required by) `site.route.changed`. `app.route_validity_put` sends it with `pg_notify` when it stores a `needs_replan` answer; `api` sends it through the bus on route changes. The payload is still IDs only, on the `site` channel.
