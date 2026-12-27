# EGM Lite checklist — F-00 Repository scaffolding

Backlog: [docs/backlog.md](docs/backlog.md) F-00 · Rules: [CLAUDE.md](CLAUDE.md) §2, §4, §5, §18 · Decisions: D-01, ADR-0026 (Keycloak 26+), ADR-0027 (keys; nothing generated in F-00 beyond dev secrets), ADR-0028 (networks)

**Review baseline:** commit `33e621f` on `main`, clean working tree (recorded 2026-12-12 at first `exec`).

**Revision 2 (after spec review 1):** findings [1]–[13] applied; [14] contested (see *Accepted CONTEST rationales*).

**Progress (exec 1, 2026-12-12):** everything not depending on decisions [1]/[2] or on Docker is done and green locally (lint, typecheck, 7 TS workspaces' tests, 3 Python projects with ruff/format/mypy strict/pytest, drift check + 5 tests, forward-only and workspace checks). Notes for ADR-0025: TypeScript pinned to 6.0.3 because typescript-eslint 8.75 supports `<6.1`; `@types/node` 24; GitHub Actions majors checked: checkout v7, setup-node v7, pnpm/action-setup v6, setup-uv v10, buf-action v1; pino wildcard redaction verified by tests. **Blocked:** decisions [1] and [2]; Docker daemon not running (Step 0, Compose, all stack verification); `buf` not installed (`buf lint` not yet run locally).

**Progress (exec 2, 2026-12-12):** decisions received: [1] = a (masquerade-off edge network), [2] = b (TLS 1.3 on internal hops; new ADR-0030). Done: Step 0, Compose stack with internal TLS, dev scripts, synthetic realm, ADR-0025, ADR-0030, backlog network/TLS criteria. Verified: cold start healthy in 29 s; second `pnpm dev` leaves `.env` unchanged; migration applies over `verify-full` TLS (PostGIS present), re-run applies nothing, no `schema.sql`; issuer `https://localhost:8443/auth/realms/humanagi`; Postgres rejects plaintext and TLS 1.2; Keycloak and Nginx refuse TLS 1.2; Keycloak HTTP port closed; `postgres`/`objectstore` cannot connect out, `keycloak` can; negative tests (missing env key, missing test script, empty TS and Python suites) fail as required. **Blocked on new findings:** (A) `nginx` CAN connect out on Docker Desktop for Mac despite masquerade-off; (B) RustFS 1.0.7 accepts TLS 1.2 and has no minimum-version option. **Not verified (classifier denied reading .env):** organization membership and seed-password substitution — for the human to check. `buf lint` not run locally (buf not installed).

**Progress (exec 3, 2026-12-12):** decisions received: (A) = a1 (keep masquerade-off; prove it on Linux in CI; Docker Desktop gap documented), (B) = b1 (RustFS TLS 1.2 is a recorded exception in ADR-0030; clients require TLS 1.3; F-30 rechecks). Done: `deploy/compose/scripts/check-isolation.sh` (outbound access per container + TLS per internal hop; Docker Desktop nginx result and RustFS TLS 1.2 reported as KNOWN, not failed); CI job `compose-stack` (start stack on ubuntu-latest, migrate, check-isolation, logs on failure, `down -v`); ADR-0025 and ADR-0030 open sections replaced by the decisions; backlog F-00 criteria point at the script; F-12, F-20, F-26, F-29 gain "object-storage client requires TLS 1.3"; F-30 rechecks RustFS TLS 1.2. Seed users: the human confirmed users and organizations exist; their failed logins were against realm `master` (admin console), not `humanagi`; the literal `${SEED_PASSWORD_TENANT_A}` is rejected for `humanagi`, so substitution happened. Fixture README now says where seed users sign in. Verified: check-isolation passes locally (2 KNOWN); with an unreachable outside URL it fails on `keycloak`; `buf lint` OK (buf 1.76.0); lint, typecheck, tests and drift check pass.

**Revision 3 (after spec review 2):** findings [3]–[13] applied. **Findings [1] and [2] await human decisions** (non-negotiable rules 13 and 14, CLAUDE.md §2): [1] how `nginx` publishes 443 without an outbound route (a: bridge with IP masquerade disabled; b: amend ADR-0028); [2] plaintext hops inside internal-only networks under rule 13 (a: record as decision 7; b: internal TLS). Compose networks, the ADR-0025 rule-13/ADR-0028 bullets and the network verification are blocked until answered; everything else proceeds.

## Human decisions recorded (2026-12-12, to be written into ADR-0025)

| # | Question | Answer |
| --- | --- | --- |
| 1 | Git host and CI | GitHub, GitHub Actions |
| 2 | Registry and signing | `ghcr.io`; image signing (cosign) deferred to F-29 |
| 3 | Image tags | Researched by Claude on 2026-12-12 (below), approved through this checklist |
| 4 | Node and pnpm | Node 24.11.1, pnpm 10.25.0 (as installed on the dev machine) |
| 5 | Migrations | dbmate 2.39.0, forward-only (no down migrations, enforced in CI) |
| 6 | Dev bootstrap | All: Keycloak dev realm with Organizations and two seed organizations, self-signed Nginx dev certificate, generated RustFS, Keycloak and seed-user dev credentials |

Pinned images: `timescale/timescaledb-ha:pg17.12-ts2.32.3` · `rustfs/rustfs:1.0.7` · `quay.io/keycloak/keycloak:26.8.2` · `nginx:1.30.9-alpine` · `amacneil/dbmate:2.39.0`.

## Tasks

### Step 0 — verify image facts before writing Compose (findings [6], [7])

- [x] `docker compose pull` equivalent: `docker pull` each pinned image (confirms the `nginx:1.30.9-alpine` tag).
- [x] For each image: `docker run --rm --entrypoint sh <image> -c 'command -v curl wget pg_isready bash'` (Keycloak has no `sh` guarantee: inspect instead) and `docker inspect` for `User`, `Volumes`, `Env`, `ExposedPorts`. Record results in ADR-0025:
  - timescaledb-ha: data directory (expected `/home/postgres/pgdata/data`), `pg_isready` present, support for init scripts in `/docker-entrypoint-initdb.d`.
  - RustFS: container user (CLAUDE.md §18 expects UID 10001), data path, credential variable names, an HTTP health endpoint and a tool to call it.
  - nginx-alpine: a tool able to call `https://localhost/healthz` (BusyBox `wget` with TLS, or check plain HTTP on an internal-only listener).
  - Keycloak: confirm which tools exist for a health probe (result: bash and JDK 21, no curl; the shipped probe is a JDK source file, diff review 1 fix [1]).
- [x] Any fact that differs from the expectation above changes the Compose task accordingly, and the change is noted in ADR-0025.

### Backlog and decisions

- [x] [docs/backlog.md](docs/backlog.md) — F-00 status `todo` → `designing` now, `building` at first code edit, `done` after the diff review (CLAUDE.md §5.1).
- [x] [docs/backlog.md](docs/backlog.md) F-00 criteria amended in this PR (findings [3], [4], [13]):
  - drift check compares decision **IDs** (not titles) across CLAUDE.md §17, Table 24 and accepted ADRs — titles are worded differently on purpose;
  - logging criterion becomes "structured JSON logging and the correlation-ID helpers and field names in every service; end-to-end propagation is verified in F-08, F-12 and F-20";
  - health window: "within 120 s of `docker compose up` (image downloads excluded)".
- [x] [docs/backlog.md](docs/backlog.md) F-08, F-12, F-20 — each gains a criterion: a test proves the correlation ID from the originating request reaches the logs of this component (`robot-link` command path; `ingest` → analysis job; worker job processing). F-20 also: jobs enqueued by `api` carry the correlation ID (review 2 finding [9]).
- [x] `docs/adr/0025-monorepo-layout-and-tooling.md` (new, status Proposed) — records:
  - the six decisions and the pinned images, with Step 0 results;
  - layout = CLAUDE.md §4 plus `tools/` (repository checks run in CI); Node 24 replaces the Node 22 default; dbmate with `DBMATE_NO_DUMP_SCHEMA=true`, forward-only; tag pinning now, digest pinning in F-29;
  - **decision 8** (finding [1], decisions [1] = a and (A) = a1): `nginx` publishes 443 through an `edge` network with IP masquerade disabled; enforced on Linux and proven by the `compose-stack` CI job; Docker Desktop ignores the option (measured), documented as a dev-machine limitation;
  - **decision 7** (finding [7], decision [2] = b): TLS 1.3 on every internal hop, written up as ADR-0030;
  - Keycloak uses its own `keycloak` database and user in the shared PostgreSQL, created by an init script (not dbmate), in both base and dev Compose;
  - the drift check compares decision IDs only, and why.
- [x] [docs/adr/README.md](docs/adr/README.md) — rows 0025 and 0030: link the files, status Proposed.
- [x] `docs/adr/0030-tls-on-internal-hops.md` (new, status Proposed; decision [2] = b) — TLS 1.3 on every internal hop, internal service CA (amends ADR-0027's key table), RustFS TLS 1.2 recorded exception (decision (B) = b1).
- [x] [docs/backlog.md](docs/backlog.md) — F-00 network and TLS criteria reference `check-isolation.sh`; F-12, F-20, F-26, F-29 gain "object-storage client requires TLS 1.3"; F-30 rechecks RustFS TLS 1.2 (decision (B) = b1).
- [x] [CLAUDE.md](CLAUDE.md) §4 — layout gains `tools/`; tooling line says Node.js 24 LTS and dbmate; `pnpm dev` comment matches what it now does. Same PR as ADR-0025 (§1 rule: change both).
- [x] [README.md](README.md) — prerequisites: Node.js 24 LTS, pnpm 10, uv, buf, Docker with Compose; one line on `pnpm dev`.

### Root workspace

- [x] `package.json` (new) — private root; `packageManager: pnpm@10.25.0`; `engines.node: 24.11.1`; scripts: `dev`, `dev:down`, `dev:logs`, `test` (`pnpm -r test` — **no `--if-present`**, so every workspace must define `test`; finding [2]), `lint`, `typecheck`, `db:migrate`, `check:docs`, `check:migrations`.
- [x] `pnpm-workspace.yaml` (new) — `apps/*`, `services/*`, `packages/*`.
- [x] `.node-version` (new) — `24.11.1`.
- [x] `tsconfig.base.json` (new) — `strict: true`, `noUncheckedIndexedAccess`, ES2023 target, NodeNext modules.
- [x] `eslint.config.js`, `.prettierrc.json`, `.prettierignore` (new) — typescript-eslint recommended + type-checked rules.
- [x] `pnpm-lock.yaml` — generated, committed.
- [x] `tools/check-workspace-tests.mjs` (new; finding [3]) — fails if any workspace `package.json` under `apps/`, `services/`, `packages/` lacks a `test` script, because `pnpm -r test` skips such packages silently (~~`[⚠️ UNVERIFIED]`~~ verified 2026-12-12: with one `test` script removed, `pnpm -r test` skipped that workspace silently and exited 0). Root script `check:workspaces`.

### TypeScript workspaces (each: `package.json` with a `test` script, `tsconfig.json`, `src/index.ts`, `src/index.test.ts` with one smoke test; Vitest without `passWithNoTests`)

- [x] `apps/console/` — Vite + React + TypeScript skeleton (`index.html`, `vite.config.ts`, `src/main.tsx` rendering the product name only); smoke test renders without throwing.
- [x] `services/api/`, `services/robot-link/`, `services/ingest/` — entry module that creates the shared logger and exits; no server yet.
- [x] `packages/shared/` — pino JSON logger with fields `service`, `request_id`, `correlation_id`, `tenant_id`, `robot_id`; redaction by **explicit paths** (finding [10]): `authorization`, `password`, `secret`, `token`, `cookie`, `api_key` at top level and under `*.` and `*.*.`, plus `req.headers.authorization` and `req.headers.cookie`; correlation-ID create/propagate helper. Tests: JSON shape, top-level and nested (two-level) redaction, `req.headers.authorization` redaction, correlation ID carried into a child logger.
- [x] `packages/design-system/`, `packages/sensor-schema/` — empty exported module + smoke test.

### Python projects (each: `pyproject.toml` for Python 3.12 via uv with ruff, mypy, pytest; `uv.lock`; `src/<pkg>/__init__.py`; `src/<pkg>/logging.py`; `tests/test_smoke.py`)

- [x] `workers/worker/`, `workers/worker-gpu/`, `workers/exporter/` — JSON logging with the same field names; a helper binds `correlation_id` from a job-payload dict into the logger, with a test (finding [9]); redaction walks the whole structure (any depth) for the same key list; tests cover top-level and nested keys (finding [10]).

### Protobuf

- [x] `packages/proto/buf.yaml` (buf v2, lint `STANDARD`) and `packages/proto/humanagi/robot/v1/placeholder.proto` (one empty message; comment says removed in F-06).

### Database migrations

- [x] `db/migrations/20261212000000_extensions.sql` — `-- migrate:up` only: `CREATE EXTENSION IF NOT EXISTS timescaledb; CREATE EXTENSION IF NOT EXISTS postgis;` (PostGIS presence check).
- [x] `tools/check-migrations-forward-only.sh` — fails if any file in `db/migrations/` has a non-empty `-- migrate:down` section.
- [x] `migrate` service sets `DBMATE_NO_DUMP_SCHEMA=true` and `DBMATE_MIGRATIONS_DIR=/db/migrations` (finding [11]).

### Compose dev stack (`deploy/compose/`)

- [x] `docker-compose.yml` — services `postgres`, `objectstore`, `keycloak`, `nginx`, plus `migrate` (dbmate, profile `tools`, one-shot). Pinned tags; `restart: unless-stopped`; health check on every long-running service using the tools confirmed in Step 0; named volumes mounted at the paths confirmed in Step 0. **No service-level `env_file`**; variables come from the project `.env` via `${VAR}` interpolation (finding [12]).
  - Networks per ADR-0028 as refined in ADR-0025: `internal` (`internal: true`) for every service; `edge` (non-internal) for `nginx` only, publishing 443 and 80 (→ 443) on `127.0.0.1`; `egress` (non-internal) for `keycloak` only (`exporter` joins in F-26). PostgreSQL and object-storage ports never published.
  - Start-up ordering (finding [7]): `keycloak` `depends_on: postgres: condition: service_healthy`; `nginx` `depends_on: keycloak: condition: service_healthy`; Nginx also resolves `keycloak` at request time (`resolver 127.0.0.11` with a variable upstream).
  - `postgres`: an init script in `deploy/compose/postgres/init/` creates the `keycloak` database and user from `.env` variables (runs only on an empty volume).
  - TLS (ADR-0030): `postgres` with `ssl=on`, `ssl_min_protocol_version=TLSv1.3`, `pg_hba.conf` hostssl only; `objectstore` with `RUSTFS_TLS_PATH`; clients use `sslmode=verify-full`.
  - `keycloak` (finding [7]): `KC_DB=postgres` with its own database and user over `verify-full`; `KC_HTTP_ENABLED=false`, HTTPS on 8443 with `KC_HTTPS_PROTOCOLS=TLSv1.3`; the management port 9000 inherits HTTPS; `KC_CACHE=local`; `KC_HTTP_RELATIVE_PATH=/auth`; `KC_PROXY_HEADERS=xforwarded`; `KC_HOSTNAME=https://localhost:${HTTPS_PORT}/auth` (finding [13]); `KC_HEALTH_ENABLED=true`. Health check: `deploy/compose/keycloak/HealthCheck.java` (JDK source-file probe) calls `https://localhost:9000/auth/health/ready` trusting the internal CA and requires `"UP"`, every 10 s.
- [x] *(Retired in F-04; see "Drift report" at the end.)* `docker-compose.dev.yml` — dev override: Keycloak `start --import-realm` (not `start-dev`, which re-opens plain HTTP on 8080) with the realm file mounted read-only and the seed passwords passed in.
- [x] Every `${VAR}` in the Compose files is written `${VAR:?VAR is required}` so `config -q` against `.env.example` fails on any omission (finding [4]).
- [x] `.env.example` — every variable the stack reads, placeholders only; secret keys marked `# secret` on the line above (finding [6]); includes the application database name and user and the dbmate `DATABASE_URL` built from interpolated parts (finding [5]): Postgres superuser, Keycloak DB user/password, RustFS access/secret keys (names from Step 0), Keycloak admin user/password, seed-user passwords for `tenant-a` and `tenant-b`, hostnames, published ports.
- [x] *(Retired in F-04; see "Drift report" at the end.)* `fixtures/synthetic/realm-dev.json` + `fixtures/synthetic/README.md` (under `deploy/compose/`; finding [8]) — realm `humanagi`, Organizations enabled, organizations `tenant-a` and `tenant-b`, one synthetic user each; user passwords are `${…}` placeholders filled from `.env` at import; README states the data is synthetic (CLAUDE.md §5.2). No credentials committed.
- [x] `nginx/default.conf.template` — TLS 1.3 only on 443 with the dev certificate; 80 redirects to 443; `/auth/` proxied to `https://keycloak:8443` with `proxy_ssl_verify` against the internal CA and `X-Forwarded-*` headers; `/healthz` returns 200; placeholder page at `/`.
- [x] `scripts/dev-secrets.sh` (finding [9]) — creates `.env` from `.env.example` if missing, generating values for keys marked `# secret` and copying the rest (finding [6]); secrets are 32 random alphanumeric characters only (finding [5]); on later runs **appends any keys missing from `.env`** with generated values and never changes existing ones; never prints secret values; idempotent.
- [x] *(Changed later; see "Drift report (2026-12-17)" at the end.)* `scripts/dev-certs.sh` — dev internal CA in `deploy/compose/dev-ca/` (never mounted); `deploy/compose/certs/<service>/` holds only that service's certificate and key plus `ca.pem` (`nginx` for `localhost`, `postgres`, `keycloak`, `objectstore` by service name; `migrate` gets `ca.pem` only); each service mounts only its own folder; idempotent.
- [x] `scripts/check-isolation.sh` (decision (A) = a1) — from each container's network namespace: `postgres`, `objectstore`, `nginx` cannot reach the internet, `keycloak` can; `nginx` and `keycloak` refuse TLS 1.2 and answer TLS 1.3; Keycloak port 8080 closed; `objectstore` answers TLS 1.3; PostgreSQL rejects plaintext and TLS 1.2. Docker Desktop's `nginx` result and RustFS accepting TLS 1.2 are reported as KNOWN, not failed.
- [x] `scripts/wait-healthy.sh` — polls `docker compose ps` until every long-running service is healthy; fails after 120 s naming the unhealthy service(s) and printing their last 20 log lines; if `postgres` or `keycloak` logs show an authentication failure, prints "credentials in .env do not match the existing volumes — run `pnpm dev:down -v` to reset" (finding [9]) without printing any secret.
- [x] Root `pnpm dev` = dev-secrets → dev-certs → `docker compose pull` → `docker compose up -d` → wait-healthy (timer starts at `up`; finding [13]). `pnpm dev:down` passes extra args (e.g. `-v`). `pnpm db:migrate` = `docker compose run --rm migrate up`.
- [x] [.gitignore](.gitignore) — add `deploy/compose/certs/` and `deploy/compose/dev-ca/`.

### Documentation drift check

- [x] `tools/check_doc_drift.py` (standard library only) — compares and fails with table name and differing items:
  1. Decision IDs: CLAUDE.md §17 vs design document Table 24 vs ADR index rows whose status starts with `Accepted`.
  2. NFR IDs: CLAUDE.md §19 vs the design document's NFR table.
  3. Roles: role column headers and each capability row's cells, CLAUDE.md §6 vs Table 9.
  4. Envelope wrapper and `oneof`: field names and numbers, exact.
  5. Container names: CLAUDE.md §3 vs Table 4.
  6. Entity names: CLAUDE.md §15 vs Table 19 (split on commas).
  7. CLAUDE.md §20.3 tokens vs `docs/design-system/tokens.css`, exact after stripping CSS comments and normalising whitespace (finding [12]).
  8. `tokens.json` values vs `tokens.css`.
  
  Intentional differences in `tools/doc-drift-allowlist.json`, each with a reason (expected first entries: CLAUDE.md §6 merging two Table 9 rows; §19 "NFR-08/09").
- [x] `tools/test_check_doc_drift.py` — passes on the current docs; fails on copies with one changed Envelope number, one missing decision ID, one changed token value.

### CI (`.github/workflows/ci.yml`; every pull request and pushes to `main`)

- [x] Job `node`: pnpm + Node from `.node-version`; `pnpm install --frozen-lockfile`; `pnpm lint`; `pnpm typecheck`; `pnpm test`.
- [x] Job `python` (matrix: worker, worker-gpu, exporter): uv; `uv sync --locked`; `uv run ruff check`; `uv run ruff format --check`; `uv run mypy src`; `uv run pytest`.
- [x] Job `proto`: `buf lint` in `packages/proto`.
- [x] Job `compose-stack` (decision (A) = a1): on `ubuntu-latest`, `scripts/dev.sh`, `migrate up`, `scripts/check-isolation.sh`; logs on failure; `down -v` always.
- [x] Job `repo-checks`: `node tools/check-workspace-tests.mjs`; `tools/check-migrations-forward-only.sh`; `uv run --with pytest pytest tools/`; `python3 tools/check_doc_drift.py`; exactly `docker compose --env-file deploy/compose/.env.example -f deploy/compose/docker-compose.yml -f deploy/compose/docker-compose.dev.yml config -q` (finding [12]).

### Verification run locally before the diff review

- [x] `pnpm install && pnpm lint && pnpm typecheck && pnpm test` exit 0; removing the smoke test from one workspace makes `pnpm test` fail (proves no silent empty pass), then restore it.
- [x] `uv run ruff check && uv run ruff format --check && uv run mypy src && uv run pytest` exit 0 in each Python project (finding [11]).
- [x] Removing `tests/test_smoke.py` in one Python project makes `uv run pytest` exit 5, then restore it (finding [10]).
- [x] Removing the `test` script from one workspace makes `pnpm check:workspaces` fail, then restore it (finding [3]).
- [x] `buf lint` exits 0 in `packages/proto`.
- [x] `pnpm dev` on empty volumes → all four services healthy within 120 s of `up` (measured: 26–29 s on Docker Desktop, finding [7]); `pnpm db:migrate` applies the extensions migration (PostGIS check); no `db/schema.sql` appears.
- [x] Running `pnpm dev` a second time changes nothing in `.env` and the stack stays healthy (idempotency).
- [x] Network check (review 1 [5], review 2 [8]): network attachments as specified, `internal` has `internal: true`, `edge` has masquerade off; `check-isolation.sh` passes locally with `nginx` reported KNOWN on Docker Desktop (probe target `https://quay.io`, because `example.com` is intercepted by the local ISP). The Linux result comes from the `compose-stack` CI job at first push.
- [x] Keycloak: issuer `https://localhost:8443/auth/realms/humanagi`; both organizations and seed users exist (confirmed by the human); the literal placeholder text is rejected as a password, so seed passwords were substituted.
- [x] `python3 tools/check_doc_drift.py` and the forward-only check exit 0.

### Diff review 1 fixes (11 PROPOSE FIX, 0 CONTEST; approved by `exec`)

- [x] [1] Keycloak management port back on HTTPS (remove `KC_HTTP_MANAGEMENT_SCHEME=http`); health check = small Java probe trusting the CA, every 10 s; check-isolation requires plain `http://keycloak:9000` to fail; ADR-0030 row corrected.
- [x] [2] Remove `nginx` → `keycloak` `depends_on` so `wait-healthy.sh` judges failures within 120 s.
- [x] [3] One redaction rule in TypeScript and Python: recursive, case-insensitive, key redacted if it contains `authorization`, `password`, `secret`, `token`, `cookie`, `api_key`, `api-key` or `apikey`; tests for 3 levels, mixed case, arrays, compound names.
- [x] [4] `ca.key` in `deploy/compose/dev-ca/` (gitignored, never mounted); `certs/<service>/` holds only that service's cert, key and `ca.pem`; each service and `migrate` mounts only its own folder.
- [x] [5] `check-isolation.sh` probe must return three digits or the script exits 2; PASS needs a status in 100–599.
- [x] [6] Forward-only check matches `--\s*migrate:`; pytest fixtures: empty down passes, non-empty down fails, no-space marker fails.
- [x] [7] `tokens.json` drift check compares key sets in both directions and names missing tokens; test for a CSS-only token.
- [x] [8] Python JSON formatter adds `exception` from `exc_info`; reserved keys in `fields` get a `field_` prefix; tests for both (all three copies).
- [x] [9] `KC_CACHE=local`; check-isolation requires Keycloak 7800 closed.
- [x] [10] CLAUDE.md line 15 lists ADR-0001 … ADR-0030 with 0025 and 0030 Proposed; §17 heading reworded; design document checked for the same wording.
- [x] [11] Restore the blank lines before four headings in `docs/backlog.md`.
- [x] Found by the new [8] test: `bind_job` dropped every call's `extra` (Python 3.12 `LoggerAdapter` replaces it), so job logs lost their fields. `JobLogger` now merges the call's `extra` under the job context; test asserts a field survives and the job's correlation ID wins.
- [x] Found by the new [3] test: pino's `formatters.bindings` does not see `child()` bindings; `createLogger` wraps `child` so bindings are redacted for children and grandchildren; test covers both.

**Progress (exec 4, diff review 1 fixes, 2026-12-12):** all 11 fixes done. Checked: the new check-isolation probes failed against the old stack (management port 200 over plain HTTP, 7800 open), then passed after the fixes; cold start from empty volumes healthy in 26 s, with `nginx` started before Keycloak was healthy (fix [2]); migration applied; realm imported; each container lists only its own certificate folder; Keycloak listens on the network only on 8443 and 9000 (HTTPS); its other listeners are 127.0.0.11 (Docker DNS) and a loopback Java port. Lint, typecheck, 7 TS workspaces (shared: 7 tests), 3 Python projects (7 tests each, ruff, mypy strict), tools tests (10), drift check, forward-only check, `buf lint` and Compose config all pass.

### Diff review 2 fixes (6 PROPOSE FIX, 0 CONTEST; approved by `exec`)

- [x] [1] `check-isolation.sh`: from inside `nginx`, `curl --cacert /etc/humanagi/tls/ca.pem --tlsv1.3` through the `/auth/` proxy must return 200 (proves `proxy_ssl_verify`, name, protocol); the "answers over TLS 1.3" probes run the same way with `--cacert` instead of `-k`; host-side `curl -k https://localhost:$HTTPS_PORT/healthz` must return 200 (published port). No host-side read of CA files. Negative test: a wrong `proxy_ssl_trusted_certificate` makes the proxy probe fail, then restored.
- [x] [2] Redaction covers Error objects (type, message, stack, cause, own fields), class instances (own fields; Date and Buffer kept), and `setBindings`; Python walks dataclasses and `__dict__` objects. Tests for each.
- [x] [3] Backlog: F-29 = four per-install keys incl. internal service CA, per-service certificates issued and renewed, expiry in `humanagi status`; one internal-TLS criterion (serves TLS 1.3 internally; PostgreSQL and object storage clients require TLS 1.3 and verify the internal CA; `check-isolation.sh` extended) in F-03, F-08, F-12, F-20, F-26, F-29, replacing the object-storage-only line.
- [x] [4] Postgres health check `pg_isready -h 127.0.0.1 -p 5432`.
- [x] [5] `020_keycloak_db.sh` sets `log_min_error_statement = panic` and `log_statement = 'none'` before `CREATE ROLE`.
- [x] [6] Checklist lines that described the state before diff review 1 now describe what was built.
- [x] Found while fixing [2]: pino's default `err` serializer re-serialized the flattened error (it treats any object with `message` as an error); `err` now passes through, since `redact()` flattens errors itself.

**Progress (exec 5, diff review 2 fixes, 2026-12-12):** all 6 fixes done. Checked: the proxy probe failed with 502 when Nginx trusted the wrong file (changed inside the running container only, then restored by restarting Nginx); cold start from empty volumes healthy in 26 s; the Keycloak init script ran with the logging settings; Keycloak logged no database connection errors; migration applied; `check-isolation.sh` passes (verified TLS 1.3 on every hop, `/auth/` proxy verification, host port `127.0.0.1:8443`; 2 KNOWN). Lint, typecheck, TS tests (shared: 10), Python (8 tests each, ruff, mypy strict), tools tests (10), drift, forward-only, workspace checks, `buf lint`, Compose config pass.

### Diff review 3 fixes (2 PROPOSE FIX, 0 CONTEST; approved by `exec`)

- [x] [1] ADR-0030 records Nginx port 80 as "redirect to HTTPS only"; `check-isolation.sh` requires `http://localhost/` and `http://localhost/auth/` (from the nginx namespace) to return exactly 301 with an `https://` Location.
- [x] [2] Measure `pnpm -r test` with one workspace lacking a `test` script; record the result in ADR-0025 and strike the open tag.

**Progress (exec 6, diff review 3 fixes, 2026-12-12):** both fixes done. Checked: the port-80 probes pass, and fail when port 80 answers 200 instead of redirecting (changed inside the running container only, restored by restarting Nginx); `pnpm -r test` measured skipping a workspace without a `test` script silently (exit 0); lint, typecheck, tests and drift check pass. **Remaining for the definition of done:** the acceptance criteria must pass in CI, which needs the first push to GitHub (`[⏳ ACK]` below); F-00 stays `building` until then.

**CI (2026-12-12, first push to GitHub):** the first run failed in the `python` and `repo-checks` jobs before any project code ran, because `astral-sh/setup-uv@v10` does not resolve (the action publishes full version tags only). Fixed by pinning `astral-sh/setup-uv@v10.4.2` (recorded in ADR-0025). The second run passed all seven jobs, including `compose-stack` on Linux: `nginx`, `postgres` and `objectstore` have no route out, `keycloak` has one, and every internal TLS check passes. F-00 is `done`.

## Pre-review exclusions (scoped out during critique; not for re-flagging)

- Application services (`api`, `robot-link`, `ingest`, workers, `exporter`) are not in Compose yet; each joins in its backlog item.
- No `buf generate`, no `buf breaking` (F-06).
- No `pnpm test:e2e` / Playwright (F-01, F-02).
- No hex-colour lint rule (F-01).
- No image builds, registry pushes or signing (F-29; decision 2).
- `deploy/helm/` not created (phase 2–3); `deploy/humanagi-cli/`, `edge/agent/`, `edge/drivers/` get a one-line README each (F-29, F-32, F-37 fill them).
- Host firewall (`DOCKER-USER`) rules (F-29); a second layer behind the masquerade-off `edge` network (ADR-0025).
- A TLS-terminating proxy in front of RustFS (decision (B) = b1 rejected it; ADR-0030).

## Accepted CONTEST rationales

- **[14] Image tag existence** (part of review finding [6]): `quay.io/keycloak/keycloak:26.8.2`, `timescale/timescaledb-ha:pg17.12-ts2.32.3`, `rustfs/rustfs:1.0.7` and `amacneil/dbmate:2.39.0` were confirmed as published tags by querying quay.io and Docker Hub on 2026-12-12. Only `nginx:1.30.9-alpine` was not confirmed exactly; it stays tagged below and is checked in Step 0.

## Deferred empirical tests and unverified risks

- ~~`[⚠️ UNVERIFIED]` `nginx:1.30.9-alpine` tag exists~~ verified: pulled in Step 0.
- ~~`[⚠️ UNVERIFIED]` timescaledb-ha facts~~ verified: PostGIS present (migration applied), `pg_isready` present, data in `/home/postgres/pgdata/data`, init script ran.
- ~~`[⚠️ UNVERIFIED]` RustFS 1.0.7 facts~~ verified in Step 0 (UID 10001, `/data`, `RUSTFS_ACCESS_KEY`/`RUSTFS_SECRET_KEY`, `/health`, curl); recorded in ADR-0025.
- ~~`[⚠️ UNVERIFIED]` nginx-alpine probe tool~~ verified: curl present.
- ~~`[⚠️ UNVERIFIED]` Keycloak 26.8.2 import and health behaviour~~ verified: organizations and members imported, placeholders substituted, JDK health probe healthy, issuer as expected.
- ~~`[⚠️ UNVERIFIED]` pino redaction paths~~ verified: nested-key and header tests pass.
- ~~`[⚠️ UNVERIFIED]` dbmate environment variables~~ verified: migration applied, no `db/schema.sql`.
- ~~`[⚠️ UNVERIFIED]` GitHub Actions major versions~~ verified via the GitHub API on 2026-12-12.
- `[⏳ ACK]` End-to-end correlation-ID propagation — scheduled as criteria in F-08, F-12, F-20 (added to the backlog in this PR).
- `[⏳ ACK]` Keycloak Organizations token claim and scope names — verified in F-04 (ADR-0026).
- ~~`[⏳ ACK]` CI runs only after the repository is pushed to GitHub~~ done: CI green on the second run (see the CI note above). Scheduled: first push; until then the same commands run locally. This includes the `compose-stack` job, the first measurement of `nginx` having no route out on Linux; if it fails, ADR-0025's "Revisit when" applies (amend ADR-0028, enforce in F-29).
- `[⏳ ACK]` RustFS accepts TLS 1.2 (ADR-0030 exception): platform clients require TLS 1.3 (criteria in F-12, F-20, F-26, F-29); F-30 rechecks on every RustFS update.

---

### 🔍 Assumption Lifecycle Legend:

- `[⚠️ UNVERIFIED]`: Siloed external contract. Requires indisputable evidence to verify.
- `[⏳ ACK]`: Acknowledged assumption. Factual evidence unavailable; risk accepted and opaque-box empirical test strictly scheduled.

## Drift report (2026-12-16)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `9a1fe75`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected (Medium):** the dev realm is no longer imported from a file. F-04 retired `realm-dev.json`, `start --import-realm` in the dev override, and `SEED_PASSWORD_TENANT_A/B` (F-04 design lines 449 and 906). Since then:
  - the `realm-provision` one-shot service applies the realm (ADR-0036);
  - people are created by the bootstrap commands;
  - no seed users `tenant-a` or `tenant-b` exist after `pnpm dev`.
- **Corrected:** `.env.example` has no variable for the application database user or for host names. The API login is the fixed role `humanagi_api` (ADR-0037), and the public host name comes from `PUBLIC_ORIGIN` (F-04).
- **Accepted:**
  - `KC_HOSTNAME` comes from `PUBLIC_ORIGIN`, and `KC_HOSTNAME_BACKCHANNEL_DYNAMIC=true` is set (F-04).
  - `pnpm dev` runs pull, then build, then migrate, then db-provision, then `up -d`, then wait-healthy, then realm-provision, and the 120 s timer starts before migrate (F-02, F-03 and F-04).
  - Nginx is the built `humanagi/nginx` image serving the console, with `/v1/` proxy locations; the dev override mounts the template (F-02).

## Drift report (2026-12-17)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `fabee5f`. Later items changed some of what is described above on purpose; this section records those changes. The text above is kept as approved.

- **Corrected (Medium):** the certificate folders hold more than one service's internal certificate. F-07's `dev-robot-ca.sh` writes:
  - `certs/nginx/robots.pem` and `robots.key`, the robot hostname's certificate from the development robot CA;
  - `certs/api-robot-ca/`, which `api` alone mounts read-only, with the robot CA intermediate's certificate and signing key plus `root.pem`.

  The robot CA itself lives in `deploy/compose/dev-robot-ca/` and is never mounted (F-07 §12, ADR-0042).
- **Accepted:**
  - `pnpm dev` runs `dev-robot-ca.sh init`, `nginx <ROBOT_HOSTNAME_NAME>` and `api` after `dev-certs.sh`. These need OpenSSL 3 (F-07 change target 31).
  - Nginx has a second 443 server block for the robot hostname, chosen by SNI and serving only `/v1/robot-enrollment`. The console block adds `location = /v1/live` and a 404 for `/v1/robot-enrollment`. Compose and `.env.example` add `ROBOT_HOSTNAME`, `ROBOT_HOSTNAME_NAME`, `ROBOT_CA_DIR` and `ENROLLMENT_RATE_PER_MIN` (F-07 §5, F-09).
  - CI:
    - the `proto` job runs `buf format` and runs `buf breaking` through `tools/proto_breaking_gate.py`, with a second check against the `robot-proto-v1-frozen` tag once it exists;
    - a `proto-python` job runs on Python 3.8 and 3.10;
    - `repo-checks` runs `tools/check_live_events.py`, and the root `package.json` has `check:live` (F-06, F-09).
  - `packages/proto/python` targets Python 3.8 and 3.10, the robots' runtime, not 3.12. This is the exception ADR-0041 records to ADR-0025.

## Drift report (2026-12-27)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `674a57d`. The text above is kept as approved.

- **Corrected: optional Compose variables.** The rule that every `${VAR}` is written `${VAR:?VAR is required}` now holds for required variables only. Later items added optional tuning and bind settings with safe defaults, written `${VAR:-default}` (for example `ROBOT_LINK_BIND`, `INGEST_BIND`, `MAP_MAX_PCD_BYTES`, `AUTH_SESSION_IDLE_S`; F-04, F-07, F-08, F-12, F-13). `config -q` against `.env.example` still fails on a missing required variable; a missing optional one takes its default.

## Drift report (2026-12-28)

`/egm:egm-drift-report` on `docs/designs/` compared this design with the code at `ac22266`. The text above is kept as approved.

- **Accepted: the `python` job's matrix and steps.** The matrix also runs `packages/db/python` (F-20a), and for `workers/worker` one more step runs the route-plan benchmark against `tests/routes/bench-baseline.json` (F-16 plan item 30, F16-D5).
