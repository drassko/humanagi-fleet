# ADR-0025: Monorepo layout and tooling

- **Status:** Accepted
- **Date:** 2026-12-12
- **Decision log:** D-25 (Architecture Design Document)
- **Phase:** 1
- **Deciders:** Dragan Stankovski
- **Amended by:** ADR-0043 (`packages/robot-identity` joins the layout); F-41 (`edge/shim/` joins the layout; see the note below)

## Context

CLAUDE.md §4 proposes the repository layout and tooling defaults and says the first ADR written confirms or changes them. Backlog item F-00 lists six decisions to take with the human before any code. This record holds those answers and the facts found while scaffolding.

## Decision

**Layout.** The CLAUDE.md §4 layout, plus one folder: `tools/`, for repository checks that CI runs (documentation drift, forward-only migrations, workspace test scripts). `deploy/helm/` is not created until phase 2–3.

**Human decisions (F-00, 2026-12-12)**

| # | Question | Answer |
| --- | --- | --- |
| 1 | Git host and CI | GitHub, GitHub Actions |
| 2 | Registry and image signing | `ghcr.io`; signing (cosign) in F-29 |
| 3 | Image tags | Researched and pinned (below) |
| 4 | Node and pnpm | Node.js 24.11.1 (replaces the Node 22 default in CLAUDE.md), pnpm 10.25.0 |
| 5 | Migrations | dbmate 2.39.0, forward-only |
| 6 | Dev bootstrap | Keycloak dev realm with Organizations and two synthetic organizations, dev certificates, generated dev secrets |
| 7 | TLS on internal hops | TLS 1.3 on every internal network hop — see ADR-0030 |
| 8 | How `nginx` publishes ports without an outbound route | Published-port network with IP masquerade disabled; enforced on Linux and proven by a CI job (see "nginx outbound route" below) |

**Pinned images** (tags confirmed in the registries on 2026-12-12; digest pinning in F-29)

| Service | Image | Facts checked |
| --- | --- | --- |
| PostgreSQL 17 + TimescaleDB + PostGIS | `timescale/timescaledb-ha:pg17.12-ts2.32.3` | Not the `-oss` variant (compression is needed). Runs as `postgres`; data in `/home/postgres/pgdata/data`; socket in `/var/run/postgresql`; `pg_isready` present; no bash or curl; runs `/docker-entrypoint-initdb.d` scripts; PostGIS present (the first migration creates it). TimescaleDB telemetry is switched off (`timescaledb.telemetry_level=off`). |
| Object storage | `rustfs/rustfs:1.0.7` | Runs as UID 10001 (matches CLAUDE.md §18); data in `/data`; credentials `RUSTFS_ACCESS_KEY`/`RUSTFS_SECRET_KEY`; TLS from `RUSTFS_TLS_PATH` (`rustfs_cert.pem`, `rustfs_key.pem`); `curl` present; health at `/health`. |
| Identity | `quay.io/keycloak/keycloak:26.8.2` | Runs as UID 1000; bash and a JDK 21 (with `jdk.compiler` and `java.net.http`) present, no curl/openssl. The management port inherits HTTPS, so the health check is a JDK source-file probe (ADR-0030). `KC_CACHE=local` closes the cluster ports. `start-dev` re-enables plain HTTP even with `KC_HTTP_ENABLED=false`, so dev also uses `start --import-realm`. |
| Reverse proxy | `nginx:1.30.9-alpine` | `curl` present for the health check. |

*(Note, 2026-12-14, F-02: `nginx:1.30.9-alpine` is now the base of the `humanagi/nginx` image, which contains the console build; the decision is unchanged.)*
| Migrations | `amacneil/dbmate:2.39.0` | Requires a `-- migrate:down` marker in every file; it stays empty (forward-only). `DBMATE_NO_DUMP_SCHEMA=true`. |

**Tooling**

- pnpm workspaces with a pnpm **catalog** so every workspace uses the same tool versions.
- **TypeScript 6.0.3**, strict. TypeScript 7.0 exists but typescript-eslint 8.75 supports `<6.1`; move when it does.
- Vitest 5 (no `passWithNoTests`); ESLint 10 with typescript-eslint type-checked rules; Prettier 3.
- `pnpm -r test` skips packages without a `test` script without any message and still exits 0 (measured on 2026-12-12 with pnpm 10.25.0: "Scope: 7 of 8 workspace projects"). So `tools/check-workspace-tests.mjs` fails when a workspace has none.
- Python 3.12 through uv; ruff, ruff format, mypy (strict), pytest, pinned per project.
- buf v2 with `STANDARD` lint; `buf breaking` from F-06.
- GitHub Actions: `actions/checkout@v7`, `actions/setup-node@v7`, `pnpm/action-setup@v6`, `astral-sh/setup-uv@v10.4.2`, `bufbuild/buf-action@v1`. `setup-uv` publishes no moving major tag (`v10` does not resolve; found by the first CI run), so it is pinned to the full version.

**Logging.** Structured JSON with the same field names in TypeScript (`packages/shared`, pino) and Python (`workers/*/logging.py`): `service`, `request_id`, `correlation_id`, `tenant_id`, `robot_id`. Secret keys are redacted at any depth (rule 15). End-to-end correlation-ID propagation is verified in F-08, F-12 and F-20.

**Compose networks** (ADR-0028): `internal` (`internal: true`) for every service; `egress` for `keycloak` only; `edge` for `nginx` only, publishing 443/80 on `127.0.0.1`, with IP masquerade disabled.

**Keycloak's database.** Its own `keycloak` database and user in the shared PostgreSQL, created by an init script on an empty volume, never by dbmate migrations.

**Documentation drift check.** Compares decision **IDs** only across CLAUDE.md §17, Table 24 and accepted ADRs, because the three lists word each decision differently on purpose. Intentional differences are listed in `tools/doc-drift-allowlist.json` with a reason.

## nginx outbound route: enforced on Linux, proven in CI

With `enable_ip_masquerade: "false"` on the `edge` network, Docker removes the NAT rule for that network on a Linux host, so packets from `nginx` leave with a private source address and no reply comes back. Published ports still work, because they use destination NAT.

**Docker Desktop for Mac and Windows does not enforce this.** It routes container traffic through its own VM networking and ignores the bridge option. A probe on 2026-12-12 from `nginx` to `https://quay.io` returned 200. Every install runs on Linux, so the gap affects developer machines only.

**Decision (human, F-00):** keep the mechanism and prove it where installs run. The CI job `compose-stack` starts the dev stack on a Linux runner and runs `deploy/compose/scripts/check-isolation.sh`. That job fails if `nginx`, `postgres` or `objectstore` can reach the internet, or if `keycloak` cannot. On Docker Desktop the same script reports the `nginx` result as a known limitation instead of failing. F-29's host firewall rules are a second layer, not a replacement.

## Options considered

- **pnpm vs npm/yarn workspaces:** pnpm chosen (CLAUDE.md default; strict dependency isolation; catalogs).
- **Migration tool — dbmate (chosen) vs node-pg-migrate vs Graphile Migrate:** dbmate is plain SQL, a single binary with an official image (fits the one-shot upgrade container), and is shared by TypeScript and Python without tying migrations to one runtime. node-pg-migrate was rejected because it ties migrations to Node.
- **TypeScript 7 vs 6:** 6.0 chosen until typescript-eslint supports 7.

## Consequences

- Node 24 is supported until April 2028; Node 22 would have ended in April 2027.
- Every new workspace must define a `test` script and at least one test, or CI fails.
- dbmate files always carry an empty `-- migrate:down` section; CI rejects a non-empty one.

## Note from F-41 (2026-12-17)

- The layout gains `edge/shim/`: the robot-side shim for today's Edge Comms Agent ([ADR-0041](0041-robot-protocol-v1-and-robot-side-shim.md), amended by F-41).
- The Python exception that ADR-0041 item 13 records for `packages/proto/python` also covers `edge/shim`. Both target Python 3.8 and 3.10, the robots' runtimes, instead of Python 3.12.

## Revisit when

- typescript-eslint supports TypeScript 7.
- dbmate drops the down-marker requirement, or a migration needs a non-SQL step.
- The `compose-stack` CI job shows `nginx` can reach the internet on Linux: the mechanism has failed, so amend ADR-0028 and move enforcement to F-29's host firewall rules.

## References

- CLAUDE.md §4, §18; backlog F-00; ADR-0026, ADR-0028, ADR-0030
